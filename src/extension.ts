import * as path from 'node:path';
import * as vscode from 'vscode';
import { Git } from './git';
import { Base, pickAction, pickBase } from './picker';
import { BASE_SCHEME, Session } from './session';
import { isSplitActive, toggleSplit } from './split';

let session: Session | undefined;

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('compareExplore.start', start),
    vscode.commands.registerCommand('compareExplore.menu', menu),
    vscode.commands.registerCommand('compareExplore.exit', exit),
    vscode.commands.registerCommand('compareExplore.toggleSplit', () => toggleSplit(session)),
    vscode.commands.registerCommand('compareExplore.openDiff', (state: vscode.SourceControlResourceState) =>
      session?.openDiff(state.resourceUri),
    ),
    vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, {
      provideTextDocumentContent: (uri) => session?.contentAtBase(uri),
    }),
    { dispose: () => session?.dispose() },
  );
}

async function start(): Promise<void> {
  const git = await findRepository();
  if (!git) {
    void vscode.window.showErrorMessage('Compare & Explore: open a folder that is inside a git repository.');
    return;
  }
  const base = await pickBase(git);
  if (base) await explore(git, base);
}

async function menu(): Promise<void> {
  if (!session) return;
  const { git, base } = session;
  const choice = await pickAction(git, base);
  if (choice === 'exit') await exit();
  else if (choice === 'change') await start();
  else if (choice) await explore(git, choice.update);
}

async function exit(): Promise<void> {
  if (isSplitActive()) await toggleSplit(session);
  setSession(undefined);
}

async function explore(git: Git, base: Base): Promise<void> {
  try {
    setSession(await Session.start(git, base));
  } catch (err) {
    void vscode.window.showErrorMessage(`Compare & Explore: ${err instanceof Error ? err.message : err}`);
  }
}

function setSession(next: Session | undefined): void {
  session?.dispose();
  session = next;
  void vscode.commands.executeCommand('setContext', 'compareExplore.active', next !== undefined);
}

/** The repository of the file being edited, falling back to the first workspace folder that has one. */
async function findRepository(): Promise<Git | undefined> {
  const bin = vscode.workspace.getConfiguration('git').get<string | string[] | null>('path');
  const active = vscode.window.activeTextEditor?.document.uri;
  const dirs = [
    ...(active?.scheme === 'file' ? [path.dirname(active.fsPath)] : []),
    ...(vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath),
  ];
  for (const dir of dirs) {
    const git = await Git.open(dir, typeof bin === 'string' && bin ? bin : 'git');
    if (git) return git;
  }
  return undefined;
}
