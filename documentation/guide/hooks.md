# Hooks

Set `AIDEV_HOOKS_PATH` in `.env.aidev` to a path relative to the project directory or an absolute path. `aidev init` writes `.aidev/aidev.hooks.ts` and sets `AIDEV_HOOKS_PATH=.aidev/aidev.hooks.ts` by default.

The module should export an object (or `export default`) whose properties are optional async functions. Only known hook names are used; anything else is ignored. The exception to "functions" is the pair of [bash scripts](#bash-around-the-agent). If a hook throws, the current operation stops. If a hook returns an object, it replaces the context for that step.

## Hook names

| Hook | When | Context notes |
|---|---|---|
| `beforeRun` / `afterRun` | Start / end of `aidev run` | `afterRun` includes `processed` and `skipped` counts |
| `beforeEachTask` / `afterEachTask` | Around each code task implementation | `prompt`, `branchName`, `task`; `afterEachTask` has `success` |
| `beforeContinueTask` | Before the "continue if you haven't finished" follow-up sent in the same agent session after a code task's first run | `prompt` (edit it, or set it to `''` to skip the follow-up), `runner`, `sessionId`, `branchName`, `task` |
| `beforeResolveConflicts` / `afterResolveConflicts` | Merge conflict resolution with AI | `conflictFiles`, `prompt`; `afterResolveConflicts` has `resolved` |
| `beforeNonCodeTask` / `afterNonCodeTask` | Non-code tasks | `afterNonCodeTask` includes agent `output` |
| `beforeThinkingTask` / `afterThinkingTask` | Thinking-tag tasks (subtask plan) | `beforeThinkingTask` may adjust `subtasks` before steps run |
| `beforeReviewTask` / `afterReviewTask` | Review tasks with unresolved PR comments | `threads`, `prompt`, `branchName`; `afterReviewTask` has `success`, `resolvedCount` |

## Bash around the agent

Run bash before and after the agent, for example to install dependencies, start a test database or run checks. In [isolation mode](./isolation.md) it runs in the agent's container; otherwise on your machine.

A script is either **inline bash** or **the path of a `.sh` file**, relative to the project. The file is copied to where the agent runs.

| Where you set it | When it runs |
|---|---|
| `AIDEV_BEFORE_AGENT_RUN` / `AIDEV_AFTER_AGENT_RUN` in your env files | Around every agent call |
| `beforeAgentRun` / `afterAgentRun` exported by the hooks file (strings, not functions) | Around every agent call |
| `execScript` returned by `beforeEachTask` / `beforeNonCodeTask` | Before each agent call of that task |
| `execScript` returned by `afterEachTask` / `afterNonCodeTask` | Once, when the hook returns |

```bash
# .env.aidev
AIDEV_BEFORE_AGENT_RUN=.aidev/before-agent.sh
AIDEV_AFTER_AGENT_RUN='echo "$AIDEV_AGENT finished with $AIDEV_AGENT_EXIT_CODE"'
```

```ts
// .aidev/aidev.hooks.ts
export const beforeAgentRun = `npm ci --prefer-offline`;

export async function beforeEachTask(context) {
  return { ...context, execScript: `export TASK_ID=${context.task.id}` };
}

export async function afterNonCodeTask() {
  return { execScript: '.aidev/report.sh' };
}
```

### How they run

- "Before" scripts run in the order of the table, in the **same shell environment the agent gets**: what they export or start in the background is there for the agent. The first failing command stops them and the agent does not start; aidev counts that as a failed agent and tries the next one in `AGENTS`.
- "After" scripts run whether the agent succeeded or not and do not change the result. `$AIDEV_AGENT_EXIT_CODE` holds it. They do not run if aidev aborts the agent.
- A task's `execScript` "before" runs again for each agent call of the task, including fallbacks and the follow-up, so keep it safe to repeat.
- A task's `execScript` "after" runs on its own, in a new container in isolation mode. `afterEachTask` is called after the commit and push, so files it changes are not committed. To change what gets committed, use `afterAgentRun`.
- Script output goes to the log, not into the agent's answer. Processes they leave in the background are stopped.
- They need `bash`. On Windows without isolation, install Git Bash and put it on `PATH`.
- `anthropic-sdk` runs inside aidev, so what a "before" script exports does not reach it.
- Tasks handled with the thinking or planning tag, and PR review runs, do not call the four task hooks above; the first two rows of the table still apply to their agent calls.

Without isolation mode these scripts run on your machine with your user's permissions, so treat a hooks file or env file from someone else as code.

## Second argument: `vm`

Each hook receives `(context, vm)`. The `vm` object exposes:

- `runAI(prompt)` — runs the first available configured AI agent
- `postComment(taskId, text)`, `updateStatus(taskId, status)`, `getComments(taskId)` — task provider operations
- `log.info` / `log.warn` / `log.error` — prefixed hook logging

## TypeScript hooks

`.ts` hook files are loaded at runtime via [jiti](https://www.npmjs.com/package/jiti) — no TypeScript compiler or toolchain needed.
