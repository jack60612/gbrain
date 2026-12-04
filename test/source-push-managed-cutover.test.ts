import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSources } from '../src/commands/sources.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { acquireWorktree, claimWorktree } from '../src/core/persistence/ownership.ts';
import type { WorktreeBinding } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { scanText, SCAN_MAX_FILE_BYTES } from '../src/core/secret-scan.ts';
import { pushGitRoot } from '../src/core/persistence/effect-git.ts';

// These cases intentionally run serially: console/exit capture and withEnv are
// process-global. Git uses real local bare repositories, never provider APIs.
let engine: PGLiteEngine;
let installedSchemaVersion: string;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const version = await engine.getConfig('version');
  if (version === null) throw new Error('Real initSchema did not record its installed schema version.');
  installedSchemaVersion = version;
}, 120_000);
afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });
beforeEach(async () => {
  await resetPgliteState(engine);
  // resetPgliteState retains the real initialized schema and migration ledger,
  // but clears config. Restore its observed installed version, never a made-up
  // threshold, so activation checks that actual schema rather than null -> 0.
  await engine.setConfig('version', installedSchemaVersion);
});

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, '-c', 'protocol.file.allow=always', ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}
interface Fixture { home: string; work: string; bare: string; sourceId: string; binding: WorktreeBinding | null; }
async function fixture(run: (f: Fixture) => Promise<void>, managed = true, sharedWorktree = false) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-managed-push-'));
  try {
    await withEnv({ HOME: home, GBRAIN_HOME: home, GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', DATABASE_URL: undefined,
      GBRAIN_DATABASE_URL: undefined, GBRAIN_ALLOW_UNVERIFIED_REMOTE: undefined }, async () => {
      const bare = join(home, 'origin.git'), work = join(home, 'canonical');
      git(home, 'init', '--bare', '-q', '-b', 'main', bare);
      git(home, 'clone', '-q', bare, work);
      git(work, 'config', 'user.name', 'Managed push fixture');
      git(work, 'config', 'user.email', 'fixture@example.invalid');
      writeFileSync(join(work, 'note.md'), 'original canonical content\n');
      git(work, 'add', 'note.md');
      if (sharedWorktree) {
        for (const member of ['a', 'b']) {
          mkdirSync(join(work, member));
          writeFileSync(join(work, member, 'member.md'), `${member} original content\n`);
          git(work, 'add', `${member}/member.md`);
        }
      }
      git(work, 'commit', '-qm', 'original');
      git(work, 'push', '-qu', 'origin', 'main');
      const sourceId = sharedWorktree ? 'a' : 'push-canonical';
      const sourcePath = sharedWorktree ? join(work, 'a') : work;
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, sourcePath]);
      let binding: WorktreeBinding | null = null;
      if (managed) {
        binding = await claimWorktree(engine, sourceId, sourcePath);
        if (sharedWorktree) {
          const memberPath = join(work, 'b');
          await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('b','b',$1)", [memberPath]);
          const member = await claimWorktree(engine, 'b', memberPath);
          expect(member.worktree_id).toBe(binding.worktree_id);
        }
        await registerLocalWriter(engine, 'cli');
        expect(await activatePersistence(engine, { confirmQuiesced: true })).toMatchObject({ enabled: true, activated: true });
      }
      try { await run({ home, work, bare, sourceId, binding }); }
      finally { await disposePersistenceConsumer(engine); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}
class ExitSentinel extends Error {
  constructor(readonly code: number) { super(`exit ${code}`); }
}
async function push(args: string[], selectedEngine: BrainEngine = engine) {
  const stdout: string[] = [], stderr: string[] = [];
  const originalExit = process.exit, originalLog = console.log, originalError = console.error;
  let exitCode = 0;
  process.exit = ((code?: number) => { throw new ExitSentinel(code ?? 0); }) as typeof process.exit;
  console.log = (...values: unknown[]) => { stdout.push(values.map(String).join(' ')); };
  console.error = (...values: unknown[]) => { stderr.push(values.map(String).join(' ')); };
  try { await runSources(selectedEngine, ['push', ...args, '--json']); }
  catch (error) { if (error instanceof ExitSentinel) exitCode = error.code; else throw error; }
  finally { process.exit = originalExit; console.log = originalLog; console.error = originalError; }
  return { exitCode, result: JSON.parse(stdout.join('\n')), stderr };
}
function snapshot(work: string) {
  const files: Record<string, string> = {};
  const walk = (relative: string) => {
    for (const entry of readdirSync(join(work, relative), { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const path = join(relative, entry.name);
      if (entry.isDirectory()) walk(path);
      else files[path] = readFileSync(join(work, path)).toString('base64');
    }
  };
  walk('');
  return { files, index: readFileSync(join(work, '.git', 'index')).toString('base64'),
    head: readFileSync(join(work, '.git', 'HEAD')).toString('base64'), localHead: git(work, 'rev-parse', 'HEAD') };
}
function pendingCommit(f: Fixture) {
  writeFileSync(join(f.work, 'committed.md'), 'already committed canonical content\n');
  git(f.work, 'add', 'committed.md');
  git(f.work, 'commit', '-qm', 'canonical publisher commit');
  return git(f.work, 'rev-parse', 'HEAD');
}
function hooks(f: Fixture) {
  const directory = join(f.home, 'custom-hooks'); mkdirSync(directory);
  const markers = ['pre-push', 'post-commit'].map(name => join(f.home, `${name}-executed`));
  for (const [index, name] of ['pre-push', 'post-commit'].entries()) {
    const path = join(directory, name);
    writeFileSync(path, `#!/bin/sh\nprintf executed > '${markers[index]}'\nexit 81\n`);
    chmodSync(path, 0o700);
  }
  git(f.work, 'config', 'core.hooksPath', directory);
  return markers;
}

test('managed push publishes an already committed ref, preserving dirty files and index byte-for-byte', () => fixture(async f => {
  const oldRemote = git(f.bare, 'rev-parse', 'refs/heads/main');
  const committed = pendingCommit(f);
  const markers = hooks(f);
  writeFileSync(join(f.work, 'note.md'), 'uncommitted canonical edit\n');
  writeFileSync(join(f.work, 'staged.md'), 'staged but not committed\n');
  git(f.work, 'add', 'staged.md');
  writeFileSync(join(f.work, 'staged.md'), 'unstaged edit over staged bytes\n');
  writeFileSync(join(f.work, 'untracked.md'), 'untracked private content\n');
  const before = snapshot(f.work);
  expect(committed).not.toBe(oldRemote);
  const outcome = await push([f.sourceId]);
  expect(outcome).toMatchObject({ exitCode: 0, result: { status: 'pushed', managed: true, committed: false, push: 'committed' } });
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(committed);
  expect(git(f.bare, 'show', 'refs/heads/main:note.md')).toBe('original canonical content');
  expect(git(f.bare, 'ls-tree', '-r', '--name-only', 'refs/heads/main')).toBe('committed.md\nnote.md');
  for (const marker of markers) expect(existsSync(marker)).toBe(false);
  expect(git(f.work, 'config', 'core.hooksPath')).toBe(join(f.home, 'custom-hooks'));
}), 60_000);

test('managed push scans committed HEAD, refuses a known secret before transport, and leaves all bytes untouched', () => fixture(async f => {
  const secret = 'gh' + 'p_' + 'A'.repeat(36);
  writeFileSync(join(f.work, 'committed.md'), `token=${secret}\n`);
  git(f.work, 'add', 'committed.md');
  git(f.work, 'commit', '-qm', 'canonical secret fixture');
  const markers = hooks(f);
  const received = join(f.home, 'receive-executed');
  const receiveHook = join(f.bare, 'hooks', 'pre-receive');
  writeFileSync(receiveHook, `#!/bin/sh\nprintf executed > '${received}'\n`);
  chmodSync(receiveHook, 0o700);
  // Neither clean dirty bytes nor an index deletion can hide the committed
  // secret from the gate. The transport contract never stages those edits.
  writeFileSync(join(f.work, 'committed.md'), 'redacted only on disk\n');
  git(f.work, 'rm', '--cached', '-q', 'committed.md');
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  const outcome = await push([f.sourceId]);
  expect(outcome).toMatchObject({ exitCode: 1, result: { status: 'refused', managed: true, code: 'blocked_secrets' } });
  expect(outcome.result.reason).toContain('committed.md:1');
  expect(outcome.result.reason).toContain('[github_token]');
  expect(JSON.stringify(outcome)).not.toContain(secret);
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
  expect(existsSync(received)).toBe(false);
  for (const marker of markers) expect(existsSync(marker)).toBe(false);
}), 60_000);

test('managed clean HEAD ignores secrets in dirty, staged, ignored and untracked noncanonical files', () => fixture(async f => {
  const committed = pendingCommit(f), markers = hooks(f);
  const secret = 'gh' + 'p_' + 'B'.repeat(36);
  writeFileSync(join(f.work, 'note.md'), secret);
  writeFileSync(join(f.work, 'staged.md'), secret);
  git(f.work, 'add', 'staged.md');
  writeFileSync(join(f.work, '.gitignore'), '.env*\nignored/**\n');
  mkdirSync(join(f.work, 'ignored'));
  writeFileSync(join(f.work, 'ignored', 'credentials'), secret);
  writeFileSync(join(f.work, '.env'), secret);
  writeFileSync(join(f.work, 'untracked.md'), secret);
  const before = snapshot(f.work);
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 0, result: { status: 'pushed', committed: false } });
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(committed);
  expect(snapshot(f.work)).toEqual(before);
  for (const marker of markers) expect(existsSync(marker)).toBe(false);
}), 60_000);

test('managed subdirectory push scans every committed root path including tracked ignored files', () => fixture(async f => {
  const secret = 'gh' + 'p_' + 'C'.repeat(36);
  writeFileSync(join(f.work, '.gitignore'), 'b/private.md\n');
  writeFileSync(join(f.work, 'b', 'private.md'), secret);
  git(f.work, 'add', '.gitignore');
  git(f.work, 'add', '-f', 'b/private.md');
  git(f.work, 'commit', '-qm', 'tracked ignored sibling');
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  expect(await push(['--path', join(f.work, 'a')])).toMatchObject({ exitCode: 1, result: { code: 'blocked_secrets' } });
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
}, true, true), 60_000);

test('managed committed deny-list paths refuse regardless of ignore and scanner allowlist', () => fixture(async f => {
  writeFileSync(join(f.work, '.gitignore'), '.env*\n');
  writeFileSync(join(f.work, '.env'), 'ordinary content without a secret\n');
  git(f.work, 'add', '.gitignore');
  git(f.work, 'add', '-f', '.env');
  git(f.work, 'commit', '-qm', 'tracked deny path');
  writeFileSync(join(f.work, '.gbrain-scan-allow'), '.env\n');
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 1, result: { code: 'blocked_tracked_deny' } });
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
}), 60_000);

test('managed committed binary content is scanned and existing fingerprint/path allowlists still apply', () => fixture(async f => {
  const secret = 'gh' + 'p_' + 'D'.repeat(36);
  const content = `\0token=${secret}\n`;
  writeFileSync(join(f.work, 'binary.dat'), content);
  writeFileSync(join(f.work, 'allowed.md'), 'gh' + 'p_' + 'E'.repeat(36));
  git(f.work, 'add', 'binary.dat', 'allowed.md');
  git(f.work, 'commit', '-qm', 'binary and allowlist fixtures');
  const committed = git(f.work, 'rev-parse', 'HEAD'), markers = hooks(f);
  const remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 1, result: { code: 'blocked_secrets' } });
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
  const fingerprint = scanText(content)[0]!.fingerprint;
  writeFileSync(join(f.work, '.gbrain-scan-allow'), `# existing policy\n${fingerprint}\nallowed.md\n`);
  const before = snapshot(f.work);
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 0, result: { status: 'pushed', committed: false } });
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(committed);
  expect(snapshot(f.work)).toEqual(before);
  for (const marker of markers) expect(existsSync(marker)).toBe(false);
}), 60_000);

test('managed push fails closed on oversized and missing committed blobs without index or worktree mutation', () => fixture(async f => {
  writeFileSync(join(f.work, 'oversized.dat'), Buffer.alloc(SCAN_MAX_FILE_BYTES + 1, 65));
  git(f.work, 'add', 'oversized.dat');
  git(f.work, 'commit', '-qm', 'over scan cap');
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main'), markers = hooks(f);
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 1, result: { code: 'blocked_unscannable' } });
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
  // A missing immutable object is not a deletion exemption. Reading only the
  // HEAD tree still exposes the path and must fail before any wire attempt.
  const oid = git(f.work, 'rev-parse', 'HEAD:note.md');
  rmSync(join(f.work, '.git', 'objects', oid.slice(0, 2), oid.slice(2)));
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 1, result: { code: 'blocked_unscannable' } });
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
  for (const marker of markers) expect(existsSync(marker)).toBe(false);
}), 60_000);

test('managed push fails closed on unsupported gitlink content', () => fixture(async f => {
  const oid = git(f.work, 'rev-parse', 'HEAD');
  git(f.work, 'update-index', '--add', '--cacheinfo', `160000,${oid},external`);
  git(f.work, 'commit', '-qm', 'unsupported committed gitlink');
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 1, result: { code: 'blocked_unscannable' } });
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
}), 60_000);

test('default shared native/grouped transport cannot bypass the secret gate', () => fixture(async f => {
  writeFileSync(join(f.work, 'committed.md'), 'gh' + 'p_' + 'F'.repeat(36));
  git(f.work, 'add', 'committed.md');
  git(f.work, 'commit', '-qm', 'default transport secret');
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main'), markers = hooks(f);
  const lock = await acquireWorktree(f.binding!, 0, undefined, engine);
  expect(lock).not.toBeNull();
  try {
    // Same unadorned call used by publishGitEffect and grouped effects. No
    // optional flag or periodic CLI gate can make the immediate push safe.
    let refusal: unknown;
    try { await pushGitRoot(f.work); } catch (error) { refusal = error; }
    expect(refusal).toMatchObject({ code: 'publish_secret_found', reason: 'blocked_secrets' });
    expect(snapshot(f.work)).toEqual(before);
    expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
    for (const marker of markers) expect(existsSync(marker)).toBe(false);
  } finally { await lock?.release(); }
}), 60_000);

for (const replacedKind of ['commit', 'tree', 'blob'] as const) {
  test(`managed transport scans original secret objects despite a clean ${replacedKind} replacement ref`, () => fixture(async f => {
    const clean = git(f.work, 'rev-parse', 'HEAD');
    const secret = 'gh' + 'p_' + 'H'.repeat(36);
    writeFileSync(join(f.work, 'note.md'), `token=${secret}\n`);
    git(f.work, 'add', 'note.md');
    git(f.work, 'commit', '-qm', 'original secret object');
    const unsafe = git(f.work, 'rev-parse', 'HEAD');
    const suffix = replacedKind === 'tree' ? '^{tree}' : ':note.md';
    const original = replacedKind === 'commit' ? unsafe : git(f.work, '--no-replace-objects', 'rev-parse', `${unsafe}${suffix}`);
    const replacement = replacedKind === 'commit' ? clean : git(f.work, '--no-replace-objects', 'rev-parse', `${clean}${suffix}`);
    // Real Git replacement refs produce a clean virtual view while push packs
    // the original secret object. A pinned SHA alone cannot prove scan parity.
    git(f.work, 'replace', original, replacement);
    expect(git(f.work, 'show', 'HEAD:note.md')).toBe('original canonical content');
    expect(git(f.work, '--no-replace-objects', 'show', 'HEAD:note.md')).toContain(secret);
    const replacementRef = git(f.work, 'show-ref', '--verify', `refs/replace/${original}`);
    const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main'), markers = hooks(f);
    const outcome = await push([f.sourceId]);
    expect(outcome).toMatchObject({ exitCode: 1, result: { status: 'refused', code: 'blocked_secrets' } });
    expect(outcome.result.reason).toContain('note.md:1');
    expect(JSON.stringify(outcome)).not.toContain(secret);
    expect(snapshot(f.work)).toEqual(before);
    expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
    expect(git(f.work, 'show-ref', '--verify', `refs/replace/${original}`)).toBe(replacementRef);
    for (const marker of markers) expect(existsSync(marker)).toBe(false);
  }), 60_000);
}

test('managed transport pushes only the scanned immutable ref if HEAD moves during blob reads', () => fixture(async f => {
  const committed = pendingCommit(f);
  writeFileSync(join(f.work, 'later.md'), 'gh' + 'p_' + 'G'.repeat(36));
  git(f.work, 'add', 'later.md');
  git(f.work, 'commit', '-qm', 'later unsafe ref');
  const later = git(f.work, 'rev-parse', 'HEAD');
  git(f.work, 'update-ref', 'refs/heads/main', committed, later);
  const markers = hooks(f), before = snapshot(f.work);
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const bin = join(f.home, 'git-proxy'), changed = join(f.home, 'head-moved');
  mkdirSync(bin);
  const proxy = join(bin, 'git');
  // A non-cooperating Git writer advances the branch just after a scanned
  // object read. Its new HEAD must never replace the ref passed to transport.
  writeFileSync(proxy, `#!/bin/sh\ncase "$*" in\n  *"cat-file blob"*)\n    '${realGit}' "$@"\n    status=$?\n    if [ ! -e '${changed}' ]; then\n      '${realGit}' -C '${f.work}' update-ref refs/heads/main '${later}' '${committed}' || exit 82\n      printf changed > '${changed}'\n    fi\n    exit "$status"\n    ;;\nesac\nexec '${realGit}' "$@"\n`);
  chmodSync(proxy, 0o700);
  await withEnv({ PATH: `${bin}:${process.env.PATH}` }, async () => {
    expect(await push([f.sourceId])).toMatchObject({ exitCode: 0, result: { status: 'pushed', committed: false } });
  });
  expect(existsSync(changed)).toBe(true);
  expect(git(f.work, 'rev-parse', 'HEAD')).toBe(later);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(committed);
  expect(snapshot(f.work)).toEqual({ ...before, localHead: later });
  for (const marker of markers) expect(existsSync(marker)).toBe(false);
}), 60_000);

test('managed dirty-only retry cannot turn uncommitted content into a new commit', () => fixture(async f => {
  const markers = hooks(f);
  const remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  writeFileSync(join(f.work, 'note.md'), 'not eligible for Git publication\n');
  const before = snapshot(f.work);
  expect((await push([f.sourceId])).result).toMatchObject({ status: 'pushed', committed: false });
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
  for (const marker of markers) expect(existsSync(marker)).toBe(false);
}), 60_000);

test('divergent remote refuses without fetching, pulling, merging, rebasing or changing canonical bytes', () => fixture(async f => {
  const peer = join(f.home, 'peer');
  git(f.home, 'clone', '-q', f.bare, peer);
  git(peer, 'config', 'user.name', 'Remote fixture');
  git(peer, 'config', 'user.email', 'remote@example.invalid');
  writeFileSync(join(peer, 'remote.md'), 'remote-only content\n');
  git(peer, 'add', 'remote.md'); git(peer, 'commit', '-qm', 'remote change'); git(peer, 'push', '-q');
  const remoteHead = git(f.bare, 'rev-parse', 'refs/heads/main');
  const trackedRemote = git(f.work, 'rev-parse', 'refs/remotes/origin/main');
  pendingCommit(f);
  const markers = hooks(f);
  writeFileSync(join(f.work, 'note.md'), 'dirty content to preserve\n');
  const before = snapshot(f.work);
  const outcome = await push([f.sourceId]);
  expect(outcome).toMatchObject({ exitCode: 1, result: { status: 'refused', code: 'git_push_unavailable' } });
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remoteHead);
  expect(git(f.work, 'rev-parse', 'refs/remotes/origin/main')).toBe(trackedRemote);
  for (const path of ['FETCH_HEAD', 'MERGE_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply']) {
    expect(existsSync(join(f.work, '.git', path))).toBe(false);
  }
  for (const marker of markers) expect(existsSync(marker)).toBe(false);
}), 60_000);

test('managed --path uses the proven binding, not the legacy workspace writer', () => fixture(async f => {
  const committed = pendingCommit(f);
  writeFileSync(join(f.work, 'note.md'), 'dirty path push\n');
  const before = snapshot(f.work);
  expect((await push(['--path', f.work])).result).toMatchObject({ status: 'pushed', managed: true, committed: false });
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(committed);
  expect(snapshot(f.work)).toEqual(before);
}), 60_000);

test('shared-worktree --path selects live b after representative a is archived, including aliases and exact root', () => fixture(async f => {
  await runManagedSourceLifecycle(engine, { operation: 'archive', sourceId: 'a' });
  expect(await engine.executeRaw("SELECT source_id FROM persistence_source_bindings WHERE source_id='a'")).toEqual([{ source_id: 'a' }]);
  const alias = join(f.home, 'b-alias');
  symlinkSync(join(f.work, 'b'), alias, 'dir');
  const markers = hooks(f);
  for (const [index, requested] of [join(f.work, 'b'), alias, f.work].entries()) {
    const filename = `pending-${index}.md`;
    writeFileSync(join(f.work, filename), `already committed member retry ${index}\n`);
    git(f.work, '-c', 'core.hooksPath=/dev/null', 'add', filename);
    git(f.work, '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', `member retry ${index}`);
    writeFileSync(join(f.work, 'b', 'member.md'), `dirty b bytes ${index}\n`);
    git(f.work, 'add', 'b/member.md');
    writeFileSync(join(f.work, 'b', 'member.md'), `unstaged b bytes ${index}\n`);
    const before = snapshot(f.work);
    const committed = git(f.work, 'rev-parse', 'HEAD');
    expect(await push(['--path', requested])).toMatchObject({ exitCode: 0,
      result: { status: 'pushed', managed: true, committed: false } });
    expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(committed);
    expect(snapshot(f.work)).toEqual(before);
    for (const marker of markers) expect(existsSync(marker)).toBe(false);
  }
}, true, true), 60_000);

test('shared --path refuses ancestors, unrelated paths, foreign/draining owners and missing bindings', () => fixture(async f => {
  await runManagedSourceLifecycle(engine, { operation: 'archive', sourceId: 'a' });
  pendingCommit(f);
  mkdirSync(join(f.work, 'unbound-directory'));
  const remote = git(f.bare, 'rev-parse', 'refs/heads/main'), before = snapshot(f.work);
  // The refusal registry relates this ancestor to the worktree, but it is not
  // an exact canonical root or an enclosing live source directory.
  expect(await push(['--path', f.home])).toMatchObject({ exitCode: 1, result: { code: 'owner_unavailable' } });
  expect(await push(['--path', join(f.work, 'unbound-directory')])).toMatchObject({ exitCode: 1, result: { code: 'owner_unavailable' } });
  await engine.executeRaw("UPDATE persistence_worktrees SET state='draining' WHERE id=$1::uuid", [f.binding!.worktree_id]);
  expect(await push(['--path', join(f.work, 'b')])).toMatchObject({ exitCode: 1, result: { code: 'owner_unavailable' } });
  await engine.executeRaw("UPDATE persistence_worktrees SET state='active',owner_host_id=gen_random_uuid() WHERE id=$1::uuid", [f.binding!.worktree_id]);
  expect(await push(['--path', join(f.work, 'b')])).toMatchObject({ exitCode: 1, result: { code: 'owner_unavailable' } });
  await engine.executeRaw('UPDATE persistence_worktrees SET owner_host_id=$2::uuid WHERE id=$1::uuid',
    [f.binding!.worktree_id, f.binding!.owner_host_id]);
  await engine.executeRaw("DELETE FROM persistence_source_bindings WHERE source_id='b'");
  expect(await push(['--path', join(f.work, 'b')])).toMatchObject({ exitCode: 1, result: { code: 'owner_unavailable' } });
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
  expect(snapshot(f.work)).toEqual(before);
}, true, true), 60_000);

test('selected live --path binding is revalidated after native-lock acquisition', () => fixture(async f => {
  await runManagedSourceLifecycle(engine, { operation: 'archive', sourceId: 'a' });
  pendingCommit(f);
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  let changed = false;
  const selected = new Proxy(engine, { get(target, property) {
    if (property === 'transaction') return async (run: (tx: BrainEngine) => Promise<unknown>) => {
      if (!changed) {
        changed = true;
        await target.executeRaw('UPDATE persistence_worktrees SET owner_epoch=owner_epoch+1 WHERE id=$1::uuid', [f.binding!.worktree_id]);
      }
      return target.transaction(run);
    };
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } }) as BrainEngine;
  expect(await push(['--path', join(f.work, 'b')], selected)).toMatchObject({ exitCode: 1, result: { code: 'owner_unavailable' } });
  expect(changed).toBe(true);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
  expect(snapshot(f.work)).toEqual(before);
}, true, true), 60_000);

test('same-root rebind between path selection and binding snapshot cannot publish for the now-unbound requested directory', () => fixture(async f => {
  await runManagedSourceLifecycle(engine, { operation: 'archive', sourceId: 'a' });
  mkdirSync(join(f.work, 'c'));
  writeFileSync(join(f.work, 'c', 'uncommitted.md'), 'new source directory bytes\n');
  pendingCommit(f);
  const requested = join(f.work, 'b');
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  let rebound = false;
  let afterRebind = before;
  const selected = new Proxy(engine, { get(target, property) {
    if (property === 'executeRaw') return async (sql: string, params?: unknown[]) => {
      const rows = await target.executeRaw(sql, params);
      if (!rebound && sql.includes('AS source_path')) {
        rebound = true;
        // Return the real selection rows only after the normal lifecycle has
        // rebound b, before runPush's initial getWorktreeBinding snapshot.
        await runManagedSourceLifecycle(target, { operation: 'rebind', sourceId: 'b', path: join(f.work, 'c') });
        afterRebind = snapshot(f.work);
      }
      return rows;
    };
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } }) as BrainEngine;
  expect(await push(['--path', requested], selected)).toMatchObject({ exitCode: 1, result: { code: 'owner_unavailable' } });
  expect(rebound).toBe(true);
  expect(await engine.executeRaw("SELECT local_path FROM sources WHERE id='b'")).toEqual([{ local_path: join(f.work, 'c') }]);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
  expect(snapshot(f.work)).toEqual(afterRebind);
  expect(afterRebind.index).toBe(before.index);
  expect(afterRebind.files['b/member.md']).toBe(before.files['b/member.md']);
}, true, true), 60_000);



test('the canonical native ownership lock excludes periodic pushes without publishing pending HEAD', () => fixture(async f => {
  pendingCommit(f);
  const remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  const before = snapshot(f.work);
  const lock = await acquireWorktree(f.binding!, 0, undefined, engine);
  expect(lock).not.toBeNull();
  try {
    expect(await push([f.sourceId])).toMatchObject({ exitCode: 0, result: { status: 'skipped_in_flight', managed: true } });
    expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
    expect(snapshot(f.work)).toEqual(before);
  } finally { await lock?.release(); }
  expect((await push([f.sourceId])).result.status).toBe('pushed');
}), 60_000);

test('managed push refuses foreign owners and draining worktrees rather than falling back to legacy writes', () => fixture(async f => {
  pendingCommit(f);
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  await engine.executeRaw("UPDATE persistence_worktrees SET state='draining' WHERE id=$1::uuid", [f.binding!.worktree_id]);
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 1, result: { code: 'owner_unavailable' } });
  await engine.executeRaw("UPDATE persistence_worktrees SET state='active',owner_host_id=gen_random_uuid() WHERE id=$1::uuid", [f.binding!.worktree_id]);
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 1, result: { code: 'owner_unavailable' } });
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
  expect(snapshot(f.work)).toEqual(before);
}), 60_000);

test('managed push refuses legacy branch, message and visibility overrides without mutation', () => fixture(async f => {
  pendingCommit(f);
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  for (const args of [['--branch', 'other'], ['--message', 'legacy commit'], ['--allow-unverified-remote']]) {
    expect(await push([f.sourceId, ...args])).toMatchObject({ exitCode: 1, result: { code: 'invalid_params' } });
  }
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
}), 60_000);

test('managed no-tracking branch skips transport without inventing a destination or committing', () => fixture(async f => {
  git(f.work, 'config', '--unset', 'branch.main.remote');
  writeFileSync(join(f.work, 'note.md'), 'dirty without upstream\n');
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 0, result: { status: 'skipped', reason: 'no_tracking_remote', committed: false } });
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
}), 60_000);

test('a stale source incarnation or native connector binding never authorizes a Git push', () => fixture(async f => {
  pendingCommit(f);
  const before = snapshot(f.work), remote = git(f.bare, 'rev-parse', 'refs/heads/main');
  await engine.executeRaw('UPDATE persistence_source_bindings SET source_incarnation=gen_random_uuid() WHERE source_id=$1', [f.sourceId]);
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 1, result: { code: 'owner_unavailable' } });
  await engine.executeRaw('UPDATE persistence_source_bindings SET source_incarnation=$2::uuid WHERE source_id=$1',
    [f.sourceId, f.binding!.source_incarnation]);
  await engine.executeRaw("UPDATE sources SET config=jsonb_set(config,'{kind}','\"github\"'::jsonb) WHERE id=$1", [f.sourceId]);
  expect(await push([f.sourceId])).toMatchObject({ exitCode: 1, result: { code: 'owner_unavailable' } });
  expect(snapshot(f.work)).toEqual(before);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(remote);
}), 60_000);


test('unmanaged manual source retains legacy scan-gated stage, commit and push behavior', () => fixture(async f => {
  const oldHead = git(f.work, 'rev-parse', 'HEAD');
  writeFileSync(join(f.work, 'manual.md'), 'legacy manual publication\n');
  const outcome = await push([f.sourceId, '--allow-unverified-remote']);
  expect(outcome).toMatchObject({ exitCode: 0, result: { status: 'pushed', committed: true } });
  expect(git(f.work, 'rev-parse', 'HEAD')).not.toBe(oldHead);
  expect(git(f.bare, 'rev-parse', 'refs/heads/main')).toBe(git(f.work, 'rev-parse', 'HEAD'));
  expect(git(f.bare, 'show', 'refs/heads/main:manual.md')).toBe('legacy manual publication');
}, false), 60_000);
