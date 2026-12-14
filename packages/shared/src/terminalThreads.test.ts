import { describe, expect, it } from "vitest";

import {
  defaultTerminalTitleForCliKind,
  deriveExplicitResumeCliKind,
  deriveTerminalCommandIdentity,
  isTerminalTitleBusySignal,
  terminalCliKindFromValue,
} from "./terminalThreads";

describe("terminalThreads", () => {
  it("recognizes Claudex as a Claude-family terminal command", () => {
    expect(terminalCliKindFromValue("claudex")).toBe("claudex");
    expect(defaultTerminalTitleForCliKind("claudex")).toBe("Claudex");
    expect(deriveTerminalCommandIdentity("claudex --dangerously-skip-permissions")).toEqual({
      cliKind: "claudex",
      iconKey: "claude",
      title: "Claudex",
    });
  });

  it("recognizes Grok as a terminal command", () => {
    expect(terminalCliKindFromValue("grok")).toBe("grok");
    expect(defaultTerminalTitleForCliKind("grok")).toBe("Grok");
    expect(
      deriveTerminalCommandIdentity("grok --resume 550e8400-e29b-41d4-a716-446655440000"),
    ).toEqual({
      cliKind: "grok",
      iconKey: "grok",
      title: "Grok",
    });
  });

  it("recognizes Antigravity (agy) as a terminal command", () => {
    expect(terminalCliKindFromValue("antigravity")).toBe("antigravity");
    expect(defaultTerminalTitleForCliKind("antigravity")).toBe("Antigravity");
    expect(
      deriveTerminalCommandIdentity("agy --conversation 550e8400-e29b-41d4-a716-446655440000"),
    ).toEqual({
      cliKind: "antigravity",
      iconKey: "antigravity",
      title: "Antigravity",
    });
    expect(deriveTerminalCommandIdentity("/home/user/.local/bin/agy")).toEqual({
      cliKind: "antigravity",
      iconKey: "antigravity",
      title: "Antigravity",
    });
  });
});

describe("isTerminalTitleBusySignal", () => {
  it("treats a leading braille spinner frame as busy", () => {
    expect(isTerminalTitleBusySignal("\u2826 Reduce CI test suite time | vclab")).toBe(true);
    expect(isTerminalTitleBusySignal("  \u280b codex")).toBe(true);
  });

  it("ignores idle titles", () => {
    expect(isTerminalTitleBusySignal("\u2733 Claude Code")).toBe(false);
    expect(isTerminalTitleBusySignal("Reduce CI test suite time")).toBe(false);
    expect(isTerminalTitleBusySignal("\u2800 blank braille")).toBe(false);
    expect(isTerminalTitleBusySignal("")).toBe(false);
  });
});

describe("deriveExplicitResumeCliKind", () => {
  it("matches explicit non-picker CLI resume commands", () => {
    expect(
      deriveExplicitResumeCliKind("agy --conversation 63f902ba-918c-4432-a254-e914829d449d"),
    ).toBe("antigravity");
    expect(deriveExplicitResumeCliKind("agy --conversation=abc-123")).toBe("antigravity");
    expect(deriveExplicitResumeCliKind("agy -r abc-123")).toBe("antigravity");
    expect(deriveExplicitResumeCliKind("agy --resume abc-123")).toBe("antigravity");
    expect(deriveExplicitResumeCliKind("agy -c")).toBe("antigravity");
    expect(deriveExplicitResumeCliKind("agy --continue")).toBe("antigravity");
    expect(deriveExplicitResumeCliKind("claude --resume session-1")).toBe("claude");
    expect(deriveExplicitResumeCliKind("codex resume thread-1")).toBe("codex");
  });

  it("ignores fresh launches, interactive pickers, and print mode", () => {
    expect(deriveExplicitResumeCliKind("agy")).toBeNull();
    expect(deriveExplicitResumeCliKind("agy -r")).toBeNull();
    expect(deriveExplicitResumeCliKind("agy --resume")).toBeNull();
    expect(deriveExplicitResumeCliKind("agy --conversation abc -p hello")).toBeNull();
    expect(deriveExplicitResumeCliKind("codex resume")).toBeNull();
    expect(deriveExplicitResumeCliKind("git status")).toBeNull();
  });
});
