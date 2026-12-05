import { describe, expect, it, vi } from "vitest";

import {
  buildWindowsRevealInExplorerCommand,
  buildWindowsStartProcessCommand,
  convertWslPathToWindowsPath,
  expandHomeDirectory,
  formatFallbackWslWindowsPath,
  isRunningOnWSL,
} from "./wsl";

describe("isRunningOnWSL", () => {
  it("detects WSL from environment or kernel release on linux", () => {
    expect(isRunningOnWSL("linux", { WSL_DISTRO_NAME: "Ubuntu" }, "generic")).toBe(true);
    expect(isRunningOnWSL("linux", { WSL_INTEROP: "/run/WSL/1_interop" }, "generic")).toBe(true);
    expect(isRunningOnWSL("linux", {}, "6.6-microsoft-standard-WSL2")).toBe(true);
    expect(isRunningOnWSL("linux", {}, "6.12.1-arch1-1")).toBe(false);
    expect(isRunningOnWSL("darwin", { WSL_DISTRO_NAME: "Ubuntu" }, "microsoft")).toBe(false);
    expect(isRunningOnWSL("win32", { WSL_DISTRO_NAME: "Ubuntu" }, "microsoft")).toBe(false);
  });
});

describe("expandHomeDirectory", () => {
  it("expands leading tilde paths", () => {
    expect(expandHomeDirectory("~/pictures/shot.png", "/home/alice")).toBe(
      "/home/alice/pictures/shot.png",
    );
    expect(expandHomeDirectory("~", "/home/alice")).toBe("/home/alice");
    expect(expandHomeDirectory("/tmp/shot.png", "/home/alice")).toBe("/tmp/shot.png");
  });
});

describe("Windows PowerShell launch builders", () => {
  it("encodes Start-Process with single-quoted escaping", () => {
    const target = "\\\\wsl.localhost\\Ubuntu\\home\\alice\\it's a shot.png";
    const launch = buildWindowsStartProcessCommand(target);
    expect(launch.command).toBe("powershell.exe");
    expect(launch.args.slice(0, -1)).toEqual(["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    const script = Buffer.from(launch.args.at(-1)!, "base64").toString("utf16le");
    expect(script).toBe(
      "Start-Process -FilePath '\\\\wsl.localhost\\Ubuntu\\home\\alice\\it''s a shot.png' -ErrorAction Stop",
    );
  });

  it("encodes explorer /select command for revealing files", () => {
    const target = "\\\\wsl.localhost\\Ubuntu\\home\\alice\\perf,week.png";
    const launch = buildWindowsRevealInExplorerCommand(target);
    const script = Buffer.from(launch.args.at(-1)!, "base64").toString("utf16le");
    expect(script).toContain("Start-Process -FilePath 'explorer.exe'");
    expect(script).toContain(
      "'/select,\"' + '\\\\wsl.localhost\\Ubuntu\\home\\alice\\perf,week.png' + '\"'",
    );
  });
});

describe("formatFallbackWslWindowsPath", () => {
  it("maps /mnt/<drive> paths to Windows drive paths", () => {
    expect(formatFallbackWslWindowsPath("/mnt/c/Users/alice/pic.png", "Ubuntu")).toBe(
      "C:\\Users\\alice\\pic.png",
    );
    expect(formatFallbackWslWindowsPath("/mnt/d", "Ubuntu")).toBe("D:\\");
  });

  it("maps Linux filesystem paths to wsl.localhost UNC paths", () => {
    expect(formatFallbackWslWindowsPath("/home/alice/pic.png", "Ubuntu")).toBe(
      "\\\\wsl.localhost\\Ubuntu\\home\\alice\\pic.png",
    );
    expect(formatFallbackWslWindowsPath("/home/alice/pic.png", undefined)).toBeNull();
  });
});

describe("convertWslPathToWindowsPath", () => {
  it("uses wslpath -w and expands leading ~/", async () => {
    const execFile = vi.fn((_file, _args, _options, cb) =>
      cb(null, "\\\\wsl.localhost\\Ubuntu\\home\\alice\\pic.png\n", ""),
    );
    const result = await convertWslPathToWindowsPath("~/pic.png", {
      homeDir: "/home/alice",
      execFile,
    });
    expect(result).toBe("\\\\wsl.localhost\\Ubuntu\\home\\alice\\pic.png");
    expect(execFile).toHaveBeenCalledWith(
      "wslpath",
      ["-w", "/home/alice/pic.png"],
      { encoding: "utf8", timeout: 5_000 },
      expect.any(Function),
    );
  });

  it("passes existing Windows paths through without spawning wslpath", async () => {
    const execFile = vi.fn();
    expect(await convertWslPathToWindowsPath("C:\\Users\\alice\\pic.png", { execFile })).toBe(
      "C:\\Users\\alice\\pic.png",
    );
    expect(execFile).not.toHaveBeenCalled();
  });

  it("falls back to wsl.localhost when wslpath fails and WSL_DISTRO_NAME is set", async () => {
    const execFile = vi.fn((_file, _args, _options, cb) => cb(new Error("ENOENT"), "", ""));
    const result = await convertWslPathToWindowsPath("/home/alice/pic.png", {
      env: { WSL_DISTRO_NAME: "Ubuntu" },
      execFile,
    });
    expect(result).toBe("\\\\wsl.localhost\\Ubuntu\\home\\alice\\pic.png");
  });
});
