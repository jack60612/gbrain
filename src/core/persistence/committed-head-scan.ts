import { join } from 'node:path';
import { OperationError } from '../ops/contract.ts';
import { scanText, SCAN_MAX_FILE_BYTES } from '../secret-scan.ts';
import { loadWorkspaceAllowlist, matchesGlob, pathAllowlisted, SCAN_ALLOW_FILENAME } from '../secret-scan-allowlist.ts';
import { PUSH_DENY_GLOBS } from '../workspace-push.ts';
import { gitBytes, type GitSession } from './effect-git.ts';

/**
 * Every managed Git transport keeps workspace-push's secret policy but reads only the immutable commit, never
 * dirty/index/untracked bytes. Paths are whole-tree paths (a subdirectory source still transports the whole HEAD).
 * Against the live remote `base`, only entries whose blob differs from its tree are scanned (the transport
 * cannot newly carry an unchanged blob, and an 83k-page brain is not re-read on every push); without a readable
 * remote tip the whole HEAD tree is. Tracked ignore matches count, allowlisted paths/fingerprints keep the existing
 * gate's semantics, binary blobs are scanned, not exempted. Replacement refs are bypassed: they are a local view,
 * not what Git packs.
 */
export async function scanCommittedHead(session: GitSession, head: string, base: string | null): Promise<void> {
  const root = session.root;
  const fail = (path: string, cause: string): never => {
    throw new OperationError('blocked_unscannable', `Committed HEAD secret scan cannot prove ${path} safe: ${cause}.`,
      `Nothing was pushed; local committed content is retained. Keep committed blobs under ${SCAN_MAX_FILE_BYTES} bytes and readable, or review an explicit path allowlist in ${SCAN_ALLOW_FILENAME}.`);
  };
  // gitBytes: a large brain's listing exceeds the 1 MiB text-step buffer.
  const listing = (await gitBytes(session, base
    ? ['--no-replace-objects', 'diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', base, head]
    : ['--no-replace-objects', 'ls-tree', '-r', '--full-tree', '-z', head]))?.toString('utf-8');
  if (listing === undefined || (listing && !listing.endsWith('\0'))) fail('HEAD', 'tree enumeration failed');
  const entries: Array<{ mode: string; oid: string; path: string }> = [];
  const fields = listing!.split('\0');
  fields.pop();
  if (base) {
    // `:oldmode newmode oldoid newoid status` NUL `path` NUL
    for (let i = 0; i < fields.length; i += 2) {
      const match = /^:[0-7]{6} ([0-7]{6}) [0-9a-f]+ ([0-9a-f]{40}|[0-9a-f]{64}) ([A-Z])\d*$/.exec(fields[i]!);
      if (!match || fields[i + 1] === undefined) fail('HEAD', 'unsupported diff entry');
      if (match![3] !== 'D') entries.push({ mode: match![1]!, oid: match![2]!, path: fields[i + 1]! });
    }
  } else {
    for (const entry of fields) {
      const match = /^([0-7]{6}) [a-z]+ ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/.exec(entry);
      if (!match) fail('HEAD', 'unsupported tree entry');
      entries.push({ mode: match![1]!, oid: match![2]!, path: match![3]! });
    }
  }
  const allowlist = loadWorkspaceAllowlist(root);
  for (const { mode, oid, path } of entries) {
    if (PUSH_DENY_GLOBS.some(glob => matchesGlob(glob, path))) {
      throw new OperationError('blocked_tracked_deny', `Committed HEAD contains deny-list path ${path}.`,
        'Nothing was pushed; local committed content is retained. Remove the tracked deny-list file in a reviewed commit before retrying.');
    }
    if (pathAllowlisted(path, allowlist)) continue;
    if (mode === '160000' || mode === '040000') fail(path, 'unsupported non-blob entry');
    // By object id: no smudge filters, symlink dereferences, index reads or hooks can change the bytes.
    const blob = await gitBytes(session, ['--no-replace-objects', 'cat-file', 'blob', oid]);
    if (blob === null) fail(path, 'committed blob is unreadable');
    if (blob!.length > SCAN_MAX_FILE_BYTES) fail(path, 'blob exceeds the scan cap');
    const findings = scanText(blob!.toString('utf-8'), { allowlist });
    if (findings.length) {
      const first = findings[0]!;
      throw new OperationError('blocked_secrets',
        `Committed HEAD contains ${findings.length} secret finding(s) in ${path}:${first.line} [${first.pattern}] (${first.fingerprint}).`,
        `Nothing was pushed; local committed content is retained. Redact the committed content, or review the finding and add its fingerprint to ${join(root, SCAN_ALLOW_FILENAME)} before retrying.`);
    }
  }
}

