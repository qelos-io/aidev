import { useApi } from '~/composables/useApi';
import { useRunStatus } from '~/composables/useRunStatus';
import { readSse } from '~/utils/sse';

const TOKEN_KEY = 'aidev-ui-token';

// Module-level on purpose: closing the task or leaving the page must not lose
// the output of a run that is still going.
const execTaskId = ref<string | null>(null);
const execLines = ref<string[]>([]);
const execRunning = ref(false);

export function useTaskExecute(onError: (message: string) => void) {
  const api = useApi();
  const { refresh } = useRunStatus();
  const execText = computed(() => execLines.value.join('\n'));

  function resetExecute() {
    if (execRunning.value) return;
    execTaskId.value = null;
    execLines.value = [];
  }

  function appendExecLine(prefix: string, line: string) {
    execLines.value.push(prefix ? `${prefix} ${line}` : line);
  }

  function handleSseEvent(name: string, data: string) {
    if (name === 'stdout') {
      appendExecLine('', data);
    } else if (name === 'stderr') {
      appendExecLine('[stderr]', data);
    } else if (name === 'exit') {
      try {
        const info = JSON.parse(data) as { code: number | null; signal: string | null };
        appendExecLine(
          '',
          `--- exit code ${info.code ?? 'null'}${info.signal ? `, signal ${info.signal}` : ''} ---`,
        );
      } catch {
        appendExecLine('', `--- exit ${data} ---`);
      }
      execRunning.value = false;
    } else if (name === 'error') {
      appendExecLine('[error]', data || 'unknown error');
      execRunning.value = false;
    }
  }

  async function startExecute(taskId: string) {
    if (execRunning.value) return;
    const token = import.meta.client ? localStorage.getItem(TOKEN_KEY) : null;
    if (!token) {
      onError('Not authenticated — refresh and log in again.');
      return;
    }

    execTaskId.value = taskId;
    execLines.value = [];
    execRunning.value = true;

    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/execute`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'text/event-stream',
        },
      });

      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => res.statusText);
        appendExecLine('[error]', `HTTP ${res.status}: ${text || res.statusText}`);
        return;
      }

      void refresh();
      await readSse(res, handleSseEvent);
    } catch (err) {
      appendExecLine('[error]', err instanceof Error ? err.message : String(err));
    } finally {
      execRunning.value = false;
      void refresh();
    }
  }

  async function stopExecute() {
    try {
      await api('/api/run/cancel', { method: 'POST' });
      appendExecLine('', '--- cancel requested ---');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  }

  function clearExecLines() {
    execLines.value = [];
  }

  return {
    execTaskId,
    execLines,
    execRunning,
    execText,
    resetExecute,
    startExecute,
    stopExecute,
    clearExecLines,
  };
}
