// FILE: terminalRuntime.ts
// Purpose: Own the long-lived xterm runtime lifecycle behind the terminal runtime registry.
// Layer: Terminal runtime infrastructure

import { CanvasAddon } from "@xterm/addon-canvas";
import { ClipboardAddon } from "@xterm/addon-clipboard";
import { FitAddon } from "@xterm/addon-fit";
import { ImageAddon } from "@xterm/addon-image";
import { SearchAddon } from "@xterm/addon-search";
import { LigaturesAddon } from "@xterm/addon-ligatures";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import {
  defaultTerminalTitleForCliKind,
  consumeTerminalIdentityInput,
  deriveTerminalOutputIdentity,
} from "@t3tools/shared/terminalThreads";
import {
  isTerminalControlResponse,
  splitTerminalQuerySequences,
  TERMINAL_INPUT_REPORTING_RESET_SEQUENCE,
} from "@t3tools/shared/terminalInputModes";
import { Terminal } from "@xterm/xterm";

import { readNativeApi } from "~/nativeApi";
import { suppressQueryResponses } from "~/lib/suppressQueryResponses";

import { openFileLink } from "../../editorPreferences";
import { isTerminalClearShortcut, terminalNavigationShortcutData } from "../../keybindings";
import {
  collectWrappedTerminalLinkLine,
  extractTerminalLinks,
  isTerminalLinkActivation,
  resolvePathLinkTarget,
  resolveWrappedTerminalLinkRange,
  wrappedTerminalLinkRangeIntersectsBufferLine,
} from "../../terminal-links";
import {
  getTerminalFontFamily,
  terminalThemeFromApp,
  writeSystemMessage,
} from "./terminalRuntimeAppearance";
import { createTerminalExternalLinkHandler } from "./terminalExternalLinks";
import { terminalEventDispatcher } from "./terminalEventDispatcher";
import type {
  TerminalRuntimeConfig,
  TerminalRuntimeEntry,
  TerminalRuntimeViewState,
} from "./terminalRuntimeTypes";

// The DOM renderer has its own problems — selection paints
// off-by-one against word boundaries (the first character of a selected
// run vanishes both visually and in the clipboard) and doesn't avoid the
// rightmost-column clipping we tried to fix with scrollbar-gutter. WebGL/
// Canvas were dropped previously to chase Ink-based TUI redraw artifacts,
// but that swap didn't fix the original artifacts either, so we're back to
// the cell-based renderers and will address the TUI artifacts at the source
// (write batching / refresh scheduling) instead of by changing renderer.
const ENABLE_TERMINAL_WEBGL = true;
const VISUAL_RESIZE_MIN_INTERVAL_MS = 64;
const WRITE_BATCH_SIZE_LIMIT = 262_144;
const WRITE_BATCH_MAX_LATENCY_MS = 50;
/** Lines of scrollback kept per terminal. */
const TERMINAL_SCROLLBACK_LINES = 5_000;
/**
 * Quiet period after a wake before the resumed CLI's transcript repaint is
 * dropped from scrollback.
 */
const RESUME_TRIM_SETTLE_MS = 800;
/** Upper bound on the wake window, so a busy session is never trimmed late. */
const RESUME_TRIM_MAX_MS = 30_000;

// Once WebGL fails, skip it for subsequent terminals in this renderer process.
// Canvas is the next-best fallback; only drop to DOM if both fail (which keeps
// xterm functional even on environments without GPU/2D-canvas access).
let suggestedRendererType: "webgl" | "canvas" | "dom" | undefined;

function clearBackendResizeTimer(entry: TerminalRuntimeEntry): void {
  if (entry.resizeDispatchTimer !== null) {
    window.clearTimeout(entry.resizeDispatchTimer);
    entry.resizeDispatchTimer = null;
  }
}

function clearPendingWrites(entry: TerminalRuntimeEntry): void {
  if (entry.writeRafHandle !== null) {
    window.cancelAnimationFrame(entry.writeRafHandle);
    entry.writeRafHandle = null;
  }
  if (entry.writeFlushTimeout !== null) {
    window.clearTimeout(entry.writeFlushTimeout);
    entry.writeFlushTimeout = null;
  }
  entry.pendingWrites.length = 0;
  entry.pendingWriteLength = 0;
}

function clearDeferredWrites(entry: TerminalRuntimeEntry): void {
  entry.deferredWrites.length = 0;
  entry.deferredWriteLength = 0;
}

function flushPendingWrites(entry: TerminalRuntimeEntry): void {
  if (entry.writeRafHandle !== null) {
    window.cancelAnimationFrame(entry.writeRafHandle);
    entry.writeRafHandle = null;
  }
  if (entry.writeFlushTimeout !== null) {
    window.clearTimeout(entry.writeFlushTimeout);
    entry.writeFlushTimeout = null;
  }
  if (entry.pendingWrites.length === 0) {
    entry.pendingWriteLength = 0;
    return;
  }
  const combined = entry.pendingWrites.join("");
  entry.pendingWrites.length = 0;
  entry.pendingWriteLength = 0;
  entry.terminal.write(combined);
}

function deferWrite(entry: TerminalRuntimeEntry, data: string): void {
  entry.deferredWrites.push(data);
  entry.deferredWriteLength += data.length;
}

function flushDeferredWrites(entry: TerminalRuntimeEntry): void {
  if (entry.deferredWrites.length === 0) {
    entry.deferredWriteLength = 0;
    return;
  }

  const combined = entry.deferredWrites.join("");
  clearDeferredWrites(entry);
  if (entry.resumeTrimDeadline > 0) {
    entry.resumeTrimSawOutput = true;
    scheduleResumeTrim(entry);
  }
  scheduleWrite(entry, combined);
}

function scheduleWrite(entry: TerminalRuntimeEntry, data: string): void {
  entry.pendingWrites.push(data);
  entry.pendingWriteLength += data.length;

  if (entry.pendingWriteLength >= WRITE_BATCH_SIZE_LIMIT) {
    flushPendingWrites(entry);
    return;
  }

  if (entry.writeRafHandle === null) {
    entry.writeRafHandle = window.requestAnimationFrame(() => {
      entry.writeRafHandle = null;
      flushPendingWrites(entry);
    });
  }
  if (entry.writeFlushTimeout === null) {
    entry.writeFlushTimeout = window.setTimeout(() => {
      entry.writeFlushTimeout = null;
      flushPendingWrites(entry);
    }, WRITE_BATCH_MAX_LATENCY_MS);
  }
}

function flushPendingResize(entry: TerminalRuntimeEntry): void {
  const api = readNativeApi();
  const pendingResize = entry.pendingResize;
  if (!api || !pendingResize) return;

  entry.pendingResize = null;
  entry.lastSentResize = pendingResize;
  void api.terminal
    .resize({
      threadId: entry.threadId,
      terminalId: entry.terminalId,
      cols: pendingResize.cols,
      rows: pendingResize.rows,
    })
    .catch(() => {
      const current = entry.lastSentResize;
      if (current && current.cols === pendingResize.cols && current.rows === pendingResize.rows) {
        entry.lastSentResize = null;
      }
    });
}

function queueBackendResize(entry: TerminalRuntimeEntry, cols: number, rows: number): void {
  const lastSentResize = entry.lastSentResize;
  if (lastSentResize && lastSentResize.cols === cols && lastSentResize.rows === rows) {
    return;
  }
  // Dispatch immediately. Any debounce here opens a window where xterm
  // has been resized to the new dimensions but the PTY (and therefore the
  // inner CLI's view of cols/rows) is still at the old size — Claude
  // redraws for the old layout while xterm renders at the new one and
  // the buffer ends up with interleaved frame fragments. The upstream
  // ResizeObserver path already throttles at VISUAL_RESIZE_MIN_INTERVAL_MS,
  // and the no-change guard above prevents duplicate sends, so firing
  // straight through here doesn't spam the backend.
  clearBackendResizeTimer(entry);
  entry.pendingResize = { cols, rows };
  flushPendingResize(entry);
}

function runTerminalResize(
  entry: TerminalRuntimeEntry,
  options?: { clearTextureAtlas?: boolean; refresh?: boolean; dispatchBackend?: boolean },
): void {
  if (!entry.container || !entry.viewState.isVisible) return;

  const { clearTextureAtlas = false, refresh = false, dispatchBackend = true } = options ?? {};
  const wasAtBottom = entry.terminal.buffer.active.viewportY >= entry.terminal.buffer.active.baseY;

  if (clearTextureAtlas) {
    (
      entry.webglAddon as unknown as {
        clearTextureAtlas?: () => void;
      } | null
    )?.clearTextureAtlas?.();
    (
      entry.canvasAddon as unknown as {
        clearTextureAtlas?: () => void;
      } | null
    )?.clearTextureAtlas?.();
  }

  entry.fitAddon.fit();
  if (wasAtBottom) {
    entry.terminal.scrollToBottom();
  }
  if (dispatchBackend) {
    queueBackendResize(entry, entry.terminal.cols, entry.terminal.rows);
  }
  if (refresh) {
    entry.terminal.refresh(0, Math.max(0, entry.terminal.rows - 1));
  }
}

function cancelScheduledVisualResize(entry: TerminalRuntimeEntry): void {
  if (entry.visualResizeFrame !== null) {
    window.cancelAnimationFrame(entry.visualResizeFrame);
    entry.visualResizeFrame = null;
  }
  if (entry.visualResizeTimer !== null) {
    window.clearTimeout(entry.visualResizeTimer);
    entry.visualResizeTimer = null;
  }
}

function scheduleVisualResize(entry: TerminalRuntimeEntry): void {
  if (!entry.viewState.isVisible || entry.visualResizeTimer !== null) {
    return;
  }

  const now = Date.now();
  const remaining = Math.max(0, VISUAL_RESIZE_MIN_INTERVAL_MS - (now - entry.lastVisualResizeAt));

  const run = () => {
    entry.visualResizeTimer = null;
    if (entry.visualResizeFrame !== null) {
      window.cancelAnimationFrame(entry.visualResizeFrame);
    }
    entry.visualResizeFrame = window.requestAnimationFrame(() => {
      entry.visualResizeFrame = null;
      entry.lastVisualResizeAt = Date.now();
      runTerminalResize(entry);
    });
  };

  if (remaining === 0) {
    run();
    return;
  }

  entry.visualResizeTimer = window.setTimeout(run, remaining);
}

function startVisibilityRecovery(entry: TerminalRuntimeEntry): void {
  if (!entry.container || !entry.viewState.isVisible || entry.visibilityCleanup) {
    return;
  }

  let recoveryFrame = 0;
  let throttleTimer: number | null = null;
  let lastRunAt = 0;
  const RECOVERY_THROTTLE_MS = 120;

  const runRecovery = () => {
    const mount = entry.container;
    if (!mount) return;
    if (!mount.isConnected) return;

    const style = window.getComputedStyle(mount);
    if (style.display === "none" || style.visibility === "hidden") {
      return;
    }
    const rect = mount.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) {
      return;
    }

    cancelScheduledVisualResize(entry);
    entry.lastVisualResizeAt = Date.now();
    runTerminalResize(entry, {
      clearTextureAtlas: true,
      refresh: true,
    });
  };

  const scheduleRecovery = () => {
    if (recoveryFrame !== 0) return;

    recoveryFrame = window.requestAnimationFrame(() => {
      recoveryFrame = 0;
      const now = Date.now();
      if (now - lastRunAt < RECOVERY_THROTTLE_MS) {
        const remaining = RECOVERY_THROTTLE_MS - (now - lastRunAt);
        if (throttleTimer !== null) {
          window.clearTimeout(throttleTimer);
        }
        throttleTimer = window.setTimeout(() => {
          throttleTimer = null;
          scheduleRecovery();
        }, remaining + 1);
        return;
      }
      lastRunAt = now;
      runRecovery();
    });
  };

  const handleVisibilityChange = () => {
    if (document.hidden) return;
    scheduleRecovery();
  };
  const handleWindowFocus = () => {
    scheduleRecovery();
  };

  document.addEventListener("visibilitychange", handleVisibilityChange);
  window.addEventListener("focus", handleWindowFocus);
  entry.visibilityCleanup = () => {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    window.removeEventListener("focus", handleWindowFocus);
    if (recoveryFrame !== 0) {
      window.cancelAnimationFrame(recoveryFrame);
    }
    if (throttleTimer !== null) {
      window.clearTimeout(throttleTimer);
    }
    entry.visibilityCleanup = null;
  };
}

function stopVisibilityRecovery(entry: TerminalRuntimeEntry): void {
  entry.visibilityCleanup?.();
  entry.visibilityCleanup = null;
}

function syncTheme(entry: TerminalRuntimeEntry): void {
  const nextTheme = terminalThemeFromApp();
  const nextThemeKey = JSON.stringify(nextTheme);
  const previousThemeKey = (entry.wrapper.dataset.themeKey ?? "") as string;
  if (nextThemeKey === previousThemeKey) {
    return;
  }
  entry.wrapper.dataset.themeKey = nextThemeKey;
  entry.terminal.options.theme = nextTheme;
  entry.terminal.options.fontFamily = getTerminalFontFamily();
  if (entry.viewState.isVisible) {
    runTerminalResize(entry, { refresh: true });
  } else {
    entry.terminal.refresh(0, Math.max(0, entry.terminal.rows - 1));
  }
}

function cancelPendingWebglLoad(entry: TerminalRuntimeEntry): void {
  if (entry.webglLoadFrame !== null) {
    window.cancelAnimationFrame(entry.webglLoadFrame);
    entry.webglLoadFrame = null;
  }
}

function disposeWebglAddon(entry: TerminalRuntimeEntry): void {
  cancelPendingWebglLoad(entry);
  entry.webglAddon?.dispose();
  entry.webglAddon = null;
  entry.canvasAddon?.dispose();
  entry.canvasAddon = null;
}

function maybeLoadWebglAddon(entry: TerminalRuntimeEntry): void {
  if (
    entry.disposed ||
    !ENABLE_TERMINAL_WEBGL ||
    suggestedRendererType === "dom" ||
    entry.webglAddon !== null ||
    entry.canvasAddon !== null ||
    entry.webglLoadFrame !== null ||
    !entry.viewState.isVisible
  ) {
    return;
  }

  entry.webglLoadFrame = window.requestAnimationFrame(() => {
    entry.webglLoadFrame = null;
    if (
      entry.disposed ||
      !ENABLE_TERMINAL_WEBGL ||
      suggestedRendererType === "dom" ||
      entry.webglAddon !== null ||
      entry.canvasAddon !== null ||
      !entry.viewState.isVisible
    ) {
      return;
    }

    if (suggestedRendererType !== "canvas") {
      try {
        const nextWebglAddon = new WebglAddon();
        nextWebglAddon.onContextLoss(() => {
          nextWebglAddon.dispose();
          if (entry.webglAddon === nextWebglAddon) {
            entry.webglAddon = null;
          }
          entry.terminal.refresh(0, Math.max(0, entry.terminal.rows - 1));
        });
        entry.terminal.loadAddon(nextWebglAddon);
        entry.webglAddon = nextWebglAddon;
        suggestedRendererType = "webgl";
        return;
      } catch (error) {
        console.error("[terminal] WebGL renderer failed, trying canvas", error);
        suggestedRendererType = "canvas";
      }
    }

    try {
      const nextCanvasAddon = new CanvasAddon();
      entry.terminal.loadAddon(nextCanvasAddon);
      entry.canvasAddon = nextCanvasAddon;
    } catch (error) {
      console.error("[terminal] Canvas renderer failed, falling back to DOM", error);
      suggestedRendererType = "dom";
      entry.canvasAddon = null;
    }
  });
}

function maybePromoteTerminalIdentityFromOutput(entry: TerminalRuntimeEntry, output: string): void {
  if (entry.terminalCliKind !== null) {
    return;
  }
  const nextOutputBuffer = `${entry.outputIdentityBuffer}${output}`;
  const outputIdentity =
    deriveTerminalOutputIdentity(output) ?? deriveTerminalOutputIdentity(nextOutputBuffer);
  entry.outputIdentityBuffer = nextOutputBuffer.slice(-8192);
  if (!outputIdentity?.cliKind) {
    return;
  }
  entry.terminalCliKind = outputIdentity.cliKind;
  entry.callbacks.onTerminalMetadataChange(entry.terminalId, {
    cliKind: outputIdentity.cliKind,
    label: outputIdentity.title,
  });
}

function applyInitialVisualResize(entry: TerminalRuntimeEntry): void {
  if (!entry.viewState.isVisible) return;

  let firstFrame = 0;
  let secondFrame = 0;

  firstFrame = window.requestAnimationFrame(() => {
    cancelScheduledVisualResize(entry);
    entry.lastVisualResizeAt = Date.now();
    runTerminalResize(entry, {
      clearTextureAtlas: true,
      refresh: true,
    });

    secondFrame = window.requestAnimationFrame(() => {
      entry.lastVisualResizeAt = Date.now();
      runTerminalResize(entry, { refresh: true });
    });
  });

  entry.attachDisposables.push(() => {
    if (firstFrame !== 0) {
      window.cancelAnimationFrame(firstFrame);
    }
    if (secondFrame !== 0) {
      window.cancelAnimationFrame(secondFrame);
    }
  });
}

function ensureResizeObserver(entry: TerminalRuntimeEntry): void {
  if (!entry.container || !entry.viewState.isVisible || entry.resizeObserver) {
    return;
  }

  let frame = 0;
  const observer = new ResizeObserver(() => {
    if (frame !== 0) {
      window.cancelAnimationFrame(frame);
    }
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      scheduleVisualResize(entry);
    });
  });

  observer.observe(entry.container);
  entry.resizeObserver = observer;
  entry.attachDisposables.push(() => {
    observer.disconnect();
    if (frame !== 0) {
      window.cancelAnimationFrame(frame);
    }
    if (entry.resizeObserver === observer) {
      entry.resizeObserver = null;
    }
  });
}

function clearAttachDisposables(entry: TerminalRuntimeEntry): void {
  const disposables = [...entry.attachDisposables];
  entry.attachDisposables.length = 0;
  for (const dispose of disposables) {
    dispose();
  }
  entry.resizeObserver = null;
}

async function sendTerminalInput(
  entry: TerminalRuntimeEntry,
  data: string,
  fallbackError: string,
): Promise<void> {
  const api = readNativeApi();
  if (!api) return;
  try {
    await api.terminal.write({ threadId: entry.threadId, terminalId: entry.terminalId, data });
  } catch (error) {
    writeSystemMessage(entry.terminal, error instanceof Error ? error.message : fallbackError);
  }
}

async function pasteFromClipboard(entry: TerminalRuntimeEntry, terminal: Terminal): Promise<void> {
  const cb = navigator.clipboard;
  if (!cb) return;

  // Detect image clipboard contents so the raw Ctrl+V byte (\x16) can be
  // forwarded to the PTY — the inner CLI's own paste handler then reads the
  // image from the OS clipboard.
  if (typeof cb.read === "function") {
    try {
      const items = await cb.read();
      const hasImage = items.some((item) => item.types.some((t) => t.startsWith("image/")));
      if (hasImage) {
        await sendTerminalInput(entry, "\x16", "Failed to paste");
        return;
      }
      for (const item of items) {
        if (item.types.includes("text/plain")) {
          const blob = await item.getType("text/plain");
          const text = await blob.text();
          if (text) await sendTerminalInput(entry, text, "Failed to paste");
          return;
        }
      }
      return;
    } catch {
      // Permission or unsupported MIME — fall back to readText below.
    }
  }

  try {
    const text = await cb.readText();
    if (text) await sendTerminalInput(entry, text, "Failed to paste");
  } catch (error) {
    writeSystemMessage(
      terminal,
      `Paste failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function syncRuntimeConfig(
  entry: TerminalRuntimeEntry,
  config: TerminalRuntimeConfig,
): void {
  entry.runtimeKey = config.runtimeKey;
  entry.threadId = config.threadId;
  entry.terminalId = config.terminalId;
  entry.terminalLabel = config.terminalLabel;
  entry.terminalCliKind = config.terminalCliKind ?? entry.terminalCliKind ?? null;
  entry.cwd = config.cwd;
  if (config.runtimeEnv === undefined) {
    delete entry.runtimeEnv;
  } else {
    entry.runtimeEnv = config.runtimeEnv;
  }
  entry.callbacks = config.callbacks;
}

export function createRuntimeEntry(config: TerminalRuntimeConfig): TerminalRuntimeEntry {
  const wrapper = document.createElement("div");
  wrapper.className = "h-full w-full";

  const fitAddon = new FitAddon();
  const clipboardAddon = new ClipboardAddon();
  const imageAddon = new ImageAddon();
  const searchAddon = new SearchAddon();
  const unicode11Addon = new Unicode11Addon();
  const externalLinkHandler = createTerminalExternalLinkHandler(
    async (url) => {
      const api = readNativeApi();
      if (!api) throw new Error("Unable to open link: application is not connected");
      await api.shell.openExternal(url);
    },
    (message) => writeSystemMessage(terminal, message),
    async (targetPath) => {
      const api = readNativeApi();
      if (!api) throw new Error("Unable to open path: application is not connected");
      await openFileLink(api, targetPath);
    },
  );
  const terminal = new Terminal({
    linkHandler: externalLinkHandler,
    cursorBlink: true,
    fontSize: 12,
    fontWeight: 700,
    fontWeightBold: 700,
    scrollback: TERMINAL_SCROLLBACK_LINES,
    fontFamily: getTerminalFontFamily(),
    theme: terminalThemeFromApp(),
    allowProposedApi: true,
    customGlyphs: true,
    macOptionIsMeta: false,
    cursorStyle: "block",
    cursorInactiveStyle: "outline",
    screenReaderMode: false,
  });
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(clipboardAddon);
  terminal.loadAddon(imageAddon);
  terminal.loadAddon(searchAddon);
  terminal.loadAddon(unicode11Addon);
  terminal.unicode.activeVersion = "11";
  try {
    terminal.loadAddon(new LigaturesAddon());
  } catch {
    // Keep terminal startup resilient when the active font doesn't support ligatures.
  }
  terminal.open(wrapper);

  const entry: TerminalRuntimeEntry = {
    runtimeKey: config.runtimeKey,
    threadId: config.threadId,
    terminalId: config.terminalId,
    terminalLabel: config.terminalLabel,
    terminalCliKind: config.terminalCliKind ?? null,
    cwd: config.cwd,
    callbacks: config.callbacks,
    wrapper,
    container: null,
    terminal,
    fitAddon,
    searchAddon,
    webglAddon: null,
    canvasAddon: null,
    outputIdentityBuffer: "",
    titleInputBuffer: "",
    hasHandledExit: false,
    slept: false,
    resumeTrimTimer: null,
    resumeTrimDeadline: 0,
    resumeTrimSawOutput: false,
    openInFlight: false,
    opened: false,
    disposed: false,
    resizeObserver: null,
    resizeDispatchTimer: null,
    visualResizeFrame: null,
    visualResizeTimer: null,
    lastVisualResizeAt: 0,
    lastSentResize: null,
    pendingResize: null,
    writeRafHandle: null,
    writeFlushTimeout: null,
    pendingWrites: [],
    pendingWriteLength: 0,
    deferredWrites: [],
    deferredWriteLength: 0,
    webglLoadFrame: null,
    themeRefreshFrame: 0,
    themeObserver: null,
    visibilityCleanup: null,
    terminalDisposables: [],
    attachDisposables: [],
    persistentDisposables: [],
    querySuppressionDispose: null,
    viewState: {
      autoFocus: false,
      isVisible: false,
    },
    unsubscribeTerminalEvents: null,
  };
  if (config.runtimeEnv !== undefined) {
    entry.runtimeEnv = config.runtimeEnv;
  }

  entry.querySuppressionDispose = suppressQueryResponses(terminal);

  const handleCopy = (event: ClipboardEvent) => {
    const selection = terminal.getSelection();
    if (!selection) return;
    const trimmed = selection.replace(/[^\S\n]+$/gm, "");
    if (trimmed === selection) return;

    if (event.clipboardData) {
      event.preventDefault();
      event.clipboardData.setData("text/plain", trimmed);
      return;
    }

    void navigator.clipboard?.writeText(trimmed).catch(() => undefined);
  };
  wrapper.addEventListener("copy", handleCopy);
  entry.persistentDisposables.push(() => {
    wrapper.removeEventListener("copy", handleCopy);
  });

  const handlePaste = (event: ClipboardEvent) => {
    const data = event.clipboardData;
    if (!data) return;

    const hasImage =
      Array.from(data.types ?? []).some((type) => type.startsWith("image/")) ||
      (data.files && data.files.length > 0);
    if (hasImage) {
      event.preventDefault();
      // Forward raw Ctrl+V so the inner CLI (Claude, Codex) reads the image
      // from the OS clipboard with its own paste handler.
      void sendTerminalInput(entry, "\x16", "Failed to paste");
      return;
    }

    const text = data.getData("text/plain");
    if (!text) return;
    event.preventDefault();
    void sendTerminalInput(entry, text, "Failed to paste");
  };
  wrapper.addEventListener("paste", handlePaste);
  entry.persistentDisposables.push(() => {
    wrapper.removeEventListener("paste", handlePaste);
  });

  terminal.attachCustomKeyEventHandler((event) => {
    if (
      event.type === "keydown" &&
      event.key.toLowerCase() === "v" &&
      (event.metaKey || event.ctrlKey) &&
      !event.altKey
    ) {
      event.preventDefault();
      event.stopPropagation();
      void pasteFromClipboard(entry, terminal);
      return false;
    }

    if (
      event.type === "keydown" &&
      event.key.toLowerCase() === "c" &&
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey
    ) {
      const selection = terminal.getSelection();
      if (selection) {
        event.preventDefault();
        event.stopPropagation();
        const trimmed = selection.replace(/[^\S\n]+$/gm, "");
        void navigator.clipboard?.writeText(trimmed).catch(() => undefined);
        terminal.clearSelection();
        return false;
      }
    }

    if (
      event.type === "keydown" &&
      event.key === "Enter" &&
      event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      event.preventDefault();
      event.stopPropagation();
      void sendTerminalInput(entry, "\n", "Failed to insert newline");
      return false;
    }

    if (
      event.type === "keydown" &&
      event.key.toLowerCase() === "f" &&
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey
    ) {
      return true;
    }

    const navigationData = terminalNavigationShortcutData(event);
    if (navigationData !== null) {
      event.preventDefault();
      event.stopPropagation();
      void sendTerminalInput(entry, navigationData, "Failed to move cursor");
      return false;
    }

    if (!isTerminalClearShortcut(event)) return true;
    event.preventDefault();
    event.stopPropagation();
    void sendTerminalInput(entry, "\u000c", "Failed to clear terminal");
    return false;
  });

  entry.terminalDisposables.push(
    terminal.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        const wrappedLine = collectWrappedTerminalLinkLine(bufferLineNumber, (bufferLineIndex) =>
          terminal.buffer.active.getLine(bufferLineIndex),
        );
        if (!wrappedLine) {
          callback(undefined);
          return;
        }

        const links = extractTerminalLinks(wrappedLine.text)
          .map((match) => ({
            match,
            range: resolveWrappedTerminalLinkRange(wrappedLine, match),
          }))
          .filter(({ range }) =>
            wrappedTerminalLinkRangeIntersectsBufferLine(range, bufferLineNumber),
          );
        if (links.length === 0) {
          callback(undefined);
          return;
        }

        callback(
          links.map(({ match, range }) => ({
            text: match.text,
            range,
            activate: (event: MouseEvent) => {
              if (!isTerminalLinkActivation(event)) return;
              const api = readNativeApi();
              if (!api) return;

              if (match.kind === "url") {
                externalLinkHandler.activate(event, match.text);
                return;
              }

              const target = resolvePathLinkTarget(match.text, entry.cwd);
              void openFileLink(api, target).catch((error) => {
                writeSystemMessage(
                  terminal,
                  error instanceof Error ? error.message : "Unable to open path",
                );
              });
            },
          })),
        );
      },
    }),
  );

  entry.terminalDisposables.push(
    terminal.onData((data) => {
      const isControlResponse = isTerminalControlResponse(data);
      if (entry.slept) {
        if (isControlResponse) {
          return;
        }
        // The server slept this PTY. Wake it instead of writing — the server
        // auto-types the CLI resume command on respawn, so forwarding this
        // keystroke would interleave with the resume command. The keystroke
        // is intentionally dropped.
        entry.slept = false;
        entry.opened = false;
        openTerminal(entry);
        return;
      }
      // Automated terminal replies (DECRPM, OSC 11 color reports, CPR, DA,
      // focus reports) are not user typing: forward them to the PTY without
      // closing the resume scrollback-trim window.
      if (!isControlResponse) {
        // Typing means the user is working in the restored session: leave their
        // own output alone.
        clearResumeTrim(entry);
        const nextIdentityState = consumeTerminalIdentityInput(entry.titleInputBuffer, data);
        entry.titleInputBuffer = nextIdentityState.buffer;
        if (nextIdentityState.identity?.cliKind && entry.terminalCliKind === null) {
          entry.terminalCliKind = nextIdentityState.identity.cliKind;
          entry.callbacks.onTerminalMetadataChange(entry.terminalId, {
            cliKind: nextIdentityState.identity.cliKind,
            label: nextIdentityState.identity.title,
          });
        }
      }
      const api = readNativeApi();
      if (!api) return;
      void api.terminal
        .write({ threadId: entry.threadId, terminalId: entry.terminalId, data })
        .catch((error) =>
          writeSystemMessage(
            terminal,
            error instanceof Error ? error.message : "Terminal write failed",
          ),
        );
    }),
  );

  entry.themeObserver = new MutationObserver(() => {
    if (entry.themeRefreshFrame !== 0) return;
    entry.themeRefreshFrame = window.requestAnimationFrame(() => {
      entry.themeRefreshFrame = 0;
      syncTheme(entry);
    });
  });
  entry.themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "style"],
  });

  entry.unsubscribeTerminalEvents = terminalEventDispatcher.subscribe(
    entry.threadId,
    entry.terminalId,
    (event) => {
      if (event.type === "output") {
        // Pure terminal capability probes forwarded while the server holds a
        // resume burst carry no visible text: write them directly so xterm
        // replies immediately (even if hidden) without arming the settle timer.
        const isPureQuery =
          (entry.resumeTrimDeadline > 0 || entry.openInFlight) &&
          splitTerminalQuerySequences(event.data).remainder.length === 0;
        if (isPureQuery) {
          entry.terminal.write(event.data);
          return;
        }
        maybePromoteTerminalIdentityFromOutput(entry, event.data);
        if (entry.viewState.isVisible) {
          flushDeferredWrites(entry);
          if (entry.resumeTrimDeadline > 0) {
            entry.resumeTrimSawOutput = true;
            scheduleResumeTrim(entry);
          }
          scheduleWrite(entry, event.data);
        } else {
          deferWrite(entry, event.data);
        }
        return;
      }

      if (event.type === "slept") {
        flushPendingWrites(entry);
        entry.slept = true;
        // Allow the next attach (thread reopen) to call terminal.open again,
        // which wakes the session server-side.
        entry.opened = false;
        writeSystemMessage(
          terminal,
          "Terminal is sleeping after idle timeout — press any key to wake",
        );
        return;
      }

      if (event.type === "started" || event.type === "restarted") {
        entry.hasHandledExit = false;
        entry.slept = false;
        entry.titleInputBuffer = "";
        entry.outputIdentityBuffer = "";
        clearPendingWrites(entry);
        clearDeferredWrites(entry);
        if (event.type === "restarted" || !entry.openInFlight) {
          replaySnapshotHistory(entry, event.snapshot.history);
        }
        return;
      }

      if (event.type === "cleared") {
        entry.titleInputBuffer = "";
        entry.outputIdentityBuffer = "";
        clearPendingWrites(entry);
        clearDeferredWrites(entry);
        terminal.clear();
        terminal.write("\u001bc");
        return;
      }

      if (event.type === "activity") {
        if (event.cliKind && entry.terminalCliKind !== event.cliKind) {
          entry.terminalCliKind = event.cliKind;
          entry.callbacks.onTerminalMetadataChange(entry.terminalId, {
            cliKind: event.cliKind,
            label: defaultTerminalTitleForCliKind(event.cliKind),
          });
        }
        entry.callbacks.onTerminalActivityChange(entry.terminalId, {
          hasRunningSubprocess: event.hasRunningSubprocess,
          agentState: event.agentState,
          turnCompletionCount: event.turnCompletionCount ?? null,
        });
        return;
      }

      if (event.type === "error") {
        writeSystemMessage(terminal, event.message);
        return;
      }

      if (event.type === "exited") {
        flushPendingWrites(entry);
        const details = [
          typeof event.exitCode === "number" ? `code ${event.exitCode}` : null,
          typeof event.exitSignal === "number" ? `signal ${event.exitSignal}` : null,
        ]
          .filter((value): value is string => value !== null)
          .join(", ");
        writeSystemMessage(
          terminal,
          details.length > 0 ? `Process exited (${details})` : "Process exited",
        );
        if (entry.hasHandledExit) {
          return;
        }
        entry.hasHandledExit = true;
        window.setTimeout(() => {
          if (!entry.hasHandledExit) {
            return;
          }
          entry.callbacks.onSessionExited();
        }, 0);
      }
    },
  );

  return entry;
}

function restoreScrollbackAfterWrite(entry: TerminalRuntimeEntry): void {
  entry.terminal.write("", () => {
    if (entry.disposed || entry.resumeTrimDeadline !== 0) return;
    entry.terminal.options.scrollback = TERMINAL_SCROLLBACK_LINES;
  });
}

function clearResumeTrim(
  entry: TerminalRuntimeEntry,
  options?: { deferRestore?: boolean },
): void {
  if (entry.resumeTrimTimer !== null) {
    window.clearTimeout(entry.resumeTrimTimer);
    entry.resumeTrimTimer = null;
  }
  const wasActive = entry.resumeTrimDeadline !== 0;
  entry.resumeTrimDeadline = 0;
  entry.resumeTrimSawOutput = false;
  if (wasActive && !entry.disposed) {
    if (options?.deferRestore) {
      restoreScrollbackAfterWrite(entry);
    } else {
      entry.terminal.options.scrollback = TERMINAL_SCROLLBACK_LINES;
    }
  }
}

/**
 * Open a wake window.
 *
 * Resuming a CLI repaints its whole transcript into scrollback — thousands of
 * lines nobody asked to re-read. Hold scrollback at 0 until the resumed
 * repaint arrives and settles, so xterm drops off-screen replay lines as they
 * parse instead of building and discarding thousands of rows. The window
 * closes on the first quiet period after output arrives, at the deadline, or
 * on user input.
 */
function beginResumeTrim(entry: TerminalRuntimeEntry): void {
  clearResumeTrim(entry);
  entry.terminal.options.scrollback = 0;
  entry.resumeTrimDeadline = Date.now() + RESUME_TRIM_MAX_MS;
  entry.resumeTrimSawOutput = false;
  scheduleResumeTrim(entry);
}

function scheduleResumeTrim(entry: TerminalRuntimeEntry): void {
  if (entry.resumeTrimDeadline === 0) return;
  if (entry.resumeTrimTimer !== null) {
    window.clearTimeout(entry.resumeTrimTimer);
    entry.resumeTrimTimer = null;
  }
  const remaining = entry.resumeTrimDeadline - Date.now();
  if (remaining <= 0) {
    flushPendingWrites(entry);
    clearResumeTrim(entry, { deferRestore: true });
    return;
  }
  const delayMs = entry.resumeTrimSawOutput
    ? Math.min(RESUME_TRIM_SETTLE_MS, remaining)
    : remaining;
  entry.resumeTrimTimer = window.setTimeout(() => {
    entry.resumeTrimTimer = null;
    flushPendingWrites(entry);
    clearResumeTrim(entry, { deferRestore: true });
  }, delayMs);
}

/**
 * Replay a session snapshot into the emulator.
 *
 * Resets first so the replay starts from a clean state, then silences mouse
 * and focus reporting afterwards: recorded output may have enabled those
 * modes for a process that has since exited, and a terminal left reporting
 * to a plain shell floods it with `^[[<35;…M` pointer noise on every mouse
 * move. A live TUI re-enables what it needs on its next repaint.
 */
function replaySnapshotHistory(entry: TerminalRuntimeEntry, history: string): void {
  entry.terminal.write("\u001bc");
  if (history.length > 0) {
    maybePromoteTerminalIdentityFromOutput(entry, history);
    entry.terminal.write(history);
  }
  entry.terminal.write(TERMINAL_INPUT_REPORTING_RESET_SEQUENCE);
}

function openTerminal(entry: TerminalRuntimeEntry): void {
  const api = readNativeApi();
  if (!api || entry.opened) return;

  entry.fitAddon.fit();
  entry.lastSentResize = null;
  entry.opened = true;
  entry.openInFlight = true;

  void api.terminal
    .open({
      threadId: entry.threadId,
      terminalId: entry.terminalId,
      cwd: entry.cwd,
      cols: entry.terminal.cols,
      rows: entry.terminal.rows,
      ...(entry.runtimeEnv ? { env: entry.runtimeEnv } : {}),
    })
    .then((snapshot) => {
      entry.openInFlight = false;
      if (entry.disposed) return;
      if (snapshot.resumeCommandSent) {
        // The server auto-typed the CLI resume command and holds the repaint
        // burst until the PTY goes quiet. Replaying the recorded snapshot
        // here would only be overdrawn by that repaint, so start clean and
        // say what is happening — the pane is otherwise blank for a moment.
        replaySnapshotHistory(entry, "");
        writeSystemMessage(entry.terminal, "Resuming session…");
        beginResumeTrim(entry);
      } else {
        replaySnapshotHistory(entry, snapshot.history);
      }
      if (entry.viewState.autoFocus) {
        window.requestAnimationFrame(() => {
          entry.terminal.focus();
        });
      }
    })
    .catch((error) => {
      entry.openInFlight = false;
      if (entry.disposed) return;
      entry.opened = false;
      writeSystemMessage(
        entry.terminal,
        error instanceof Error ? error.message : "Failed to open terminal",
      );
    });
}

export function attachRuntimeToContainer(
  entry: TerminalRuntimeEntry,
  viewState: TerminalRuntimeViewState,
  container: HTMLDivElement,
): void {
  if (entry.container !== container) {
    detachRuntimeFromContainer(entry);
    entry.container = container;
    container.append(entry.wrapper);
  }

  updateRuntimeViewState(entry, viewState);
  maybeLoadWebglAddon(entry);
  ensureResizeObserver(entry);
  startVisibilityRecovery(entry);
  openTerminal(entry);
}

export function updateRuntimeViewState(
  entry: TerminalRuntimeEntry,
  nextViewState: TerminalRuntimeViewState,
): void {
  const wasVisible = entry.viewState.isVisible;
  entry.viewState = nextViewState;

  if (entry.container) {
    if (nextViewState.isVisible && !wasVisible) {
      maybeLoadWebglAddon(entry);
      flushDeferredWrites(entry);
      applyInitialVisualResize(entry);
      ensureResizeObserver(entry);
      startVisibilityRecovery(entry);
    } else if (!nextViewState.isVisible && wasVisible) {
      cancelScheduledVisualResize(entry);
      stopVisibilityRecovery(entry);
      disposeWebglAddon(entry);
      clearAttachDisposables(entry);
    }
  }

  if (nextViewState.autoFocus) {
    window.requestAnimationFrame(() => {
      entry.terminal.focus();
    });
  }
}

export function detachRuntimeFromContainer(entry: TerminalRuntimeEntry): void {
  cancelScheduledVisualResize(entry);
  stopVisibilityRecovery(entry);
  disposeWebglAddon(entry);
  clearAttachDisposables(entry);
  clearBackendResizeTimer(entry);
  entry.pendingResize = null;
  entry.lastSentResize = null;
  entry.lastVisualResizeAt = 0;
  entry.wrapper.remove();
  entry.container = null;
}

export function disposeRuntimeEntry(entry: TerminalRuntimeEntry): void {
  detachRuntimeFromContainer(entry);
  clearResumeTrim(entry);
  entry.disposed = true;
  flushPendingWrites(entry);
  clearDeferredWrites(entry);
  entry.unsubscribeTerminalEvents?.();
  entry.unsubscribeTerminalEvents = null;
  entry.querySuppressionDispose?.();
  entry.querySuppressionDispose = null;
  if (entry.themeRefreshFrame !== 0) {
    window.cancelAnimationFrame(entry.themeRefreshFrame);
    entry.themeRefreshFrame = 0;
  }
  entry.themeObserver?.disconnect();
  entry.themeObserver = null;
  for (const disposable of entry.terminalDisposables) {
    disposable.dispose();
  }
  entry.terminalDisposables.length = 0;
  for (const dispose of entry.persistentDisposables) {
    dispose();
  }
  entry.persistentDisposables.length = 0;
  disposeWebglAddon(entry);
  entry.terminal.dispose();
}
