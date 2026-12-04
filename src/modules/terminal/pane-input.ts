import { ptyWrite } from "./pty-client";

export type DraftInsertResult = "inserted" | "blocked" | "hidden";

export interface PaneDraft {
  insertDraft(text: string): DraftInsertResult;
  dropPaths(paths: readonly string[]): DraftInsertResult;
}

const drafts = new WeakMap<Element, PaneDraft>();

export function registerPaneDraft(pane: Element, draft: PaneDraft | null): void {
  if (draft) drafts.set(pane, draft);
  else drafts.delete(pane);
}

export function paneElement(ptyId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.pane[data-pty-id="${CSS.escape(ptyId)}"]`);
}

export async function insertIntoPane(
  pane: Element | null,
  ptyId: string,
  text: string,
  terminalText = text,
): Promise<boolean> {
  const result = pane ? drafts.get(pane)?.insertDraft(text) : undefined;
  if (result === "inserted") return true;
  if (result === "blocked") return false;
  await ptyWrite(ptyId, terminalText);
  return true;
}

export async function dropIntoPane(
  pane: Element | null,
  ptyId: string,
  paths: readonly string[],
  terminalText: string,
): Promise<void> {
  const result = pane ? drafts.get(pane)?.dropPaths(paths) : undefined;
  if (result === "inserted" || result === "blocked" || !terminalText) return;
  await ptyWrite(ptyId, terminalText);
}
