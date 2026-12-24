import chalk from 'chalk';
import { isGhInstalled, isGhAuthenticated, isGitHubRemote } from '../github';
import { detectRemote } from '../git';
import { commandExists, isWindows } from '../platform';

const b = chalk.bold;
const c = chalk.cyan;
const d = chalk.dim;
const g = chalk.green;
const y = chalk.yellow;

function ghStatusLine(): string {
  const remote = detectRemote() || 'origin';
  if (!isGitHubRemote(remote)) return '';

  if (!isGhInstalled()) {
    return `\n${b('GITHUB CLI')}\n` +
      `  ${chalk.yellow('!')} Install ${c('gh')} to auto-create PRs: ${c('https://cli.github.com/')}\n`;
  }
  if (!isGhAuthenticated()) {
    return `\n${b('GITHUB CLI')}\n` +
      `  ${chalk.yellow('!')} ${c('gh')} found but not authenticated — run ${c('gh auth login')}\n`;
  }
  return `\n${b('GITHUB CLI')}\n` +
    `  ${g('✓')} ${c('gh')} authenticated — PRs will be created automatically after push\n`;
}

/**
 * Returns the Windows Cursor Agent CLI line for help output.
 * Exported for tests; call with no args to use real platform.
 */
export function windowsCursorAgentLine(opts?: { isWindows: boolean; agentExists: boolean }): string {
  const win = opts?.isWindows ?? isWindows;
  const exists = opts?.agentExists ?? commandExists('agent');
  if (!win) return '';
  if (exists) {
    return `\n${b('CURSOR (WINDOWS)')}\n` +
      `  ${g('✓')} ${c('agent')} CLI found — Cursor runner is available\n`;
  }
  return `\n${b('CURSOR (WINDOWS)')}\n` +
    `  ${y('!')} Cursor runner needs the Agent CLI. Install: ${c("irm 'https://cursor.com/install?win32=true' | iex")}\n`;
}

export function helpCommand(): void {
  console.log(`
${b('aidev')} ${d('v0.1.0')} — AI-powered task executor

${b('USAGE')}
  ${c('aidev')} ${d('[command]')}

${b('COMMANDS')}
  ${c('init')}                        Interactive setup — create ${d('.env.aidev')}
  ${c('run')}                         Process all open + pending-with-replies tasks
  ${c('run open')}                    Only open (non-pending) tasks
  ${c('run pending')}                 Only pending tasks — check for human replies
  ${d('(also processes in-review tasks tagged for agent review, then auto-merges accepted PRs)')}
  ${c('run tasks')}                   Publish queued ${d('aidev.tasks.json')} entries and exit
  ${c('tasks add')}                   Queue a new task in ${d('aidev.tasks.json')} (interactive)
  ${c('tasks ls')}                    List queued tasks
  ${c('tasks update')} ${d('[id]')}           Edit a queued task
  ${c('tasks remove')} ${d('[id]')}           Delete a queued task
  ${c('tasks push')}                  Publish all queued tasks now (same as ${c('run tasks')})
  ${c('schedule set')} ${d('<cron>')}         Set cron schedule for this directory
  ${c('schedule get')}                Show current cron schedule
  ${c('clean')} ${d('[--dry-run] [--y]')}     Delete stale local branches + worktrees, clear stashes (asks y/N first)
  ${c('isolation update')}            Fetch a newer agent Docker image ${d('(AIDEV_ISOLATION)')}
  ${c('isolation shell')} ${d('[agent]')}     Shell in the agent container, e.g. to log an agent in
  ${c('isolation status')}            Show whether each agent can sign in in the container
  ${c('isolation logout')} ${d('[agent]')}    Remove logins stored in the container
  ${c('isolation clean')}             Delete this project's container HOME
  ${c('help')}                        Show this help message

${b('TRIGGER WORD')}
  When a task is skipped (branch exists or pending with no reply), post a comment
  containing the trigger word ${d('(default: aidev-continue)')} to re-trigger processing.
  The existing branch will be reused. Set ${c('AIDEV_TRIGGER_WORD')} to customise.

${b('HOOKS')}
  Set ${c('AIDEV_HOOKS_PATH')} to a ${d('.ts')} or ${d('.js')} file to run optional async hooks
  ${d('(beforeRun, beforeEachTask, beforeResolveConflicts, …)')}. ${c('aidev init')} creates
  ${d('.aidev/aidev.hooks.ts')} and points this variable at it. Throw from a hook to abort that step.

${b('LOCAL PROVIDER')}
  Set ${c('PROVIDER=local')} in ${d('.env.aidev')} to use file-based task management.
  Tasks live in ${d('.aidev/tasks/')} under status folders: ${c('open')}, ${c('pending')},
  ${c('progress')}, ${c('review')}, ${c('done')}.

  Each task is a markdown file with YAML frontmatter (title, priority, tags, etc.)
  and a description body. Comments are stored in a ${d('.session.md')} companion file.
  To add a comment, append a ${d('## your-name')} section to the session file.
  Add ${c('type: non-code')} to frontmatter for tasks that skip git branching.
  Run ${c('aidev init')} with provider ${c('local')} to create the folder structure.

${b('LOCAL TASKS FILE')}
  ${d('aidev.tasks.json')} queues tasks to publish to your remote provider. Each entry
  has a title, description, type (${c('code')} | ${c('non-code')}), optional priority, tags, and cron.
  Every ${c('aidev run')} publishes pending entries; one-shot entries are removed after
  publishing, cron entries stay and re-publish on schedule. Manage with ${c('aidev tasks')}
  ${d('(add / ls / update / remove / push)')} or edit the JSON file directly.

${b('NON-CODE TASKS')}
  Tasks tagged with the ${c('NON_CODE_TAG')} are executed without git branching —
  no checkout, commit, push, or PR creation. The AI agent runs the task directly
  in the current working directory. Useful for research, documentation, or tasks
  that don't produce code changes requiring review.
  Optionally use a different ClickUp team (${c('NON_CODE_CLICKUP_TEAM_ID')}) or
  Jira project (${c('NON_CODE_JIRA_PROJECT')}) for non-code tasks.
  If ${c('NON_CODE_TAG')} is not set, it defaults to ${d('<folder-name>-other')}.

${b('GIT WORKTREES')}
  Opt in to run each task branch in its own ${c('git worktree')} under the git-ignored
  ${d('.aidev/worktrees/<branch>')} folder instead of the main checkout. The agent, commits and
  pushes all run inside it. Enable with ${c('AIDEV_WORKTREE=true')}, the ${c('--worktree')} /
  ${c('--no-worktree')} flags on ${c('aidev run')}, or a task tag (${c('WORKTREE_TAG')}, default
  ${d('worktree')}, case-insensitive). Precedence: flag > task tag > env.
  The worktree is removed when the task ends (the branch is kept; a worktree with
  uncommitted work is left in place). The weekly cleanup and ${c('aidev clean')} also remove
  stale worktrees: branch deleted/merged, task no longer active, or unused for 7+ days.

${b('EXAMPLES')}
  ${d('$')} ${g('aidev init')}
  ${d('$')} ${g('aidev run')}
  ${d('$')} ${g('aidev run --worktree')}
  ${d('$')} ${g('aidev run open')}
  ${d('$')} ${g('aidev schedule set "*/30 * * * *"')}
  ${d('$')} ${g('aidev schedule get')}

${b('CONFIG')}  ${d('.env.aidev in your project directory')}
  ${d('PROVIDER')}             ${c('clickup')} ${d('(default) | jira | linear | local | monday | notion | trello')}
  ${d('CLICKUP_API_KEY')}      ClickUp personal API token
  ${d('CLICKUP_TEAM_ID')}      Workspace / team ID
  ${d('CLICKUP_TAG')}          Tag used to filter tasks ${d('(default: folder name)')}
  ${d('AIDEV_BEFORE_AGENT_RUN')} / ${d('AIDEV_AFTER_AGENT_RUN')}   Bash or a .sh file run around each agent call
  ${d('AGENTS')}               Agent order: ${c('claude,cursor')} ${d('| antigravity | cursor | devin | …')}
  ${d('DEV_NOTES_MODE')}       ${c('smart')} ${d('(default) | always')}
  ${d('AIDEV_TRIGGER_WORD')}   Trigger word to re-process a skipped task ${d('(default: aidev-continue)')}
  ${d('AIDEV_HOOKS_PATH')}     Optional hooks module ${d('(default from init: .aidev/aidev.hooks.ts)')}
  ${d('NON_CODE_TAG')}         Tag for non-code tasks ${d('(default: <folder-name>-other)')}
  ${d('AIDEV_ISOLATION')}      Run agent CLIs inside Docker ${d('(default: false)')}
  ${d('AIDEV_WORKTREE')}       Run task branches in git worktrees ${d('(default: false)')}
  ${d('WORKTREE_TAG')}         Task tag that enables a worktree for that task ${d('(default: worktree)')}
  ${d('GIT_REMOTE')}           Remote name ${d('(auto-detected if unset)')}
  ${d('GITHUB_BASE_BRANCH')}   Base branch ${d('(default: main)')}
  ${d('GITHUB_REPO')}          ${d('owner/repo')} for PR links
${ghStatusLine()}${windowsCursorAgentLine()}
  Run ${c('aidev init')} to configure interactively.
`);
}
