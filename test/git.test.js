const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Git } = require('../out/git.js');

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-explore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const commit = (msg) => {
    git('add', '-A');
    git('commit', '-qm', msg);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-qb', 'main');
  return { root, git, write, commit, api: new Git(root) };
}
const long = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join('');

test('changesSince covers committed, staged, unstaged, untracked, renamed and deleted files', async (t) => {
  const r = repo(t);
  r.write('.gitignore', 'ignored\n');
  for (const f of ['same', 'committed', 'staged', 'unstaged', 'gone']) r.write(f, `${f}\n`);
  r.write('old name', long);
  const base = r.commit('base');
  r.write('committed', 'x\n');
  r.git('mv', 'old name', 'new näme');
  r.git('rm', '-q', 'gone');
  r.commit('work');
  r.write('staged', 'x\n');
  r.git('add', 'staged');
  r.write('unstaged', 'x\n');
  r.write('dir/untracked', 'x\n');
  r.write('ignored', 'x\n');

  const got = Object.fromEntries((await r.api.changesSince(base)).map((c) => [c.path, c.oldPath ? `${c.kind} from ${c.oldPath}` : c.kind]));
  assert.deepEqual(got, {
    committed: 'modified',
    'dir/untracked': 'added',
    gone: 'deleted',
    'new näme': 'renamed from old name',
    staged: 'modified',
    unstaged: 'modified',
  });
  assert.equal(await r.api.contentAt(base, 'old name'), long);
  assert.equal(await r.api.isExcluded('ignored'), true);
  assert.equal(await r.api.isExcluded('dir/untracked'), false);
});

test('branchBase finds the fork point after main moved on', async (t) => {
  const r = repo(t);
  r.write('a', '1');
  const fork = r.commit('fork');
  r.git('checkout', '-qb', 'feature');
  r.write('b', '1');
  r.commit('one');
  r.write('b', '2');
  r.commit('two');
  r.git('checkout', '-q', 'main');
  r.write('a', '2');
  r.commit('main moved');
  r.git('checkout', '-q', 'feature');
  // What the Git extension records for a branch checked out from its remote.
  r.git('update-ref', 'refs/remotes/origin/feature', 'feature');
  r.git('config', 'branch.feature.vscode-merge-base', 'origin/feature');
  assert.deepEqual(await r.api.branchBase(), { sha: fork, ref: 'main', ahead: 2 });
});

test('branchBase ignores a stale mainline ref in favour of the closer one', async (t) => {
  const r = repo(t);
  r.write('a', '1');
  const old = r.commit('old');
  r.git('update-ref', 'refs/remotes/origin/main', old);
  r.write('a', '2');
  const fork = r.commit('newer');
  r.git('checkout', '-qb', 'feature');
  r.write('b', '1');
  r.commit('work');
  assert.deepEqual(await r.api.branchBase(), { sha: fork, ref: 'main', ahead: 1 });
});

test('branchBase on main itself compares with the remote, and is undefined without one', async (t) => {
  const r = repo(t);
  r.write('a', '1');
  const pushed = r.commit('pushed');
  assert.equal(await r.api.branchBase(), undefined);
  r.git('update-ref', 'refs/remotes/origin/main', pushed);
  r.write('a', '2');
  r.commit('unpushed');
  assert.deepEqual(await r.api.branchBase(), { sha: pushed, ref: 'origin/main', ahead: 1 });
});

test('resolve accepts short SHAs, refs and expressions, and rejects junk and options', async (t) => {
  const r = repo(t);
  r.write('a', '1');
  const first = r.commit('first');
  r.write('a', '2');
  r.commit('second');
  assert.equal(await r.api.resolve(first.slice(0, 7)), first);
  assert.equal(await r.api.resolve('HEAD~1'), first);
  assert.equal(await r.api.resolve('nope'), undefined);
  assert.equal(await r.api.resolve('--all'), undefined);
});

test('open works from a subdirectory and preserves a symlinked path', async (t) => {
  const r = repo(t);
  r.write('sub/a', '1');
  const link = `${r.root}-link`;
  fs.symlinkSync(r.root, link);
  t.after(() => fs.unlinkSync(link));
  assert.equal((await Git.open(path.join(link, 'sub'))).root, link);
  // A link into the middle of the repo has no logical root, so the physical one is used.
  const inner = `${r.root}-inner`;
  fs.symlinkSync(path.join(r.root, 'sub'), inner);
  t.after(() => fs.unlinkSync(inner));
  assert.equal((await Git.open(inner)).root, fs.realpathSync(r.root));
  // Files behind a symlink aren't this repo's to annotate.
  fs.symlinkSync('sub', path.join(r.root, 'alias'));
  assert.equal(await r.api.isExcluded('alias/a'), true);
  assert.equal(await Git.open(path.parse(r.root).root), undefined);
});
