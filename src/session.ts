import { lstat } from 'node:fs/promises';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import * as vscode from 'vscode';
import { Change, ChangeKind, Git } from './git';
import { Base } from './picker';

/** Scheme of the read-only documents holding file contents at the base commit. */
export const BASE_SCHEME = 'compare-explore-base';

const LOOK: Record<ChangeKind, { badge: string; color: string; tooltip: string }> = {
  added: { badge: 'A', color: 'gitDecoration.addedResourceForeground', tooltip: 'Added' },
  modified: { badge: 'M', color: 'gitDecoration.modifiedResourceForeground', tooltip: 'Modified' },
  renamed: { badge: 'R', color: 'gitDecoration.renamedResourceForeground', tooltip: 'Renamed' },
  deleted: { badge: 'D', color: 'gitDecoration.deletedResourceForeground', tooltip: 'Deleted' },
};

/**
 * One run of explore mode. Registers a source control whose quick diff provider points at the base
 * commit, so VS Code draws its own gutter annotations on the real, editable files.
 */
export class Session implements vscode.Disposable, vscode.QuickDiffProvider, vscode.FileDecorationProvider {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly scm: vscode.SourceControl;
  private readonly group: vscode.SourceControlResourceGroup;
  private readonly status: vscode.StatusBarItem;
  private readonly decorationsChanged = new vscode.EventEmitter<undefined>();
  readonly onDidChangeFileDecorations = this.decorationsChanged.event;

  private changes = new Map<string, Change>();
  private stale = false;
  private refreshing = false;
  private disposed = false;
  /** How the base is shown to the user, e.g. `main @ 1a2b3c4`. */
  private readonly name: string;

  static async start(git: Git, base: Base): Promise<Session> {
    const [changes, baseFiles] = await Promise.all([git.changesSince(base.sha), git.filesAt(base.sha)]);
    return new Session(git, base, baseFiles, changes);
  }

  private constructor(
    readonly git: Git,
    readonly base: Base,
    private readonly baseFiles: Set<string>,
    changes: Change[],
  ) {
    const shortSha = base.sha.slice(0, 7);
    this.name = base.label === shortSha ? shortSha : `${base.label} @ ${shortSha}`;

    this.scm = vscode.scm.createSourceControl('compareExplore', `Since ${this.name}`, vscode.Uri.file(git.root));
    this.scm.inputBox.visible = false;
    this.group = this.scm.createResourceGroup('changes', `Changed since ${this.name}`);

    this.status = vscode.window.createStatusBarItem('compareExplore.status', vscode.StatusBarAlignment.Left, 10_000);
    this.status.name = 'Compare & Explore';
    this.status.command = 'compareExplore.menu';
    this.status.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');

    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(git.root, '**'));
    const onFile = (uri: vscode.Uri) => {
      if (!this.relative(uri)?.startsWith('.git/')) void this.refresh();
    };

    this.disposables.push(
      this.scm,
      this.group,
      this.status,
      watcher,
      watcher.onDidCreate(onFile),
      watcher.onDidChange(onFile),
      watcher.onDidDelete(onFile),
      vscode.window.registerFileDecorationProvider(this),
    );

    this.apply(changes);
    this.scm.quickDiffProvider = this;
    this.status.show();
    void this.refresh(); // Catch anything written before the watcher was listening.
  }

  dispose(): void {
    this.disposed = true;
    this.changes.clear();
    this.decorationsChanged.fire(undefined);
    vscode.Disposable.from(...this.disposables).dispose();
    this.decorationsChanged.dispose();
  }

  async provideOriginalResource(uri: vscode.Uri): Promise<vscode.Uri | undefined> {
    const file = uri.scheme === 'file' ? this.relative(uri) : undefined;
    if (file === undefined || file.startsWith('.git/')) return undefined;
    // A symlink's content in git is its target path, but the editor shows the target's text.
    if ((await lstat(uri.fsPath).catch(() => undefined))?.isSymbolicLink()) return undefined;
    const oldPath = this.changes.get(file)?.oldPath;
    if (oldPath) return this.baseUri(oldPath);
    // Files that didn't exist at the base are all green, except ignored ones like build output.
    if (!this.baseFiles.has(file) && (await this.git.isExcluded(file))) return undefined;
    return this.baseUri(file);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const file = uri.scheme === 'file' ? this.relative(uri) : undefined;
    const change = file === undefined ? undefined : this.changes.get(file);
    if (!change) return undefined;
    const look = LOOK[change.kind];
    const decoration = new vscode.FileDecoration(look.badge, `${look.tooltip} since ${this.name}`, new vscode.ThemeColor(look.color));
    decoration.propagate = true;
    return decoration;
  }

  async contentAtBase(uri: vscode.Uri): Promise<string> {
    const file = this.relative(uri);
    if (file === undefined || !this.baseFiles.has(file)) return '';
    return this.git.contentAt(new URLSearchParams(uri.query).get('ref')!, file);
  }

  /** Opens a diff against the base. Returns false if the file has no base to compare with. */
  async openDiff(uri: vscode.Uri, options?: vscode.TextDocumentShowOptions): Promise<boolean> {
    const original = await this.provideOriginalResource(uri);
    if (!original) return false;
    const title = `${path.basename(uri.fsPath)} (since ${this.name})`;
    await vscode.commands.executeCommand('vscode.diff', original, uri, title, options);
    return true;
  }

  private relative(uri: vscode.Uri): string | undefined {
    const rel = path.relative(this.git.root, uri.fsPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
    return path.sep === '/' ? rel : rel.split(path.sep).join('/');
  }

  private baseUri(file: string): vscode.Uri {
    return vscode.Uri.file(path.join(this.git.root, file)).with({ scheme: BASE_SCHEME, query: `ref=${this.base.sha}` });
  }

  /** Re-reads the changes, batching bursts of writes without ever being starved by a steady stream of them. */
  private async refresh(): Promise<void> {
    this.stale = true;
    if (this.refreshing) return;
    this.refreshing = true;
    while (this.stale && !this.disposed) {
      await delay(400);
      this.stale = false;
      try {
        const changes = await this.git.changesSince(this.base.sha);
        if (!this.disposed && !isDeepStrictEqual(changes, [...this.changes.values()])) this.apply(changes);
      } catch (err) {
        console.error('Compare & Explore: refresh failed', err);
      }
    }
    this.refreshing = false;
  }

  private apply(changes: Change[]): void {
    this.changes = new Map(changes.map((c) => [c.path, c]));
    this.group.resourceStates = changes.map((c) => this.resourceState(c));
    this.scm.count = 0; // Keep the activity bar badge meaning "uncommitted changes".
    const files = `${changes.length} file${changes.length === 1 ? '' : 's'}`;
    this.status.text = `$(git-compare) Exploring since ${this.name} · ${files}`;
    this.status.tooltip = `${files} changed since ${this.base.sha}\nClick to exit or change the commit`;
    this.decorationsChanged.fire(undefined);
  }

  private resourceState(change: Change): vscode.SourceControlResourceState {
    const uri = vscode.Uri.file(path.join(this.git.root, change.path));
    const deleted = change.kind === 'deleted';
    return {
      resourceUri: uri,
      contextValue: change.kind,
      decorations: { strikeThrough: deleted, tooltip: LOOK[change.kind].tooltip },
      command: { command: 'vscode.open', title: 'Open File', arguments: [deleted ? this.baseUri(change.path) : uri] },
    };
  }
}
