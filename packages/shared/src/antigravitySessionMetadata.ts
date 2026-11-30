import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MAX_CACHED_SESSIONS = 500;

export interface AntigravitySessionMetadata {
  sessionId: string;
  title: string | null;
  previousTitles: ReadonlySet<string>;
}

export function resolveAntigravityCliHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ANTIGRAVITY_CLI_HOME?.trim();
  return configured ? configured : path.join(os.homedir(), ".gemini", "antigravity-cli");
}

function unescapePbtxtString(raw: string): string {
  const chunks: string[] = [];
  const byteBuffer: number[] = [];
  const flushBytes = () => {
    if (byteBuffer.length === 0) return;
    chunks.push(Buffer.from(byteBuffer).toString("utf8"));
    byteBuffer.length = 0;
  };

  for (let index = 0; index < raw.length; ) {
    const char = raw[index]!;
    if (char !== "\\" || index + 1 >= raw.length) {
      flushBytes();
      chunks.push(char);
      index += 1;
      continue;
    }

    const next = raw[index + 1]!;
    if (next >= "0" && next <= "7") {
      let end = index + 2;
      while (end < raw.length && end < index + 4 && raw[end]! >= "0" && raw[end]! <= "7") {
        end += 1;
      }
      byteBuffer.push(Number.parseInt(raw.slice(index + 1, end), 8) & 0xff);
      index = end;
      continue;
    }

    if (next === "x" && index + 3 < raw.length) {
      const hex = raw.slice(index + 2, index + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        byteBuffer.push(Number.parseInt(hex, 16));
        index += 4;
        continue;
      }
    }

    flushBytes();
    if (next === "u" && index + 5 < raw.length) {
      const hex = raw.slice(index + 2, index + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        chunks.push(String.fromCharCode(Number.parseInt(hex, 16)));
        index += 6;
        continue;
      }
    }

    switch (next) {
      case "n":
        chunks.push("\n");
        break;
      case "r":
        chunks.push("\r");
        break;
      case "t":
        chunks.push("\t");
        break;
      case '"':
      case "'":
      case "\\":
        chunks.push(next);
        break;
      default:
        chunks.push(next);
        break;
    }
    index += 2;
  }

  flushBytes();
  return chunks.join("");
}

/**
 * Extracts `title` from an Antigravity `annotations/<conversationId>.pbtxt` file.
 * Handles compact (`title:"Foo"`) and spaced (`title: "Foo"`) protobuf text format,
 * escaped quotes/backslashes, and UTF-8 octal byte escapes.
 */
export function parseAntigravityAnnotationTitle(content: string): string | null {
  const match = /(?:^|[\r\n\s])title\s*:\s*"((?:\\.|[^"\\])*)"/.exec(content);
  if (!match?.[1]) {
    return null;
  }
  const normalized = unescapePbtxtString(match[1]).replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized : null;
}

interface CachedAntigravityAnnotation {
  version: string;
  title: string | null;
  previousTitles: Set<string>;
}

/**
 * Reads Antigravity CLI conversation titles from `annotations/<conversationId>.pbtxt`.
 * Caches by file stat so idle polling incurs no redundant reads.
 */
export class AntigravitySessionMetadataReader {
  private readonly cache = new Map<string, CachedAntigravityAnnotation>();

  constructor(readonly homeDir: string) {}

  async resolve(sessionId: string | null | undefined): Promise<AntigravitySessionMetadata | null> {
    const trimmedSessionId = sessionId?.trim() ?? "";
    if (!trimmedSessionId || !SESSION_ID_PATTERN.test(trimmedSessionId)) {
      return null;
    }

    const annotationPath = path.join(this.homeDir, "annotations", `${trimmedSessionId}.pbtxt`);
    const existing = this.cache.get(trimmedSessionId);
    try {
      const info = await stat(annotationPath);
      const version = `${info.ino}:${info.size}:${info.mtimeMs}`;
      if (existing && existing.version === version) {
        return {
          sessionId: trimmedSessionId,
          title: existing.title,
          previousTitles: existing.previousTitles,
        };
      }

      const content = await readFile(annotationPath, "utf8");
      const title = parseAntigravityAnnotationTitle(content);
      const previousTitles = existing?.previousTitles ?? new Set<string>();
      if (title) {
        previousTitles.add(title);
      }

      if (!existing && this.cache.size >= MAX_CACHED_SESSIONS) {
        this.cache.delete(this.cache.keys().next().value!);
      }
      this.cache.set(trimmedSessionId, { version, title, previousTitles });
      return {
        sessionId: trimmedSessionId,
        title,
        previousTitles,
      };
    } catch {
      if (existing) {
        existing.version = "";
        existing.title = null;
      }
      return null;
    }
  }
}
