import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { logger } from './logger';
import { LOCK_FILENAME } from './lockfile';
import { ACTIVE_TASK_FILENAME } from './activeTask';

// aidev writes these bookkeeping files into the repo's working directory
// (process.cwd()) while `aidev run` is active. They are not user changes and
// must not trip the dirty-working-tree check — otherwise every branch
// operation fails while a run is in progress (they're untracked for the
// duration of the run, since repos aren't required to .gitignore them).
const AIDEV_OWN_FILES = new Set([LOCK_FILENAME, ACTIVE_TASK_FILENAME]);

// Untracked files under this directory are aidev's own state (cleanup
// timestamps, sessions, caches, ...). Repos aren't required to gitignore them,
// and untracked files never block a branch checkout, so they must not make the
// working tree look dirty. Tracked-but-modified files there still count.
const AIDEV_STATE_DIR_PREFIX = '.aidev/';

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  timeout?: number;
}

function git(args: string[], cwd?: string, opts?: GitOptions): { stdout: string; stderr: string; status: number } {
  const result = spawnSync('git', args, {
    cwd: cwd || process.cwd(),
    encoding: 'utf8',
    ...(opts?.env ? { env: opts.env } : {}),
    ...(opts?.timeout ? { timeout: opts.timeout } : {}),
  });
  return {
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    status: result.status ?? 1,
  };
}

const PROTECTED_BRANCHES = new Set(['main', 'master', 'develop', 'production']);

export function isProtectedBranch(branch: string): boolean {
  return PROTECTED_BRANCHES.has(branch.toLowerCase());
}

export function getCurrentBranch(cwd?: string): string | null {
  const result = git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  if (result.status !== 0) return null;
  return result.stdout.trim() || null;
}

export function remoteBranchExists(remote: string, branch: string): boolean {
  const result = git(['ls-remote', '--heads', remote, branch]);
  return result.status === 0 && result.stdout.trim().length > 0;
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * On Windows, deletes dirty paths whose basename is a reserved device name and
 * returns the remaining paths. Uses the `\\?\` prefix so the Win32 name
 * normalisation doesn't redirect the delete to the device. No-op elsewhere.
 */
function removeWindowsReservedFiles(paths: string[]): string[] {
  if (process.platform !== 'win32') return paths;

  const candidates = paths.filter((path) =>
    WINDOWS_RESERVED_NAME.test(posix.basename(path.replace(/\\/g, '/')))
  );
  if (candidates.length === 0) return paths;

  // `git status` paths are relative to the repo root (not necessarily the cwd),
  // so resolve against the toplevel. Only untracked entries may be deleted —
  // a modified tracked file such as `aux.js` must go through the normal stash.
  const top = git(['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || !top.stdout.trim()) return paths;
  const root = top.stdout.trim();
  const untrackedList = git(['ls-files', '--others', '--exclude-standard', '--full-name', '-z']);
  const untracked = new Set(untrackedList.stdout.split('\0').filter(Boolean));

  const remaining: string[] = [];
  for (const path of paths) {
    if (!candidates.includes(path)) {
      remaining.push(path);
      continue;
    }
    if (!untracked.has(path)) {
      remaining.push(path);
      continue;
    }
    try {
      const abs = `\\\\?\\${resolve(root, path)}`;
      // Only plain files; never recurse into directories or follow links.
      if (!lstatSync(abs).isFile()) {
        logger.warn(`Leaving reserved-name path that is not a regular file: ${path}`);
        remaining.push(path);
        continue;
      }
      rmSync(abs);
      logger.warn(`Removed Windows-reserved file that git cannot stash: ${path}`);
    } catch (err) {
      logger.warn(`Failed to remove reserved file ${path}: ${err instanceof Error ? err.message : err}`);
      remaining.push(path);
    }
  }
  return remaining;
}

// A git command normally holds index.lock for well under a second. A lock older
// than this is left over from a crashed/killed git process and blocks every
// later git operation forever.
export const STALE_INDEX_LOCK_MS = 5 * 60 * 1000;

/**
 * Removes `.git/index.lock` if it is older than STALE_INDEX_LOCK_MS. aidev holds
 * its own per-repo lock while running, so an old lock file is almost certainly
 * a crash leftover.
 *
 * Assumption: the repo is aidev-owned, so no concurrent interactive git/IDE
 * operation is expected to hold the lock for more than the threshold. Staleness
 * is judged by mtime only (no portable "is a git process running" check); a
 * lock younger than the threshold is left alone and logged. Called once at run
 * startup and again before branch-switching operations.
 * Returns true if a stale lock was removed.
 */
export function removeStaleIndexLock(cwd?: string): boolean {
  const pathResult = git(['rev-parse', '--git-path', 'index.lock'], cwd);
  if (pathResult.status !== 0 || !pathResult.stdout.trim()) return false;
  const lockPath = resolve(cwd || process.cwd(), pathResult.stdout.trim());
  try {
    const stat = lstatSync(lockPath);
    if (!stat.isFile()) return false;
    const ageMs = Date.now() - stat.mtimeMs;
    if (ageMs < STALE_INDEX_LOCK_MS) {
      logger.warn(`Git index lock is recent (${Math.round(ageMs / 1000)}s old) — not removing: ${lockPath}`);
      return false;
    }
    rmSync(lockPath, { force: true });
    logger.warn(`Removed stale git index lock (${Math.round(ageMs / 60000)} min old): ${lockPath}`);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn(`Failed to remove stale index.lock: ${err instanceof Error ? err.message : err}`);
    }
    return false;
  }
}

export type HeadRepairResult = 'ok' | 'repaired' | 'failed';

/**
 * Cheap startup check that HEAD resolves to a readable commit, repairing it if
 * not. Corruption (zero-byte ref file after a crash, garbled HEAD, missing
 * commit object) makes every later git command fail. Repair: drop the broken
 * branch ref, refetch, and point the branch (or the base branch) at its remote
 * counterpart, then reset the index to match. A brand-new repo with no commits
 * is not corruption. Returns 'ok' if healthy, 'repaired' if fixed, 'failed' if
 * HEAD is still broken.
 */
export function repairCorruptHead(remote: string, baseBranch: string, cwd?: string): HeadRepairResult {
  const dir = cwd || process.cwd();
  const healthy = () => git(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], dir).status === 0 &&
    git(['cat-file', '-e', 'HEAD^{commit}'], dir).status === 0;
  if (healthy()) return 'ok';

  const sym = git(['symbolic-ref', '-q', 'HEAD'], dir);
  let ref = sym.status === 0 ? sym.stdout.trim() : '';

  if (ref) {
    // Unborn branch (no commits yet): the ref simply doesn't exist.
    const refPathResult = git(['rev-parse', '--git-path', ref], dir);
    const refPath = refPathResult.status === 0 ? resolve(dir, refPathResult.stdout.trim()) : '';
    const packed = git(['show-ref', '--verify', '-q', ref], dir).status === 0;
    if (!packed && (!refPath || !existsSync(refPath))) return 'ok';
  }

  // Only repair genuine ref/object corruption. A non-repo cwd, a lock, or a
  // permissions error must not cause any mutation.
  if (git(['rev-parse', '--git-dir'], dir).status !== 0) {
    // Nothing to repair outside a repository; later git operations report that themselves.
    return 'ok';
  }
  if (!ref) {
    const probe = git(['rev-parse', '--verify', 'HEAD'], dir);
    if (/lock|permission denied|not a git repository/i.test(probe.stderr || '')) {
      logger.error(`Cannot check git HEAD (${(probe.stderr || '').trim()}) — not repairing`);
      return 'failed';
    }
  }

  logger.warn(`Git HEAD is corrupted${ref ? ` (${ref})` : ''} — attempting repair`);

  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : baseBranch;

  const fetch = git(['fetch', remote], dir);
  if (fetch.status !== 0) {
    logger.warn(`git fetch ${remote} failed (${(fetch.stderr || '').trim()}) — repair may use a stale remote-tracking ref`);
  }

  const removeLooseRef = (fullRef: string) => {
    const pathResult = git(['rev-parse', '--git-path', fullRef], dir);
    if (pathResult.status !== 0) return;
    try {
      rmSync(resolve(dir, pathResult.stdout.trim()), { force: true });
    } catch (err) {
      logger.warn(`Failed to remove broken ref ${fullRef}: ${err instanceof Error ? err.message : err}`);
    }
  };

  const candidates = branch === baseBranch ? [branch] : [branch, baseBranch];
  for (const candidate of candidates) {
    const target = `refs/remotes/${remote}/${candidate}`;
    // Skip this candidate before touching anything if the remote ref is unusable.
    if (git(['rev-parse', '--verify', '-q', `${target}^{commit}`], dir).status !== 0) continue;
    const localRef = `refs/heads/${candidate}`;
    const isBrokenBranch = candidate === branch && ref.startsWith('refs/heads/');
    const localHealthy = !isBrokenBranch &&
      git(['rev-parse', '--verify', '-q', `${localRef}^{commit}`], dir).status === 0;

    // Only touch the ref if it is broken or missing; never overwrite a healthy local branch.
    if (!localHealthy) {
      removeLooseRef(localRef);
      if (git(['update-ref', localRef, target], dir).status !== 0) continue;
    }
    // Only switch HEAD after the branch ref is known good.
    if (git(['symbolic-ref', 'HEAD', localRef], dir).status !== 0) continue;
    git(['reset', '-q'], dir);
    if (healthy()) {
      logger.warn(localHealthy
        ? `Repaired git HEAD: switched to existing healthy branch ${candidate}`
        : `Repaired git HEAD: ${candidate} reset to ${remote}/${candidate}`);
      return 'repaired';
    }
  }

  logger.error('Could not repair git HEAD automatically. Please repair the repository manually.');
  return 'failed';
}

/**
 * Verifies the working tree is clean before a branch-switching operation.
 * Leftovers from failed tasks would otherwise block every later checkout, so
 * a dirty tree is stashed (including untracked files) and the stash entry is
 * dropped immediately — the changes are discarded and no stash accumulates.
 * aidev's own bookkeeping files are excluded. Returns false only if the
 * changes could not be removed.
 */
export function requireCleanWorkingTree(actionDescription: string): boolean {
  removeStaleIndexLock();
  if (!hasChanges()) return true;

  const dirtyFiles = listWorkingTreeChanges();
  logger.warn(
    `Working tree has uncommitted changes before ${actionDescription} — discarding them:\n` +
    dirtyFiles.map((file) => `  ${file}`).join('\n')
  );

  // Windows reserved device names (e.g. `nul`, left by agents redirecting to
  // `> nul`) can't be added by git ("invalid path"), so stash would fail on
  // them forever. Delete them directly instead of stashing.
  const stashable = removeWindowsReservedFiles(dirtyFiles);
  if (stashable.length === 0) {
    return !hasChanges();
  }

  const countBefore = stashCount();
  const stash = git(['stash', 'push', '--include-untracked', '--', ...stashable]);
  if (stash.status !== 0) {
    // Stash can fail on odd paths (quoting, partially-staged states, ...).
    // Fall back to a hard discard of just the dirty paths.
    logger.warn(`git stash failed (${stash.stderr.trim()}) — falling back to hard discard`);
    git(['reset', '--hard', 'HEAD']);
    git(['clean', '-fd', '--', ...stashable]);
    if (hasChanges()) {
      logger.error(`Cannot ${actionDescription}: working tree is still dirty after discard`);
      return false;
    }
    return true;
  }

  // "No local changes to save" exits 0 without creating an entry; only drop ours.
  if (stashCount() > countBefore) {
    const drop = git(['stash', 'drop']);
    if (drop.status !== 0) {
      logger.warn(`git stash drop failed: ${drop.stderr}`);
    }
  }

  if (hasChanges()) {
    logger.error(`Cannot ${actionDescription}: working tree is still dirty after stash`);
    return false;
  }
  return true;
}

export function fetchAndCheckout(remote: string, baseBranch: string): boolean {
  if (!requireCleanWorkingTree('fetch and checkout base branch')) return false;

  logger.debug(`git fetch ${remote}`);
  const fetch = git(['fetch', remote]);
  if (fetch.status !== 0) {
    logger.error(`git fetch failed: ${fetch.stderr}`);
    return false;
  }

  logger.debug(`git checkout ${baseBranch}`);
  const checkout = git(['checkout', baseBranch]);
  if (checkout.status !== 0) {
    logger.error(`git checkout ${baseBranch} failed: ${checkout.stderr}`);
    return false;
  }

  logger.debug(`git pull ${remote} ${baseBranch}`);
  const pull = git(['pull', remote, baseBranch]);
  if (pull.status !== 0) {
    logger.error(`git pull failed: ${pull.stderr}`);
    return false;
  }

  const localRev = git(['rev-parse', 'HEAD']);
  const remoteRev = git(['rev-parse', `${remote}/${baseBranch}`]);
  if (localRev.status === 0 && remoteRev.status === 0 &&
      localRev.stdout.trim() !== remoteRev.stdout.trim()) {
    logger.error(
      `Local ${baseBranch} is out of sync with ${remote}/${baseBranch} after pull — ` +
      'local branch may have diverged. Please resolve manually.'
    );
    return false;
  }

  return true;
}

export function fetchAndCheckoutBranch(remote: string, branch: string): boolean {
  if (!requireCleanWorkingTree(`fetch and checkout branch "${branch}"`)) return false;

  logger.debug(`git fetch ${remote}`);
  const fetchResult = git(['fetch', remote]);
  if (fetchResult.status !== 0) {
    logger.error(`git fetch failed: ${fetchResult.stderr}`);
    return false;
  }

  logger.debug(`git checkout ${branch}`);
  const checkout = git(['checkout', branch]);
  if (checkout.status === 0) {
    logger.debug(`git pull ${remote} ${branch}`);
    const pull = git(['pull', remote, branch]);
    if (pull.status !== 0) {
      logger.warn(`git pull failed: ${pull.stderr} — continuing with local state`);
    }
    return true;
  }

  logger.debug(`git checkout --track ${remote}/${branch}`);
  const track = git(['checkout', '--track', `${remote}/${branch}`]);
  if (track.status !== 0) {
    logger.error(`git checkout --track failed: ${track.stderr}`);
    return false;
  }
  return true;
}

export function createBranch(branch: string, expectedBase?: string): boolean {
  if (expectedBase) {
    const current = getCurrentBranch();
    if (current !== expectedBase) {
      logger.error(
        `Cannot create branch "${branch}": expected to be on "${expectedBase}" but currently on "${current}"`
      );
      return false;
    }
  }
  logger.debug(`git checkout -b ${branch}`);
  const result = git(['checkout', '-b', branch]);
  if (result.status !== 0) {
    logger.error(`git checkout -b ${branch} failed: ${result.stderr}`);
    return false;
  }
  return true;
}

/**
 * Creates a new branch based on the latest remote base branch.
 * Requires a clean working tree (fails fast otherwise — aidev never
 * stashes), fetches the remote, then branches directly from the remote
 * tracking ref (e.g. origin/main) — avoiding the need to checkout or
 * sync the local base branch.
 */
export function createBranchFromRemote(remote: string, baseBranch: string, branch: string): boolean {
  if (!requireCleanWorkingTree(`create branch "${branch}" from remote`)) return false;

  logger.debug(`git fetch ${remote}`);
  const fetchResult = git(['fetch', remote]);
  if (fetchResult.status !== 0) {
    logger.error(`git fetch failed: ${fetchResult.stderr}`);
    return false;
  }

  const startPoint = `${remote}/${baseBranch}`;
  logger.debug(`git checkout -b ${branch} ${startPoint}`);
  const result = git(['checkout', '-b', branch, startPoint]);
  if (result.status !== 0) {
    logger.warn(`git checkout -b ${branch} ${startPoint} failed: ${result.stderr} — trying existing branch`);
    return fetchAndCheckoutBranch(remote, branch);
  }
  return true;
}

export function hasChanges(cwd?: string): boolean {
  return listWorkingTreeChanges(cwd).length > 0;
}

/** Returns relative paths of files with uncommitted working-tree changes. */
export function listWorkingTreeChanges(cwd?: string): string[] {
  // -uall lists untracked files individually instead of collapsing a whole
  // untracked directory (e.g. `.aidev/`) into one entry.
  // -z gives NUL-separated, unquoted paths (git otherwise quotes names with
  // spaces/non-ASCII characters, which breaks later pathspec use). In -z mode
  // a rename/copy entry is followed by an extra entry holding the old path.
  const result = git(['status', '--porcelain', '-z', '-uall'], cwd);
  if (result.status !== 0) return [];

  const paths: string[] = [];
  const entries = result.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const untracked = entry.startsWith('??');
    const path = entry.slice(3);
    if (entry[0] === 'R' || entry[0] === 'C' || entry[1] === 'R' || entry[1] === 'C') i++;
    if (!path || AIDEV_OWN_FILES.has(path)) continue;
    // aidev's skills-source links are never user changes (and must not be
    // stashed/discarded — that would follow or delete the links).
    if (untracked && isAidevSkillsPath(path)) continue;
    if (untracked && path.startsWith(AIDEV_STATE_DIR_PREFIX)) continue;
    paths.push(path);
  }
  return paths;
}

/**
 * Snapshots every uncommitted change (tracked edits, deletions, and untracked
 * files, binary-safe) as a single patch that `applySavedDiff` can re-apply.
 * aidev's own bookkeeping/scratch files are excluded (same rules as
 * listWorkingTreeChanges). The repo's real index and working tree are never
 * touched: staging happens in a throw-away copy of the index.
 * Returns null when there is nothing to save or the snapshot could not be made.
 */
export function createWorkingTreeDiff(cwd?: string): Buffer | null {
  const dir = cwd || process.cwd();
  const head = git(['rev-parse', '--verify', '-q', 'HEAD'], dir);
  if (head.status !== 0) return null;

  const paths = listWorkingTreeChanges(dir);
  if (paths.length === 0) return null;

  const indexPathResult = git(['rev-parse', '--git-path', 'index'], dir);
  if (indexPathResult.status !== 0 || !indexPathResult.stdout.trim()) return null;
  const realIndex = resolve(dir, indexPathResult.stdout.trim());

  const tmpDir = mkdtempSync(join(tmpdir(), 'aidev-diff-'));
  const tmpIndex = join(tmpDir, 'index');
  try {
    if (existsSync(realIndex)) copyFileSync(realIndex, tmpIndex);
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };

    // --literal-pathspecs: file names are data, never globs. -A also records deletions.
    const add = git(['--literal-pathspecs', 'add', '-A', '--', ...paths], dir, { env });
    if (add.status !== 0) {
      logger.warn(`Could not snapshot working tree changes: ${add.stderr.trim()}`);
      return null;
    }

    // Raw bytes: a text patch may contain non-UTF8 content that a utf8 decode would corrupt.
    const diff = spawnSync(
      'git',
      ['diff', '--cached', '--binary', '--no-color', '--no-ext-diff', 'HEAD', '--'],
      { cwd: dir, env, maxBuffer: 1024 * 1024 * 1024 },
    );
    if (diff.status !== 0 || !diff.stdout || diff.stdout.length === 0) {
      if (diff.status !== 0) logger.warn(`git diff failed while snapshotting changes: ${String(diff.stderr).trim()}`);
      return null;
    }
    return diff.stdout;
  } catch (err) {
    logger.warn(`Could not snapshot working tree changes: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export interface ApplyDiffResult {
  applied: boolean;
  /** Applied via a 3-way merge that left conflict markers to resolve. */
  conflicts: boolean;
  /** How the patch went in: a 3-way merge or a plain (context-exact) apply. */
  method?: '3way' | 'plain';
  error?: string;
}

/**
 * Re-applies a patch made by createWorkingTreeDiff. Tries `git apply --3way`
 * first (tolerates a moved base; stages what it applies), then falls back to a
 * plain `git apply` for patches whose blobs are unavailable. Never throws.
 */
export function applySavedDiff(cwd: string, diffPath: string): ApplyDiffResult {
  if (!existsSync(diffPath)) {
    return { applied: false, conflicts: false, error: `Diff file not found: ${diffPath}` };
  }

  const threeWay = git(['apply', '--3way', '--whitespace=nowarn', '--', diffPath], cwd);
  if (threeWay.status === 0) return { applied: true, conflicts: false, method: '3way' };
  // 3-way exits non-zero but still applies the patch, with markers, on content conflicts.
  if (/with conflicts/i.test(threeWay.stderr)) {
    logger.warn(`Saved diff applied with conflicts: ${threeWay.stderr.trim()}`);
    return { applied: true, conflicts: true, method: '3way' };
  }

  logger.debug(`git apply --3way failed (${threeWay.stderr.trim()}) — trying plain apply`);
  const plain = git(['apply', '--whitespace=nowarn', '--', diffPath], cwd);
  if (plain.status === 0) return { applied: true, conflicts: false, method: 'plain' };

  const error = (plain.stderr || threeWay.stderr).trim();
  logger.warn(`Could not re-apply saved diff ${diffPath}: ${error}`);
  return { applied: false, conflicts: false, error };
}

/** Discards uncommitted working tree and untracked files on the current branch. */
export function discardWorkingChanges(cwd?: string): boolean {
  const reset = git(['reset', '--hard', 'HEAD'], cwd);
  if (reset.status !== 0) {
    logger.error(`git reset --hard failed: ${reset.stderr}`);
    return false;
  }

  const clean = git(['clean', '-fd'], cwd);
  if (clean.status !== 0) {
    logger.warn(`git clean -fd failed: ${clean.stderr}`);
    return false;
  }

  return true;
}

/**
 * Returns true if the current branch has commits ahead of the remote base branch.
 */
export function hasCommitsAhead(remote: string, baseBranch: string, cwd?: string): boolean {
  const result = git(['rev-list', '--count', `${remote}/${baseBranch}..HEAD`], cwd);
  if (result.status !== 0) return false;
  const count = parseInt(result.stdout.trim(), 10) || 0;
  return count > 0;
}

/** The commit HEAD points at, or null when it cannot be resolved. */
export function getHeadCommit(cwd?: string): string | null {
  const result = git(['rev-parse', '--verify', '-q', 'HEAD'], cwd);
  if (result.status !== 0) return null;
  return result.stdout.trim() || null;
}

/**
 * Stages everything except aidev's skills-source links. The local exclude is
 * (re)written first so `git add -A` skips them, and anything that still got
 * staged (user already tracks such a path, or the exclude is bypassed) is
 * unstaged afterwards.
 */
export function addAll(cwd?: string): boolean {
  ensureLocalExclude(cwd);
  const result = git(['add', '-A'], cwd);
  if (result.status !== 0) return false;
  return unstageAidevSkills(cwd);
}

// ─── aidev-skills never-commit guard ─────────────────────────────────────────

/** Name of the link/dir aidev creates inside the repo to expose the skills source. */
export const AIDEV_SKILLS_LINK_NAME = 'aidev-skills';

/**
 * `.aidev/` is aidev's own scratch/state directory (assets, MCP config, caches, and whatever an
 * agent decides to dump there, e.g. `.aidev/tmp-verify/*.txt` test logs). Newly added files in
 * it must never land in a task's commit. Exempt: the user's hooks file, the local-provider task
 * folders (legitimately versioned) and the cleanup-state files handled by prepareForTaskCommit().
 */
export function isAidevScratchPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  if (!normalized.startsWith('.aidev/')) return false;
  if (normalized === '.aidev/aidev.hooks.ts') return false;
  if (normalized.startsWith('.aidev/tasks/')) return false;
  // Bookkeeping that prepareForTaskCommit() already untracks on its own; leave that flow untouched.
  if (normalized === '.aidev/last-cleanup.log' || normalized === '.aidev/last-cleanup.json') return false;
  return true;
}

/** True when any segment of the repo-relative path is the aidev-skills link name. */
export function isAidevSkillsPath(relativePath: string): boolean {
  return relativePath.split(/[\\/]+/).includes(AIDEV_SKILLS_LINK_NAME);
}

/** Repo-relative folder holding per-task git worktrees (git-ignored). */
export const WORKTREES_REL_DIR = '.aidev/worktrees';

const LOCAL_EXCLUDE_PATTERNS = [AIDEV_SKILLS_LINK_NAME, `${WORKTREES_REL_DIR}/`];

/**
 * Appends the aidev-skills and worktrees patterns to `.git/info/exclude` (local only; the
 * user's .gitignore is untouched). Idempotent. A slash-less pattern matches at
 * any depth, for files, directories and symlinks alike.
 */
export function ensureLocalExclude(cwd?: string): boolean {
  const pathResult = git(['rev-parse', '--git-path', 'info/exclude'], cwd);
  if (pathResult.status !== 0) return false;
  const rel = pathResult.stdout.trim();
  if (!rel) return false;
  const excludePath = isAbsolute(rel) ? rel : resolve(cwd || process.cwd(), rel);

  try {
    const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((line) => line.trim());
    const missing = LOCAL_EXCLUDE_PATTERNS.filter((pattern) => !lines.includes(pattern));
    if (missing.length === 0) return true;
    mkdirSync(dirname(excludePath), { recursive: true });
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    appendFileSync(excludePath, `${prefix}${missing.join('\n')}\n`);
    return true;
  } catch (err) {
    logger.warn(`Could not update .git/info/exclude: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** True when a symlink at `linkPath` (repo-relative, posix) with `target` points outside the repo. */
function symlinkEscapesRepo(linkPath: string, target: string): boolean {
  if (isAbsolute(target) || /^[a-zA-Z]:/.test(target) || target.startsWith('\\\\')) return true;
  const resolved = posix.normalize(posix.join(posix.dirname(linkPath), target.replace(/\\/g, '/')));
  return resolved === '..' || resolved.startsWith('../');
}

/**
 * Unstages (index only; working tree untouched) every staged path that is
 * under an `aidev-skills` name or is a newly staged symlink whose target is
 * outside the repo. Returns false only if unstaging failed.
 */
export function unstageAidevSkills(cwd?: string): boolean {
  const diff = git(['diff', '--cached', '--raw', '-z', '--no-renames'], cwd);
  if (diff.status !== 0) return true;

  // Entries: ":<oldmode> <newmode> <oldsha> <newsha> <status>\0<path>\0"
  const fields = diff.stdout.split('\0');
  const toUnstage: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i].replace(/^:/, '').split(' ');
    const path = fields[i + 1];
    if (!path || meta.length < 5) continue;
    const [, newMode, , newSha, status] = meta;
    if (isAidevSkillsPath(path)) {
      toUnstage.push(path);
    } else if (status === 'A' && isAidevScratchPath(path)) {
      // Only *new* files: anything already tracked there keeps being committed as before.
      logger.warn(`Not committing new file inside aidev's .aidev/ directory: ${path}`);
      toUnstage.push(path);
    } else if (newMode === '120000') {
      const blob = git(['cat-file', 'blob', newSha], cwd);
      if (blob.status === 0 && symlinkEscapesRepo(path, blob.stdout.trim())) {
        logger.warn(`Not committing symlink pointing outside the repo: ${path}`);
        toUnstage.push(path);
      }
    }
  }
  if (toUnstage.length === 0) return true;

  logger.debug(`git reset -q -- ${toUnstage.join(' ')}`);
  const reset = git(['--literal-pathspecs', 'reset', '-q', '--', ...toUnstage], cwd);
  if (reset.status !== 0) {
    logger.error(`Failed to unstage aidev-skills paths: ${reset.stderr}`);
    return false;
  }
  return true;
}

/** Returns paths under `prefix` that are present in the git index (tracked or staged). */
export function listIndexedPaths(prefix: string, cwd?: string): string[] {
  const result = git(['ls-files', '--', prefix], cwd);
  if (result.status !== 0) return [];
  return result.stdout.trim().split('\n').filter((entry) => entry.length > 0);
}

/** Indexed (tracked or staged) paths matching any of the given git pathspecs. */
export function listIndexedMatching(pathspecs: string[], cwd?: string): string[] {
  if (pathspecs.length === 0) return [];
  const result = git(['ls-files', '--', ...pathspecs], cwd);
  if (result.status !== 0) return [];
  return result.stdout.trim().split('\n').map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/** Removes paths from the index only (`git rm --cached`), leaving working-tree files intact. */
export function removePathsFromIndex(relativePaths: string[], cwd?: string): boolean {
  if (relativePaths.length === 0) return true;
  logger.debug(`git rm --cached -r -f -- ${relativePaths.join(' ')}`);
  const result = git(['rm', '--cached', '-r', '-f', '--', ...relativePaths], cwd);
  if (result.status !== 0) {
    logger.error(`git rm --cached failed: ${result.stderr}`);
    return false;
  }
  return true;
}

/**
 * Discards working-tree changes to a single tracked file, restoring it to the
 * HEAD version (`git checkout -- <path>`). Used to clean aidev's own bookkeeping
 * files (e.g. `.aidev/last-cleanup.log`) that are tracked in legacy repos but
 * should be gitignored — restoring to HEAD keeps the working tree clean without
 * committing a `.gitignore`/`git rm --cached` fix on the base branch.
 */
export function restoreFile(relativePath: string, cwd?: string): boolean {
  logger.debug(`git checkout -- ${relativePath}`);
  const result = git(['checkout', '--', relativePath], cwd);
  if (result.status !== 0) {
    logger.warn(`git checkout -- ${relativePath} failed: ${result.stderr}`);
    return false;
  }
  return true;
}

export function addPath(relativePath: string, cwd?: string): boolean {
  const result = git(['add', '--', relativePath], cwd);
  return result.status === 0;
}

/** True when the index differs from HEAD for the given path (i.e. a commit would not be empty). */
export function hasStagedChanges(relativePath: string, cwd?: string): boolean {
  // `diff --cached --quiet` exits 1 when there are staged differences, 0 when none.
  const result = git(['diff', '--cached', '--quiet', '--', relativePath], cwd);
  return result.status !== 0;
}

/** Removes a path from the index and working tree. */
export function removePathFromIndexAndTree(relativePath: string, cwd?: string): boolean {
  logger.debug(`git rm -r -f -- ${relativePath}`);
  const result = git(['rm', '-r', '-f', '--', relativePath], cwd);
  if (result.status !== 0) {
    logger.error(`git rm failed: ${result.stderr}`);
    return false;
  }
  return true;
}

export function commit(message: string, expectedBranch?: string, cwd?: string): boolean {
  if (expectedBranch) {
    const current = getCurrentBranch(cwd);
    if (current !== expectedBranch) {
      logger.error(`Refusing to commit: expected branch "${expectedBranch}" but currently on "${current}"`);
      return false;
    }
    if (isProtectedBranch(current)) {
      logger.error(`Refusing to commit directly to protected branch "${current}"`);
      return false;
    }
  }
  // Last line of defence: whatever staged the files, never commit skills links.
  if (!unstageAidevSkills(cwd)) return false;
  logger.debug(`git commit -m "${message}"`);
  const result = git(['commit', '-m', message], cwd);
  if (result.status !== 0) {
    // git reports e.g. "nothing to commit" and hook output on stdout, so include both.
    logger.error(`git commit failed: ${(result.stderr || result.stdout).trim()}`);
    return false;
  }
  return true;
}

export function push(remote: string, branch: string, cwd?: string): boolean {
  const current = getCurrentBranch(cwd);
  if (current !== branch) {
    logger.error(`Refusing to push: current branch "${current}" does not match target branch "${branch}"`);
    return false;
  }
  if (isProtectedBranch(branch)) {
    logger.error(`Refusing to push directly to protected branch "${branch}"`);
    return false;
  }
  logger.debug(`git push ${remote} HEAD:refs/heads/${branch}`);
  const result = git(['push', remote, `HEAD:refs/heads/${branch}`], cwd);
  if (result.status !== 0) {
    logger.error(`git push failed: ${result.stderr}`);
    return false;
  }
  return true;
}

export function deleteBranch(branch: string): void {
  git(['checkout', '-']);
  git(['branch', '-D', branch]);
}

/** Returns the short names of all local branches. */
export function listLocalBranches(): string[] {
  const result = git(['branch', '--format=%(refname:short)']);
  if (result.status !== 0) return [];
  return result.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

/** Force-deletes a local branch without touching the current checkout. Returns false on failure (e.g. branch is checked out). */
export function forceDeleteBranch(branch: string): boolean {
  const result = git(['branch', '-D', branch]);
  if (result.status !== 0) {
    logger.warn(`git branch -D ${branch} failed: ${result.stderr}`);
    return false;
  }
  return true;
}

/** Returns the number of stash entries. */
export function stashCount(): number {
  const result = git(['stash', 'list']);
  if (result.status !== 0) return 0;
  return result.stdout.split('\n').filter((line) => line.trim().length > 0).length;
}

/** Deletes all stash entries. */
export function clearStashes(): boolean {
  const result = git(['stash', 'clear']);
  if (result.status !== 0) {
    logger.error(`git stash clear failed: ${result.stderr}`);
    return false;
  }
  return true;
}

/** Returns the name of the first usable remote (prefers origin). */
export function detectRemote(): string | null {
  // Verify origin exists first
  const originCheck = git(['remote', 'get-url', 'origin']);
  if (originCheck.status === 0) return 'origin';

  // Fall back to first listed remote
  const list = git(['remote']);
  const first = list.stdout.trim().split('\n')[0]?.trim();
  return first || null;
}

export interface ConflictCheckResult {
  clean: boolean;
  conflictFiles: string[];
  behindCommits: number;
}

/**
 * Checks whether the current branch can merge cleanly with the remote base
 * branch. Performs a trial merge and aborts it regardless of the outcome.
 */
export function checkConflictsWithBase(remote: string, baseBranch: string, cwd?: string): ConflictCheckResult {
  const logResult = git(['rev-list', '--count', `HEAD..${remote}/${baseBranch}`], cwd);
  const behindCommits = logResult.status === 0 ? parseInt(logResult.stdout.trim(), 10) || 0 : 0;

  if (behindCommits === 0) {
    return { clean: true, conflictFiles: [], behindCommits: 0 };
  }

  const merge = git(['merge', '--no-commit', '--no-ff', `${remote}/${baseBranch}`], cwd);

  if (merge.status === 0) {
    git(['merge', '--abort'], cwd);
    return { clean: true, conflictFiles: [], behindCommits };
  }

  const diffResult = git(['diff', '--name-only', '--diff-filter=U'], cwd);
  const files = diffResult.stdout.trim().split('\n').filter(Boolean);

  git(['merge', '--abort'], cwd);
  return { clean: false, conflictFiles: files, behindCommits };
}

/**
 * Starts a real merge of the remote base branch into the current branch.
 * Returns true if the merge completed without conflicts.
 */
export function mergeBaseBranch(remote: string, baseBranch: string, cwd?: string): boolean {
  const result = git(['merge', `${remote}/${baseBranch}`, '--no-edit'], cwd);
  return result.status === 0;
}

export function abortMerge(cwd?: string): void {
  git(['merge', '--abort'], cwd);
}

/**
 * Returns the content of files with conflict markers for AI resolution context.
 */
export function getConflictDetails(cwd?: string): string {
  const diffResult = git(['diff', '--name-only', '--diff-filter=U'], cwd);
  const files = diffResult.stdout.trim().split('\n').filter(Boolean);

  const details: string[] = [];
  for (const file of files) {
    const content = git(['show', `:2:${file}`], cwd);
    const theirs = git(['show', `:3:${file}`], cwd);
    details.push(
      `### ${file}\n\n` +
      `**Our version (task branch):**\n\`\`\`\n${content.stdout.slice(0, 3000)}\n\`\`\`\n\n` +
      `**Their version (base branch):**\n\`\`\`\n${theirs.stdout.slice(0, 3000)}\n\`\`\``
    );
  }
  return details.join('\n\n');
}

/** Completes a merge after conflicts have been manually resolved. */
export function commitMerge(message: string, cwd?: string): boolean {
  ensureLocalExclude(cwd);
  const add = git(['add', '-A'], cwd);
  if (add.status !== 0) {
    logger.error(`git add failed during merge resolution: ${add.stderr}`);
    return false;
  }
  if (!unstageAidevSkills(cwd)) return false;
  const result = git(['commit', '-m', message], cwd);
  if (result.status !== 0) {
    logger.error(`git merge commit failed: ${result.stderr}`);
    return false;
  }
  return true;
}

// ─── Helpers for aidev-owned clones (e.g. the skills cache) ──────────────────
// These all take an explicit directory and never touch process.cwd().

const NETWORK_TIMEOUT_MS = 120_000;

/** Never block on an interactive credential prompt. */
function noPromptOptions(): GitOptions {
  return { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: NETWORK_TIMEOUT_MS };
}

export interface GitCallResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function toResult(r: { stdout: string; stderr: string; status: number }): GitCallResult {
  return { ok: r.status === 0, stdout: r.stdout, stderr: r.stderr.trim() };
}

/** `git clone -- <url> <dest>` (default branch). `--` stops a hostile URL being read as an option. */
export function cloneRepo(url: string, dest: string): GitCallResult {
  logger.debug(`git clone ${url} ${dest}`);
  return toResult(git(['clone', '--quiet', '--', url, dest], dirname(dest), noPromptOptions()));
}

/** Fetches a single branch into `refs/remotes/<remote>/<branch>` of the repo at `dir`. */
export function fetchBranchIn(dir: string, remote: string, branch: string): GitCallResult {
  logger.debug(`git fetch ${remote} ${branch} (in ${dir})`);
  return toResult(git(
    ['fetch', '--quiet', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`],
    dir,
    noPromptOptions(),
  ));
}

/** Force-points local `branch` at `ref` and checks it out (`git checkout -f -B`). */
export function checkoutBranchForce(dir: string, branch: string, ref: string): GitCallResult {
  logger.debug(`git checkout -f -B ${branch} ${ref} (in ${dir})`);
  return toResult(git(['checkout', '--quiet', '-f', '-B', branch, ref], dir));
}

/** `git reset --hard <ref>` in `dir`. */
export function resetHardTo(dir: string, ref: string): GitCallResult {
  logger.debug(`git reset --hard ${ref} (in ${dir})`);
  return toResult(git(['reset', '--quiet', '--hard', ref], dir));
}

/** Current branch of the repo at `dir`, or null (detached / not a repo). */
export function currentBranchIn(dir: string): string | null {
  const r = git(['rev-parse', '--abbrev-ref', 'HEAD'], dir);
  if (r.status !== 0) return null;
  const name = r.stdout.trim();
  return name && name !== 'HEAD' ? name : null;
}

/**
 * Whether `branch` exists on the remote. `ok:false` means the remote could not
 * be reached (network/auth); `ok:true, exists:false` means it was reached but
 * has no such branch.
 */
export function remoteHasBranch(dir: string, remote: string, branch: string):
  { ok: boolean; exists: boolean; stderr: string } {
  const r = git(['ls-remote', '--heads', remote, `refs/heads/${branch}`], dir, noPromptOptions());
  if (r.status !== 0) return { ok: false, exists: false, stderr: r.stderr.trim() };
  return { ok: true, exists: r.stdout.trim().length > 0, stderr: '' };
}

/** Default (HEAD) branch of the remote, or null if it cannot be determined. */
export function remoteDefaultBranch(dir: string, remote: string): string | null {
  const r = git(['ls-remote', '--symref', remote, 'HEAD'], dir, noPromptOptions());
  if (r.status !== 0) return null;
  const match = r.stdout.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/m);
  return match ? match[1] : null;
}

// ─── git worktree support ────────────────────────────────────────────────────

/** `<cwd>/.aidev/worktrees` — where per-task worktrees live. */
export function worktreesDir(cwd?: string): string {
  return join(cwd || process.cwd(), '.aidev', 'worktrees');
}

/**
 * Directory for a branch's worktree. Path separators and characters that are
 * illegal in Windows file names are replaced so the branch maps to one folder.
 */
export function worktreePathForBranch(branch: string, cwd?: string): string {
  const safe = branch.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^\.+/, '_').replace(/-+$/, '') || 'branch';
  return join(worktreesDir(cwd), safe);
}

export interface WorktreeInfo {
  path: string;
  head: string | null;
  /** Short branch name, or null for a detached HEAD. */
  branch: string | null;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
}

/** Parses `git worktree list --porcelain` output (blocks separated by blank lines). */
export function parseWorktreeList(output: string): WorktreeInfo[] {
  const result: WorktreeInfo[] = [];
  for (const block of output.split(/\r?\n\r?\n/)) {
    let info: WorktreeInfo | null = null;
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (line.startsWith('worktree ')) {
        info = { path: line.slice('worktree '.length), head: null, branch: null, bare: false, locked: false, prunable: false };
      } else if (!info) {
        continue;
      } else if (line.startsWith('HEAD ')) {
        info.head = line.slice('HEAD '.length);
      } else if (line.startsWith('branch ')) {
        info.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
      } else if (line === 'bare') {
        info.bare = true;
      } else if (line === 'locked' || line.startsWith('locked ')) {
        info.locked = true;
      } else if (line === 'prunable' || line.startsWith('prunable ')) {
        info.prunable = true;
      }
    }
    if (info) result.push(info);
  }
  return result;
}

/** Lists all worktrees registered for the repo at `cwd` (the main one first). */
export function listWorktrees(cwd?: string): WorktreeInfo[] {
  const result = git(['worktree', 'list', '--porcelain'], cwd);
  if (result.status !== 0) return [];
  return parseWorktreeList(result.stdout);
}

/** Case-insensitive on Windows/macOS, separator-insensitive everywhere. */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const abs = resolve(p);
    let real = abs;
    try { real = realpathSync.native(abs); } catch { /* path may not exist yet */ }
    return real.replace(/[\\/]+$/, '');
  };
  return process.platform === 'win32' || process.platform === 'darwin'
    ? norm(a).toLowerCase() === norm(b).toLowerCase()
    : norm(a) === norm(b);
}

/** Finds the registered worktree that has `branch` checked out. */
export function findWorktreeForBranch(branch: string, cwd?: string): WorktreeInfo | null {
  return listWorktrees(cwd).find((w) => w.branch === branch) ?? null;
}

/**
 * True when `branch` has commits of its own and its tip is an ancestor of (already merged into)
 * `base`. A branch sitting exactly at `base` counts only if it was pushed (fast-forward merged);
 * an unpushed one is just not started.
 */
export function isBranchMerged(branch: string, base: string, cwd?: string): boolean {
  const tip = git(['rev-parse', '--verify', '-q', `refs/heads/${branch}`], cwd);
  const baseTip = git(['rev-parse', '--verify', '-q', base], cwd);
  if (tip.status !== 0 || baseTip.status !== 0) return false;
  if (tip.stdout.trim() === baseTip.stdout.trim()) {
    // Same commit as base: either fast-forward merged (the branch was pushed) or never started.
    const pushed = git(['for-each-ref', '--format=%(refname)', `refs/remotes/*/${branch}`], cwd);
    if (pushed.status !== 0 || pushed.stdout.trim() === '') return false;
  }
  return git(['merge-base', '--is-ancestor', `refs/heads/${branch}`, base], cwd).status === 0;
}

/** Removes registrations of worktrees whose directory is gone (`git worktree prune`). */
export function pruneWorktrees(cwd?: string): boolean {
  const result = git(['worktree', 'prune'], cwd);
  if (result.status !== 0) {
    logger.warn(`git worktree prune failed: ${result.stderr.trim()}`);
    return false;
  }
  return true;
}

/** `git worktree remove` (with --force when `force`), then deletes any leftover directory. */
export function removeWorktree(worktreePath: string, force = true, cwd?: string): boolean {
  const args = ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath];
  logger.debug(`git ${args.join(' ')}`);
  const result = git(args, cwd);
  if (result.status !== 0) {
    if (!force) {
      logger.warn(`git worktree remove failed: ${result.stderr.trim()}`);
      return false;
    }
    // Unregistered or half-removed directory: fall back to deleting it and pruning.
    logger.debug(`git worktree remove failed (${result.stderr.trim()}) — deleting directory`);
  }
  if (existsSync(worktreePath)) {
    try {
      rmSync(worktreePath, { recursive: true, force: true });
    } catch (err) {
      logger.warn(`Could not delete worktree directory ${worktreePath}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
  pruneWorktrees(cwd);
  return true;
}

export interface AddWorktreeResult {
  ok: boolean;
  path: string;
  /** True when an already-registered worktree for the branch was reused. */
  reused: boolean;
}

/**
 * Creates (or reuses) the worktree for `branch` under `.aidev/worktrees/`.
 * - existingBranch = false: new branch `branch` from `<remote>/<baseBranch>` (an existing
 *   local branch of that name is checked out instead).
 * - existingBranch = true: check out the existing local branch, or create it from `<remote>/<branch>`.
 * If the branch is already checked out in another worktree, that worktree is reused.
 */
export function addWorktree(
  remote: string,
  baseBranch: string,
  branch: string,
  existingBranch: boolean,
  cwd?: string,
): AddWorktreeResult {
  const root = cwd || process.cwd();
  let path = worktreePathForBranch(branch, root);

  // Drop registrations whose directory vanished (crash leftovers), then reuse a live one.
  pruneWorktrees(root);
  // worktreePathForBranch is lossy (`a/b` and `a-b` share a folder). When the folder already
  // belongs to a different branch, disambiguate with a short hash of the full branch name.
  const occupant = listWorktrees(root).find((w) => samePath(w.path, path));
  if (occupant && occupant.branch !== branch) {
    const hash = createHash('sha1').update(branch).digest('hex').slice(0, 8);
    path = `${path}-${hash}`;
  }
  const fail: AddWorktreeResult = { ok: false, path, reused: false };
  const registered = findWorktreeForBranch(branch, root);
  if (registered && existsSync(registered.path) && !samePath(registered.path, root)) {
    return { ok: true, path: registered.path, reused: true };
  }

  // Leftover directory that git no longer knows about: clear it so `worktree add` can recreate it.
  if (existsSync(path) && !listWorktrees(root).some((w) => samePath(w.path, path))) {
    rmSync(path, { recursive: true, force: true });
  }
  mkdirSync(worktreesDir(root), { recursive: true });

  logger.debug(`git fetch ${remote}`);
  const fetchResult = git(['fetch', remote], root);
  if (fetchResult.status !== 0) {
    logger.error(`git fetch failed: ${fetchResult.stderr}`);
    return fail;
  }

  const localExists = git(['rev-parse', '--verify', '-q', `refs/heads/${branch}`], root).status === 0;
  const remoteExists = git(['rev-parse', '--verify', '-q', `refs/remotes/${remote}/${branch}`], root).status === 0;

  let result: { stdout: string; stderr: string; status: number };
  if (localExists) {
    result = git(['worktree', 'add', path, branch], root);
  } else if (existingBranch) {
    if (!remoteExists) {
      logger.error(`Branch "${branch}" does not exist locally or on ${remote}`);
      return fail;
    }
    result = git(['worktree', 'add', '-B', branch, path, `${remote}/${branch}`], root);
  } else {
    result = git(['worktree', 'add', '-b', branch, path, `${remote}/${baseBranch}`], root);
  }

  if (result.status !== 0) {
    // The branch is checked out elsewhere — reuse that worktree.
    const other = findWorktreeForBranch(branch, root);
    if (other && existsSync(other.path) && !samePath(other.path, root)) {
      return { ok: true, path: other.path, reused: true };
    }
    logger.error(`git worktree add failed: ${result.stderr.trim()}`);
    return fail;
  }
  return { ok: true, path, reused: false };
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
}

/** `<id>/<slug>`, or just `<id>` when the title slugifies to nothing (e.g. non-English titles). */
export function buildBranchName(taskId: string, title: string): string {
  const slug = slugify(title);
  return slug ? `${taskId}/${slug}` : taskId;
}
