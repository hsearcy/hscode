import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorId, NativeApi } from "@t3tools/contracts";

import { openFileLink, shouldOpenWithSystemDefault } from "./editorPreferences";

function createMockApi(availableEditors: ReadonlyArray<EditorId>) {
  const openInEditor = vi.fn().mockResolvedValue(undefined);
  const api = {
    server: {
      getConfig: vi.fn().mockResolvedValue({ availableEditors }),
    },
    shell: {
      openInEditor,
    },
  } as unknown as NativeApi;
  return { api, openInEditor };
}

describe("shouldOpenWithSystemDefault", () => {
  it("matches viewable media, HTML, and document files", () => {
    expect(shouldOpenWithSystemDefault("/home/alice/scratch/perf_week_hype.png")).toBe(true);
    expect(shouldOpenWithSystemDefault("/home/alice/scratch/perf_week_hype.PNG")).toBe(true);
    expect(shouldOpenWithSystemDefault("/home/alice/scratch/perf_week_hype.html")).toBe(true);
    expect(shouldOpenWithSystemDefault("~/Downloads/report.pdf")).toBe(true);
    expect(shouldOpenWithSystemDefault("assets/demo.mp4")).toBe(true);
    expect(shouldOpenWithSystemDefault("assets/diagram.svg")).toBe(true);
  });

  it("keeps code files and explicit line references in the code editor", () => {
    expect(shouldOpenWithSystemDefault("/home/alice/project/src/open.ts")).toBe(false);
    expect(shouldOpenWithSystemDefault("/home/alice/project/AGENTS.md")).toBe(false);
    expect(shouldOpenWithSystemDefault("/home/alice/project/Makefile")).toBe(false);
    expect(shouldOpenWithSystemDefault("/home/alice/scratch/perf_week_hype.html:42")).toBe(false);
    expect(shouldOpenWithSystemDefault("/home/alice/scratch/diagram.svg:10:3")).toBe(false);
  });
});

describe("openFileLink", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    });
  });

  it("opens viewable files with file-manager without overwriting preferred editor", async () => {
    localStorage.setItem("dpcode:last-editor", JSON.stringify("cursor"));
    const { api, openInEditor } = createMockApi(["cursor", "file-manager"]);

    const used = await openFileLink(api, "/home/alice/scratch/perf_week_hype.png");

    expect(used).toBe("file-manager");
    expect(openInEditor).toHaveBeenCalledWith(
      "/home/alice/scratch/perf_week_hype.png",
      "file-manager",
    );
    expect(localStorage.getItem("dpcode:last-editor")).toBe(JSON.stringify("cursor"));
  });

  it("opens code files and line-anchored HTML links with the preferred editor", async () => {
    localStorage.setItem("dpcode:last-editor", JSON.stringify("cursor"));
    const { api, openInEditor } = createMockApi(["cursor", "file-manager"]);

    expect(await openFileLink(api, "/home/alice/project/src/open.ts:42")).toBe("cursor");
    expect(await openFileLink(api, "/home/alice/scratch/perf_week_hype.html:12")).toBe("cursor");
    expect(openInEditor).toHaveBeenNthCalledWith(1, "/home/alice/project/src/open.ts:42", "cursor");
    expect(openInEditor).toHaveBeenNthCalledWith(
      2,
      "/home/alice/scratch/perf_week_hype.html:12",
      "cursor",
    );
  });

  it("falls back to preferred editor when file-manager is unavailable", async () => {
    const { api, openInEditor } = createMockApi(["cursor"]);

    const used = await openFileLink(api, "/home/alice/scratch/perf_week_hype.png");

    expect(used).toBe("cursor");
    expect(openInEditor).toHaveBeenCalledWith("/home/alice/scratch/perf_week_hype.png", "cursor");
  });
});
