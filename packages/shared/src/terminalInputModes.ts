/**
 * DEC private modes that make the *terminal* send reports to the process
 * (mouse tracking and focus reporting).
 *
 * These modes are a property of the live process, never of the scrollback.
 * Replaying recorded output that enabled them leaves the emulator reporting
 * to a process that never asked — a shell prompt then echoes every pointer
 * move as `^[[<35;12;34M` garbage until the terminal is discarded.
 */
export const TERMINAL_INPUT_REPORTING_MODES: readonly number[] = [
  1000, // X11 mouse: button press/release
  1001, // hilite mouse tracking
  1002, // button-event tracking (drag)
  1003, // any-event tracking (motion)
  1004, // focus in/out reporting
  1005, // UTF-8 extended coordinates
  1006, // SGR extended coordinates
  1015, // urxvt extended coordinates
  1016, // SGR pixel coordinates
];

const INPUT_REPORTING_MODE_SET = new Set(TERMINAL_INPUT_REPORTING_MODES);

/**
 * `CSI ? <modes> l` for every input-reporting mode, to force a known-quiet
 * state after replaying recorded output.
 */
export const TERMINAL_INPUT_REPORTING_RESET_SEQUENCE = `\u001b[?${TERMINAL_INPUT_REPORTING_MODES.join(
  ";",
)}l`;

/**
 * True for a `CSI ? <modes> h|l` sequence whose parameters are all
 * input-reporting modes. Mixed sequences are left alone so unrelated modes
 * (cursor visibility, alternate screen) keep their meaning.
 *
 * @param body CSI parameter bytes, without the leading `ESC [` or final byte.
 * @param finalByte The CSI final byte.
 */
export function isTerminalInputReportingModeSequence(body: string, finalByte: string): boolean {
  if (finalByte !== "h" && finalByte !== "l") return false;
  if (!body.startsWith("?")) return false;
  const params = body.slice(1).split(";");
  if (params.length === 0) return false;
  return params.every((param) => {
    if (!/^[0-9]+$/.test(param)) return false;
    return INPUT_REPORTING_MODE_SET.has(Number.parseInt(param, 10));
  });
}

// Automated responses emitted by a terminal emulator (xterm.js) to TUI probes
// or focus changes — never real user keystrokes.
const TERMINAL_CONTROL_RESPONSE_TOKEN = [
  // DECRPM mode report: CSI [?] Ps ; Pm $ y
  "\\u001b\\[\\??[0-9]+;[0-9]+\\$y",
  // Cursor Position Report: CSI [?] row ; col R
  "\\u001b\\[\\??[0-9]+;[0-9]+R",
  // Primary / Secondary / Tertiary Device Attributes: CSI (?|>|=) params c
  "\\u001b\\[[?>=][0-9;]*c",
  // Device Status Report OK / malfunction: CSI 0 n | CSI 3 n
  "\\u001b\\[[03]n",
  // Kitty keyboard protocol query response: CSI ? flags u
  "\\u001b\\[\\?[0-9]*u",
  // Focus in / focus out report (DEC private mode 1004): CSI I | CSI O
  "\\u001b\\[[IO]",
  // OSC color / capability response: OSC Ps ; payload (BEL | ST)
  "\\u001b\\][0-9]+;[^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)",
  // DCS response (XTVERSION, DECRQSS, etc.): DCS payload (ST | BEL)
  "\\u001bP[^\\u001b\\u0007]*(?:\\u001b\\\\|\\u0007)",
].join("|");

const TERMINAL_CONTROL_RESPONSE_ONLY_PATTERN = new RegExp(
  `^(?:${TERMINAL_CONTROL_RESPONSE_TOKEN})+$`,
);

/**
 * True when `data` consists exclusively of automated terminal emulator query
 * responses or focus reports (never user typing). Used to avoid cancelling an
 * active resume hold or scrollback trim when xterm replies to CLI startup
 * probes (e.g. `agy`'s DECRQM / OSC 11 / Kitty queries).
 */
export function isTerminalControlResponse(data: string): boolean {
  if (data.length === 0 || !data.includes("\u001b")) return false;
  return TERMINAL_CONTROL_RESPONSE_ONLY_PATTERN.test(data);
}

// Non-printing terminal capability queries emitted by TUIs on startup.
const TERMINAL_QUERY_SEQUENCE_PATTERN = new RegExp(
  [
    // DECRQM mode request: CSI [?] Ps $ p
    "\\u001b\\[\\??[0-9]+\\$p",
    // OSC color / capability query: OSC Ps ; ? (BEL | ST)
    "\\u001b\\][0-9]+;\\?(?:\\u0007|\\u001b\\\\)",
    // DSR status / cursor position query: CSI [?] 5|6 n
    "\\u001b\\[\\??[56]n",
    // Primary / Secondary Device Attributes query: CSI [0] c | CSI > [0] c
    "\\u001b\\[(?:0?c|>[0-9]*c)",
    // XTVERSION query: CSI > [0] q
    "\\u001b\\[>0?q",
    // Kitty keyboard flags query: CSI ? u
    "\\u001b\\[\\?u",
  ].join("|"),
  "g",
);

/**
 * Split pure non-printing terminal capability queries out of a PTY output
 * chunk. While a resume hold is active, the server forwards `queries`
 * immediately so xterm.js answers them without stalling the CLI on probe
 * timeouts, and keeps `remainder` in the hold buffer so the queries are not
 * re-issued when the hold flushes.
 */
export function splitTerminalQuerySequences(data: string): {
  queries: string;
  remainder: string;
} {
  if (data.length === 0 || !data.includes("\u001b")) {
    return { queries: "", remainder: data };
  }
  const queryParts: string[] = [];
  const remainderParts: string[] = [];
  let lastIndex = 0;
  TERMINAL_QUERY_SEQUENCE_PATTERN.lastIndex = 0;
  let match = TERMINAL_QUERY_SEQUENCE_PATTERN.exec(data);
  while (match !== null) {
    if (match.index > lastIndex) {
      remainderParts.push(data.slice(lastIndex, match.index));
    }
    queryParts.push(match[0]);
    lastIndex = match.index + match[0].length;
    match = TERMINAL_QUERY_SEQUENCE_PATTERN.exec(data);
  }
  if (queryParts.length === 0) {
    return { queries: "", remainder: data };
  }
  if (lastIndex < data.length) {
    remainderParts.push(data.slice(lastIndex));
  }
  return {
    queries: queryParts.join(""),
    remainder: remainderParts.join(""),
  };
}
