# Hooks

Set `AIDEV_HOOKS_PATH` in `.env.aidev` to a path relative to the project directory or an absolute path. `aidev init` writes `.aidev/aidev.hooks.ts` and sets `AIDEV_HOOKS_PATH=.aidev/aidev.hooks.ts` by default.

The module should export an object (or `export default`) whose properties are optional async functions. Only known hook names are used; anything else is ignored. The exception to "functions" is the pair of [bash scripts](#bash-around-the-agent-isolation-mode). If a hook throws, the current operation stops. If a hook returns an object, it replaces the context for that step.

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

## Bash around the agent (isolation mode)

In [isolation mode](./isolation.md), two more exports run inside the agent's container, before and after the agent. Unlike the hooks above, they are **strings of bash**, not functions:

```ts
export const beforeAgentRun = `
  npm ci --prefer-offline
  export DATABASE_URL=sqlite:///tmp/test.db
`;

export const afterAgentRun = `
  echo "$AIDEV_AGENT finished with $AIDEV_AGENT_EXIT_CODE"
  npm test || true
`;
```

- They run in the **same container** as the agent, in the repository. What `beforeAgentRun` exports or starts in the background is there for the agent, and is gone when the container exits.
- `beforeAgentRun` stops at the first failing command, and the agent does not start. aidev treats that as a failed agent, so it moves on to the next one in `AGENTS`.
- `afterAgentRun` runs whether the agent succeeded or not, and does not change the result. It does not run if aidev aborts the run and removes the container.
- `$AIDEV_AGENT` is the agent's name. `$AIDEV_AGENT_EXIT_CODE` is set in `afterAgentRun`.
- Their output goes to the log, not into the agent's answer.
- They run around **every** agent call, including follow-ups, conflict resolution and review, so keep them quick and safe to repeat.
- They have the same access as the agent, including its API key. Without isolation mode they are skipped: aidev never runs them on your machine.
- The container needs `bash` (the published images have it), and they do not run for `aidev isolation shell`.

## Second argument: `vm`

Each hook receives `(context, vm)`. The `vm` object exposes:

- `runAI(prompt)` — runs the first available configured AI agent
- `postComment(taskId, text)`, `updateStatus(taskId, status)`, `getComments(taskId)` — task provider operations
- `log.info` / `log.warn` / `log.error` — prefixed hook logging

## TypeScript hooks

`.ts` hook files are loaded at runtime via [jiti](https://www.npmjs.com/package/jiti) — no TypeScript compiler or toolchain needed.
