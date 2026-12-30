import * as vscode from 'vscode';
import { BASE_SCHEME, Session } from './session';

/** VS Code leaves this many lines of context above a line revealed "at top". */
const REVEAL_PADDING = 5;

/** The real file behind a tab that shows it as a split diff against the base. */
function splitFile(tab: vscode.Tab | undefined): vscode.Uri | undefined {
  const input = tab?.input;
  return input instanceof vscode.TabInputTextDiff && input.original.scheme === BASE_SCHEME ? input.modified : undefined;
}

export function isSplitActive(): boolean {
  return splitFile(vscode.window.tabGroups.activeTabGroup.activeTab) !== undefined;
}

/** Flips the active tab between the file and a split diff, old on the left and the real file on the right. */
export async function toggleSplit(session: Session | undefined): Promise<void> {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  const split = splitFile(tab);
  const file = split ?? (tab?.input instanceof vscode.TabInputText ? tab.input.uri : undefined);
  if (!tab || !file) return;

  const from = editorFor(file);
  const selection = from?.selection;
  const top = from?.visibleRanges[0]?.start;
  const options = { viewColumn: tab.group.viewColumn, preview: tab.isPreview };

  if (split) {
    await vscode.window.showTextDocument(file, options);
  } else if (!(await session?.openDiff(file, options))) {
    void vscode.window.showInformationMessage('Compare & Explore: this file has nothing to compare with.');
    return;
  }

  const to = editorFor(file);
  if (to && selection && top) {
    to.selection = selection;
    const line = Math.min(top.line + REVEAL_PADDING, to.document.lineCount - 1);
    to.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.AtTop);
  }
  // Keep pinned tabs, and files with unsaved edits, since closing those asks whether to save.
  if (tab.isPinned || (tab.isDirty && !split)) return;
  // A preview tab has already been replaced by the new one.
  if (vscode.window.tabGroups.all.some((g) => g.tabs.includes(tab))) {
    await vscode.window.tabGroups.close(tab);
  }
}

/** The editor showing `file` in the active group. In a split that's the right side, whichever side has focus. */
function editorFor(file: vscode.Uri): vscode.TextEditor | undefined {
  const editors = vscode.window.visibleTextEditors.filter((e) => e.document.uri.toString() === file.toString());
  const column = vscode.window.tabGroups.activeTabGroup.viewColumn;
  return editors.find((e) => e === vscode.window.activeTextEditor) ?? editors.find((e) => e.viewColumn === column) ?? editors[0];
}
