// FILE: wsl.ts
// Purpose: Shared WSL detection, Linux-to-Windows path translation, and Windows launch builders.
// Exports: isRunningOnWSL, buildWindowsStartProcessCommand, buildWindowsRevealInExplorerCommand,
//          convertWslPathToWindowsPath, expandHomeDirectory

import { execFile } from "node:child_process";
import { homedir, release } from "node:os";
import * as Path from "node:path";

import { isWindowsAbsolutePath } from "./path";

export interface WindowsLaunchCommand {
  readonly command: "powershell.exe";
  readonly args: ReadonlyArray<string>;
}

export type ExecFileLike = (
  file: string,
  args: ReadonlyArray<string>,
  options: { encoding: "utf8"; timeout: number },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => unknown;

export interface WslPathConversionOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly execFile?: ExecFileLike;
}

const WSL_MOUNT_DRIVE_PATTERN = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/;

export function isRunningOnWSL(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  kernelRelease: string = release(),
): boolean {
  return (
    platform === "linux" &&
    Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP || /microsoft|wsl/i.test(kernelRelease))
  );
}

export function expandHomeDirectory(targetPath: string, homeDir: string = homedir()): string {
  if (targetPath === "~") return homeDir;
  if (targetPath.startsWith("~/")) {
    return Path.join(homeDir, targetPath.slice(2));
  }
  return targetPath;
}

function encodePowerShellCommand(script: string): WindowsLaunchCommand {
  const encodedCommand = Buffer.from(script, "utf16le").toString("base64");
  return {
    command: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand],
  };
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replaceAll("'", "''");
}

/**
 * Launch a URL, Windows file path, or directory with Windows ShellExecute so
 * the Windows default app (Photos, browser, Explorer, etc.) handles it.
 */
export function buildWindowsStartProcessCommand(target: string): WindowsLaunchCommand {
  const escaped = escapePowerShellSingleQuoted(target);
  return encodePowerShellCommand(`Start-Process -FilePath '${escaped}' -ErrorAction Stop`);
}

/**
 * Reveal a Windows file path selected inside Windows Explorer.
 */
export function buildWindowsRevealInExplorerCommand(windowsPath: string): WindowsLaunchCommand {
  const escaped = escapePowerShellSingleQuoted(windowsPath);
  return encodePowerShellCommand(
    `Start-Process -FilePath 'explorer.exe' -ArgumentList ('/select,"' + '${escaped}' + '"') -ErrorAction Stop`,
  );
}

export function formatFallbackWslWindowsPath(
  linuxPath: string,
  distroName: string | undefined,
): string | null {
  const mountMatch = WSL_MOUNT_DRIVE_PATTERN.exec(linuxPath);
  if (mountMatch?.[1]) {
    const drive = mountMatch[1].toUpperCase();
    const rest = (mountMatch[2] ?? "").replaceAll("/", "\\");
    return rest.length > 0 ? `${drive}:\\${rest}` : `${drive}:\\`;
  }

  const trimmedDistro = distroName?.trim();
  if (!trimmedDistro || !linuxPath.startsWith("/")) {
    return null;
  }

  return `\\\\wsl.localhost\\${trimmedDistro}${linuxPath.replaceAll("/", "\\")}`;
}

export async function convertWslPathToWindowsPath(
  targetPath: string,
  options: WslPathConversionOptions = {},
): Promise<string> {
  const expanded = expandHomeDirectory(targetPath.trim(), options.homeDir);
  if (isWindowsAbsolutePath(expanded)) {
    return expanded;
  }

  const resolvedPath = Path.posix.resolve(expanded);
  const runExecFile: ExecFileLike =
    options.execFile ??
    ((file, args, execOptions, callback) =>
      execFile(file, [...args], execOptions, (error, stdout, stderr) =>
        callback(error, stdout, stderr),
      ));

  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      runExecFile(
        "wslpath",
        ["-w", resolvedPath],
        { encoding: "utf8", timeout: 5_000 },
        (error, out) => {
          if (error) reject(error);
          else resolve(out);
        },
      );
    });
    const converted = stdout.trim();
    if (converted.length > 0) {
      return converted;
    }
  } catch (error) {
    const fallback = formatFallbackWslWindowsPath(
      resolvedPath,
      (options.env ?? process.env).WSL_DISTRO_NAME,
    );
    if (fallback) {
      return fallback;
    }
    throw error;
  }

  const fallback = formatFallbackWslWindowsPath(
    resolvedPath,
    (options.env ?? process.env).WSL_DISTRO_NAME,
  );
  if (fallback) {
    return fallback;
  }

  throw new Error(`Unable to translate WSL path to Windows path: ${resolvedPath}`);
}
