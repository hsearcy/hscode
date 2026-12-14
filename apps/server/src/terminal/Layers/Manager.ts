import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

import treeKill from "tree-kill";

import {
  DEFAULT_TERMINAL_ID,
  TerminalClearInput,
  TerminalCloseInput,
  TerminalOpenInput,
  TerminalResizeInput,
  TerminalRestartInput,
  TerminalWriteInput,
  type TerminalEvent,
  type TerminalSessionSnapshot,
  type TerminalSessionStatus,
} from "@t3tools/contracts";
import {
  consumeTerminalIdentityInput,
  deriveExplicitResumeCliKind,
  deriveTerminalOutputIdentity,
  deriveTerminalProcessIdentity,
  deriveTerminalTitleSignalIdentity,
  isTerminalTitleBusySignal,
  terminalCliKindFromValue,
  T3CODE_TERMINAL_HOOK_OSC_PREFIX,
  T3CODE_TERMINAL_CLI_META_OSC_PREFIX,
  T3CODE_TERMINAL_CLI_KIND_ENV_KEY,
  type TerminalActivityState,
  type TerminalAgentHookEventType,
  type TerminalCliKind,
} from "@t3tools/shared/terminalThreads";
import { Effect, Encoding, Layer, Schema } from "effect";

import { createLogger } from "../../logger";
import { PtyAdapter, PtyAdapterShape, type PtyExitEvent, type PtyProcess } from "../Services/PTY";
import { runProcess } from "../../processRunner";
import { ServerConfig } from "../../config";
import {
  applyManagedTerminalAgentWrapperEnv,
  prepareManagedTerminalAgentWrappers,
} from "../managedTerminalWrappers";
import {
  isTerminalControlResponse,
  isTerminalInputReportingModeSequence,
  splitTerminalQuerySequences,
} from "@t3tools/shared/terminalInputModes";
import {
  resumeHoldOptionsForCliKind,
  ShellCandidate,
  TerminalOutputHoldInput,
  TerminalOutputHoldOptions,
  TerminalError,
  TerminalManager,
  TerminalManagerShape,
  TerminalSessionState,
  TerminalStartInput,
} from "../Services/Manager";

const DEFAULT_HISTORY_LINE_LIMIT = 5_000;
/**
 * Hard byte ceiling on retained history, independent of the line limit.
 * Full-screen TUIs (codex, claude) repaint via cursor addressing with almost
 * no newlines, so a line limit alone lets history grow without bound — in
 * production this reached tens of MB per session and OOM'd the server
 * (V8 "JavaScript heap out of memory", 2026-07-11).
 */
const DEFAULT_HISTORY_BYTE_LIMIT = 2_000_000;
/**
 * Cap on the carry-over buffer for a control sequence split across PTY
 * chunks. A sequence that never terminates (e.g. binary noise emitting
 * ESC ] without a terminator) would otherwise absorb every subsequent byte.
 */
const PENDING_CONTROL_SEQUENCE_BYTE_LIMIT = 65_536;
const DEFAULT_PERSIST_DEBOUNCE_MS = 40;
const DEFAULT_SUBPROCESS_POLL_INTERVAL_MS = 1_000;
const DEFAULT_PROCESS_KILL_GRACE_MS = 1_000;
const DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS = 128;
/** Flush batched PTY output at ~60 fps to reduce WebSocket message volume. */
const OUTPUT_BATCH_INTERVAL_MS = 16;
/** Flush immediately when the batched output exceeds this byte count. */
const OUTPUT_BATCH_SIZE_LIMIT = 131_072; // 128 KB
/** Pause PTY reads when the pending output buffer exceeds this size. */
const OUTPUT_BUFFER_HIGH_WATERMARK = 1_048_576; // 1 MB
/**
 * Quiet period that releases an output hold. Long enough to bridge the gaps
 * inside a CLI's resume repaint, short enough that a prompt the CLI asks
 * during startup still reaches the user promptly.
 */
const DEFAULT_OUTPUT_HOLD_SETTLE_MS = 400;
/** Upper bound on an output hold, so a chatty session is never frozen. */
const DEFAULT_OUTPUT_HOLD_MAX_MS = 15_000;
/**
 * Ceiling on buffered output while a hold is active. Larger than the normal
 * back-pressure watermark because a full transcript repaint (especially with
 * 24-bit ANSI colors) is the expected payload; past this the hold gives up
 * and streams again.
 */
const OUTPUT_HOLD_BUFFER_LIMIT = 33_554_432; // 32 MB
/** Output volume that signals a CLI has moved past shell echo into TUI repaint. */
const OUTPUT_HOLD_REPLAY_THRESHOLD_BYTES = 4_096;
/**
 * Output volume large enough to confirm transcript replay has started even if
 * the expected `cli-session` hook has not fired (e.g. hooks disabled).
 */
const OUTPUT_HOLD_CLI_SESSION_BYPASS_BYTES = 16_384;
const DEFAULT_OPEN_COLS = 120;
const DEFAULT_OPEN_ROWS = 30;
const PROVIDER_INPUT_ACTIVITY_GRACE_MS = 8_000;
const PROVIDER_OUTPUT_ACTIVITY_GRACE_MS = 4_000;
const TERMINAL_ENV_BLOCKLIST = new Set(["PORT", "ELECTRON_RENDERER_PORT", "ELECTRON_RUN_AS_NODE"]);
const MANAGED_TERMINAL_WRAPPER_DIRNAME = "_managed-bin";
const MANAGED_TERMINAL_ZSH_DIRNAME = "_managed-zsh";
// Poll cadence for the managed hook event sink when fs.watch is unavailable.
const EVENT_SINK_POLL_INTERVAL_MS = 250;
/**
 * Idle-sleep policy: a terminal whose managed CLI finished its last turn and
 * saw no input/output for this long gets its PTY killed. History and the CLI
 * session id survive, so the next wake-enabled open() respawns the shell and
 * auto-types `claude --resume` / `codex resume`. Each slept claude/codex CLI
 * returns 300-600 MB to the machine. Override with
 * DPCODE_TERMINAL_IDLE_SLEEP_MS; 0 disables sleeping entirely.
 */
const DEFAULT_TERMINAL_IDLE_SLEEP_MS = 60 * 60 * 1000;
const DEFAULT_TERMINAL_IDLE_SLEEP_CHECK_INTERVAL_MS = 60_000;

function idleSleepMsFromEnv(): number {
  const raw = process.env.DPCODE_TERMINAL_IDLE_SLEEP_MS;
  if (raw === undefined || raw.trim().length === 0) {
    return DEFAULT_TERMINAL_IDLE_SLEEP_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_TERMINAL_IDLE_SLEEP_MS;
}

// Bump PTY children above Chromium renderer's oom_score_adj (300) so the
// kernel sacrifices runaway CLIs (claude/ruby/etc.) instead of the dpcode UI
// when the system runs out of memory. Linux inherits this to forked children,
// so setting it once on the shell covers everything spawned inside the terminal.
const PTY_OOM_SCORE_ADJ = 700;

function raisePtyOomScoreAdj(pid: number | undefined): void {
  if (process.platform !== "linux" || !pid) {
    return;
  }
  try {
    fs.writeFileSync(`/proc/${pid}/oom_score_adj`, String(PTY_OOM_SCORE_ADJ));
  } catch {
    // Best-effort: /proc may be unavailable, pid may have already exited,
    // or kernel may reject the write. Not worth surfacing.
  }
}

// Persisted tracker of live PTY shell pids. Lets us kill orphans on next
// startup if the server died abnormally (SIGKILL, OOM, crash) and Effect
// finalizers never ran. Without this, zsh shells reparent to systemd and
// keep their CLI children (claude, ruby, ...) alive indefinitely, holding
// hundreds of MB each.
const PTY_PID_TRACKER_FILENAME = ".pty-pids";

function readTrackedPtyPids(trackerPath: string): number[] {
  try {
    const raw = fs.readFileSync(trackerPath, "utf8");
    const pids: number[] = [];
    for (const line of raw.split("\n")) {
      const n = Number.parseInt(line.trim(), 10);
      if (Number.isInteger(n) && n > 0) {
        pids.push(n);
      }
    }
    return pids;
  } catch {
    return [];
  }
}

function writeTrackedPtyPids(trackerPath: string, pids: ReadonlySet<number>): void {
  try {
    fs.writeFileSync(trackerPath, [...pids].join("\n") + (pids.size > 0 ? "\n" : ""));
  } catch {
    // Best-effort: tracker is a recovery aid, not load-bearing.
  }
}

function readProcPpid(pid: number): number | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // /proc/<pid>/stat fields are space-separated, but field 2 (comm) is
    // wrapped in parens and may contain spaces. Split on the trailing ')'.
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) {
      return null;
    }
    const fields = stat
      .slice(closeParen + 1)
      .trim()
      .split(/\s+/);
    // After comm: state(0), ppid(1), pgrp(2), ...
    const ppid = Number.parseInt(fields[1] ?? "", 10);
    return Number.isInteger(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

function killTreeSync(rootPid: number): void {
  // Walk descendants via /proc and SIGKILL bottom-up. We can't use treeKill
  // here because cleanup runs synchronously at startup before the runtime
  // is fully constructed.
  if (process.platform !== "linux") {
    return;
  }
  const children = new Map<number, number[]>();
  try {
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const ppid = readProcPpid(Number.parseInt(entry, 10));
      if (ppid === null) continue;
      const list = children.get(ppid);
      if (list) list.push(Number.parseInt(entry, 10));
      else children.set(ppid, [Number.parseInt(entry, 10)]);
    }
  } catch {
    return;
  }
  const all: number[] = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const p = queue.shift();
    if (p === undefined) break;
    all.push(p);
    const kids = children.get(p);
    if (kids) queue.push(...kids);
  }
  // Kill children before the parent so reparenting doesn't reseat them under init.
  for (let i = all.length - 1; i >= 0; i--) {
    const pid = all[i];
    if (pid === undefined) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone, no permission, etc.
    }
  }
}

function cleanupOrphanPtyPids(trackerPath: string): { killed: number; checked: number } {
  if (process.platform !== "linux") {
    writeTrackedPtyPids(trackerPath, new Set());
    return { killed: 0, checked: 0 };
  }
  const pids = readTrackedPtyPids(trackerPath);
  let killed = 0;
  for (const pid of pids) {
    const ppid = readProcPpid(pid);
    // Orphan = process still alive AND reparented to init (ppid=1).
    if (ppid === 1) {
      killTreeSync(pid);
      killed++;
    }
  }
  // Reset tracker — anything still alive will be re-recorded as new sessions
  // open, and anything orphaned has now been killed.
  writeTrackedPtyPids(trackerPath, new Set());
  return { killed, checked: pids.length };
}

const decodeTerminalOpenInput = Schema.decodeUnknownSync(TerminalOpenInput);
const decodeTerminalRestartInput = Schema.decodeUnknownSync(TerminalRestartInput);
const decodeTerminalWriteInput = Schema.decodeUnknownSync(TerminalWriteInput);
const decodeTerminalResizeInput = Schema.decodeUnknownSync(TerminalResizeInput);
const decodeTerminalClearInput = Schema.decodeUnknownSync(TerminalClearInput);
const decodeTerminalCloseInput = Schema.decodeUnknownSync(TerminalCloseInput);

interface TerminalSubprocessActivity {
  cliKind: TerminalCliKind | null;
  hasRunningSubprocess: boolean;
  hasProviderDescendant: boolean;
  hasNonProviderSubprocess: boolean;
}

type TerminalSubprocessChecker = (
  terminalPid: number,
) => Promise<boolean | TerminalSubprocessActivity>;

function normalizeSubprocessActivity(
  result: boolean | TerminalSubprocessActivity,
): TerminalSubprocessActivity {
  return typeof result === "boolean"
    ? {
        cliKind: null,
        hasNonProviderSubprocess: result,
        hasProviderDescendant: false,
        hasRunningSubprocess: result,
      }
    : result;
}

function isProviderSessionBusy(session: TerminalSessionState, now: number): boolean {
  const lastInputAt = session.lastInputAt ?? 0;
  const lastOutputAt = session.lastOutputAt ?? 0;
  const latestSignalAt = Math.max(lastInputAt, lastOutputAt);
  if (latestSignalAt <= 0) {
    return false;
  }
  if (lastOutputAt >= lastInputAt) {
    return now - lastOutputAt <= PROVIDER_OUTPUT_ACTIVITY_GRACE_MS;
  }
  return now - lastInputAt <= PROVIDER_INPUT_ACTIVITY_GRACE_MS;
}

function normalizeProviderOutputSignature(visibleText: string): string {
  return visibleText
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b[P^_].*?(?:\u001b\\|\u0007|\u009c)/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-256);
}

function defaultShellResolver(): string {
  if (process.platform === "win32") {
    return process.env.ComSpec ?? "cmd.exe";
  }
  return process.env.SHELL ?? "bash";
}

function normalizeShellCommand(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  if (process.platform === "win32") {
    return trimmed;
  }

  const firstToken = trimmed.split(/\s+/g)[0]?.trim();
  if (!firstToken) return null;
  return firstToken.replace(/^['"]|['"]$/g, "");
}

function shellCandidateFromCommand(command: string | null): ShellCandidate | null {
  if (!command || command.length === 0) return null;
  const shellName = path.basename(command).toLowerCase();
  if (process.platform !== "win32" && shellName === "zsh") {
    return { shell: command, args: ["-o", "nopromptsp"] };
  }
  return { shell: command };
}

function formatShellCandidate(candidate: ShellCandidate): string {
  if (!candidate.args || candidate.args.length === 0) return candidate.shell;
  return `${candidate.shell} ${candidate.args.join(" ")}`;
}

function uniqueShellCandidates(candidates: Array<ShellCandidate | null>): ShellCandidate[] {
  const seen = new Set<string>();
  const ordered: ShellCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const key = formatShellCandidate(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(candidate);
  }
  return ordered;
}

function resolveShellCandidates(shellResolver: () => string): ShellCandidate[] {
  const requested = shellCandidateFromCommand(normalizeShellCommand(shellResolver()));

  if (process.platform === "win32") {
    return uniqueShellCandidates([
      requested,
      shellCandidateFromCommand(process.env.ComSpec ?? null),
      shellCandidateFromCommand("powershell.exe"),
      shellCandidateFromCommand("cmd.exe"),
    ]);
  }

  return uniqueShellCandidates([
    requested,
    shellCandidateFromCommand(normalizeShellCommand(process.env.SHELL)),
    shellCandidateFromCommand("/bin/zsh"),
    shellCandidateFromCommand("/bin/bash"),
    shellCandidateFromCommand("/bin/sh"),
    shellCandidateFromCommand("zsh"),
    shellCandidateFromCommand("bash"),
    shellCandidateFromCommand("sh"),
  ]);
}

function isRetryableShellSpawnError(error: unknown): boolean {
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  const messages: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (typeof current === "string") {
      messages.push(current);
      continue;
    }

    if (current instanceof Error) {
      messages.push(current.message);
      const cause = (current as { cause?: unknown }).cause;
      if (cause) {
        queue.push(cause);
      }
      continue;
    }

    if (typeof current === "object") {
      const value = current as { message?: unknown; cause?: unknown };
      if (typeof value.message === "string") {
        messages.push(value.message);
      }
      if (value.cause) {
        queue.push(value.cause);
      }
    }
  }

  const message = messages.join(" ").toLowerCase();
  return (
    message.includes("posix_spawnp failed") ||
    message.includes("enoent") ||
    message.includes("not found") ||
    message.includes("file not found") ||
    message.includes("no such file")
  );
}

async function checkWindowsSubprocessActivity(
  terminalPid: number,
): Promise<TerminalSubprocessActivity> {
  const command = [
    `$children = Get-CimInstance Win32_Process -Filter "ParentProcessId = ${terminalPid}" -ErrorAction SilentlyContinue`,
    "if ($children) { exit 0 }",
    "exit 1",
  ].join("; ");
  try {
    const result = await runProcess(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      {
        timeoutMs: 1_500,
        allowNonZeroExit: true,
        maxBufferBytes: 32_768,
        outputMode: "truncate",
      },
    );
    return {
      cliKind: null,
      hasNonProviderSubprocess: false,
      hasProviderDescendant: false,
      hasRunningSubprocess: result.code === 0,
    };
  } catch {
    return {
      cliKind: null,
      hasNonProviderSubprocess: false,
      hasProviderDescendant: false,
      hasRunningSubprocess: false,
    };
  }
}

const shellLikeProcessNames = new Set([
  "bash",
  "dash",
  "fish",
  "ksh",
  "login",
  "nu",
  "screen",
  "sh",
  "tcsh",
  "tmux",
  "zellij",
  "zsh",
]);

function isShellLikeProcessName(command: string): boolean {
  const normalized = path.basename(command.trim().split(/\s+/g)[0] ?? "").toLowerCase();
  return shellLikeProcessNames.has(normalized);
}

/**
 * Classify the process tree under a terminal shell. Exported for tests.
 *
 * A provider CLI (claude/codex) owns its entire subtree: the MCP servers,
 * language servers, and helper processes it spawns are part of the provider,
 * not work the user started in the shell — so recursion stops at the provider
 * boundary. Recursing into it would flag every agent session as running a
 * non-provider subprocess forever (each claude child-spawns its configured
 * MCP servers), which permanently blocked idle sleep.
 */
export function classifyTerminalSubprocessTree(
  parentPid: number,
  childrenByParentPid: Map<number, Array<{ pid: number; command: string }>>,
): TerminalSubprocessActivity {
  const children = childrenByParentPid.get(parentPid) ?? [];
  let cliKind: TerminalCliKind | null = null;
  let hasNonProviderSubprocess = false;
  let hasProviderDescendant = false;
  let hasRunningSubprocess = false;
  for (const child of children) {
    const childCliKind = deriveTerminalProcessIdentity(child.command)?.cliKind ?? null;
    if (childCliKind) {
      hasProviderDescendant = true;
      hasRunningSubprocess = true;
      cliKind = cliKind ?? childCliKind;
      continue;
    }
    const nestedActivity = classifyTerminalSubprocessTree(child.pid, childrenByParentPid);
    if (nestedActivity.hasProviderDescendant) {
      hasProviderDescendant = true;
    }
    if (!isShellLikeProcessName(child.command) || nestedActivity.hasNonProviderSubprocess) {
      hasNonProviderSubprocess = true;
    }
    cliKind = cliKind ?? nestedActivity.cliKind;
    if (!isShellLikeProcessName(child.command) || nestedActivity.hasRunningSubprocess) {
      hasRunningSubprocess = true;
    }
  }
  return { cliKind, hasNonProviderSubprocess, hasProviderDescendant, hasRunningSubprocess };
}

async function checkPosixSubprocessActivity(
  terminalPid: number,
): Promise<TerminalSubprocessActivity> {
  try {
    const pgrepResult = await runProcess("pgrep", ["-P", String(terminalPid)], {
      timeoutMs: 1_000,
      allowNonZeroExit: true,
      maxBufferBytes: 32_768,
      outputMode: "truncate",
    });
    if (pgrepResult.code === 0) {
      if (pgrepResult.stdout.trim().length === 0) {
        return {
          cliKind: null,
          hasNonProviderSubprocess: false,
          hasProviderDescendant: false,
          hasRunningSubprocess: false,
        };
      }
    }
    if (pgrepResult.code === 1) {
      return {
        cliKind: null,
        hasNonProviderSubprocess: false,
        hasProviderDescendant: false,
        hasRunningSubprocess: false,
      };
    }
  } catch {
    // Fall back to ps when pgrep is unavailable.
  }

  try {
    const psResult = await runProcess("ps", ["-eo", "pid=,ppid=,command="], {
      timeoutMs: 1_000,
      allowNonZeroExit: true,
      maxBufferBytes: 262_144,
      outputMode: "truncate",
    });
    if (psResult.code !== 0) {
      return {
        cliKind: null,
        hasNonProviderSubprocess: false,
        hasProviderDescendant: false,
        hasRunningSubprocess: false,
      };
    }

    const childrenByParentPid = new Map<number, Array<{ pid: number; command: string }>>();
    for (const line of psResult.stdout.split(/\r?\n/g)) {
      const [pidRaw, ppidRaw, ...commandParts] = line.trim().split(/\s+/g);
      const pid = Number(pidRaw);
      const ppid = Number(ppidRaw);
      const command = commandParts.join(" ").trim();
      if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
      if (command.length === 0) continue;
      const siblings = childrenByParentPid.get(ppid) ?? [];
      siblings.push({ pid, command });
      childrenByParentPid.set(ppid, siblings);
    }

    return classifyTerminalSubprocessTree(terminalPid, childrenByParentPid);
  } catch {
    return {
      cliKind: null,
      hasNonProviderSubprocess: false,
      hasProviderDescendant: false,
      hasRunningSubprocess: false,
    };
  }
}

async function defaultSubprocessChecker(terminalPid: number): Promise<TerminalSubprocessActivity> {
  if (!Number.isInteger(terminalPid) || terminalPid <= 0) {
    return {
      cliKind: null,
      hasNonProviderSubprocess: false,
      hasProviderDescendant: false,
      hasRunningSubprocess: false,
    };
  }
  if (process.platform === "win32") {
    return checkWindowsSubprocessActivity(terminalPid);
  }
  return checkPosixSubprocessActivity(terminalPid);
}

function capHistory(history: string, maxLines: number): string {
  if (history.length === 0) return history;
  const hasTrailingNewline = history.endsWith("\n");
  const lines = history.split("\n");
  if (hasTrailingNewline) {
    lines.pop();
  }
  if (lines.length <= maxLines) return history;
  const capped = lines.slice(lines.length - maxLines).join("\n");
  return hasTrailingNewline ? `${capped}\n` : capped;
}

function capHistoryBytes(history: string, maxBytes: number): string {
  if (history.length <= maxBytes) return history;
  // Trim to half the budget so steady-state appends don't re-trim on every
  // ~60fps chunk once the ceiling is reached.
  const target = Math.max(1, Math.floor(maxBytes / 2));
  const sliced = history.slice(history.length - target);
  // Prefer resuming on a line boundary so re-attached clients don't replay a
  // truncated escape sequence — but only when the boundary doesn't cost more
  // than half the retained tail (newline-free TUI output may have none).
  const newlineIndex = sliced.indexOf("\n");
  if (newlineIndex !== -1 && newlineIndex + 1 < sliced.length && newlineIndex <= target / 2) {
    return sliced.slice(newlineIndex + 1);
  }
  return sliced;
}

function countCharacter(value: string, target: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === target) {
      count += 1;
    }
  }
  return count;
}

function measureHistory(history: string): {
  historyLineBreakCount: number;
  historyEndsWithNewline: boolean;
} {
  return {
    historyLineBreakCount: countCharacter(history, "\n"),
    historyEndsWithNewline: history.endsWith("\n"),
  };
}

function historyLineCount(
  history: string,
  lineBreakCount: number,
  endsWithNewline: boolean,
): number {
  if (history.length === 0) return 0;
  return lineBreakCount + (endsWithNewline ? 0 : 1);
}

function isCsiFinalByte(codePoint: number): boolean {
  return codePoint >= 0x40 && codePoint <= 0x7e;
}

function shouldStripCsiSequence(body: string, finalByte: string): boolean {
  if (finalByte === "n") {
    return true;
  }
  // Mouse/focus reporting belongs to the live process, not to the scrollback.
  // Keeping these in history makes a re-attached client report pointer moves
  // to whatever runs next — usually a shell, which echoes them as garbage.
  if (isTerminalInputReportingModeSequence(body, finalByte)) {
    return true;
  }
  if (finalByte === "R" && /^[0-9;?]*$/.test(body)) {
    return true;
  }
  if (finalByte === "c" && /^[>0-9;?]*$/.test(body)) {
    return true;
  }
  // DECRQM queries (`CSI ? 2026 $ p`) and DECRPM reports (`CSI ? 2026 ; 2 $ y`)
  // belong to live capability negotiation, not persisted history.
  if ((finalByte === "p" || finalByte === "y") && /^\??[0-9;]*\$$/.test(body)) {
    return true;
  }
  // Kitty keyboard protocol query (`CSI ? u`) and response (`CSI ? 0 u`).
  if (finalByte === "u" && /^\?[0-9]*$/.test(body)) {
    return true;
  }
  return false;
}

function shouldStripOscSequence(content: string): boolean {
  return (
    /^(10|11|12);(?:\?|rgb:)/.test(content) ||
    /^[0-9]+;\?$/.test(content) ||
    content.startsWith(T3CODE_TERMINAL_HOOK_OSC_PREFIX) ||
    content.startsWith(T3CODE_TERMINAL_CLI_META_OSC_PREFIX)
  );
}

interface CliSessionMetaSignal {
  cliKind: TerminalCliKind;
  sessionId: string | null;
  summary: string | null;
  cwd: string | null;
}

function extractCliSessionMetaSignal(content: string): CliSessionMetaSignal | null {
  if (!content.startsWith(T3CODE_TERMINAL_CLI_META_OSC_PREFIX)) {
    return null;
  }
  const encoded = content.slice(T3CODE_TERMINAL_CLI_META_OSC_PREFIX.length).trim();
  if (encoded.length === 0) {
    return null;
  }
  let json: string;
  try {
    json = Buffer.from(encoded, "base64").toString("utf-8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const record = parsed as {
    cliKind?: unknown;
    sessionId?: unknown;
    summary?: unknown;
    cwd?: unknown;
  };
  const cliKind = terminalCliKindFromValue(
    typeof record.cliKind === "string" ? record.cliKind : null,
  );
  if (!cliKind) {
    return null;
  }
  const sessionIdRaw = typeof record.sessionId === "string" ? record.sessionId.trim() : "";
  const summaryRaw = typeof record.summary === "string" ? record.summary.trim() : "";
  const cwdRaw = typeof record.cwd === "string" ? record.cwd.trim() : "";
  // Nothing actionable without at least a session id or a cwd to follow.
  if (sessionIdRaw.length === 0 && cwdRaw.length === 0) {
    return null;
  }
  return {
    cliKind,
    sessionId: sessionIdRaw.length > 0 ? sessionIdRaw : null,
    summary: summaryRaw.length > 0 ? summaryRaw : null,
    cwd: cwdRaw.length > 0 ? cwdRaw : null,
  };
}

function extractOscTitle(content: string): string | null {
  const match = content.match(/^(?:0|2);([\s\S]+)$/);
  return match?.[1]?.trim() || null;
}

function extractOscHookEvent(content: string): TerminalAgentHookEventType | null {
  if (!content.startsWith(T3CODE_TERMINAL_HOOK_OSC_PREFIX)) {
    return null;
  }
  const eventType = content.slice(T3CODE_TERMINAL_HOOK_OSC_PREFIX.length).trim();
  return eventType === "Start" || eventType === "Stop" || eventType === "PermissionRequest"
    ? eventType
    : null;
}

function stripStringTerminator(value: string): string {
  if (value.endsWith("\u001b\\")) {
    return value.slice(0, -2);
  }
  const lastCharacter = value.at(-1);
  if (lastCharacter === "\u0007" || lastCharacter === "\u009c") {
    return value.slice(0, -1);
  }
  return value;
}

function findStringTerminatorIndex(input: string, start: number): number | null {
  for (let index = start; index < input.length; index += 1) {
    const codePoint = input.charCodeAt(index);
    if (codePoint === 0x07 || codePoint === 0x9c) {
      return index + 1;
    }
    if (codePoint === 0x1b && input.charCodeAt(index + 1) === 0x5c) {
      return index + 2;
    }
  }
  return null;
}

function isEscapeIntermediateByte(codePoint: number): boolean {
  return codePoint >= 0x20 && codePoint <= 0x2f;
}

function isEscapeFinalByte(codePoint: number): boolean {
  return codePoint >= 0x30 && codePoint <= 0x7e;
}

function findEscapeSequenceEndIndex(input: string, start: number): number | null {
  let cursor = start;
  while (cursor < input.length && isEscapeIntermediateByte(input.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor >= input.length) {
    return null;
  }
  return isEscapeFinalByte(input.charCodeAt(cursor)) ? cursor + 1 : start + 1;
}

function sanitizeTerminalHistoryChunk(
  pendingControlSequence: string,
  data: string,
): {
  visibleText: string;
  pendingControlSequence: string;
  titleSignals: string[];
  hookEvents: TerminalAgentHookEventType[];
  cliMetaSignals: CliSessionMetaSignal[];
} {
  const input = pendingControlSequence.length > 0 ? `${pendingControlSequence}${data}` : data;
  const visibleParts: string[] = [];
  let index = 0;
  let plainRunStart = 0;
  const titleSignals: string[] = [];
  const hookEvents: TerminalAgentHookEventType[] = [];
  const cliMetaSignals: CliSessionMetaSignal[] = [];

  const flushPlainRun = (end: number) => {
    if (end > plainRunStart) {
      visibleParts.push(input.slice(plainRunStart, end));
    }
  };
  const append = (value: string) => {
    visibleParts.push(value);
  };

  while (index < input.length) {
    const codePoint = input.charCodeAt(index);

    if (codePoint === 0x1b) {
      flushPlainRun(index);
      const nextCodePoint = input.charCodeAt(index + 1);
      if (Number.isNaN(nextCodePoint)) {
        return {
          visibleText: visibleParts.join(""),
          pendingControlSequence: input.slice(index),
          titleSignals,
          hookEvents,
          cliMetaSignals,
        };
      }

      if (nextCodePoint === 0x5b) {
        let cursor = index + 2;
        while (cursor < input.length) {
          if (isCsiFinalByte(input.charCodeAt(cursor))) {
            const sequence = input.slice(index, cursor + 1);
            const body = input.slice(index + 2, cursor);
            if (!shouldStripCsiSequence(body, input[cursor] ?? "")) {
              append(sequence);
            }
            index = cursor + 1;
            plainRunStart = index;
            break;
          }
          cursor += 1;
        }
        if (cursor >= input.length) {
          return {
            visibleText: visibleParts.join(""),
            pendingControlSequence: input.slice(index),
            titleSignals,
            hookEvents,
            cliMetaSignals,
          };
        }
        continue;
      }

      if (
        nextCodePoint === 0x5d ||
        nextCodePoint === 0x50 ||
        nextCodePoint === 0x5e ||
        nextCodePoint === 0x5f
      ) {
        const terminatorIndex = findStringTerminatorIndex(input, index + 2);
        if (terminatorIndex === null) {
          return {
            visibleText: visibleParts.join(""),
            pendingControlSequence: input.slice(index),
            titleSignals,
            hookEvents,
            cliMetaSignals,
          };
        }
        const sequence = input.slice(index, terminatorIndex);
        const content = stripStringTerminator(input.slice(index + 2, terminatorIndex));
        const hookEvent = extractOscHookEvent(content);
        if (hookEvent) {
          hookEvents.push(hookEvent);
        }
        if (nextCodePoint === 0x5d) {
          const titleSignal = extractOscTitle(content);
          if (titleSignal) {
            titleSignals.push(titleSignal);
          }
          const cliMeta = extractCliSessionMetaSignal(content);
          if (cliMeta) {
            cliMetaSignals.push(cliMeta);
          }
        }
        if (nextCodePoint !== 0x5d || !shouldStripOscSequence(content)) {
          append(sequence);
        }
        index = terminatorIndex;
        plainRunStart = index;
        continue;
      }

      const escapeSequenceEndIndex = findEscapeSequenceEndIndex(input, index + 1);
      if (escapeSequenceEndIndex === null) {
        return {
          visibleText: visibleParts.join(""),
          pendingControlSequence: input.slice(index),
          titleSignals,
          hookEvents,
          cliMetaSignals,
        };
      }
      append(input.slice(index, escapeSequenceEndIndex));
      index = escapeSequenceEndIndex;
      plainRunStart = index;
      continue;
    }

    if (codePoint === 0x9b) {
      flushPlainRun(index);
      let cursor = index + 1;
      while (cursor < input.length) {
        if (isCsiFinalByte(input.charCodeAt(cursor))) {
          const sequence = input.slice(index, cursor + 1);
          const body = input.slice(index + 1, cursor);
          if (!shouldStripCsiSequence(body, input[cursor] ?? "")) {
            append(sequence);
          }
          index = cursor + 1;
          plainRunStart = index;
          break;
        }
        cursor += 1;
      }
      if (cursor >= input.length) {
        return {
          visibleText: visibleParts.join(""),
          pendingControlSequence: input.slice(index),
          titleSignals,
          hookEvents,
          cliMetaSignals,
        };
      }
      continue;
    }

    if (codePoint === 0x9d || codePoint === 0x90 || codePoint === 0x9e || codePoint === 0x9f) {
      flushPlainRun(index);
      const terminatorIndex = findStringTerminatorIndex(input, index + 1);
      if (terminatorIndex === null) {
        return {
          visibleText: visibleParts.join(""),
          pendingControlSequence: input.slice(index),
          titleSignals,
          hookEvents,
          cliMetaSignals,
        };
      }
      const sequence = input.slice(index, terminatorIndex);
      const content = stripStringTerminator(input.slice(index + 1, terminatorIndex));
      const hookEvent = extractOscHookEvent(content);
      if (hookEvent) {
        hookEvents.push(hookEvent);
      }
      const cliMeta = codePoint === 0x9d ? extractCliSessionMetaSignal(content) : null;
      if (cliMeta) {
        cliMetaSignals.push(cliMeta);
      }
      if (codePoint === 0x9d) {
        const titleSignal = extractOscTitle(content);
        if (titleSignal) {
          titleSignals.push(titleSignal);
        }
      }
      if (codePoint !== 0x9d || !shouldStripOscSequence(content)) {
        append(sequence);
      }
      index = terminatorIndex;
      plainRunStart = index;
      continue;
    }

    index += 1;
  }

  flushPlainRun(input.length);
  return {
    visibleText: visibleParts.join(""),
    pendingControlSequence: "",
    titleSignals,
    hookEvents,
    cliMetaSignals,
  };
}

function legacySafeThreadId(threadId: string): string {
  return threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function toSafeThreadId(threadId: string): string {
  return `terminal_${Encoding.encodeBase64Url(threadId)}`;
}

function toSafeTerminalId(terminalId: string): string {
  return Encoding.encodeBase64Url(terminalId);
}

function toSessionKey(threadId: string, terminalId: string): string {
  return `${threadId}\u0000${terminalId}`;
}

function shouldExcludeTerminalEnvKey(key: string): boolean {
  const normalizedKey = key.toUpperCase();
  if (normalizedKey.startsWith("T3CODE_")) {
    return true;
  }
  if (normalizedKey.startsWith("VITE_")) {
    return true;
  }
  return TERMINAL_ENV_BLOCKLIST.has(normalizedKey);
}

function createTerminalSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeEnv?: Record<string, string> | null,
  managedWrapperOptions?: {
    binDir: string | null;
    zshDir: string | null;
  },
): NodeJS.ProcessEnv {
  const spawnEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (shouldExcludeTerminalEnvKey(key)) continue;
    spawnEnv[key] = value;
  }
  if (runtimeEnv) {
    for (const [key, value] of Object.entries(runtimeEnv)) {
      spawnEnv[key] = value;
    }
  }
  return managedWrapperOptions
    ? applyManagedTerminalAgentWrapperEnv(spawnEnv, managedWrapperOptions)
    : spawnEnv;
}

function normalizedRuntimeEnv(
  env: Record<string, string> | undefined,
): Record<string, string> | null {
  if (!env) return null;
  const entries = Object.entries(env);
  if (entries.length === 0) return null;
  return Object.fromEntries(entries.toSorted(([left], [right]) => left.localeCompare(right)));
}

function cliKindFromRuntimeEnv(
  runtimeEnv: Record<string, string> | null | undefined,
): TerminalCliKind | null {
  return terminalCliKindFromValue(runtimeEnv?.[T3CODE_TERMINAL_CLI_KIND_ENV_KEY]);
}

function resetSessionHistory(session: TerminalSessionState): void {
  session.history = "";
  session.historyLineBreakCount = 0;
  session.historyEndsWithNewline = false;
  session.pendingHistoryControlSequence = "";
  session.pendingInputBuffer = "";
  session.managedAgentRunning = false;
  session.managedAgentState = null;
  session.managedAgentObserved = false;
  // turnCompletionCount is intentionally NOT reset: it is monotonic for the
  // lifetime of the session object (clearing scrollback must not make an old
  // completion count look fresh again downstream).
}

function deriveActivityAgentState(session: TerminalSessionState): TerminalActivityState | null {
  if (session.managedAgentState !== null) {
    return session.managedAgentState;
  }
  if (session.hasRunningSubprocess && session.detectedCliKind !== null) {
    return "running";
  }
  return null;
}

function agentStateFromHookEvent(eventType: TerminalAgentHookEventType): TerminalActivityState {
  switch (eventType) {
    case "PermissionRequest":
      return "attention";
    case "Stop":
      return "review";
    case "Start":
      return "running";
  }
}

function appendSessionHistory(
  session: TerminalSessionState,
  chunk: string,
  historyLineLimit: number,
  historyByteLimit: number,
): void {
  if (chunk.length === 0) return;

  const nextHistory = `${session.history}${chunk}`;
  const nextLineBreakCount = session.historyLineBreakCount + countCharacter(chunk, "\n");
  const nextEndsWithNewline = chunk.endsWith("\n");
  const nextLineCount = historyLineCount(nextHistory, nextLineBreakCount, nextEndsWithNewline);

  if (nextLineCount <= historyLineLimit && nextHistory.length <= historyByteLimit) {
    session.history = nextHistory;
    session.historyLineBreakCount = nextLineBreakCount;
    session.historyEndsWithNewline = nextEndsWithNewline;
    return;
  }

  const lineCapped =
    nextLineCount > historyLineLimit ? capHistory(nextHistory, historyLineLimit) : nextHistory;
  session.history = capHistoryBytes(lineCapped, historyByteLimit);
  const cappedMetrics = measureHistory(session.history);
  session.historyLineBreakCount = cappedMetrics.historyLineBreakCount;
  session.historyEndsWithNewline = cappedMetrics.historyEndsWithNewline;
}

interface TerminalManagerEvents {
  event: [event: TerminalEvent];
}

interface TerminalManagerOptions {
  logsDir?: string;
  historyLineLimit?: number;
  historyByteLimit?: number;
  ptyAdapter: PtyAdapterShape;
  shellResolver?: () => string;
  subprocessChecker?: TerminalSubprocessChecker;
  subprocessPollIntervalMs?: number;
  processKillGraceMs?: number;
  maxRetainedInactiveSessions?: number;
  /** Idle time before a managed CLI session's PTY is slept. 0 disables. */
  idleSleepMs?: number;
  /** Cadence of the idle-sleep eligibility check. */
  idleSleepCheckIntervalMs?: number;
}

interface KillEscalationHandle {
  timer: ReturnType<typeof setTimeout>;
  unsubscribeExit: (() => void) | null;
}

export class TerminalManagerRuntime extends EventEmitter<TerminalManagerEvents> {
  private readonly sessions = new Map<string, TerminalSessionState>();
  // One-shot flag set when `open()` actually spawned a new PTY (vs attaching
  // to an existing one). Consumed exactly once via consumeWasNewlySpawned().
  // Lets callers (wsServer) gate auto-launch logic to first-spawn only —
  // without this, every attach-to-existing call risks typing a resume command
  // into a live TUI between turns.
  private readonly newlySpawnedFlags = new Set<string>();
  private readonly logsDir: string;
  private managedWrapperBinDir: string | null;
  private managedWrapperZshDir: string | null;
  private readonly historyLineLimit: number;
  private readonly historyByteLimit: number;
  private readonly ptyAdapter: PtyAdapterShape;
  private readonly shellResolver: () => string;
  private readonly persistQueues = new Map<string, Promise<void>>();
  private readonly persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingPersistHistory = new Map<string, string>();
  private readonly threadLocks = new Map<string, Promise<void>>();
  private readonly persistDebounceMs: number;
  private readonly subprocessChecker: TerminalSubprocessChecker;
  private readonly subprocessPollIntervalMs: number;
  private readonly processKillGraceMs: number;
  private readonly maxRetainedInactiveSessions: number;
  private subprocessPollTimer: ReturnType<typeof setInterval> | null = null;
  private subprocessPollInFlight = false;
  private readonly idleSleepMs: number;
  private idleSleepTimer: ReturnType<typeof setInterval> | null = null;
  private idleSleepCheckInFlight = false;
  private readonly killEscalationTimers = new Map<PtyProcess, KillEscalationHandle>();
  private readonly logger = createLogger("terminal");
  private readonly ptyPidTrackerPath: string;
  private readonly trackedPtyPids = new Set<number>();

  constructor(options: TerminalManagerOptions) {
    super();
    this.logsDir = options.logsDir ?? path.resolve(process.cwd(), ".logs", "terminals");
    this.managedWrapperBinDir =
      process.platform === "win32"
        ? null
        : path.join(this.logsDir, MANAGED_TERMINAL_WRAPPER_DIRNAME);
    this.managedWrapperZshDir =
      process.platform === "win32" ? null : path.join(this.logsDir, MANAGED_TERMINAL_ZSH_DIRNAME);
    this.historyLineLimit = options.historyLineLimit ?? DEFAULT_HISTORY_LINE_LIMIT;
    this.historyByteLimit = options.historyByteLimit ?? DEFAULT_HISTORY_BYTE_LIMIT;
    this.ptyAdapter = options.ptyAdapter;
    this.shellResolver = options.shellResolver ?? defaultShellResolver;
    this.persistDebounceMs = DEFAULT_PERSIST_DEBOUNCE_MS;
    this.subprocessChecker = options.subprocessChecker ?? defaultSubprocessChecker;
    this.subprocessPollIntervalMs =
      options.subprocessPollIntervalMs ?? DEFAULT_SUBPROCESS_POLL_INTERVAL_MS;
    this.processKillGraceMs = options.processKillGraceMs ?? DEFAULT_PROCESS_KILL_GRACE_MS;
    this.maxRetainedInactiveSessions =
      options.maxRetainedInactiveSessions ?? DEFAULT_MAX_RETAINED_INACTIVE_SESSIONS;
    this.idleSleepMs = options.idleSleepMs ?? idleSleepMsFromEnv();
    if (this.idleSleepMs > 0) {
      this.idleSleepTimer = setInterval(() => {
        void this.sleepIdleSessionsIfNeeded();
      }, options.idleSleepCheckIntervalMs ?? DEFAULT_TERMINAL_IDLE_SLEEP_CHECK_INTERVAL_MS);
      this.idleSleepTimer.unref?.();
    }
    fs.mkdirSync(this.logsDir, { recursive: true });
    this.ptyPidTrackerPath = path.join(this.logsDir, PTY_PID_TRACKER_FILENAME);
    const orphanReport = cleanupOrphanPtyPids(this.ptyPidTrackerPath);
    if (orphanReport.killed > 0) {
      this.logger.warn("killed orphan PTY shells from previous server run", orphanReport);
    }
    if (this.managedWrapperBinDir) {
      try {
        const preparedWrappers = prepareManagedTerminalAgentWrappers({
          baseEnv: process.env,
          targetDir: this.managedWrapperBinDir,
          zshDir:
            this.managedWrapperZshDir ?? path.join(this.logsDir, MANAGED_TERMINAL_ZSH_DIRNAME),
        });
        this.managedWrapperBinDir = preparedWrappers.binDir;
        this.managedWrapperZshDir = preparedWrappers.zshDir;
      } catch (error) {
        this.logger.warn("failed to prepare managed terminal wrappers", {
          binDir: this.managedWrapperBinDir,
          zshDir: this.managedWrapperZshDir,
          error: error instanceof Error ? error.message : String(error),
        });
        this.managedWrapperBinDir = null;
        this.managedWrapperZshDir = null;
      }
    }
  }

  async open(raw: TerminalOpenInput): Promise<TerminalSessionSnapshot> {
    const input = decodeTerminalOpenInput(raw);
    return this.runWithThreadLock(input.threadId, async () => {
      await this.assertValidCwd(input.cwd);

      const sessionKey = toSessionKey(input.threadId, input.terminalId);
      const existing = this.sessions.get(sessionKey);

      // Peek mode: read-only consumers must never spawn or wake a PTY, or
      // every read_thread/screen render would undo the idle-sleep policy.
      if (input.wake === false) {
        return this.peekSnapshot(input, existing);
      }

      if (!existing) {
        await this.flushPersistQueue(input.threadId, input.terminalId);
        const history = await this.readHistory(input.threadId, input.terminalId);
        const persistedCwd = await this.readPersistedCwd(input.threadId, input.terminalId);
        const spawnCwd = persistedCwd ?? input.cwd;
        const cols = input.cols ?? DEFAULT_OPEN_COLS;
        const rows = input.rows ?? DEFAULT_OPEN_ROWS;
        const historyMetrics = measureHistory(history);
        const session: TerminalSessionState = {
          threadId: input.threadId,
          terminalId: input.terminalId,
          cwd: spawnCwd,
          requestedCwd: input.cwd,
          status: "starting",
          pid: null,
          history,
          historyLineBreakCount: historyMetrics.historyLineBreakCount,
          historyEndsWithNewline: historyMetrics.historyEndsWithNewline,
          pendingHistoryControlSequence: "",
          exitCode: null,
          exitSignal: null,
          updatedAt: new Date().toISOString(),
          cols,
          rows,
          process: null,
          unsubscribeData: null,
          unsubscribeExit: null,
          hasRunningSubprocess: false,
          detectedCliKind: cliKindFromRuntimeEnv(normalizedRuntimeEnv(input.env)),
          managedAgentRunning: false,
          managedAgentState: null,
          managedAgentObserved: false,
          turnCompletionCount: 0,
          runtimeEnv: normalizedRuntimeEnv(input.env),
          pendingInputBuffer: "",
          pendingOutputChunks: [],
          pendingOutputLength: 0,
          outputFlushTimer: null,
          outputHoldSettleMs: null,
          outputHoldStartupSettleMs: null,
          outputHoldWaitingForCliSession: false,
          outputHoldReady: false,
          outputHoldDeadline: null,
          outputHoldTimer: null,
          outputPaused: false,
          spawnedAt: null,
          lastInputAt: null,
          lastOutputAt: null,
          lastBusyTitleAt: null,
          lastOutputSignature: null,
          eventSinkPath: null,
          eventSinkWatcher: null,
          eventSinkOffset: 0,
          eventSinkBuffer: "",
        };
        this.sessions.set(sessionKey, session);
        this.newlySpawnedFlags.add(sessionKey);
        this.evictInactiveSessionsIfNeeded();
        await this.startSession(session, { ...input, cwd: spawnCwd, cols, rows }, "started");
        return this.snapshot(session);
      }

      const wasSlept = existing.status === "slept";
      const nextRuntimeEnv = normalizedRuntimeEnv(input.env);
      const currentRuntimeEnv = existing.runtimeEnv;
      const targetCols = input.cols ?? existing.cols;
      const targetRows = input.rows ?? existing.rows;
      const runtimeEnvChanged =
        JSON.stringify(currentRuntimeEnv) !== JSON.stringify(nextRuntimeEnv);

      if (existing.requestedCwd !== input.cwd || runtimeEnvChanged) {
        this.stopProcess(existing);
        existing.cwd = input.cwd;
        existing.requestedCwd = input.cwd;
        existing.runtimeEnv = nextRuntimeEnv;
        resetSessionHistory(existing);
        await this.persistHistory(existing.threadId, existing.terminalId, existing.history);
        await this.clearPersistedCwd(existing.threadId, existing.terminalId);
      } else if (existing.status === "exited" || existing.status === "error") {
        existing.runtimeEnv = nextRuntimeEnv;
        resetSessionHistory(existing);
        await this.persistHistory(existing.threadId, existing.terminalId, existing.history);
      } else if (currentRuntimeEnv !== nextRuntimeEnv) {
        existing.runtimeEnv = nextRuntimeEnv;
      }

      if (!existing.process) {
        await this.startSession(
          existing,
          { ...input, cols: targetCols, rows: targetRows },
          "started",
        );
        if (wasSlept) {
          // Waking from idle sleep behaves like a fresh spawn: the caller's
          // auto-launch logic must type the CLI resume command exactly as it
          // does after a server restart.
          this.newlySpawnedFlags.add(sessionKey);
          return { ...this.snapshot(existing), wokeFromSleep: true };
        }
        return this.snapshot(existing);
      }

      if (existing.cols !== targetCols || existing.rows !== targetRows) {
        existing.cols = targetCols;
        existing.rows = targetRows;
        existing.process.resize(targetCols, targetRows);
        existing.updatedAt = new Date().toISOString();
      }

      return this.snapshot(existing);
    });
  }

  async write(raw: TerminalWriteInput): Promise<void> {
    const input = decodeTerminalWriteInput(raw);
    const session = this.requireSession(input.threadId, input.terminalId);
    if (!session.process || session.status !== "running") {
      if (session.status === "exited" || session.status === "slept") {
        return;
      }
      throw new Error(
        `Terminal is not running for thread: ${input.threadId}, terminal: ${input.terminalId}`,
      );
    }
    // Automated terminal emulator replies (DECRPM, OSC 11 color reports, CPR,
    // DA, focus reports) are not user typing: forward them to the PTY so the
    // starting CLI gets its capability answers, without releasing an active
    // resume hold or refreshing idle-sleep input timestamps.
    if (isTerminalControlResponse(input.data)) {
      session.process.write(input.data);
      return;
    }
    const wasRunningSubprocess = session.hasRunningSubprocess;
    const nextIdentityState = consumeTerminalIdentityInput(session.pendingInputBuffer, input.data);
    session.pendingInputBuffer = nextIdentityState.buffer;
    if (nextIdentityState.identity?.cliKind && session.detectedCliKind === null) {
      session.detectedCliKind = nextIdentityState.identity.cliKind;
      this.emitActivityEvent(session);
    }
    const submittedPrompt = input.data.includes("\r") || input.data.includes("\n");
    if (submittedPrompt && session.detectedCliKind !== null && !session.hasRunningSubprocess) {
      session.hasRunningSubprocess = true;
      this.emitActivityEvent(session);
    }
    session.lastInputAt = Date.now();
    // The user is interacting: show whatever a resume repaint has queued up
    // before their keystroke echoes.
    if (session.outputHoldSettleMs !== null) {
      this.endOutputHold(session);
    }
    session.process.write(input.data);
    // If the user explicitly typed a non-picker CLI resume command at an idle
    // shell prompt (e.g. `agy --conversation <id>` or `agy -c`), hold its
    // transcript repaint just like an auto-resume wake.
    if (
      !wasRunningSubprocess &&
      !session.managedAgentRunning &&
      nextIdentityState.submittedCommand
    ) {
      const explicitResumeCliKind = deriveExplicitResumeCliKind(
        nextIdentityState.submittedCommand,
      );
      if (explicitResumeCliKind) {
        this.beginOutputHold(session, resumeHoldOptionsForCliKind(explicitResumeCliKind));
      }
    }
  }

  async resize(raw: TerminalResizeInput): Promise<void> {
    const input = decodeTerminalResizeInput(raw);
    const session = this.requireSession(input.threadId, input.terminalId);
    if (!session.process || session.status !== "running") {
      throw new Error(
        `Terminal is not running for thread: ${input.threadId}, terminal: ${input.terminalId}`,
      );
    }
    session.cols = input.cols;
    session.rows = input.rows;
    session.updatedAt = new Date().toISOString();
    session.process.resize(input.cols, input.rows);
  }

  async clear(raw: TerminalClearInput): Promise<void> {
    const input = decodeTerminalClearInput(raw);
    await this.runWithThreadLock(input.threadId, async () => {
      const session = this.requireSession(input.threadId, input.terminalId);
      resetSessionHistory(session);
      session.updatedAt = new Date().toISOString();
      await this.persistHistory(input.threadId, input.terminalId, session.history);
      this.emitEvent({
        type: "cleared",
        threadId: input.threadId,
        terminalId: input.terminalId,
        createdAt: new Date().toISOString(),
      });
    });
  }

  async restart(raw: TerminalRestartInput): Promise<TerminalSessionSnapshot> {
    const input = decodeTerminalRestartInput(raw);
    return this.runWithThreadLock(input.threadId, async () => {
      await this.assertValidCwd(input.cwd);

      const sessionKey = toSessionKey(input.threadId, input.terminalId);
      let session = this.sessions.get(sessionKey);
      if (!session) {
        const cols = input.cols ?? DEFAULT_OPEN_COLS;
        const rows = input.rows ?? DEFAULT_OPEN_ROWS;
        session = {
          threadId: input.threadId,
          terminalId: input.terminalId,
          cwd: input.cwd,
          requestedCwd: input.cwd,
          status: "starting",
          pid: null,
          history: "",
          historyLineBreakCount: 0,
          historyEndsWithNewline: false,
          pendingHistoryControlSequence: "",
          exitCode: null,
          exitSignal: null,
          updatedAt: new Date().toISOString(),
          cols,
          rows,
          process: null,
          unsubscribeData: null,
          unsubscribeExit: null,
          hasRunningSubprocess: false,
          detectedCliKind: cliKindFromRuntimeEnv(normalizedRuntimeEnv(input.env)),
          managedAgentRunning: false,
          managedAgentState: null,
          managedAgentObserved: false,
          turnCompletionCount: 0,
          runtimeEnv: normalizedRuntimeEnv(input.env),
          pendingInputBuffer: "",
          pendingOutputChunks: [],
          pendingOutputLength: 0,
          outputFlushTimer: null,
          outputHoldSettleMs: null,
          outputHoldStartupSettleMs: null,
          outputHoldWaitingForCliSession: false,
          outputHoldReady: false,
          outputHoldDeadline: null,
          outputHoldTimer: null,
          outputPaused: false,
          lastOutputSignature: null,
          spawnedAt: null,
          lastInputAt: null,
          lastOutputAt: null,
          lastBusyTitleAt: null,
          eventSinkPath: null,
          eventSinkWatcher: null,
          eventSinkOffset: 0,
          eventSinkBuffer: "",
        } satisfies TerminalSessionState;
        this.sessions.set(sessionKey, session);
        this.evictInactiveSessionsIfNeeded();
      } else {
        this.stopProcess(session);
        session.cwd = input.cwd;
        session.requestedCwd = input.cwd;
        session.runtimeEnv = normalizedRuntimeEnv(input.env);
      }
      await this.clearPersistedCwd(input.threadId, input.terminalId);

      if (!session) {
        throw new Error(
          `Terminal session was not initialized for thread: ${input.threadId}, terminal: ${input.terminalId}`,
        );
      }

      const cols = input.cols ?? session.cols;
      const rows = input.rows ?? session.rows;

      resetSessionHistory(session);
      await this.persistHistory(input.threadId, input.terminalId, session.history);
      await this.startSession(session, { ...input, cols, rows }, "restarted");
      return this.snapshot(session);
    });
  }

  // Returns true exactly once per fresh spawn — call right after open() to
  // distinguish "we just created the PTY" from "we attached to an existing
  // one." Used to gate auto-launch logic that would otherwise inject input
  // into a live TUI.
  consumeWasNewlySpawned(threadId: string, terminalId: string): boolean {
    const key = toSessionKey(threadId, terminalId);
    if (!this.newlySpawnedFlags.has(key)) return false;
    this.newlySpawnedFlags.delete(key);
    return true;
  }

  getSessionActivity(
    threadId: string,
    terminalId: string,
  ): {
    status: TerminalSessionStatus;
    hasRunningSubprocess: boolean;
    detectedCliKind: TerminalCliKind | null;
    managedAgentRunning: boolean;
    managedAgentObserved: boolean;
    agentState: TerminalActivityState | null;
    lastActivityAt: string;
    lastInputAt?: string;
    hasProviderProcess: boolean | null;
  } | null {
    const session = this.sessions.get(toSessionKey(threadId, terminalId));
    if (!session) return null;
    return {
      status: session.status,
      hasRunningSubprocess: session.hasRunningSubprocess,
      detectedCliKind: session.detectedCliKind,
      managedAgentRunning: session.managedAgentRunning,
      managedAgentObserved: session.managedAgentObserved,
      agentState: session.managedAgentState,
      hasProviderProcess: session.hasProviderProcess ?? null,
      ...(session.lastInputAt ? { lastInputAt: new Date(session.lastInputAt).toISOString() } : {}),
      lastActivityAt: new Date(
        Math.max(session.lastInputAt ?? 0, session.lastOutputAt ?? 0, session.spawnedAt ?? 0) ||
          Date.parse(session.updatedAt),
      ).toISOString(),
    };
  }

  async close(raw: TerminalCloseInput): Promise<void> {
    const input = decodeTerminalCloseInput(raw);
    await this.runWithThreadLock(input.threadId, async () => {
      if (input.terminalId) {
        await this.closeSession(input.threadId, input.terminalId, input.deleteHistory === true);
        return;
      }

      const threadSessions = this.sessionsForThread(input.threadId);
      for (const session of threadSessions) {
        this.stopProcess(session);
        this.sessions.delete(toSessionKey(session.threadId, session.terminalId));
      }
      await Promise.all(
        threadSessions.map((session) =>
          this.flushPersistQueue(session.threadId, session.terminalId),
        ),
      );

      if (input.deleteHistory) {
        await this.deleteAllHistoryForThread(input.threadId);
      }
      this.updateSubprocessPollingState();
    });
  }

  dispose(): void {
    if (this.idleSleepTimer) {
      clearInterval(this.idleSleepTimer);
      this.idleSleepTimer = null;
    }
    this.stopSubprocessPolling();
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of sessions) {
      // Flush any remaining batched output before tearing down.
      this.flushOutputBuffer(session);
      this.stopProcess(session);
    }
    for (const timer of this.persistTimers.values()) {
      clearTimeout(timer);
    }
    this.persistTimers.clear();
    for (const handle of this.killEscalationTimers.values()) {
      clearTimeout(handle.timer);
      handle.unsubscribeExit?.();
    }
    this.killEscalationTimers.clear();
    this.pendingPersistHistory.clear();
    this.threadLocks.clear();
    this.persistQueues.clear();
  }

  private async startSession(
    session: TerminalSessionState,
    input: TerminalStartInput,
    eventType: "started" | "restarted",
  ): Promise<void> {
    this.stopProcess(session);

    session.status = "starting";
    session.cwd = input.cwd;
    session.cols = input.cols;
    session.rows = input.rows;
    session.exitCode = null;
    session.exitSignal = null;
    session.hasRunningSubprocess = false;
    session.detectedCliKind = cliKindFromRuntimeEnv(session.runtimeEnv);
    session.managedAgentRunning = false;
    session.managedAgentState = null;
    session.managedAgentObserved = false;
    session.pendingInputBuffer = "";
    session.spawnedAt = null;
    session.lastInputAt = null;
    session.lastOutputAt = null;
    session.lastBusyTitleAt = null;
    session.lastOutputSignature = null;
    session.updatedAt = new Date().toISOString();

    // Reset the hook event sink before spawning so the managed hook appends
    // OSC signals to a clean file. Tailing this file keeps hook signalling
    // off the PTY data path, where it would interleave with and corrupt the
    // CLI's TUI frames.
    session.eventSinkPath = this.managedWrapperBinDir
      ? this.eventSinkPath(session.threadId, session.terminalId)
      : null;
    session.eventSinkOffset = 0;
    session.eventSinkBuffer = "";
    if (session.eventSinkPath) {
      try {
        fs.writeFileSync(session.eventSinkPath, "");
      } catch (error) {
        this.logger.warn("failed to reset terminal event sink", {
          threadId: session.threadId,
          terminalId: session.terminalId,
          error: error instanceof Error ? error.message : String(error),
        });
        session.eventSinkPath = null;
      }
    }

    let ptyProcess: PtyProcess | null = null;
    let startedShell: string | null = null;
    try {
      const shellCandidates = resolveShellCandidates(this.shellResolver);
      const terminalEnv = createTerminalSpawnEnv(process.env, session.runtimeEnv, {
        binDir: this.managedWrapperBinDir,
        zshDir: this.managedWrapperZshDir,
      });
      if (session.eventSinkPath) {
        terminalEnv.T3CODE_TERMINAL_EVENT_SINK = session.eventSinkPath;
      }
      let lastSpawnError: unknown = null;

      const spawnWithCandidate = (candidate: ShellCandidate) =>
        Effect.runPromise(
          this.ptyAdapter.spawn({
            shell: candidate.shell,
            ...(candidate.args ? { args: candidate.args } : {}),
            cwd: session.cwd,
            cols: session.cols,
            rows: session.rows,
            env: terminalEnv,
          }),
        );

      const trySpawn = async (
        candidates: ShellCandidate[],
        index = 0,
      ): Promise<{ process: PtyProcess; shellLabel: string } | null> => {
        if (index >= candidates.length) {
          return null;
        }
        const candidate = candidates[index];
        if (!candidate) {
          return null;
        }

        try {
          const process = await spawnWithCandidate(candidate);
          return { process, shellLabel: formatShellCandidate(candidate) };
        } catch (error) {
          lastSpawnError = error;
          if (!isRetryableShellSpawnError(error)) {
            throw error;
          }
          return trySpawn(candidates, index + 1);
        }
      };

      const spawnResult = await trySpawn(shellCandidates);
      if (spawnResult) {
        ptyProcess = spawnResult.process;
        startedShell = spawnResult.shellLabel;
      }

      if (!ptyProcess) {
        const detail =
          lastSpawnError instanceof Error ? lastSpawnError.message : "Terminal start failed";
        const tried =
          shellCandidates.length > 0
            ? ` Tried shells: ${shellCandidates.map((candidate) => formatShellCandidate(candidate)).join(", ")}.`
            : "";
        throw new Error(`${detail}.${tried}`.trim());
      }

      session.process = ptyProcess;
      session.pid = ptyProcess.pid;
      raisePtyOomScoreAdj(ptyProcess.pid);
      if (typeof ptyProcess.pid === "number" && ptyProcess.pid > 0) {
        this.trackedPtyPids.add(ptyProcess.pid);
        writeTrackedPtyPids(this.ptyPidTrackerPath, this.trackedPtyPids);
      }
      session.status = "running";
      session.spawnedAt = Date.now();
      session.updatedAt = new Date().toISOString();
      session.unsubscribeData = ptyProcess.onData((data) => {
        this.onProcessData(session, data);
      });
      session.unsubscribeExit = ptyProcess.onExit((event) => {
        this.onProcessExit(session, event);
      });
      this.startEventSinkWatcher(session);
      this.updateSubprocessPollingState();
      this.emitEvent({
        type: eventType,
        threadId: session.threadId,
        terminalId: session.terminalId,
        createdAt: new Date().toISOString(),
        snapshot: this.snapshot(session),
      });
      if (session.detectedCliKind) {
        this.emitActivityEvent(session);
      }
    } catch (error) {
      if (ptyProcess) {
        this.killProcessWithEscalation(ptyProcess, session.threadId, session.terminalId);
      }
      session.status = "error";
      session.pid = null;
      session.process = null;
      session.spawnedAt = null;
      session.hasRunningSubprocess = false;
      session.detectedCliKind = null;
      session.managedAgentRunning = false;
      session.managedAgentState = null;
      session.managedAgentObserved = false;
      session.updatedAt = new Date().toISOString();
      this.evictInactiveSessionsIfNeeded();
      this.updateSubprocessPollingState();
      const message = error instanceof Error ? error.message : "Terminal start failed";
      this.emitEvent({
        type: "error",
        threadId: session.threadId,
        terminalId: session.terminalId,
        createdAt: new Date().toISOString(),
        message,
      });
      this.logger.error("failed to start terminal", {
        threadId: session.threadId,
        terminalId: session.terminalId,
        error: message,
        ...(startedShell ? { shell: startedShell } : {}),
      });
    }
  }

  // Apply a managed hook event (Start/Stop/PermissionRequest) to a session,
  // emitting an activity event when the derived agent state changes. Shared
  // by the PTY data path and the event sink watcher.
  private applyHookEvent(
    session: TerminalSessionState,
    hookEvent: TerminalAgentHookEventType,
  ): void {
    session.managedAgentObserved = true;
    const nextManagedAgentRunning = hookEvent !== "Stop";
    const nextManagedAgentState = agentStateFromHookEvent(hookEvent);
    const stateChanged =
      session.managedAgentRunning !== nextManagedAgentRunning ||
      session.managedAgentState !== nextManagedAgentState;
    // A Stop is a turn-completion edge, not just a state level: when the
    // matching Start signal was lost (e.g. the Codex TUI session log format
    // drifted and the wrapper's turn-start patterns stopped matching), the
    // session already reads "review" and a change-gated emit would swallow
    // the completion entirely. Every Stop bumps turnCompletionCount and
    // emits, so subscribers always see the completed turn.
    if (!stateChanged && hookEvent !== "Stop") return;
    session.managedAgentRunning = nextManagedAgentRunning;
    session.managedAgentState = nextManagedAgentState;
    session.hasRunningSubprocess = nextManagedAgentRunning;
    if (hookEvent === "Stop") {
      session.turnCompletionCount += 1;
    }
    this.emitActivityEvent(session);
  }

  private emitCliMetaSignal(session: TerminalSessionState, cliMeta: CliSessionMetaSignal): void {
    // Claude SessionStart (startup / --resume / compact) forwards CLI
    // metadata without a Start/Stop OSC. Treat first contact as a managed
    // agent sitting idle at the prompt so idle-sleep can reap it. Do not
    // emit an activity event: this is not a turn completion, and paging
    // notify_on_idle subscribers on every resume would be noise.
    if (!session.managedAgentObserved) {
      session.managedAgentObserved = true;
      if (session.managedAgentState === null) {
        session.managedAgentState = "review";
        session.managedAgentRunning = false;
      }
    }
    this.emitEvent({
      type: "cli-session",
      threadId: session.threadId,
      terminalId: session.terminalId,
      createdAt: new Date().toISOString(),
      cliKind: cliMeta.cliKind,
      sessionId: cliMeta.sessionId,
      summary: cliMeta.summary,
      cwd: cliMeta.cwd,
    });
    // The CLI has finished booting/connecting and attached to its session:
    // transition any startup-phase output hold into its post-attach settle
    // window so the hold releases promptly once the transcript burst ends.
    if (session.outputHoldSettleMs !== null && !session.outputHoldReady) {
      session.outputHoldReady = true;
      session.outputHoldWaitingForCliSession = false;
      this.scheduleOutputHoldRelease(session);
    }
  }

  private onProcessData(session: TerminalSessionState, data: string): void {
    const sanitized = sanitizeTerminalHistoryChunk(session.pendingHistoryControlSequence, data);
    session.pendingHistoryControlSequence =
      sanitized.pendingControlSequence.length > PENDING_CONTROL_SEQUENCE_BYTE_LIMIT
        ? ""
        : sanitized.pendingControlSequence;
    // When the managed event sink is active, hook OSC signals arrive through
    // the sink file instead of the PTY stream — ignore any that still leak
    // into PTY output so we don't double-process them.
    if (!session.eventSinkPath) {
      // Apply every hook event in order: a Stop is a counted completion edge,
      // so collapsing a chunk to its last event could drop a Stop that a
      // Start immediately followed in the same chunk.
      for (const hookEvent of sanitized.hookEvents) {
        this.applyHookEvent(session, hookEvent);
      }
      for (const cliMeta of sanitized.cliMetaSignals) {
        this.emitCliMetaSignal(session, cliMeta);
      }
    }
    if (sanitized.titleSignals.some(isTerminalTitleBusySignal)) {
      session.lastBusyTitleAt = Date.now();
    }
    const titleSignalCliKind =
      sanitized.titleSignals
        .map((titleSignal) => deriveTerminalTitleSignalIdentity(titleSignal)?.cliKind ?? null)
        .find((cliKind): cliKind is TerminalCliKind => cliKind !== null) ?? null;
    const outputCliKind = deriveTerminalOutputIdentity(sanitized.visibleText)?.cliKind ?? null;
    const detectedCliKind = outputCliKind ?? titleSignalCliKind;
    if (detectedCliKind && session.detectedCliKind === null) {
      session.detectedCliKind = detectedCliKind;
      this.emitActivityEvent(session);
    }
    if (sanitized.visibleText.length > 0) {
      appendSessionHistory(
        session,
        sanitized.visibleText,
        this.historyLineLimit,
        this.historyByteLimit,
      );
      this.queuePersist(session.threadId, session.terminalId, session.history);
      const normalizedSignature = normalizeProviderOutputSignature(sanitized.visibleText);
      if (normalizedSignature.length > 0 && normalizedSignature !== session.lastOutputSignature) {
        // Only refresh on genuinely new output. Repeated identical redraws (idle prompt
        // repaints) are ignored so they do not pin the provider in a "busy" state forever.
        // When hooks have parked the agent in review, unique idle-TUI frames
        // (Claude's status-line clock, etc.) must not refresh lastOutputAt
        // either — idle-sleep keys off that timestamp.
        if (!(session.managedAgentObserved && !session.managedAgentRunning)) {
          session.lastOutputAt = Date.now();
        }
        session.lastOutputSignature = normalizedSignature;
      }
    }
    session.updatedAt = new Date().toISOString();

    if (session.outputHoldSettleMs !== null) {
      // Forward pure non-printing terminal capability queries (DECRQM, OSC
      // color queries, DSR, DA, Kitty query) immediately so the CLI does not
      // stall on probe timeouts while output is held, and strip them from the
      // held buffer so xterm does not answer them a second time on release.
      const { queries, remainder } = splitTerminalQuerySequences(data);
      if (queries.length > 0) {
        this.emitEvent({
          type: "output",
          threadId: session.threadId,
          terminalId: session.terminalId,
          createdAt: new Date().toISOString(),
          data: queries,
        });
      }
      if (remainder.length > 0) {
        session.pendingOutputChunks.push(remainder);
        session.pendingOutputLength += remainder.length;
        if (!session.outputHoldReady) {
          const threshold = session.outputHoldWaitingForCliSession
            ? OUTPUT_HOLD_CLI_SESSION_BYPASS_BYTES
            : OUTPUT_HOLD_REPLAY_THRESHOLD_BYTES;
          if (session.pendingOutputLength >= threshold) {
            session.outputHoldReady = true;
          }
        }
      }
      // Held output must not trip back-pressure: pausing the PTY would stall
      // the repaint, let the quiet period expire, and split the burst into
      // partial screens — exactly the flicker the hold exists to avoid. The
      // hold ends instead once the buffer reaches its own ceiling.
      if (session.pendingOutputLength >= OUTPUT_HOLD_BUFFER_LIMIT) {
        this.endOutputHold(session);
        return;
      }
      this.scheduleOutputHoldRelease(session);
      return;
    }

    // Accumulate output and batch-emit at ~60 fps to reduce WS message volume.
    session.pendingOutputChunks.push(data);
    session.pendingOutputLength += data.length;

    // Backpressure: pause PTY when the pending buffer grows too large.
    if (!session.outputPaused && session.pendingOutputLength >= OUTPUT_BUFFER_HIGH_WATERMARK) {
      session.process?.pause();
      session.outputPaused = true;
    }

    if (session.pendingOutputLength >= OUTPUT_BATCH_SIZE_LIMIT) {
      // Large burst — flush immediately to avoid excessive latency.
      this.flushOutputBuffer(session);
    } else if (session.outputFlushTimer === null) {
      session.outputFlushTimer = setTimeout(() => {
        this.flushOutputBuffer(session);
      }, OUTPUT_BATCH_INTERVAL_MS);
    }
  }

  /**
   * Start (or restart) an output hold. See `holdOutputUntilQuiet` on the
   * service interface for why a resuming CLI needs one.
   */
  private beginOutputHold(
    session: TerminalSessionState,
    options: TerminalOutputHoldOptions,
  ): void {
    const settleMs = options.settleMs ?? DEFAULT_OUTPUT_HOLD_SETTLE_MS;
    const maxMs = options.maxMs ?? DEFAULT_OUTPUT_HOLD_MAX_MS;
    const startupSettleMs = options.startupSettleMs ?? null;
    const waitForCliSession = options.waitForCliSession ?? false;
    session.outputHoldSettleMs = settleMs;
    session.outputHoldStartupSettleMs = startupSettleMs;
    session.outputHoldWaitingForCliSession = waitForCliSession;
    session.outputHoldReady = startupSettleMs === null && !waitForCliSession;
    session.outputHoldDeadline = Date.now() + maxMs;
    if (session.outputFlushTimer !== null) {
      clearTimeout(session.outputFlushTimer);
      session.outputFlushTimer = null;
    }
    this.scheduleOutputHoldRelease(session);
  }

  private scheduleOutputHoldRelease(session: TerminalSessionState): void {
    const settleMs =
      !session.outputHoldReady && session.outputHoldStartupSettleMs !== null
        ? session.outputHoldStartupSettleMs
        : session.outputHoldSettleMs;
    if (settleMs === null) return;
    if (session.outputHoldTimer !== null) {
      clearTimeout(session.outputHoldTimer);
      session.outputHoldTimer = null;
    }
    const deadline = session.outputHoldDeadline ?? 0;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      this.endOutputHold(session);
      return;
    }
    const timer = setTimeout(
      () => {
        this.endOutputHold(session);
      },
      Math.min(settleMs, remaining),
    );
    timer.unref?.();
    session.outputHoldTimer = timer;
  }

  /** Release a hold and stream the collected output as one batch. */
  private endOutputHold(session: TerminalSessionState): void {
    if (session.outputHoldTimer !== null) {
      clearTimeout(session.outputHoldTimer);
      session.outputHoldTimer = null;
    }
    session.outputHoldSettleMs = null;
    session.outputHoldStartupSettleMs = null;
    session.outputHoldWaitingForCliSession = false;
    session.outputHoldReady = false;
    session.outputHoldDeadline = null;
    this.flushOutputBuffer(session);
  }

  holdOutputUntilQuiet(input: TerminalOutputHoldInput): void {
    const session = this.sessions.get(toSessionKey(input.threadId, input.terminalId));
    if (!session || !session.process) return;
    this.beginOutputHold(session, input);
  }

  private flushOutputBuffer(session: TerminalSessionState): void {
    if (session.outputFlushTimer !== null) {
      clearTimeout(session.outputFlushTimer);
      session.outputFlushTimer = null;
    }
    if (session.pendingOutputChunks.length === 0) return;

    const data = session.pendingOutputChunks.join("");
    session.pendingOutputChunks = [];
    session.pendingOutputLength = 0;

    // Backpressure: resume PTY reads now that the buffer is drained.
    if (session.outputPaused) {
      session.process?.resume();
      session.outputPaused = false;
    }

    this.emitEvent({
      type: "output",
      threadId: session.threadId,
      terminalId: session.terminalId,
      createdAt: new Date().toISOString(),
      data,
    });
  }

  private onProcessExit(session: TerminalSessionState, event: PtyExitEvent): void {
    // Drain any remaining batched output before emitting the exit event.
    this.endOutputHold(session);
    this.clearKillEscalationTimer(session.process);
    this.cleanupProcessHandles(session);
    if (typeof session.pid === "number" && this.trackedPtyPids.delete(session.pid)) {
      writeTrackedPtyPids(this.ptyPidTrackerPath, this.trackedPtyPids);
    }
    session.process = null;
    session.pid = null;
    session.spawnedAt = null;
    session.hasRunningSubprocess = false;
    session.detectedCliKind = null;
    session.managedAgentRunning = false;
    session.managedAgentState = null;
    session.managedAgentObserved = false;
    session.lastInputAt = null;
    session.lastOutputAt = null;
    session.lastBusyTitleAt = null;
    session.lastOutputSignature = null;
    session.outputPaused = false;
    session.status = "exited";
    session.pendingHistoryControlSequence = "";
    session.exitCode = Number.isInteger(event.exitCode) ? event.exitCode : null;
    session.exitSignal = Number.isInteger(event.signal) ? event.signal : null;
    session.updatedAt = new Date().toISOString();
    this.emitEvent({
      type: "exited",
      threadId: session.threadId,
      terminalId: session.terminalId,
      createdAt: new Date().toISOString(),
      exitCode: session.exitCode,
      exitSignal: session.exitSignal,
    });
    this.evictInactiveSessionsIfNeeded();
    this.updateSubprocessPollingState();
  }

  private stopProcess(session: TerminalSessionState): void {
    // Drain any remaining batched output before killing.
    this.endOutputHold(session);
    const process = session.process;
    if (!process) return;
    this.cleanupProcessHandles(session);
    session.process = null;
    session.pid = null;
    session.spawnedAt = null;
    session.hasRunningSubprocess = false;
    session.detectedCliKind = null;
    session.managedAgentRunning = false;
    session.managedAgentState = null;
    session.managedAgentObserved = false;
    session.lastInputAt = null;
    session.lastOutputAt = null;
    session.lastBusyTitleAt = null;
    session.lastOutputSignature = null;
    session.outputPaused = false;
    session.status = "exited";
    session.pendingHistoryControlSequence = "";
    session.updatedAt = new Date().toISOString();
    this.killProcessWithEscalation(process, session.threadId, session.terminalId);
    this.evictInactiveSessionsIfNeeded();
    this.updateSubprocessPollingState();
  }

  private cleanupProcessHandles(session: TerminalSessionState): void {
    session.unsubscribeData?.();
    session.unsubscribeData = null;
    session.unsubscribeExit?.();
    session.unsubscribeExit = null;
    this.stopEventSinkWatcher(session);
  }

  private clearKillEscalationTimer(process: PtyProcess | null): void {
    if (!process) return;
    const handle = this.killEscalationTimers.get(process);
    if (!handle) return;
    clearTimeout(handle.timer);
    handle.unsubscribeExit?.();
    this.killEscalationTimers.delete(process);
  }

  private killProcessWithEscalation(
    process: PtyProcess,
    threadId: string,
    terminalId: string,
  ): void {
    this.clearKillEscalationTimer(process);
    const pid = process.pid;
    const signalProcess = (signal: "SIGTERM" | "SIGKILL") => {
      try {
        process.kill(signal);
      } catch (error) {
        const errno = error as NodeJS.ErrnoException;
        if (errno?.code === "ESRCH") {
          return;
        }
        this.logger.warn("process signal failed", {
          threadId,
          terminalId,
          pid,
          signal,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    // Use tree-kill to terminate the entire process tree (shell + children).
    treeKill(pid, "SIGTERM", (err) => {
      if (err) {
        this.logger.warn("tree-kill SIGTERM failed", {
          threadId,
          terminalId,
          pid,
          error: err.message,
        });
      }
    });
    // Also signal the PTY handle directly for adapter compatibility and test doubles.
    signalProcess("SIGTERM");

    const unsubscribeExit = process.onExit(() => {
      this.clearKillEscalationTimer(process);
    });

    const timer = setTimeout(() => {
      const handle = this.killEscalationTimers.get(process);
      if (handle) {
        handle.unsubscribeExit?.();
      }
      this.killEscalationTimers.delete(process);
      treeKill(pid, "SIGKILL", (err) => {
        if (err) {
          this.logger.warn("tree-kill SIGKILL failed", {
            threadId,
            terminalId,
            pid,
            error: err.message,
          });
        }
      });
      signalProcess("SIGKILL");
    }, this.processKillGraceMs);
    timer.unref?.();
    this.killEscalationTimers.set(process, { timer, unsubscribeExit });
  }

  private evictInactiveSessionsIfNeeded(): void {
    const inactiveSessions = [...this.sessions.values()].filter(
      (session) => session.status !== "running",
    );
    if (inactiveSessions.length <= this.maxRetainedInactiveSessions) {
      return;
    }

    inactiveSessions.sort(
      (left, right) =>
        left.updatedAt.localeCompare(right.updatedAt) ||
        left.threadId.localeCompare(right.threadId) ||
        left.terminalId.localeCompare(right.terminalId),
    );
    const toEvict = inactiveSessions.length - this.maxRetainedInactiveSessions;
    for (const session of inactiveSessions.slice(0, toEvict)) {
      const key = toSessionKey(session.threadId, session.terminalId);
      this.flushOutputBuffer(session);
      this.sessions.delete(key);
      this.clearPersistTimer(session.threadId, session.terminalId);
      this.pendingPersistHistory.delete(key);
      this.persistQueues.delete(key);
      this.clearKillEscalationTimer(session.process);
    }
  }

  private queuePersist(threadId: string, terminalId: string, history: string): void {
    const persistenceKey = toSessionKey(threadId, terminalId);
    this.pendingPersistHistory.set(persistenceKey, history);
    this.schedulePersist(threadId, terminalId);
  }

  private async persistHistory(
    threadId: string,
    terminalId: string,
    history: string,
  ): Promise<void> {
    const persistenceKey = toSessionKey(threadId, terminalId);
    this.clearPersistTimer(threadId, terminalId);
    this.pendingPersistHistory.delete(persistenceKey);
    await this.enqueuePersistWrite(threadId, terminalId, history);
  }

  private enqueuePersistWrite(
    threadId: string,
    terminalId: string,
    history: string,
  ): Promise<void> {
    const persistenceKey = toSessionKey(threadId, terminalId);
    const task = async () => {
      await fs.promises.writeFile(this.historyPath(threadId, terminalId), history, "utf8");
    };
    const previous = this.persistQueues.get(persistenceKey) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(task)
      .catch((error) => {
        this.logger.warn("failed to persist terminal history", {
          threadId,
          terminalId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    this.persistQueues.set(persistenceKey, next);
    const finalized = next.finally(() => {
      if (this.persistQueues.get(persistenceKey) === next) {
        this.persistQueues.delete(persistenceKey);
      }
      if (
        this.pendingPersistHistory.has(persistenceKey) &&
        !this.persistTimers.has(persistenceKey)
      ) {
        this.schedulePersist(threadId, terminalId);
      }
    });
    void finalized.catch(() => undefined);
    return finalized;
  }

  private schedulePersist(threadId: string, terminalId: string): void {
    const persistenceKey = toSessionKey(threadId, terminalId);
    if (this.persistTimers.has(persistenceKey)) return;
    const timer = setTimeout(() => {
      this.persistTimers.delete(persistenceKey);
      const pendingHistory = this.pendingPersistHistory.get(persistenceKey);
      if (pendingHistory === undefined) return;
      this.pendingPersistHistory.delete(persistenceKey);
      void this.enqueuePersistWrite(threadId, terminalId, pendingHistory);
    }, this.persistDebounceMs);
    this.persistTimers.set(persistenceKey, timer);
  }

  private clearPersistTimer(threadId: string, terminalId: string): void {
    const persistenceKey = toSessionKey(threadId, terminalId);
    const timer = this.persistTimers.get(persistenceKey);
    if (!timer) return;
    clearTimeout(timer);
    this.persistTimers.delete(persistenceKey);
  }

  private async readHistory(threadId: string, terminalId: string): Promise<string> {
    const nextPath = this.historyPath(threadId, terminalId);
    try {
      const raw = await fs.promises.readFile(nextPath, "utf8");
      const capped = capHistoryBytes(capHistory(raw, this.historyLineLimit), this.historyByteLimit);
      if (capped !== raw) {
        await fs.promises.writeFile(nextPath, capped, "utf8");
      }
      return capped;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    if (terminalId !== DEFAULT_TERMINAL_ID) {
      return "";
    }

    const legacyPath = this.legacyHistoryPath(threadId);
    try {
      const raw = await fs.promises.readFile(legacyPath, "utf8");
      const capped = capHistoryBytes(capHistory(raw, this.historyLineLimit), this.historyByteLimit);

      // Migrate legacy transcript filename to the terminal-scoped path.
      await fs.promises.writeFile(nextPath, capped, "utf8");
      try {
        await fs.promises.rm(legacyPath, { force: true });
      } catch (cleanupError) {
        this.logger.warn("failed to remove legacy terminal history", {
          threadId,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }

      return capped;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return "";
      }
      throw error;
    }
  }

  private async deleteHistory(threadId: string, terminalId: string): Promise<void> {
    const deletions = [
      fs.promises.rm(this.historyPath(threadId, terminalId), { force: true }),
      fs.promises.rm(this.cwdSidecarPath(threadId, terminalId), { force: true }),
      fs.promises.rm(this.eventSinkPath(threadId, terminalId), { force: true }),
    ];
    if (terminalId === DEFAULT_TERMINAL_ID) {
      deletions.push(fs.promises.rm(this.legacyHistoryPath(threadId), { force: true }));
    }
    try {
      await Promise.all(deletions);
    } catch (error) {
      this.logger.warn("failed to delete terminal history", {
        threadId,
        terminalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async flushPersistQueue(threadId: string, terminalId: string): Promise<void> {
    const persistenceKey = toSessionKey(threadId, terminalId);
    this.clearPersistTimer(threadId, terminalId);

    while (true) {
      const pendingHistory = this.pendingPersistHistory.get(persistenceKey);
      if (pendingHistory !== undefined) {
        this.pendingPersistHistory.delete(persistenceKey);
        await this.enqueuePersistWrite(threadId, terminalId, pendingHistory);
      }

      const pending = this.persistQueues.get(persistenceKey);
      if (!pending) {
        return;
      }
      await pending.catch(() => undefined);
    }
  }

  private updateSubprocessPollingState(): void {
    const hasRunningSessions = [...this.sessions.values()].some(
      (session) => session.status === "running" && session.pid !== null,
    );
    if (hasRunningSessions) {
      this.ensureSubprocessPolling();
      return;
    }
    this.stopSubprocessPolling();
  }

  private ensureSubprocessPolling(): void {
    if (this.subprocessPollTimer) return;
    this.subprocessPollTimer = setInterval(() => {
      void this.pollSubprocessActivity();
    }, this.subprocessPollIntervalMs);
    this.subprocessPollTimer.unref?.();
    void this.pollSubprocessActivity();
  }

  private stopSubprocessPolling(): void {
    if (!this.subprocessPollTimer) return;
    clearInterval(this.subprocessPollTimer);
    this.subprocessPollTimer = null;
  }

  private async pollSubprocessActivity(): Promise<void> {
    if (this.subprocessPollInFlight) return;

    const runningSessions = [...this.sessions.values()].filter(
      (session): session is TerminalSessionState & { pid: number } =>
        session.status === "running" && Number.isInteger(session.pid),
    );
    if (runningSessions.length === 0) {
      this.stopSubprocessPolling();
      return;
    }

    this.subprocessPollInFlight = true;
    try {
      await Promise.all(
        runningSessions.map(async (session) => {
          const terminalPid = session.pid;
          let hasRunningSubprocess = false;
          let terminalCliKind: TerminalCliKind | null = null;
          let hasProviderProcess: boolean | null = null;
          try {
            const processResult = await this.subprocessChecker(terminalPid);
            const subprocessActivity = normalizeSubprocessActivity(processResult);
            hasProviderProcess =
              typeof processResult === "boolean" ? null : subprocessActivity.hasProviderDescendant;
            terminalCliKind = subprocessActivity.cliKind ?? session.detectedCliKind;
            if (session.managedAgentObserved) {
              // Hooks have fired — trust them as the sole source of truth (superset model).
              // Only override with non-provider subprocesses (e.g. user spawned a build).
              hasRunningSubprocess =
                session.managedAgentRunning || subprocessActivity.hasNonProviderSubprocess;
            } else {
              // No hooks observed — fall back to process-tree + output heuristic.
              hasRunningSubprocess = subprocessActivity.hasProviderDescendant
                ? subprocessActivity.hasNonProviderSubprocess ||
                  isProviderSessionBusy(session, Date.now())
                : subprocessActivity.hasRunningSubprocess;
            }
          } catch (error) {
            this.logger.warn("failed to check terminal subprocess activity", {
              threadId: session.threadId,
              terminalId: session.terminalId,
              terminalPid,
              error: error instanceof Error ? error.message : String(error),
            });
            return;
          }

          const liveSession = this.sessions.get(toSessionKey(session.threadId, session.terminalId));
          if (!liveSession || liveSession.status !== "running" || liveSession.pid !== terminalPid) {
            return;
          }

          const liveCwd = await this.readLiveProcessCwd(terminalPid);
          if (liveCwd && liveCwd !== liveSession.cwd) {
            liveSession.cwd = liveCwd;
            void this.persistCwdSidecar(liveSession.threadId, liveSession.terminalId, liveCwd);
          }

          if (
            liveSession.hasRunningSubprocess === hasRunningSubprocess &&
            liveSession.detectedCliKind === terminalCliKind &&
            liveSession.hasProviderProcess === hasProviderProcess
          ) {
            return;
          }

          liveSession.hasProviderProcess = hasProviderProcess;
          liveSession.hasRunningSubprocess = hasRunningSubprocess;
          liveSession.detectedCliKind = terminalCliKind;
          liveSession.updatedAt = new Date().toISOString();
          this.emitActivityEvent(liveSession);
        }),
      );
    } finally {
      this.subprocessPollInFlight = false;
    }
  }

  /**
   * Idle-sleep sweep. A session sleeps only when its managed CLI completed a
   * turn ("review"), nothing else runs in the PTY, and no input/output has
   * arrived for idleSleepMs. Sleeping kills the process tree but keeps the
   * session entry, its scrollback, and (via the projection tables) the CLI
   * session id — the next wake-enabled open() respawns the shell and the
   * caller's auto-launch types the CLI resume command.
   */
  private async sleepIdleSessionsIfNeeded(): Promise<void> {
    if (this.idleSleepMs <= 0 || this.idleSleepCheckInFlight) return;
    this.idleSleepCheckInFlight = true;
    try {
      const now = Date.now();
      const candidates = [...this.sessions.values()].filter((session) =>
        this.isSleepEligible(session, now),
      );
      for (const candidate of candidates) {
        await this.runWithThreadLock(candidate.threadId, async () => {
          // Re-check under the thread lock — an open()/write() may have
          // raced the sweep and made the session active again.
          const key = toSessionKey(candidate.threadId, candidate.terminalId);
          const session = this.sessions.get(key);
          if (!session || session !== candidate || !this.isSleepEligible(session, Date.now())) {
            return;
          }
          await this.sleepSession(session);
        });
      }
    } finally {
      this.idleSleepCheckInFlight = false;
    }
  }

  private isSleepEligible(session: TerminalSessionState, now: number): boolean {
    if (session.status !== "running" || !session.process) return false;
    // Only sessions whose managed CLI hooks have fired are sleepable — those
    // are the sessions the auto-resume path can bring back with `--resume`.
    // Plain shells and unmanaged CLIs never sleep.
    if (!session.managedAgentObserved) return false;
    // "running" is mid-turn; "attention" is an approval prompt that must stay
    // on screen. Only a completed turn ("review") may sleep.
    if (session.managedAgentState !== "review") return false;
    // A non-provider subprocess (build, test run, ...) keeps the PTY awake.
    if (session.hasRunningSubprocess) return false;
    // A busy title spinner counts as activity even in "review": Codex can
    // report a Stop while it keeps working (e.g. on a background terminal),
    // and review-state output is otherwise ignored.
    const lastActivityAt = Math.max(
      session.lastInputAt ?? 0,
      session.lastOutputAt ?? 0,
      session.lastBusyTitleAt ?? 0,
      session.spawnedAt ?? 0,
    );
    if (lastActivityAt <= 0) return false;
    return now - lastActivityAt >= this.idleSleepMs;
  }

  private async sleepSession(session: TerminalSessionState): Promise<void> {
    this.logger.info("sleeping idle terminal session", {
      threadId: session.threadId,
      terminalId: session.terminalId,
      idleSleepMs: this.idleSleepMs,
      pid: session.pid,
    });
    this.stopProcess(session);
    session.status = "slept";
    session.exitCode = null;
    session.exitSignal = null;
    session.updatedAt = new Date().toISOString();
    await this.persistHistory(session.threadId, session.terminalId, session.history);
    this.emitEvent({
      type: "slept",
      threadId: session.threadId,
      terminalId: session.terminalId,
      createdAt: new Date().toISOString(),
      snapshot: this.snapshot(session),
    });
  }

  /**
   * Read-only snapshot for wake=false opens. Attaches to live state when the
   * session is in memory; otherwise serves the persisted history from disk
   * without creating a session entry or spawning anything.
   */
  private async peekSnapshot(
    input: { threadId: string; terminalId: string; cwd: string },
    existing: TerminalSessionState | undefined,
  ): Promise<TerminalSessionSnapshot> {
    if (existing) {
      return this.snapshot(existing);
    }
    await this.flushPersistQueue(input.threadId, input.terminalId);
    const history = await this.readHistory(input.threadId, input.terminalId);
    const persistedCwd = await this.readPersistedCwd(input.threadId, input.terminalId);
    return {
      threadId: input.threadId,
      terminalId: input.terminalId,
      cwd: persistedCwd ?? input.cwd,
      status: "slept",
      pid: null,
      history,
      exitCode: null,
      exitSignal: null,
      updatedAt: new Date().toISOString(),
    };
  }

  private async assertValidCwd(cwd: string): Promise<void> {
    let stats: fs.Stats;
    try {
      stats = await fs.promises.stat(cwd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`Terminal cwd does not exist: ${cwd}`, { cause: error });
      }
      throw error;
    }
    if (!stats.isDirectory()) {
      throw new Error(`Terminal cwd is not a directory: ${cwd}`);
    }
  }

  private async closeSession(
    threadId: string,
    terminalId: string,
    deleteHistory: boolean,
  ): Promise<void> {
    const key = toSessionKey(threadId, terminalId);
    const session = this.sessions.get(key);
    if (session) {
      this.stopProcess(session);
      this.sessions.delete(key);
    }
    this.updateSubprocessPollingState();
    await this.flushPersistQueue(threadId, terminalId);
    if (deleteHistory) {
      await this.deleteHistory(threadId, terminalId);
    }
  }

  private sessionsForThread(threadId: string): TerminalSessionState[] {
    return [...this.sessions.values()].filter((session) => session.threadId === threadId);
  }

  private async deleteAllHistoryForThread(threadId: string): Promise<void> {
    const threadPrefix = `${toSafeThreadId(threadId)}_`;
    try {
      const entries = await fs.promises.readdir(this.logsDir, { withFileTypes: true });
      const removals = entries
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .filter(
          (name) =>
            name === `${toSafeThreadId(threadId)}.log` ||
            name === `${toSafeThreadId(threadId)}.log.cwd` ||
            name === `${toSafeThreadId(threadId)}.log.events` ||
            name === `${legacySafeThreadId(threadId)}.log` ||
            name.startsWith(threadPrefix),
        )
        .map((name) => fs.promises.rm(path.join(this.logsDir, name), { force: true }));
      await Promise.all(removals);
    } catch (error) {
      this.logger.warn("failed to delete terminal histories for thread", {
        threadId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private requireSession(threadId: string, terminalId: string): TerminalSessionState {
    const session = this.sessions.get(toSessionKey(threadId, terminalId));
    if (!session) {
      throw new Error(`Unknown terminal thread: ${threadId}, terminal: ${terminalId}`);
    }
    return session;
  }

  private snapshot(session: TerminalSessionState): TerminalSessionSnapshot {
    return {
      threadId: session.threadId,
      terminalId: session.terminalId,
      cwd: session.cwd,
      status: session.status,
      pid: session.pid,
      history: session.history,
      cols: session.cols,
      rows: session.rows,
      exitCode: session.exitCode,
      exitSignal: session.exitSignal,
      updatedAt: session.updatedAt,
    };
  }

  private emitActivityEvent(session: TerminalSessionState): void {
    this.emitEvent({
      type: "activity",
      threadId: session.threadId,
      terminalId: session.terminalId,
      createdAt: new Date().toISOString(),
      hasRunningSubprocess: session.hasRunningSubprocess,
      cliKind: session.detectedCliKind,
      agentState: deriveActivityAgentState(session),
      turnCompletionCount: session.turnCompletionCount,
    });
  }

  private emitEvent(event: TerminalEvent): void {
    this.emit("event", event);
  }

  private historyPath(threadId: string, terminalId: string): string {
    const threadPart = toSafeThreadId(threadId);
    if (terminalId === DEFAULT_TERMINAL_ID) {
      return path.join(this.logsDir, `${threadPart}.log`);
    }
    return path.join(this.logsDir, `${threadPart}_${toSafeTerminalId(terminalId)}.log`);
  }

  private cwdSidecarPath(threadId: string, terminalId: string): string {
    return `${this.historyPath(threadId, terminalId)}.cwd`;
  }

  private eventSinkPath(threadId: string, terminalId: string): string {
    return `${this.historyPath(threadId, terminalId)}.events`;
  }

  // Watch the managed hook event sink file and process appended OSC lines.
  // The hook appends one OSC sequence per line; we parse each through the
  // same sanitizer the PTY stream uses so Start/Stop/PermissionRequest and
  // cli-session signals flow through identical handling.
  private startEventSinkWatcher(session: TerminalSessionState): void {
    const sinkPath = session.eventSinkPath;
    if (!sinkPath) return;

    const drain = () => {
      let stats: fs.Stats;
      try {
        stats = fs.statSync(sinkPath);
      } catch {
        return;
      }
      if (stats.size < session.eventSinkOffset) {
        // File was truncated (session restart) — start over.
        session.eventSinkOffset = 0;
        session.eventSinkBuffer = "";
      }
      if (stats.size === session.eventSinkOffset) return;

      let chunk = "";
      try {
        const fd = fs.openSync(sinkPath, "r");
        try {
          const length = stats.size - session.eventSinkOffset;
          const buffer = Buffer.allocUnsafe(length);
          const bytesRead = fs.readSync(fd, buffer, 0, length, session.eventSinkOffset);
          chunk = buffer.toString("utf8", 0, bytesRead);
          session.eventSinkOffset += bytesRead;
        } finally {
          fs.closeSync(fd);
        }
      } catch (error) {
        this.logger.warn("failed to read terminal event sink", {
          threadId: session.threadId,
          terminalId: session.terminalId,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      session.eventSinkBuffer += chunk;
      const lastNewline = session.eventSinkBuffer.lastIndexOf("\n");
      if (lastNewline < 0) return;
      const complete = session.eventSinkBuffer.slice(0, lastNewline);
      session.eventSinkBuffer = session.eventSinkBuffer.slice(lastNewline + 1);

      for (const line of complete.split("\n")) {
        if (line.length === 0) continue;
        const sanitized = sanitizeTerminalHistoryChunk("", line);
        const latestHookEvent = sanitized.hookEvents.at(-1) ?? null;
        if (latestHookEvent) {
          this.applyHookEvent(session, latestHookEvent);
        }
        for (const cliMeta of sanitized.cliMetaSignals) {
          this.emitCliMetaSignal(session, cliMeta);
        }
      }
    };

    try {
      const watcher = fs.watch(sinkPath, () => drain());
      session.eventSinkWatcher = () => watcher.close();
    } catch (error) {
      // inotify is essentially always available on Linux for a file we just
      // created, but fall back to a slow poll so hook events still arrive if
      // fs.watch is somehow unavailable.
      this.logger.warn("falling back to polling terminal event sink", {
        threadId: session.threadId,
        terminalId: session.terminalId,
        error: error instanceof Error ? error.message : String(error),
      });
      const interval = setInterval(() => drain(), EVENT_SINK_POLL_INTERVAL_MS);
      session.eventSinkWatcher = () => clearInterval(interval);
    }
    // Catch any lines the hook appended between file reset and watcher start.
    drain();
  }

  private stopEventSinkWatcher(session: TerminalSessionState): void {
    session.eventSinkWatcher?.();
    session.eventSinkWatcher = null;
  }

  private async readPersistedCwd(threadId: string, terminalId: string): Promise<string | null> {
    try {
      const raw = await fs.promises.readFile(this.cwdSidecarPath(threadId, terminalId), "utf8");
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const stats = await fs.promises.stat(trimmed).catch(() => null);
      if (!stats || !stats.isDirectory()) return null;
      return trimmed;
    } catch {
      return null;
    }
  }

  private async clearPersistedCwd(threadId: string, terminalId: string): Promise<void> {
    try {
      await fs.promises.rm(this.cwdSidecarPath(threadId, terminalId), { force: true });
    } catch {
      // best effort
    }
  }

  private async persistCwdSidecar(
    threadId: string,
    terminalId: string,
    cwd: string,
  ): Promise<void> {
    try {
      await fs.promises.writeFile(this.cwdSidecarPath(threadId, terminalId), cwd, "utf8");
    } catch (error) {
      this.logger.warn("failed to persist terminal cwd sidecar", {
        threadId,
        terminalId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async readLiveProcessCwd(pid: number): Promise<string | null> {
    if (process.platform === "linux") {
      try {
        return await fs.promises.readlink(`/proc/${pid}/cwd`);
      } catch {
        return null;
      }
    }
    if (process.platform === "darwin") {
      try {
        const result = await runProcess("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
          allowNonZeroExit: true,
        });
        if (result.code !== 0) return null;
        for (const line of result.stdout.split("\n")) {
          if (line.startsWith("n")) {
            const candidate = line.slice(1).trim();
            if (candidate.length > 0) return candidate;
          }
        }
        return null;
      } catch {
        return null;
      }
    }
    return null;
  }

  private legacyHistoryPath(threadId: string): string {
    return path.join(this.logsDir, `${legacySafeThreadId(threadId)}.log`);
  }

  private async runWithThreadLock<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.threadLocks.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.threadLocks.set(threadId, current);
    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (this.threadLocks.get(threadId) === current) {
        this.threadLocks.delete(threadId);
      }
    }
  }
}

export const TerminalManagerLive = Layer.effect(
  TerminalManager,
  Effect.gen(function* () {
    const { terminalLogsDir } = yield* ServerConfig;

    const ptyAdapter = yield* PtyAdapter;
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() => new TerminalManagerRuntime({ logsDir: terminalLogsDir, ptyAdapter })),
      (r) => Effect.sync(() => r.dispose()),
    );

    return {
      open: (input) =>
        Effect.tryPromise({
          try: () => runtime.open(input),
          catch: (cause) => new TerminalError({ message: "Failed to open terminal", cause }),
        }),
      write: (input) =>
        Effect.tryPromise({
          try: () => runtime.write(input),
          catch: (cause) => new TerminalError({ message: "Failed to write to terminal", cause }),
        }),
      resize: (input) =>
        Effect.tryPromise({
          try: () => runtime.resize(input),
          catch: (cause) => new TerminalError({ message: "Failed to resize terminal", cause }),
        }),
      clear: (input) =>
        Effect.tryPromise({
          try: () => runtime.clear(input),
          catch: (cause) => new TerminalError({ message: "Failed to clear terminal", cause }),
        }),
      restart: (input) =>
        Effect.tryPromise({
          try: () => runtime.restart(input),
          catch: (cause) => new TerminalError({ message: "Failed to restart terminal", cause }),
        }),
      close: (input) =>
        Effect.tryPromise({
          try: () => runtime.close(input),
          catch: (cause) => new TerminalError({ message: "Failed to close terminal", cause }),
        }),
      getSessionActivity: (threadId, terminalId) =>
        Effect.sync(() => runtime.getSessionActivity(threadId, terminalId)),
      consumeWasNewlySpawned: (threadId, terminalId) =>
        Effect.sync(() => runtime.consumeWasNewlySpawned(threadId, terminalId)),
      holdOutputUntilQuiet: (input) => Effect.sync(() => runtime.holdOutputUntilQuiet(input)),
      subscribe: (listener) =>
        Effect.sync(() => {
          runtime.on("event", listener);
          return () => {
            runtime.off("event", listener);
          };
        }),
      dispose: Effect.sync(() => runtime.dispose()),
    } satisfies TerminalManagerShape;
  }),
);
