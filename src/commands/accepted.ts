import { Comment, Config } from '../types';
import { TaskProvider } from '../providers';
import { logger } from '../logger';
import {
  isGhInstalled,
  isGhAuthenticated,
  mergePullRequest,
  getPullRequestMergeability,
  fetchFailingPrChecks,
  fetchPendingPrChecks,
  type FailedPrCheck,
} from '../github';
import * as git from '../git';
import { getInReviewStatus } from './run';
import { getPendingStatus } from '../taskStatus';

const DONE_STATUS_CANDIDATES = ['done', 'closed', 'finish', 'success', 'prod'];

/**
 * Stable phrase embedded in the conflict comment so we can detect a previously
 * posted notice on later cron ticks and avoid spamming the ticket. Changing
 * this phrase will cause one duplicate notice on tickets that already received
 * a notice from a previous version.
 */
export const ACCEPTED_CONFLICT_MARKER = 'has merge conflicts and cannot be auto-merged';

/**
 * Comment posted on the task immediately before merging an accepted PR (so the
 * ticket records that aidev is performing the merge).
 */
export function buildAcceptedMergeComment(config: Config, branchName: string): string {
  return `${config.commentPrefix} Merging the accepted pull request for branch \`${branchName}\`.`;
}

/**
 * One-time notice posted when an accepted PR cannot be merged because of
 * conflicts. Phrased so {@link hasAlreadyNotifiedConflict} can detect it on
 * later runs.
 */
export function buildAcceptedConflictComment(
  config: Config,
  branchName: string,
  baseBranch: string,
): string {
  return (
    `${config.commentPrefix} Cannot merge accepted pull request for branch \`${branchName}\` — ` +
    `the PR ${ACCEPTED_CONFLICT_MARKER} with \`${baseBranch}\`. Resolve the conflicts ` +
    `(or retrigger the task to let aidev attempt resolution) before this can be merged.`
  );
}

/**
 * Comment posted when `gh pr merge` fails for a reason other than conflicts
 * (e.g. branch protection, required checks not green, missing approvals, gh
 * not authenticated). Includes the raw gh error so the user can act on it
 * without having to dig through aidev's local logs.
 */
export function buildAcceptedMergeFailureComment(
  config: Config,
  branchName: string,
  reason: string,
): string {
  const trimmed = reason.trim() || 'no error message reported by gh';
  return (
    `${config.commentPrefix} Failed to merge accepted pull request for branch \`${branchName}\`.\n\n` +
    `Reason:\n\`\`\`\n${trimmed}\n\`\`\``
  );
}

/** Stable phrase in the CI-failure comment, used to detect it as the last comment. */
export const ACCEPTED_CI_FAILURE_MARKER = 'failed CI workflow(s) and cannot be merged';

export function buildAcceptedCiFailureComment(
  config: Config,
  branchName: string,
  failed: FailedPrCheck[],
): string {
  const list = failed
    .map((c) => (c.link ? `- [${c.name}](${c.link})` : `- ${c.name}`))
    .join('\n');
  return (
    `${config.commentPrefix} Not merging accepted pull request for branch \`${branchName}\` — ` +
    `it has ${ACCEPTED_CI_FAILURE_MARKER}:\n\n${list}\n\n` +
    `Fix the failures (or retrigger the task) before this can be merged.`
  );
}

/** True when the most recent comment is an aidev CI-failure notice. */
export function isLastCommentCiFailureNotice(
  comments: Comment[],
  commentPrefix: string,
): boolean {
  const last = comments[comments.length - 1];
  return !!last && last.text.startsWith(commentPrefix) && last.text.includes(ACCEPTED_CI_FAILURE_MARKER);
}

/** True when the most recent comment is an aidev merge-conflict notice. */
export function isLastCommentConflictNotice(
  comments: Comment[],
  commentPrefix: string,
): boolean {
  const last = comments[comments.length - 1];
  return !!last && last.text.startsWith(commentPrefix) && last.text.includes(ACCEPTED_CONFLICT_MARKER);
}

export function hasAlreadyNotifiedConflict(
  comments: Comment[],
  commentPrefix: string,
): boolean {
  return comments.some(
    (c) => c.text.startsWith(commentPrefix) && c.text.includes(ACCEPTED_CONFLICT_MARKER),
  );
}

/**
 * Pick the configured done status, otherwise probe the board for one of the
 * common "done" names (done / closed / finish / success / prod). Returns null
 * when nothing matches and no override was given.
 */
function matchStatusName(statuses: string[], requested: string): string | undefined {
  const normalized = requested.trim().toLowerCase();
  return statuses.find((s) => s.trim().toLowerCase() === normalized);
}

export async function resolveDoneStatus(
  config: Config,
  provider: TaskProvider,
): Promise<string | null> {
  const preferred = config.doneStatus.trim();
  if (preferred && !provider.fetchAvailableStatuses) return preferred;
  if (!preferred && !provider.fetchAvailableStatuses) return null;

  let statuses: string[];
  try {
    statuses = await provider.fetchAvailableStatuses!();
  } catch (err) {
    logger.debug(
      `Could not fetch available statuses to auto-detect DONE_STATUS: ${err instanceof Error ? err.message : String(err)}`,
    );
    return preferred || null;
  }

  if (preferred) {
    return matchStatusName(statuses, preferred) ?? preferred;
  }

  for (const candidate of DONE_STATUS_CANDIDATES) {
    const match = matchStatusName(statuses, candidate);
    if (match) return match;
  }
  return null;
}

/**
 * Process "accepted" tasks: find tasks in review status with the accepted tag,
 * post a short merge notice on each ticket, merge their PRs via gh CLI (squash +
 * delete branch), update status to done, then checkout main and pull.
 */
export async function acceptedCommand(
  config: Config,
  provider: TaskProvider,
): Promise<void> {
  if (!config.acceptedTag) {
    logger.warn('ACCEPTED_TAG is not configured. Run "aidev init" to set it up.');
    return;
  }

  if (!isGhInstalled()) {
    logger.warn('gh CLI is not installed. Install it from https://cli.github.com/');
    return;
  }

  if (!isGhAuthenticated()) {
    logger.warn('gh CLI is not authenticated. Run "gh auth login" first.');
    return;
  }

  const reviewStatus = getInReviewStatus(config);
  logger.info(`Fetching tasks in "${reviewStatus}" status...`);

  const tasks = await provider.fetchTasksByStatus([reviewStatus]);
  const acceptedTag = config.acceptedTag.toLowerCase();
  const reviewTag = config.agentReviewTag?.toLowerCase();
  const acceptedTasks = tasks.filter((t) => {
    const tags = t.tags.map((tag) => tag.toLowerCase());
    if (!tags.includes(acceptedTag)) return false;
    // Agent review takes precedence: don't merge while the review tag is still pending.
    if (reviewTag && tags.includes(reviewTag)) {
      logger.info(`[${t.id}] Has both accepted and "${config.agentReviewTag}" tags — deferring merge until agent review completes`);
      return false;
    }
    return true;
  });

  if (acceptedTasks.length === 0) {
    logger.info('No accepted tasks found.');
    return;
  }

  logger.info(`Found ${acceptedTasks.length} accepted task(s)`);

  const doneStatus = await resolveDoneStatus(config, provider);
  if (!config.doneStatus) {
    if (doneStatus) {
      logger.info(`DONE_STATUS not configured — using detected status "${doneStatus}"`);
    } else {
      logger.warn(
        `DONE_STATUS not configured and no matching status (${DONE_STATUS_CANDIDATES.join(', ')}) found on the board — task status will not be updated after merge.`,
      );
    }
  }

  let merged = 0;
  for (const task of acceptedTasks) {
    const branchName = git.buildBranchName(task.id, task.name);
    logger.task(`[${task.id}] "${task.name}" — merging branch ${branchName}`);

    const mergeability = getPullRequestMergeability(branchName);
    if (mergeability === 'CONFLICTING') {
      let existingComments: Comment[] = [];
      try {
        existingComments = await provider.getComments(task.id);
      } catch (err) {
        logger.warn(
          `[${task.id}] Failed to fetch comments to check for prior conflict notice: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (hasAlreadyNotifiedConflict(existingComments, config.commentPrefix)) {
        logger.info(
          `[${task.id}] Skipping — PR has merge conflicts and the ticket was already notified.`,
        );
        continue;
      }

      try {
        await provider.postComment(
          task.id,
          buildAcceptedConflictComment(config, branchName, config.githubBaseBranch),
        );
        logger.warn(
          `[${task.id}] PR has merge conflicts with ${config.githubBaseBranch} — posted notice and skipping.`,
        );
      } catch (err) {
        logger.warn(
          `[${task.id}] Failed to post conflict notice: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      try {
        await provider.updateStatus(task.id, getPendingStatus(config));
        logger.info(`[${task.id}] Status set to pending — task will be re-processed to resolve conflicts.`);
      } catch (err) {
        logger.warn(`[${task.id}] Failed to set status to pending: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    const pendingChecks = fetchPendingPrChecks(branchName);
    if (pendingChecks.length > 0) {
      logger.info(
        `[${task.id}] Skipping — CI still running (${pendingChecks.map((c) => c.name).join(', ')}); will retry next run.`,
      );
      continue;
    }

    const failedChecks = fetchFailingPrChecks(branchName);
    if (failedChecks.length > 0) {
      let existingComments: Comment[] = [];
      try {
        existingComments = await provider.getComments(task.id);
      } catch (err) {
        logger.warn(
          `[${task.id}] Failed to fetch comments to check for prior CI failure notice: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (isLastCommentCiFailureNotice(existingComments, config.commentPrefix)) {
        logger.info(`[${task.id}] Skipping — CI failed and the ticket was already notified.`);
        continue;
      }

      try {
        await provider.postComment(
          task.id,
          buildAcceptedCiFailureComment(config, branchName, failedChecks),
        );
        logger.warn(`[${task.id}] CI failed — posted notice and skipping merge.`);
      } catch (err) {
        logger.warn(
          `[${task.id}] Failed to post CI failure notice: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      try {
        await provider.updateStatus(task.id, getPendingStatus(config));
        logger.info(`[${task.id}] Status set to pending — task will be re-processed to fix CI failures.`);
      } catch (err) {
        logger.warn(`[${task.id}] Failed to set status to pending: ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    try {
      await provider.postComment(task.id, buildAcceptedMergeComment(config, branchName));
    } catch (err) {
      logger.warn(
        `[${task.id}] Failed to post merge notice: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }

    const result = mergePullRequest(branchName);
    if (!result.success) {
      logger.error(`[${task.id}] Failed to merge PR: ${result.error}`);
      try {
        await provider.postComment(
          task.id,
          buildAcceptedMergeFailureComment(config, branchName, result.error),
        );
      } catch (err) {
        logger.warn(
          `[${task.id}] Failed to post merge-failure notice: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      continue;
    }

    logger.success(`[${task.id}] PR merged successfully`);

    if (doneStatus) {
      try {
        await provider.updateStatus(task.id, doneStatus);
        logger.info(`[${task.id}] Status updated to "${doneStatus}"`);
      } catch (err) {
        logger.warn(`[${task.id}] Failed to update status: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    merged++;
  }

  if (merged > 0) {
    logger.info(`Checking out ${config.githubBaseBranch} and pulling latest...`);
    const ok = git.fetchAndCheckout(config.gitRemote, config.githubBaseBranch);
    if (!ok) {
      logger.error(`Failed to checkout ${config.githubBaseBranch}`);
    }
  }

  logger.success(`Done. Merged: ${merged}/${acceptedTasks.length}`);
}
