import { join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { OperationError } from '../core/ops/contract.ts';
import { managedFilesystemRootFor } from '../core/persistence/filesystem-guard.ts';
import { managedPersistenceEnabled, getWorktreeBinding, acquireWorktree, containsPath, readManagedMode } from '../core/persistence/ownership.ts';
import { existingLocalHostId } from '../core/persistence/identity.ts';
import { canonicalFilesystemPath } from '../core/persistence/root-registry.ts';
import { pushGitRoot } from '../core/persistence/effect-git.ts';
import type { NativeLockHandle } from '../core/persistence/native-lock.ts';
import { isConnectorSourceKind } from '../core/persistence/connector-identity.ts';

/**
 * The managed branch of `sources push`: true when the source or `--path` resolves to an activated canonical worktree
 * (the push ran or refused), false for an unmanaged manual workspace (the legacy push runs). An unmarked manual
 * --path stays DB-free. A marker is refusal evidence, never authority: the selected database must prove an active
 * local binding.
 */
export async function runManagedPush(engine: BrainEngine, opts: { id?: string; path?: string; dir: string; branch?: string; message?: string; allowUnverified: boolean; scanTimeout?: string; json: boolean }): Promise<boolean> {
  const { path, dir, json } = opts;
  const managedPath = managedFilesystemRootFor(dir);
  if (!(opts.id || managedPath) || !await managedPersistenceEnabled(engine)) return false;
  let managedId = opts.id;
  const requestedPath = path === undefined ? null : canonicalFilesystemPath(path);
  const hostId = existingLocalHostId();
  if (!managedId && hostId) {
    const requested = requestedPath!;
    // Refusal registries collapse shared roots to a representative source.
    // Route --path using a live incarnation in this selected database instead.
    const candidates = await engine.executeRaw<{ source_id: string; source_path: string; root: string; relative_path: string; kind: string | null }>(
      `SELECT s.id AS source_id,s.local_path AS source_path,h.local_path AS root,b.relative_path,s.config->>'kind' AS kind
       FROM sources s JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
       JOIN persistence_host_bindings h ON h.worktree_id=b.worktree_id AND h.host_id=$1::uuid
       JOIN persistence_worktrees w ON w.id=b.worktree_id AND w.owner_host_id=$1::uuid AND w.state='active'
       WHERE NOT s.archived AND s.local_path IS NOT NULL ORDER BY s.id`, [hostId]);
    let matchedDepth = -1;
    for (const candidate of candidates) {
      if (isConnectorSourceKind(candidate.kind)) continue;
      const sourcePath = canonicalFilesystemPath(candidate.source_path);
      if (sourcePath.length <= matchedDepth) continue;
      if (sourcePath !== canonicalFilesystemPath(join(candidate.root, candidate.relative_path))) continue;
      if (!containsPath(sourcePath, requested) && canonicalFilesystemPath(candidate.root) !== requested) continue;
      // Prefer the deepest actual enclosing source; ties keep source-id order.
      managedId = candidate.source_id;
      matchedDepth = sourcePath.length;
    }
  }
  const binding = managedId ? await getWorktreeBinding(engine, managedId, hostId) : null;
  if (!binding && !managedPath) return false;
  let lock: NativeLockHandle | null = null;
  try {
    if (!binding || !hostId || binding.owner_host_id !== hostId || binding.state !== 'active' || !binding.local_path
      || !containsPath(canonicalFilesystemPath(binding.local_path), canonicalFilesystemPath(dir))) {
      throw new OperationError('owner_unavailable', 'This host has no active canonical owner binding for the push.',
        'Run gbrain sources writer status on the owner host; no commits or files were changed.');
    }
    if (opts.branch !== undefined || opts.message !== undefined || opts.allowUnverified || opts.scanTimeout !== undefined) {
      throw new OperationError('invalid_params', 'Managed push accepts only the source/path and --json.',
        'Managed push retries the current committed HEAD to its existing tracking remote; branch, message and visibility overrides are only for unmanaged workspaces.');
    }
    lock = await acquireWorktree(binding, 0, undefined, engine);
    if (!lock) {
      const result = { status: 'skipped_in_flight', managed: true, committed: false, repoRoot: binding.local_path };
      console.log(json ? JSON.stringify(result) : 'skipped: canonical worktree is busy');
      return true;
    }
    const result = await engine.transaction(async tx => {
      const enabled = await readManagedMode(tx, { lock: 'share' });
      await tx.executeRaw('SELECT id FROM persistence_worktrees WHERE id=$1::uuid FOR SHARE', [binding.worktree_id]);
      const current = await getWorktreeBinding(tx, managedId!, hostId);
      const [source] = await tx.executeRaw<{ incarnation: string; local_path: string | null; archived: boolean; kind: string | null }>(
        "SELECT incarnation,local_path,archived,config->>'kind' AS kind FROM sources WHERE id=$1 FOR SHARE", [managedId]);
      if (!enabled || !current || !source || source.archived || isConnectorSourceKind(source.kind)
        || source.incarnation !== binding.source_incarnation || current.source_incarnation !== binding.source_incarnation
        || current.worktree_id !== binding.worktree_id || current.owner_host_id !== hostId || current.state !== 'active'
        || String(current.owner_epoch) !== String(binding.owner_epoch)
        || String(current.topology_generation) !== String(binding.topology_generation)
        || current.local_path !== binding.local_path || current.coordination_path !== binding.coordination_path
        || current.relative_path !== binding.relative_path
        || !source.local_path || canonicalFilesystemPath(source.local_path) !== canonicalFilesystemPath(join(binding.local_path!, current.relative_path))
        || (requestedPath !== null && !containsPath(canonicalFilesystemPath(source.local_path), requestedPath)
          && canonicalFilesystemPath(current.local_path!) !== requestedPath)) {
        throw new OperationError('owner_unavailable', 'Canonical ownership changed before push.',
          'Inspect gbrain sources writer status on the owner host and retry; no commits or files were changed.');
      }
      // pushGitRoot scans the exact committed HEAD with the workspace secret policy before transport (effect-git.ts).
      const pushed = await pushGitRoot(binding.local_path!);
      return { status: pushed.push === 'committed' ? 'pushed' : 'skipped', managed: true, committed: false, repoRoot: binding.local_path, ...pushed };
    });
    console.log(json ? JSON.stringify(result) : result.status === 'pushed'
      ? `Pushed ${result.repoRoot} (already committed HEAD; no new commit)`
      : `skipped: ${'reason' in result ? result.reason : 'nothing to push'}`);
    return true;
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    const result = { status: 'refused', managed: true, code: error.reason ?? error.code, reason: error.message, fix: error.suggestion };
    if (json) console.log(JSON.stringify(result));
    else console.error(`push refused (${error.code}): ${error.message}\n${error.suggestion ?? ''}`);
    return process.exit(1);
  } finally { await lock?.release(); }
}

