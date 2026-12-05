import { EDITORS, EditorId, NativeApi } from "@t3tools/contracts";
import { getLocalStorageItem, setLocalStorageItem, useLocalStorage } from "./hooks/useLocalStorage";
import { useMemo } from "react";

const LAST_EDITOR_KEY = "dpcode:last-editor";
const TARGET_POSITION_SUFFIX_PATTERN = /:\d+(?::\d+)?$/;
const SYSTEM_DEFAULT_FILE_EXTENSIONS = new Set([
  // Images
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "tif",
  "tiff",
  "avif",
  "heic",
  "heif",
  "svg",
  "psd",
  // Viewable web pages
  "html",
  "htm",
  // Documents & ebooks
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "odt",
  "ods",
  "odp",
  "rtf",
  "epub",
  // Video
  "mp4",
  "mov",
  "webm",
  "mkv",
  "avi",
  "m4v",
  "wmv",
  "flv",
  // Audio
  "mp3",
  "wav",
  "ogg",
  "m4a",
  "flac",
  "aac",
  "opus",
  "wma",
  // 3D models
  "glb",
  "gltf",
  "obj",
  "stl",
  "fbx",
]);

export function shouldOpenWithSystemDefault(targetPath: string): boolean {
  const trimmed = targetPath.trim();
  if (trimmed.length === 0) return false;
  // Explicit line/column references (e.g. page.html:42) should open in the code editor.
  if (TARGET_POSITION_SUFFIX_PATTERN.test(trimmed)) return false;

  const normalized = trimmed.replaceAll("\\", "/");
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dotIndex = basename.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === basename.length - 1) return false;

  const extension = basename.slice(dotIndex + 1).toLowerCase();
  return SYSTEM_DEFAULT_FILE_EXTENSIONS.has(extension);
}

export function usePreferredEditor(availableEditors: ReadonlyArray<EditorId>) {
  const [lastEditor, setLastEditor] = useLocalStorage(LAST_EDITOR_KEY, null, EditorId);

  const effectiveEditor = useMemo(() => {
    if (lastEditor && availableEditors.includes(lastEditor)) return lastEditor;
    return EDITORS.find((editor) => availableEditors.includes(editor.id))?.id ?? null;
  }, [lastEditor, availableEditors]);

  return [effectiveEditor, setLastEditor] as const;
}

export function resolveAndPersistPreferredEditor(
  availableEditors: readonly EditorId[],
): EditorId | null {
  const availableEditorIds = new Set(availableEditors);
  const stored = getLocalStorageItem(LAST_EDITOR_KEY, EditorId);
  if (stored && availableEditorIds.has(stored)) return stored;
  const editor = EDITORS.find((editor) => availableEditorIds.has(editor.id))?.id ?? null;
  if (editor) setLocalStorageItem(LAST_EDITOR_KEY, editor, EditorId);
  return editor ?? null;
}

export async function openInPreferredEditor(api: NativeApi, targetPath: string): Promise<EditorId> {
  const { availableEditors } = await api.server.getConfig();
  const editor = resolveAndPersistPreferredEditor(availableEditors);
  if (!editor) throw new Error("No available editors found.");
  await api.shell.openInEditor(targetPath, editor);
  return editor;
}

export async function openFileLink(api: NativeApi, targetPath: string): Promise<EditorId> {
  const { availableEditors } = await api.server.getConfig();
  if (shouldOpenWithSystemDefault(targetPath) && availableEditors.includes("file-manager")) {
    await api.shell.openInEditor(targetPath, "file-manager");
    return "file-manager";
  }

  const editor = resolveAndPersistPreferredEditor(availableEditors);
  if (!editor) throw new Error("No available editors found.");
  await api.shell.openInEditor(targetPath, editor);
  return editor;
}
