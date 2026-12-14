import { describe, expect, it } from "vitest";

import {
  TERMINAL_INPUT_REPORTING_RESET_SEQUENCE,
  isTerminalControlResponse,
  isTerminalInputReportingModeSequence,
  splitTerminalQuerySequences,
} from "./terminalInputModes";

describe("isTerminalInputReportingModeSequence", () => {
  it("matches single mouse and focus reporting modes", () => {
    for (const mode of [1000, 1002, 1003, 1004, 1006, 1015, 1016]) {
      expect(isTerminalInputReportingModeSequence(`?${mode}`, "h")).toBe(true);
      expect(isTerminalInputReportingModeSequence(`?${mode}`, "l")).toBe(true);
    }
  });

  it("matches combined parameter lists", () => {
    expect(isTerminalInputReportingModeSequence("?1002;1006", "h")).toBe(true);
  });

  it("ignores unrelated private modes", () => {
    expect(isTerminalInputReportingModeSequence("?25", "l")).toBe(false);
    expect(isTerminalInputReportingModeSequence("?1049", "h")).toBe(false);
    expect(isTerminalInputReportingModeSequence("?2004", "h")).toBe(false);
  });

  it("leaves mixed parameter lists alone", () => {
    expect(isTerminalInputReportingModeSequence("?25;1006", "h")).toBe(false);
  });

  it("ignores non-private and non-mode sequences", () => {
    expect(isTerminalInputReportingModeSequence("1006", "h")).toBe(false);
    expect(isTerminalInputReportingModeSequence("?1006", "m")).toBe(false);
    expect(isTerminalInputReportingModeSequence("?", "h")).toBe(false);
  });
});

describe("TERMINAL_INPUT_REPORTING_RESET_SEQUENCE", () => {
  it("is a private mode reset for every reporting mode", () => {
    expect(TERMINAL_INPUT_REPORTING_RESET_SEQUENCE).toBe(
      "\u001b[?1000;1001;1002;1003;1004;1005;1006;1015;1016l",
    );
  });
});

describe("isTerminalControlResponse", () => {
  it("matches automated xterm query replies and focus reports", () => {
    expect(isTerminalControlResponse("\u001b[?2026;2$y")).toBe(true);
    expect(isTerminalControlResponse("\u001b[?2026;2$y\u001b[?2027;0$y")).toBe(true);
    expect(isTerminalControlResponse("\u001b]11;rgb:1212/1212/1212\u0007")).toBe(true);
    expect(isTerminalControlResponse("\u001b]11;rgb:1212/1212/1212\u001b\\")).toBe(true);
    expect(isTerminalControlResponse("\u001b[1;1R")).toBe(true);
    expect(isTerminalControlResponse("\u001b[?1;2c")).toBe(true);
    expect(isTerminalControlResponse("\u001b[>0;276;0c")).toBe(true);
    expect(isTerminalControlResponse("\u001b[?0u")).toBe(true);
    expect(isTerminalControlResponse("\u001b[I")).toBe(true);
    expect(isTerminalControlResponse("\u001b[O")).toBe(true);
    expect(isTerminalControlResponse("\u001bP>|xterm.js(6.0.0)\u001b\\")).toBe(true);
  });

  it("does not treat user input or mixed payloads as control responses", () => {
    expect(isTerminalControlResponse("")).toBe(false);
    expect(isTerminalControlResponse("a")).toBe(false);
    expect(isTerminalControlResponse("\r")).toBe(false);
    expect(isTerminalControlResponse("\u001b")).toBe(false);
    expect(isTerminalControlResponse("\u001b[A")).toBe(false);
    expect(isTerminalControlResponse("\u001b[97;5u")).toBe(false);
    expect(isTerminalControlResponse("\u001b[Ix")).toBe(false);
  });
});

describe("splitTerminalQuerySequences", () => {
  it("extracts Antigravity startup probes without leaving duplicates in remainder", () => {
    const probes = "\u001b[?2026$p\u001b[?2027$p\u001b]7501;?\u0007\u001b]11;?\u0007";
    expect(splitTerminalQuerySequences(probes)).toEqual({
      queries: probes,
      remainder: "",
    });
  });

  it("extracts inline queries while keeping mode pushes and visible text in remainder", () => {
    const chunk = "\u001b[?1049h\u001b[>5u\u001b[?uHello\u001b[6n!";
    expect(splitTerminalQuerySequences(chunk)).toEqual({
      queries: "\u001b[?u\u001b[6n",
      remainder: "\u001b[?1049h\u001b[>5uHello!",
    });
  });

  it("passes plain text through untouched", () => {
    expect(splitTerminalQuerySequences("plain text")).toEqual({
      queries: "",
      remainder: "plain text",
    });
  });
});
