import type { RunStatusResponse } from '~/server/api/run/status.get';
import { useApi } from '~/composables/useApi';

const IDLE: RunStatusResponse = { running: false, source: null, status: null, taskId: null };

/** Shared view of "is aidev working right now?", refreshed by the layout. */
export function useRunStatus() {
  const api = useApi();
  const state = useState<RunStatusResponse>('run-status', () => ({ ...IDLE }));
  const stopping = useState('run-stopping', () => false);
  const stopError = useState('run-stop-error', () => '');

  async function refresh() {
    try {
      state.value = await api<RunStatusResponse>('/api/run/status');
      if (!state.value.running) stopping.value = false;
    } catch {
      // Keep the last known state; the page itself reports connection problems.
    }
  }

  async function stop() {
    stopping.value = true;
    stopError.value = '';
    try {
      await api('/api/run/cancel', { method: 'POST' });
    } catch (err) {
      stopping.value = false;
      stopError.value = err instanceof Error ? err.message : String(err);
    }
    await refresh();
  }

  return { state, stopping, stopError, refresh, stop };
}
