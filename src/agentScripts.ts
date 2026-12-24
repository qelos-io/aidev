/**
 * The bash that runs around an agent: from `AIDEV_BEFORE_AGENT_RUN` /
 * `AIDEV_AFTER_AGENT_RUN`, the hooks file's `beforeAgentRun` / `afterAgentRun`,
 * and a task hook's `execScript`. Each is inline bash or the path of a `.sh` file.
 *
 * The same wrapper runs in the agent's container and, without isolation, on the
 * host. Scripts arrive in the environment (never the process list) and are
 * written to a temporary file there; the agent's command line is `"$@"`.
 *
 * - "before" scripts are sourced, so what they export reaches the agent. The first
 *   failing command stops the run before the agent starts.
 * - "after" scripts run whatever the agent did, and never change its exit code.
 * - No script reads the agent's stdin (the prompt) or writes to its stdout (the
 *   answer). Their output reaches stderr marked with {@link SCRIPT_OUTPUT_PREFIX}.
 * - What a script left running in the background is stopped at the end.
 */
import * as fs from 'node:fs';
import { resolveEnvPath } from './config';
import { loadHooks } from './hooks';
import type { Config } from './types';

export interface AgentScripts {
  before: string[];
  after: string[];
}

export const SCRIPT_OUTPUT_PREFIX = '[aidev script] ';

let configured: AgentScripts = { before: [], after: [] };
let taskScript = '';

const present = (values: Array<string | undefined>): string[] =>
  values.filter((v): v is string => typeof v === 'string' && v.trim() !== '');

/** Scripts that apply to every agent call of this run. */
export function configureAgentScripts(config: Config): void {
  const hooks = config.hooksPath ? loadHooks(config.hooksPath, { quiet: true }) : {};
  configured = {
    before: present([config.beforeAgentRun, hooks.beforeAgentRun]),
    after: present([config.afterAgentRun, hooks.afterAgentRun]),
  };
}

/** The `execScript` of a task's "before" hook: it applies until the task is cleared. */
export function setTaskScript(script: string): void {
  taskScript = script;
}

export function clearTaskScript(): void {
  taskScript = '';
}

/**
 * The script text for `value`: the file's content when it names a `.sh` file,
 * otherwise the value itself. Read at every call, so edits apply at once.
 */
export function readScript(value: string, cwd = process.cwd()): string {
  const trimmed = value.trim();
  if (trimmed.includes('\n') || !trimmed.endsWith('.sh')) return value;
  const file = resolveEnvPath(trimmed, cwd);
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  // With spaces it is a command line that happens to end in a script's name.
  if (/\s/.test(trimmed)) return value;
  throw new Error(`Script file not found: ${file}`);
}

export function currentScripts(cwd = process.cwd()): AgentScripts {
  return {
    before: present([...configured.before, taskScript]).map((s) => readScript(s, cwd)),
    after: configured.after.map((s) => readScript(s, cwd)),
  };
}

export function scriptEnv(scripts: AgentScripts): Record<string, string> {
  return Object.fromEntries([
    ...scripts.before.map((s, i) => [`AIDEV_SCRIPT_BEFORE_${i}`, s]),
    ...scripts.after.map((s, i) => [`AIDEV_SCRIPT_AFTER_${i}`, s]),
  ]);
}

export const AGENT_SCRIPT_WRAPPER = `
exec 7>&2
__aidev_dir=$PWD
__aidev_file=$(mktemp) __aidev_log=$(mktemp)
__aidev_show() { sed 's/^/${SCRIPT_OUTPUT_PREFIX}/' "$__aidev_log" >&7; : >"$__aidev_log"; }
__aidev_cleanup() { { kill $(jobs -p); wait; } >/dev/null 2>&1; rm -f "$__aidev_file" "$__aidev_log"; }

__aidev_before=() __aidev_after=()
for __aidev_phase in BEFORE AFTER; do
  __aidev_i=0
  while :; do
    __aidev_name=AIDEV_SCRIPT_\${__aidev_phase}_$__aidev_i
    [ -n "\${!__aidev_name}" ] || break
    if [ $__aidev_phase = BEFORE ]; then __aidev_before+=("\${!__aidev_name}"); else __aidev_after+=("\${!__aidev_name}"); fi
    unset $__aidev_name
    __aidev_i=$((__aidev_i + 1))
  done
done
unset AIDEV_BEFORE_AGENT_RUN AIDEV_AFTER_AGENT_RUN

for __aidev_script in "\${__aidev_before[@]}"; do
  printf '%s\\n' "$__aidev_script" >"$__aidev_file"
  # An \\\`exit\\\` inside the script, even \\\`exit 0\\\`, means the agent never ran.
  trap 'c=$?; [ $c -eq 0 ] && c=1; __aidev_show; echo "[aidev] before-agent script failed (exit $c)" >&7; __aidev_cleanup; exit $c' EXIT
  set -e
  . "$__aidev_file" </dev/null >"$__aidev_log" 2>&1
  set +e +u
  set +o pipefail
  trap - EXIT
  cd "$__aidev_dir"
  __aidev_show
done

# A background child ignores Ctrl-C, so signals are passed on to it as TERM.
"$@" <&0 7>&- &
__aidev_pid=$!
trap 'kill -TERM $__aidev_pid 2>/dev/null' INT TERM HUP
while :; do
  wait $__aidev_pid
  __aidev_status=$?
  kill -0 $__aidev_pid 2>/dev/null || break
done
trap - INT TERM HUP

for __aidev_script in "\${__aidev_after[@]}"; do
  printf '%s\\n' "$__aidev_script" >"$__aidev_file"
  AIDEV_AGENT_EXIT_CODE=$__aidev_status bash -e "$__aidev_file" </dev/null >"$__aidev_log" 2>&1 7>&-
  __aidev_code=$?
  __aidev_show
  [ $__aidev_code -eq 0 ] || echo "[aidev] after-agent script failed (exit $__aidev_code)" >&7
done
__aidev_cleanup
exit $__aidev_status
`;
