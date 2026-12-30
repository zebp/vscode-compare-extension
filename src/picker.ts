import * as vscode from 'vscode';
import { BranchBase, Commit, Git } from './git';

export interface Base {
  sha: string;
  /** Short human name for the status bar, e.g. `main` or `1a2b3c4`. */
  label: string;
  /** Set when this is the detected branch base, which moves if the branch is rebased. */
  isBranchBase?: boolean;
}

type Item = vscode.QuickPickItem & { base?: Base };

const COMMIT_LIMIT = 500;
const short = (sha: string) => sha.slice(0, 7);
const separator = (label: string): Item => ({ label, kind: vscode.QuickPickItemKind.Separator });

function toBase(b: BranchBase): Base {
  return { sha: b.sha, label: b.ref.replace(/^(origin|upstream)\//, ''), isBranchBase: true };
}

function commitItem(c: Commit): Item {
  return {
    label: `$(git-commit) ${c.subject}`,
    description: `${short(c.sha)} · ${c.author}, ${c.when}`,
    base: { sha: c.sha, label: short(c.sha) },
  };
}

/** Asks what to compare against: the branch base, a commit from the log, or any typed SHA or ref. */
export function pickBase(git: Git): Promise<Base | undefined> {
  const pick = vscode.window.createQuickPick<Item>();
  pick.title = 'Compare HEAD & Explore';
  pick.placeholder = 'Pick a commit, or type a SHA, branch or tag';
  pick.matchOnDescription = true;
  pick.busy = true;
  pick.show();

  let listed: Item[] = [];
  let typed: Item[] = [];
  const render = () => {
    pick.items = [...typed, ...listed];
  };

  void (async () => {
    const branchBase = await git.branchBase();
    const [onBranch, older] = await Promise.all([
      branchBase ? git.log(COMMIT_LIMIT, `${branchBase.sha}..HEAD`) : [],
      git.log(COMMIT_LIMIT, branchBase?.sha),
    ]);
    if (branchBase) {
      const base = toBase(branchBase);
      const commits = `${branchBase.ahead} commit${branchBase.ahead === 1 ? '' : 's'}`;
      listed.push({
        label: '$(git-branch) Branch base',
        description: `${base.label} @ ${short(base.sha)}`,
        detail: branchBase.ahead
          ? `Everything on this branch: ${commits} since it forked from ${branchBase.ref}, plus uncommitted work`
          : `No commits since ${branchBase.ref}: only uncommitted work`,
        base,
      });
    }
    if (onBranch.length) listed.push(separator('commits on this branch'), ...onBranch.map(commitItem));
    if (older.length) listed.push(separator(onBranch.length ? 'before this branch' : 'commits'), ...older.map(commitItem));
    render();
    pick.busy = false;
  })().catch((err) => {
    pick.hide();
    void vscode.window.showErrorMessage(`Compare & Explore: ${err.message}`);
  });

  let lookup: Promise<Item[]> | undefined;
  pick.onDidChangeValue(async (value) => {
    typed = [];
    render();
    const current = (lookup = typedItems(git, value.trim()));
    const items = await current;
    if (lookup !== current) return;
    lookup = undefined;
    typed = items;
    render();
  });

  return new Promise((resolve) => {
    pick.onDidAccept(async () => {
      // Enter straight after pasting a SHA: wait for it rather than taking whatever the list matched.
      const pasted = (await lookup)?.find((i) => i.base);
      const base = (pasted ?? pick.selectedItems[0])?.base;
      if (!base) return;
      resolve(base);
      pick.hide();
    });
    pick.onDidHide(() => {
      resolve(undefined);
      pick.dispose();
    });
  });
}

async function typedItems(git: Git, value: string): Promise<Item[]> {
  if (!value) return [];
  const sha = await git.resolve(value);
  if (!sha) return [];
  const [commit, fork] = await Promise.all([git.commit(sha), git.mergeBase(sha)]);
  const isSha = sha.startsWith(value.toLowerCase());
  const label = isSha ? short(sha) : value;
  const items: Item[] = [];
  // A diverged ref also contains changes HEAD never had, so offer the fork point first. The quick pick
  // ranks matches by label, shortest first, which these labels rely on.
  if (fork && fork !== sha) {
    items.push({
      label: `$(git-branch) ${label} (fork point)`,
      description: `${short(fork)} · where HEAD split off`,
      alwaysShow: true,
      base: { sha: fork, label },
    });
  }
  items.push({
    label: items.length ? `$(git-commit) ${label} (its latest commit)` : `$(git-commit) ${label}`,
    description: isSha ? commit?.subject : `${short(sha)} · ${commit?.subject}`,
    alwaysShow: true,
    base: { sha, label },
  });
  return [separator('typed'), ...items];
}

export type MenuChoice = 'exit' | 'change' | { update: Base };

/** The menu behind the status bar item. Offers an update when a rebase or merge has moved the branch base. */
export async function pickAction(git: Git, base: Base): Promise<MenuChoice | undefined> {
  type Action = vscode.QuickPickItem & { choice: MenuChoice };
  const items = async (): Promise<Action[]> => {
    const latest = base.isBranchBase ? await git.branchBase() : undefined;
    const moved = latest && latest.sha !== base.sha ? toBase(latest) : undefined;
    return [
      ...(moved
        ? [
            {
              label: '$(sync) Update branch base',
              description: `${short(base.sha)} → ${short(moved.sha)}`,
              detail: `The branch now forks from ${moved.label} at a different commit`,
              choice: { update: moved },
            },
          ]
        : []),
      { label: '$(close) Exit', choice: 'exit' },
      { label: '$(git-commit) Change commit…', choice: 'change' },
    ];
  };
  const picked = await vscode.window.showQuickPick(items(), { title: `Exploring since ${base.label} @ ${short(base.sha)}` });
  return picked?.choice;
}
