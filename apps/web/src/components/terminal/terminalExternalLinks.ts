import type { ILinkHandler } from "@xterm/xterm";

import { resolveFileUrlLinkTarget } from "../../markdown-links";

/** Route OSC 8 web and local file links through the application openers. */
export function createTerminalExternalLinkHandler(
  open: (url: string) => Promise<void>,
  reportError: (message: string) => void,
  openFile?: (targetPath: string) => Promise<void>,
) {
  return {
    allowNonHttpProtocols: true,
    activate: (_event: MouseEvent, text: string) => {
      let url: URL;
      try {
        url = new URL(text);
      } catch {
        return;
      }

      if (url.protocol === "http:" || url.protocol === "https:") {
        void open(text).catch((error: unknown) => {
          reportError(error instanceof Error ? error.message : "Unable to open link");
        });
        return;
      }

      if (url.protocol === "file:" && openFile) {
        const targetPath = resolveFileUrlLinkTarget(text);
        if (!targetPath) return;
        void openFile(targetPath).catch((error: unknown) => {
          reportError(error instanceof Error ? error.message : "Unable to open path");
        });
      }
    },
  } satisfies ILinkHandler;
}
