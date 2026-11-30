import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  AntigravitySessionMetadataReader,
  parseAntigravityAnnotationTitle,
} from "./antigravitySessionMetadata";

describe("parseAntigravityAnnotationTitle", () => {
  it("parses compact and spaced pbtxt titles", () => {
    expect(parseAntigravityAnnotationTitle('title:"Add Antigravity Terminal Thread"')).toBe(
      "Add Antigravity Terminal Thread",
    );
    expect(parseAntigravityAnnotationTitle('pinned: true\ntitle: "Fix sidebar rename"\n')).toBe(
      "Fix sidebar rename",
    );
  });

  it("unescapes quotes, backslashes, and protobuf UTF-8 octal sequences", () => {
    expect(
      parseAntigravityAnnotationTitle('title:"Fix \\"quoted\\" path \\\\ \\342\\200\\224 done"'),
    ).toBe('Fix "quoted" path \\ — done');
  });

  it("ignores non-title fields and empty titles", () => {
    expect(parseAntigravityAnnotationTitle('subtitle:"Nope"\npinned:true')).toBeNull();
    expect(parseAntigravityAnnotationTitle('title:"   "')).toBeNull();
  });
});

describe("AntigravitySessionMetadataReader", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it("reads annotation titles, refreshes on change, and tracks previousTitles", async () => {
    const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), "hscode-agy-meta-"));
    dirs.push(homeDir);
    const annotationsDir = path.join(homeDir, "annotations");
    await fs.mkdir(annotationsDir, { recursive: true });
    const sessionId = "abe65ca8-2ca9-4d49-b820-5e8caa008269";
    const annotationPath = path.join(annotationsDir, `${sessionId}.pbtxt`);

    const reader = new AntigravitySessionMetadataReader(homeDir);
    expect(await reader.resolve(sessionId)).toBeNull();
    expect(await reader.resolve("../escape")).toBeNull();

    await fs.writeFile(annotationPath, 'title:"Initial Auto Title"');
    const first = await reader.resolve(sessionId);
    expect(first?.title).toBe("Initial Auto Title");
    expect([...(first?.previousTitles ?? [])]).toEqual(["Initial Auto Title"]);

    await fs.writeFile(annotationPath, 'title:"Renamed In Antigravity"');
    const second = await reader.resolve(sessionId);
    expect(second?.title).toBe("Renamed In Antigravity");
    expect([...(second?.previousTitles ?? [])]).toEqual([
      "Initial Auto Title",
      "Renamed In Antigravity",
    ]);
  });
});
