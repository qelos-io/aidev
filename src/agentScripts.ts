/**
 * Runs the hooks file's `beforeAgentRun` / `afterAgentRun` bash around an agent,
 * inside its container. The scripts arrive in the environment, so they never show
 * up in the host's process list; the agent's command and arguments are `"$@"`.
 *
 * - `beforeAgentRun` runs in this shell, so what it exports reaches the agent. Its
 *   first failing command stops the run before the agent starts.
 * - `afterAgentRun` runs whatever the agent did, and never changes its exit code.
 * - Neither reads the agent's stdin (the prompt) or writes to its stdout (the answer).
 */
export const BEFORE_SCRIPT_ENV = 'AIDEV_BEFORE_AGENT_RUN';
export const AFTER_SCRIPT_ENV = 'AIDEV_AFTER_AGENT_RUN';

export const AGENT_SCRIPT_WRAPPER = `
__aidev_before=$${BEFORE_SCRIPT_ENV}
__aidev_after=$${AFTER_SCRIPT_ENV}
unset ${BEFORE_SCRIPT_ENV} ${AFTER_SCRIPT_ENV}

if [ -n "$__aidev_before" ]; then
  __aidev_dir=$PWD
  # An \`exit\` inside the script, even \`exit 0\`, means the agent never ran.
  trap 'c=$?; [ $c -eq 0 ] && c=1; echo "[aidev] beforeAgentRun failed (exit $c)" >&2; exit $c' EXIT
  set -e
  eval "$__aidev_before" </dev/null >&2
  set +e +u
  set +o pipefail
  trap - EXIT
  cd "$__aidev_dir"
fi

# A background child ignores Ctrl-C, so signals are passed on to it as TERM.
"$@" <&0 &
__aidev_pid=$!
trap 'kill -TERM $__aidev_pid 2>/dev/null' INT TERM HUP
while :; do
  wait $__aidev_pid
  __aidev_status=$?
  kill -0 $__aidev_pid 2>/dev/null || break
done
trap - INT TERM HUP

if [ -n "$__aidev_after" ]; then
  AIDEV_AGENT_EXIT_CODE=$__aidev_status bash -ec "$__aidev_after" </dev/null >&2 ||
    echo "[aidev] afterAgentRun failed (exit $?)" >&2
fi
exit $__aidev_status
`;
