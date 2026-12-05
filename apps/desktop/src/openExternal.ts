import { execFile } from "node:child_process";

import {
  buildWindowsRevealInExplorerCommand,
  buildWindowsStartProcessCommand,
  convertWslPathToWindowsPath,
  isRunningOnWSL,
} from "@t3tools/shared/wsl";
import { shell } from "electron";

export { isRunningOnWSL };

async function runWindowsPowerShell(args: ReadonlyArray<string>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile("powershell.exe", [...args], { timeout: 15_000, windowsHide: true }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

/** Use the Windows URL association when Electron runs under WSLg. */
export async function openExternal(url: string): Promise<void> {
  if (!isRunningOnWSL()) {
    await shell.openExternal(url);
    return;
  }

  // A quoted literal preserves URL punctuation. Encoding avoids WSL/Windows
  // command-line quoting differences; no shell interprets the URL as code.
  const launch = buildWindowsStartProcessCommand(url);
  await runWindowsPowerShell(launch.args);
}

/** Open a local file or directory with the host OS default handler (Windows on WSLg). */
export async function openPath(targetPath: string): Promise<void> {
  if (!isRunningOnWSL()) {
    const errorMessage = await shell.openPath(targetPath);
    if (errorMessage.trim().length > 0) {
      throw new Error(errorMessage);
    }
    return;
  }

  const windowsPath = await convertWslPathToWindowsPath(targetPath);
  const launch = buildWindowsStartProcessCommand(windowsPath);
  await runWindowsPowerShell(launch.args);
}

/** Reveal a local file in the host OS file manager (Windows Explorer on WSLg). */
export async function showItemInFolder(targetPath: string): Promise<void> {
  if (!isRunningOnWSL()) {
    shell.showItemInFolder(targetPath);
    return;
  }

  const windowsPath = await convertWslPathToWindowsPath(targetPath);
  const launch = buildWindowsRevealInExplorerCommand(windowsPath);
  await runWindowsPowerShell(launch.args);
}
