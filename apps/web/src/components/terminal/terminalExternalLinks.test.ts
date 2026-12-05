import { describe, expect, it, vi } from "vitest";

import { createTerminalExternalLinkHandler } from "./terminalExternalLinks";

describe("terminal external links", () => {
  it("opens terminal web hyperlinks directly through the application", () => {
    const open = vi.fn().mockResolvedValue(undefined);
    const handler = createTerminalExternalLinkHandler(open, vi.fn());
    handler.activate({ button: 0 } as MouseEvent, "https://openai.com");
    expect(open).toHaveBeenCalledWith("https://openai.com");
  });

  it("opens local file:// OSC 8 links through the file opener", () => {
    const open = vi.fn().mockResolvedValue(undefined);
    const openFile = vi.fn().mockResolvedValue(undefined);
    const handler = createTerminalExternalLinkHandler(open, vi.fn(), openFile);

    handler.activate(
      { button: 0 } as MouseEvent,
      "file:///home/alice/.gemini/scratch/perf_week_hype.png",
    );
    handler.activate({ button: 0 } as MouseEvent, "file:///home/alice/project/src/open.ts#L42-L50");

    expect(open).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenNthCalledWith(1, "/home/alice/.gemini/scratch/perf_week_hype.png");
    expect(openFile).toHaveBeenNthCalledWith(2, "/home/alice/project/src/open.ts:42");
  });

  it("rejects non-web and remote file URLs", () => {
    const open = vi.fn();
    const openFile = vi.fn();
    const handler = createTerminalExternalLinkHandler(open, vi.fn(), openFile);
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,hello",
      "file://evil.example/share/bad.exe",
      "invalid",
    ]) {
      handler.activate({ button: 0 } as MouseEvent, url);
    }
    expect(open).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("reports launch errors in the terminal", async () => {
    const report = vi.fn();
    const handler = createTerminalExternalLinkHandler(
      vi.fn().mockRejectedValue(new Error("Unable to open link")),
      report,
      vi.fn().mockRejectedValue(new Error("Unable to open file")),
    );
    handler.activate({ button: 0 } as MouseEvent, "https://openai.com");
    handler.activate({ button: 0 } as MouseEvent, "file:///tmp/shot.png");
    await Promise.resolve();
    expect(report).toHaveBeenCalledWith("Unable to open link");
    expect(report).toHaveBeenCalledWith("Unable to open file");
  });
});
