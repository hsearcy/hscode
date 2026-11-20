import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { prepareManagedTerminalWrappers } from "./managedTerminalWrappers";

describe("managed terminal wrappers", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const tempDir of tempDirs.splice(0)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves the inherited CODEX_HOME", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hscode-codex-home-"));
    tempDirs.push(tempDir);
    const sourceBinDir = path.join(tempDir, "source-bin");
    const wrapperDir = path.join(tempDir, "wrappers");
    const inheritedCodexHome = path.join(tempDir, "inherited-codex-home");
    fs.mkdirSync(sourceBinDir);
    fs.mkdirSync(inheritedCodexHome);

    fs.writeFileSync(
      path.join(sourceBinDir, "codex"),
      '#!/bin/sh\nprintf "%s" "${CODEX_HOME:-}"\n',
      { mode: 0o755 },
    );

    const state = prepareManagedTerminalWrappers({
      baseEnv: { PATH: sourceBinDir },
      rootDir: wrapperDir,
      zshRootDir: path.join(tempDir, "zsh"),
    });
    fs.rmSync(state.hookScriptPath!);

    const output = execFileSync(path.join(wrapperDir, "codex"), {
      encoding: "utf8",
      env: { ...process.env, CODEX_HOME: inheritedCodexHome },
    });

    expect(output.endsWith(inheritedCodexHome)).toBe(true);
  });

  it("leaves CODEX_HOME unset when it was not inherited", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hscode-codex-home-"));
    tempDirs.push(tempDir);
    const sourceBinDir = path.join(tempDir, "source-bin");
    const wrapperDir = path.join(tempDir, "wrappers");
    fs.mkdirSync(sourceBinDir);

    fs.writeFileSync(
      path.join(sourceBinDir, "codex"),
      '#!/bin/sh\nprintf "%s" "${CODEX_HOME-unset}"\n',
      { mode: 0o755 },
    );

    const state = prepareManagedTerminalWrappers({
      baseEnv: { PATH: sourceBinDir },
      rootDir: wrapperDir,
      zshRootDir: path.join(tempDir, "zsh"),
    });
    fs.rmSync(state.hookScriptPath!);

    const output = execFileSync(path.join(wrapperDir, "codex"), {
      encoding: "utf8",
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "CODEX_HOME")),
    });

    expect(output.endsWith("unset")).toBe(true);
  });

  it("enables the current Codex hooks feature without the deprecated alias", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hscode-codex-hooks-"));
    tempDirs.push(tempDir);
    const sourceBinDir = path.join(tempDir, "source-bin");
    const wrapperDir = path.join(tempDir, "wrappers");
    fs.mkdirSync(sourceBinDir);

    fs.writeFileSync(path.join(sourceBinDir, "codex"), "#!/bin/sh\n", { mode: 0o755 });

    prepareManagedTerminalWrappers({
      baseEnv: { PATH: sourceBinDir },
      rootDir: wrapperDir,
      zshRootDir: path.join(tempDir, "zsh"),
    });

    const wrapper = fs.readFileSync(path.join(wrapperDir, "codex"), "utf8");
    expect(wrapper).toContain("--enable hooks");
    expect(wrapper).not.toContain("--enable codex_hooks");
  });

  it("forwards Codex SetThreadName operations as CLI metadata", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hscode-codex-title-"));
    tempDirs.push(tempDir);
    const sourceBinDir = path.join(tempDir, "source-bin");
    const wrapperDir = path.join(tempDir, "wrappers");
    fs.mkdirSync(sourceBinDir);

    const codexPath = path.join(sourceBinDir, "codex");
    fs.writeFileSync(codexPath, "#!/bin/sh\n", { mode: 0o755 });

    const state = prepareManagedTerminalWrappers({
      baseEnv: { PATH: sourceBinDir },
      rootDir: wrapperDir,
      zshRootDir: path.join(tempDir, "zsh"),
    });

    const wrapper = fs.readFileSync(path.join(wrapperDir, "codex"), "utf8");
    expect(wrapper).toContain(`*'"dir":"from_tui"'*'"kind":"op"'*'"SetThreadName"'*)`);
    expect(wrapper).toContain(`awk -F'"name":"'`);
    expect(wrapper).toContain('"summary":"%s"');
    expect(wrapper).toContain('_t3code_emit_title "$_t3code_thread_name"');

    const notifyHook = fs.readFileSync(state.hookScriptPath!, "utf8");
    expect(notifyHook).toContain('"$(_t3code_extract_event summary)"');
    execFileSync("sh", ["-n", path.join(wrapperDir, "codex")]);
    execFileSync("sh", ["-n", state.hookScriptPath!]);
  });

  describe("Claude notify hook signal mapping", () => {
    const HOOK_OSC = (eventType: string) => `]633;T3CODE_AGENT_EVENT=${eventType}`;

    function runNotifyHook(
      payload: Record<string, unknown>,
      options: {
        env?: Record<string, string>;
        mainThreadId?: string;
      } = {},
    ): string {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hscode-notify-hook-"));
      tempDirs.push(tempDir);
      const sourceBinDir = path.join(tempDir, "source-bin");
      fs.mkdirSync(sourceBinDir);
      fs.writeFileSync(path.join(sourceBinDir, "claude"), "#!/bin/sh\n", { mode: 0o755 });

      const state = prepareManagedTerminalWrappers({
        baseEnv: { PATH: sourceBinDir },
        rootDir: path.join(tempDir, "wrappers"),
        zshRootDir: path.join(tempDir, "zsh"),
      });

      const sinkPath = path.join(tempDir, "events.sink");
      fs.writeFileSync(sinkPath, "");
      const tuiLogPath = path.join(tempDir, "tui-session.jsonl");
      if (options.mainThreadId !== undefined) {
        fs.writeFileSync(`${tuiLogPath}.main-thread-id`, options.mainThreadId);
      }
      execFileSync("sh", [state.hookScriptPath!], {
        input: JSON.stringify(payload),
        env: {
          ...process.env,
          // Tests often run inside a managed HS Code terminal whose hook
          // identity would otherwise leak into the notify script (Claude Stop
          // payloads growing a Grok CLI_META line, etc.).
          T3CODE_TERMINAL_CLI_KIND: "",
          GROK_SESSION_ID: "",
          GROK_HOOK_EVENT: "",
          T3CODE_TERMINAL_EVENT_SINK: sinkPath,
          CODEX_TUI_SESSION_LOG_PATH: tuiLogPath,
          ...options.env,
        },
      });
      return fs.readFileSync(sinkPath, "utf8");
    }

    it("emits an attention signal for permission-prompt Notifications", () => {
      const sink = runNotifyHook({
        hook_event_name: "Notification",
        message: "Claude needs your permission to use Bash",
      });
      expect(sink).toContain(HOOK_OSC("PermissionRequest"));
    });

    it("emits an attention signal for PermissionRequest hook events", () => {
      const sink = runNotifyHook({ hook_event_name: "PermissionRequest" });
      expect(sink).toContain(HOOK_OSC("PermissionRequest"));
    });

    it("drops the 60s idle waiting-for-input Notification instead of paging attention", () => {
      // Claude fires Notification("Claude is waiting for your input") 60s after
      // a turn ends. Mapping it to PermissionRequest bounced every idle thread
      // review → attention and paged webhook subscribers with nothing to do.
      const sink = runNotifyHook({
        hook_event_name: "Notification",
        message: "Claude is waiting for your input",
      });
      expect(sink).not.toContain("T3CODE_AGENT_EVENT=");
    });

    it("does not treat SessionStart (startup, resume, or compact) as a turn start", () => {
      // Regression: mapping SessionStart → Start parked every resumed Claude
      // session in "running" with no matching Stop, so idle-sleep never fired.
      // SessionStart still forwards CLI metadata (session id / title / cwd).
      for (const source of ["startup", "resume", "compact"]) {
        const sink = runNotifyHook({
          hook_event_name: "SessionStart",
          source,
          session_id: "claude-session-1",
        });
        expect(sink).not.toContain("T3CODE_AGENT_EVENT=");
        expect(sink).toContain("T3CODE_CLI_META=");
      }
    });

    it("still emits a review signal for Stop hook events", () => {
      const sink = runNotifyHook({ hook_event_name: "Stop" });
      expect(sink).toContain(HOOK_OSC("Stop"));
    });

    it("forwards thread id and cwd from Codex agent-turn-complete payloads", () => {
      // Codex's notify payload uses hyphenated keys and is the only channel
      // that survives TUI log format drift — it must keep session-resume ids
      // and worktree following alive on its own.
      const sink = runNotifyHook({
        type: "agent-turn-complete",
        "thread-id": "019fa834-3ef8-76c1-a426-d281024a82df",
        "turn-id": "turn-1",
        cwd: "/home/user/repo/.worktrees/feature",
        "last-assistant-message": "done",
      });
      expect(sink).toContain(HOOK_OSC("Stop"));
      const metaLine = sink.split("\n").find((line) => line.includes("T3CODE_CLI_META="));
      expect(metaLine).toBeDefined();
      const encoded = /T3CODE_CLI_META=([A-Za-z0-9+/=]+)/.exec(metaLine!)?.[1];
      expect(encoded).toBeDefined();
      const meta = JSON.parse(Buffer.from(encoded!, "base64").toString("utf8"));
      expect(meta).toMatchObject({
        cliKind: "codex",
        sessionId: "019fa834-3ef8-76c1-a426-d281024a82df",
        cwd: "/home/user/repo/.worktrees/feature",
      });
    });

    it("drops subagent turn completions whose thread-id differs from the terminal's", () => {
      // Regression (2026-07-29): Codex fires notify for reviewer/subagent
      // threads too. Their Stops flipped the parent thread to review mid-turn
      // (spurious completion webhooks at 15:24/15:29Z) and their CliMeta
      // overwrote the persisted resume session id with a subagent id.
      const sink = runNotifyHook(
        {
          type: "agent-turn-complete",
          "thread-id": "019fae7f-0667-7c03-a81e-27fb5ab201cd",
          cwd: "/home/user/repo",
        },
        { mainThreadId: "019fa834-3ef8-76c1-a426-d281024a82df" },
      );
      expect(sink).toBe("");
    });

    it("still forwards the terminal's own turn completions when the main-thread file matches", () => {
      const sink = runNotifyHook(
        {
          type: "agent-turn-complete",
          "thread-id": "019fa834-3ef8-76c1-a426-d281024a82df",
          cwd: "/home/user/repo",
        },
        { mainThreadId: "019fa834-3ef8-76c1-a426-d281024a82df" },
      );
      expect(sink).toContain(HOOK_OSC("Stop"));
      expect(sink).toContain("T3CODE_CLI_META=");
    });

    it("fails open when the recorded main-thread id file is empty", () => {
      const sink = runNotifyHook(
        {
          type: "agent-turn-complete",
          "thread-id": "019fae7f-0667-7c03-a81e-27fb5ab201cd",
          cwd: "/home/user/repo",
        },
        { mainThreadId: "" },
      );
      expect(sink).toContain(HOOK_OSC("Stop"));
    });

    it("fails open when CODEX_TUI_SESSION_LOG_PATH is unset (unmanaged session)", () => {
      const sink = runNotifyHook(
        {
          type: "agent-turn-complete",
          "thread-id": "019fae7f-0667-7c03-a81e-27fb5ab201cd",
          cwd: "/home/user/repo",
        },
        { env: { CODEX_TUI_SESSION_LOG_PATH: "" } },
      );
      expect(sink).toContain(HOOK_OSC("Stop"));
    });

    it("fails open when no main-thread id has been recorded (dead watcher)", () => {
      // The notify channel is the resilience path for TUI-log drift; if the
      // watcher never recorded an id, keep forwarding rather than going
      // silent (at the cost of possible subagent noise).
      const sink = runNotifyHook({
        type: "agent-turn-complete",
        "thread-id": "019fae7f-0667-7c03-a81e-27fb5ab201cd",
        cwd: "/home/user/repo",
      });
      expect(sink).toContain(HOOK_OSC("Stop"));
    });

    it("leaves Claude payloads unaffected by the Codex thread-id filter", () => {
      const sink = runNotifyHook(
        { hook_event_name: "Stop", session_id: "claude-session-1" },
        { mainThreadId: "019fa834-3ef8-76c1-a426-d281024a82df" },
      );
      expect(sink).toContain(HOOK_OSC("Stop"));
    });

    it("emits only Claude CLI metadata for Claude Stop payloads", () => {
      // A realistic Claude Stop carries session_id (snake case) and no
      // thread-id, so exactly one meta line must appear — the Claude one.
      const sink = runNotifyHook({ hook_event_name: "Stop", session_id: "claude-session-1" });
      const metaLines = sink.split("\n").filter((line) => line.includes("T3CODE_CLI_META="));
      expect(metaLines).toHaveLength(1);
      const encoded = /T3CODE_CLI_META=([A-Za-z0-9+/=]+)/.exec(metaLines[0]!)?.[1];
      const meta = JSON.parse(Buffer.from(encoded!, "base64").toString("utf8"));
      expect(meta).toMatchObject({ cliKind: "claude", sessionId: "claude-session-1" });
    });

    it("maps Grok camelCase UserPromptSubmit to Start and forwards session meta", () => {
      const sink = runNotifyHook({
        hookEventName: "user_prompt_submit",
        sessionId: "grok-session-1",
        cwd: "/home/user/repo",
      });
      expect(sink).toContain(HOOK_OSC("Start"));
      const metaLine = sink.split("\n").find((line) => line.includes("T3CODE_CLI_META="));
      const encoded = /T3CODE_CLI_META=([A-Za-z0-9+/=]+)/.exec(metaLine!)?.[1];
      const meta = JSON.parse(Buffer.from(encoded!, "base64").toString("utf8"));
      expect(meta).toMatchObject({
        cliKind: "grok",
        sessionId: "grok-session-1",
        cwd: "/home/user/repo",
      });
    });

    it("maps Grok stop events to Stop and ignores subagent stops", () => {
      const sink = runNotifyHook({
        hookEventName: "stop",
        sessionId: "grok-session-1",
        cwd: "/home/user/repo",
      });
      expect(sink).toContain(HOOK_OSC("Stop"));

      const subagentSink = runNotifyHook({
        hookEventName: "stop",
        sessionId: "grok-subagent-1",
        subagentType: "explore",
        cwd: "/home/user/repo",
      });
      expect(subagentSink).toBe("");
    });

    it("pages Grok permission_prompt notifications and drops idle_prompt", () => {
      const permissionSink = runNotifyHook({
        hookEventName: "notification",
        notificationType: "permission_prompt",
      });
      expect(permissionSink).toContain(HOOK_OSC("PermissionRequest"));

      const idleSink = runNotifyHook({
        hookEventName: "notification",
        notificationType: "idle_prompt",
      });
      expect(idleSink).not.toContain("T3CODE_AGENT_EVENT=");
    });

    it("maps Antigravity lifecycle hooks to Start/Stop and forwards conversationId meta", () => {
      const startSink = runNotifyHook({
        hookEventName: "PreInvocation",
        conversationId: "ec33ebf9-0cba-4100-8142-c61503f6c587",
        cwd: "/home/user/repo",
      });
      expect(startSink).toContain(HOOK_OSC("Start"));
      const metaLine = startSink.split("\n").find((line) => line.includes("T3CODE_CLI_META="));
      const encoded = /T3CODE_CLI_META=([A-Za-z0-9+/=]+)/.exec(metaLine!)?.[1];
      const meta = JSON.parse(Buffer.from(encoded!, "base64").toString("utf8"));
      expect(meta).toMatchObject({
        cliKind: "antigravity",
        sessionId: "ec33ebf9-0cba-4100-8142-c61503f6c587",
        cwd: "/home/user/repo",
      });

      const sessionStartSink = runNotifyHook({
        hookEventName: "SessionStart",
        conversationId: "ec33ebf9-0cba-4100-8142-c61503f6c587",
        cwd: "/home/user/repo",
      });
      expect(sessionStartSink).not.toContain("T3CODE_AGENT_EVENT=");
      expect(sessionStartSink).toContain("T3CODE_CLI_META=");

      const stopSink = runNotifyHook({
        hookEventName: "Stop",
        conversationId: "ec33ebf9-0cba-4100-8142-c61503f6c587",
        cwd: "/home/user/repo",
      });
      expect(stopSink).toContain(HOOK_OSC("Stop"));
    });
  });

  it("emits Start for submitted turns in the current Codex TUI log format", () => {
    // Newer Codex TUIs log no '"kind":"codex_event"' lines at all, so the
    // task_started/exec_command_begin patterns stopped matching and Start
    // signals vanished — sessions stuck in "review" while the agent worked.
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hscode-codex-user-turn-"));
    tempDirs.push(tempDir);
    const sourceBinDir = path.join(tempDir, "source-bin");
    const wrapperDir = path.join(tempDir, "wrappers");
    fs.mkdirSync(sourceBinDir);
    fs.writeFileSync(path.join(sourceBinDir, "codex"), "#!/bin/sh\n", { mode: 0o755 });

    prepareManagedTerminalWrappers({
      baseEnv: { PATH: sourceBinDir },
      rootDir: wrapperDir,
      zshRootDir: path.join(tempDir, "zsh"),
    });

    const userTurnPattern = `*'"dir":"from_tui"'*'"kind":"op"'*'"UserTurn"'*`;
    const wrapper = fs.readFileSync(path.join(wrapperDir, "codex"), "utf8");
    expect(wrapper).toContain(`${userTurnPattern})`);
    // The watcher must record the terminal's own thread id so the notify hook
    // can drop subagent completions carrying foreign thread-ids. Assert the
    // write sits inside _t3code_emit_session_id AFTER the id assignment (a
    // reorder would record stale/empty ids), and that it is atomic
    // (write-then-rename) so a concurrent notify hook never reads a
    // truncated id.
    const emitterStart = wrapper.indexOf("_t3code_emit_session_id() {");
    const idAssignment = wrapper.indexOf(
      '_t3code_session_id="$_t3code_new_session_id"',
      emitterStart,
    );
    const tmpWrite = wrapper.indexOf(
      '> "${CODEX_TUI_SESSION_LOG_PATH}.main-thread-id.tmp"',
      emitterStart,
    );
    const rename = wrapper.indexOf(
      'mv -f "${CODEX_TUI_SESSION_LOG_PATH}.main-thread-id.tmp" "${CODEX_TUI_SESSION_LOG_PATH}.main-thread-id"',
      emitterStart,
    );
    expect(emitterStart).toBeGreaterThan(-1);
    expect(idAssignment).toBeGreaterThan(emitterStart);
    expect(tmpWrite).toBeGreaterThan(idAssignment);
    expect(rename).toBeGreaterThan(tmpWrite);
    // Replay the log from line one — `-n 0` could attach after the session-id
    // lines and leave the filter permanently inert.
    expect(wrapper).toContain('tail -n +1 -F "$_t3code_log"');
    // The UserTurn payload also carries the turn-context cwd — the only cwd
    // signal left in this log format (exec events are no longer logged).
    expect(wrapper).toContain('_t3code_emit_cwd "$_t3code_user_turn_cwd"');
    execFileSync("sh", ["-n", path.join(wrapperDir, "codex")]);

    // Prove the glob matches a real line from the current log format (sampled
    // from a live Codex session on 2026-07-28).
    const sampleLine =
      '{"ts":"2026-07-28T14:49:11.974Z","dir":"from_tui","kind":"op","payload":{"UserTurn":{"items":[{"type":"text","text":"What is the next performance fix?","text_elements":[]}],"cwd":"/home/user/repo"}}}';
    const matched = execFileSync(
      "sh",
      ["-c", `case "$1" in ${userTurnPattern}) echo match;; *) echo miss;; esac`, "sh", sampleLine],
      { encoding: "utf8" },
    ).trim();
    expect(matched).toBe("match");

    // And run the actual cwd extraction the wrapper performs against the same
    // sample — a broken awk field separator must fail here, not in production.
    const extracted = execFileSync(
      "sh",
      [
        "-c",
        `printf '%s\n' "$1" | awk -F'"cwd":"' 'NF > 1 { value=$NF; sub(/".*/, "", value); print value; exit }'`,
        "sh",
        sampleLine,
      ],
      { encoding: "utf8" },
    ).trim();
    expect(extracted).toBe("/home/user/repo");
  });

  it("forwards session ids from the current Codex TUI log format", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hscode-codex-session-id-"));
    tempDirs.push(tempDir);
    const sourceBinDir = path.join(tempDir, "source-bin");
    const wrapperDir = path.join(tempDir, "wrappers");
    fs.mkdirSync(sourceBinDir);
    fs.writeFileSync(path.join(sourceBinDir, "codex"), "#!/bin/sh\n", { mode: 0o755 });

    prepareManagedTerminalWrappers({
      baseEnv: { PATH: sourceBinDir },
      rootDir: wrapperDir,
      zshRootDir: path.join(tempDir, "zsh"),
    });

    const wrapper = fs.readFileSync(path.join(wrapperDir, "codex"), "utf8");
    expect(wrapper).toContain(
      `*'"dir":"to_tui"'*'"kind":"app_event"'*'thread_id: ThreadId { uuid: '*)`,
    );
    expect(wrapper).toContain(`awk -F'thread_id: ThreadId { uuid: '`);
    expect(wrapper).toContain('_t3code_emit_session_id "$_t3code_new_session_id"');
  });

  it("wraps grok as a passthrough managed command", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hscode-grok-wrapper-"));
    tempDirs.push(tempDir);
    const sourceBinDir = path.join(tempDir, "source-bin");
    const wrapperDir = path.join(tempDir, "wrappers");
    const grokHome = path.join(tempDir, "grok-home");
    fs.mkdirSync(sourceBinDir);
    fs.writeFileSync(path.join(sourceBinDir, "grok"), '#!/bin/sh\nprintf "grok-ok %s" "$*"\n', {
      mode: 0o755,
    });

    const state = prepareManagedTerminalWrappers({
      baseEnv: { PATH: sourceBinDir },
      rootDir: wrapperDir,
      zshRootDir: path.join(tempDir, "zsh"),
    });

    expect(state.targetPathByCliKind.grok).toBe(path.join(sourceBinDir, "grok"));
    const wrapper = fs.readFileSync(path.join(wrapperDir, "grok"), "utf8");
    expect(wrapper).toContain("T3CODE_TERMINAL_CLI_KIND='grok'");
    expect(wrapper).toContain("plugins/hscode-terminal");
    expect(wrapper).not.toContain("--settings");
    expect(wrapper).not.toContain("--enable hooks");
    expect(fs.existsSync(path.join(wrapperDir, "grok-plugin", "hooks", "hooks.json"))).toBe(true);

    const output = execFileSync(path.join(wrapperDir, "grok"), ["--resume", "abc"], {
      encoding: "utf8",
      env: { ...process.env, GROK_HOME: grokHome, HOME: tempDir },
    });
    expect(output).toContain("grok-ok --resume abc");
    expect(fs.lstatSync(path.join(grokHome, "plugins", "hscode-terminal")).isSymbolicLink()).toBe(
      true,
    );
  });

  it("wraps agy as a managed Antigravity command and emits valid JSON hook responses", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hscode-agy-wrapper-"));
    tempDirs.push(tempDir);
    const sourceBinDir = path.join(tempDir, "source-bin");
    const wrapperDir = path.join(tempDir, "wrappers");
    const geminiConfigDir = path.join(tempDir, "gemini-config");
    fs.mkdirSync(sourceBinDir);
    fs.writeFileSync(path.join(sourceBinDir, "agy"), '#!/bin/sh\nprintf "agy-ok %s" "$*"\n', {
      mode: 0o755,
    });

    const state = prepareManagedTerminalWrappers({
      baseEnv: { PATH: sourceBinDir },
      rootDir: wrapperDir,
      zshRootDir: path.join(tempDir, "zsh"),
    });

    expect(state.targetPathByCliKind.antigravity).toBe(path.join(sourceBinDir, "agy"));
    const wrapper = fs.readFileSync(path.join(wrapperDir, "agy"), "utf8");
    expect(wrapper).toContain("T3CODE_TERMINAL_CLI_KIND='antigravity'");
    expect(wrapper).toContain("plugins/hscode-terminal");
    expect(fs.existsSync(path.join(wrapperDir, "antigravity-plugin", "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(wrapperDir, "antigravity-plugin", "hooks.json"))).toBe(true);
    execFileSync("sh", ["-n", path.join(wrapperDir, "agy")]);
    execFileSync("sh", ["-n", state.hookScriptPath!]);

    const output = execFileSync(path.join(wrapperDir, "agy"), ["--conversation", "abc"], {
      encoding: "utf8",
      env: { ...process.env, GEMINI_CONFIG_DIR: geminiConfigDir, HOME: tempDir },
    });
    expect(output).toContain("agy-ok --conversation abc");
    expect(
      fs.lstatSync(path.join(geminiConfigDir, "plugins", "hscode-terminal")).isSymbolicLink(),
    ).toBe(true);

    // Outside HS Code terminals, Antigravity hooks must still return valid JSON on stdout.
    const hookStdout = execFileSync("sh", [state.hookScriptPath!], {
      encoding: "utf8",
      input: JSON.stringify({
        hookEventName: "Stop",
        conversationId: "ec33ebf9-0cba-4100-8142-c61503f6c587",
        cwd: "/repo",
      }),
      env: {
        ...process.env,
        T3CODE_TERMINAL_EVENT_SINK: "",
        T3CODE_TERMINAL_CLI_KIND: "",
        T3CODE_TERMINAL_TTY: "",
      },
    });
    expect(JSON.parse(hookStdout)).toEqual({});
  });
});
