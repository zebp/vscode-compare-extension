import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import * as path from 'node:path';

export type ChangeKind = 'added' | 'modified' | 'deleted' | 'renamed';

export interface Change {
  /** Repo-relative path, `/` separated. For deletions, the path at the base commit. */
  path: string;
  kind: ChangeKind;
  /** Path at the base commit, when it was renamed since. */
  oldPath?: string;
}

export interface Commit {
  sha: string;
  subject: string;
  author: string;
  when: string;
}

export interface BranchBase {
  sha: string;
  /** The branch HEAD forked from, e.g. `origin/main`. */
  ref: string;
  /** Commits on HEAD since the fork point. */
  ahead: number;
}

/** Read-only git queries for one repository. Has no dependency on the vscode API. */
export class Git {
  constructor(readonly root: string, private readonly bin = 'git') {}

  /**
   * Finds the repository containing `dir`. Keeps symlinks in `dir` intact so paths match editor URIs,
   * unless the symlink points inside the repository, where only the physical root is correct.
   */
  static async open(dir: string, bin = 'git'): Promise<Git | undefined> {
    try {
      const out = await new Git(dir, bin).run('rev-parse', '--show-toplevel', '--show-cdup');
      const [physical, up] = out.split(/\r?\n/);
      const logical = path.resolve(dir, up);
      const same = (await realpath(logical)) === (await realpath(physical));
      return new Git(same ? logical : path.normalize(physical), bin);
    } catch {
      return undefined;
    }
  }

  run(...args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        this.bin,
        args,
        {
          cwd: this.root,
          maxBuffer: 256 * 1024 * 1024,
          // Never contend with the user (or an agent) for the index lock.
          env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
        },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
    });
  }

  private async tryRun(...args: string[]): Promise<string | undefined> {
    try {
      return (await this.run(...args)).trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** Resolves a SHA, branch, tag or expression like `HEAD~3` to a full commit SHA. */
  resolve(ref: string): Promise<string | undefined> {
    return this.tryRun('rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`);
  }

  mergeBase(ref: string): Promise<string | undefined> {
    return this.tryRun('merge-base', 'HEAD', ref);
  }

  async commit(sha: string): Promise<Commit | undefined> {
    return (await this.log(1, sha))[0];
  }

  async log(limit: number, from = 'HEAD'): Promise<Commit[]> {
    const out = await this.run('log', `-${limit}`, '-z', '--format=%H%x1f%s%x1f%an%x1f%cr', from, '--');
    return out
      .split('\0')
      .filter(Boolean)
      .map((line) => {
        const [sha, subject, author, when] = line.split('\x1f');
        return { sha, subject, author, when };
      });
  }

  /**
   * Works out where the current branch forked off. Git doesn't record this, so take the mainline
   * branch whose merge base is closest to HEAD; that also copes with a stale local or remote main.
   * (`branch.*.vscode-merge-base` is no help: for a checked-out branch it names its own remote copy.)
   */
  async branchBase(): Promise<BranchBase | undefined> {
    const current = await this.tryRun('symbolic-ref', '--quiet', '--short', 'HEAD');
    const originHead = await this.tryRun('rev-parse', '--abbrev-ref', 'origin/HEAD');
    const mainline = [originHead, 'origin/main', 'origin/master', 'upstream/main', 'upstream/master', 'main', 'master'];

    const bases = await Promise.all(
      [...new Set(mainline)].map(async (ref): Promise<BranchBase | undefined> => {
        if (!ref || ref === current || !(await this.resolve(ref))) return undefined;
        const sha = await this.mergeBase(ref);
        if (!sha) return undefined;
        return { sha, ref, ahead: Number(await this.run('rev-list', '--count', `${sha}..HEAD`)) };
      }),
    );
    return bases.filter((b) => b !== undefined).sort((a, b) => a.ahead - b.ahead)[0];
  }

  /** Everything that differs between `base` and the working tree: committed, staged, unstaged and untracked. */
  async changesSince(base: string): Promise<Change[]> {
    const [diff, untracked] = await Promise.all([
      this.run('diff', '--name-status', '-z', '--find-renames', '--no-ext-diff', base, '--'),
      this.run('ls-files', '--others', '--exclude-standard', '-z'),
    ]);

    const changes = new Map<string, Change>();
    const fields = diff.split('\0');
    for (let i = 0; i + 1 < fields.length; ) {
      const status = fields[i++][0];
      const file = fields[i++];
      if (status === 'R' || status === 'C') {
        const target = fields[i++];
        changes.set(target, { path: target, kind: status === 'R' ? 'renamed' : 'added', oldPath: file });
      } else {
        changes.set(file, { path: file, kind: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified' });
      }
    }
    for (const file of untracked.split('\0').filter(Boolean)) {
      // Untracked but present at the base means it was `git rm --cached`: the content may still differ.
      changes.set(file, { path: file, kind: changes.has(file) ? 'modified' : 'added' });
    }
    return [...changes.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  async filesAt(sha: string): Promise<Set<string>> {
    return new Set((await this.run('ls-tree', '-r', '-z', '--name-only', '--full-tree', sha)).split('\0').filter(Boolean));
  }

  /** File content at a commit, with checkout filters (line endings, LFS) applied so it matches the disk. */
  contentAt(sha: string, file: string): Promise<string> {
    return this.run('cat-file', '--filters', `${sha}:${file}`);
  }

  /** Whether a file is ignored or otherwise outside this repository, e.g. in a submodule or behind a symlink. */
  async isExcluded(file: string): Promise<boolean> {
    try {
      await this.run('check-ignore', '--quiet', '--', file);
      return true;
    } catch (err) {
      return (err as { code?: unknown }).code !== 1; // 1 means "not ignored", anything else is an error.
    }
  }
}
