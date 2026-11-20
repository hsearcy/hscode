// FILE: ChatHeader.test.ts
// Purpose: Covers chat header presentation helpers that choose thread identity chrome.
// Layer: Component unit tests
// Depends on: ChatHeader pure helpers and Vitest assertions.

import { describe, expect, it } from "vitest";

import { resolveChatHeaderThreadIconKind } from "./ChatHeader";

describe("resolveChatHeaderThreadIconKind", () => {
  it("uses the terminal icon for terminal-first threads", () => {
    expect(resolveChatHeaderThreadIconKind("terminal")).toBe("terminal");
  });

  it("keeps provider branding for chat-first threads", () => {
    expect(resolveChatHeaderThreadIconKind("chat")).toBe("provider");
  });

  it("uses CLI branding when a terminal CLI kind is present", () => {
    expect(resolveChatHeaderThreadIconKind("chat", "grok")).toBe("cli");
    expect(resolveChatHeaderThreadIconKind("chat", "antigravity")).toBe("cli");
    expect(resolveChatHeaderThreadIconKind("terminal", "codex")).toBe("cli");
  });
});
