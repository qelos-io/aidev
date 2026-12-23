import { useApi } from '~/composables/useApi';
import { useRunStatus } from '~/composables/useRunStatus';
import { readSse } from '~/utils/sse';

export type RunStatus = 'open' | 'pending' | 'review' | 'all';

export interface ExitInfo {
  code: number | null;
  signal: string | null;
  durationMs: number;
}

const TOKEN_KEY = 'aidev-ui-token';

// Module-level on purpose: the output stream has to outlive the Run page, or
// leaving it loses the output of a run that is still going.
const lines = ref<string[]>([]);
const running = ref(false);
const cancelling = ref(false);
const activeStatus = ref<RunStatus | null>(null);
const lastExit = ref<ExitInfo | null>(null);
const error = ref('');

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s - m * 60);
  return `${m}m ${rem}s`;
}

export function useRunSession() {
  const api = useApi();
  const { refresh } = useRunStatus();

  function appendLine(prefix: string, line: string) {
    lines.value.push(prefix ? `${prefix} ${line}` : line);
  }

  function handleSseEvent(name: string, data: string) {
    if (name === 'stdout') {
      appendLine('', data);
    } else if (name === 'stderr') {
      appendLine('[stderr]', data);
    } else if (name === 'exit') {
      try {
        const info = JSON.parse(data) as ExitInfo;
        lastExit.value = info;
        const dur = formatDuration(info.durationMs);
        appendLine(
          '',
          `--- exit code ${info.code ?? 'null'}${info.signal ? `, signal ${info.signal}` : ''} (${dur}) ---`,
        );
      } catch {
        appendLine('', `--- exit ${data} ---`);
      }
      running.value = false;
      activeStatus.value = null;
      cancelling.value = false;
    } else if (name === 'error') {
      appendLine('[error]', data || 'unknown error');
      running.value = false;
      activeStatus.value = null;
      cancelling.value = false;
    }
  }

  async function startRun(status: RunStatus) {
    if (running.value) return;
    // EventSource only supports GET — and this endpoint is POST (it spawns a
    // process). So we use fetch + a manual SSE parser, the same pattern used on
    // the Tasks page for single-task execute.
    const token = import.meta.client ? localStorage.getItem(TOKEN_KEY) : null;
    if (!token) {
      error.value = 'Not authenticated — refresh and log in again.';
      return;
    }

    error.value = '';
    lines.value = [];
    lastExit.value = null;
    running.value = true;
    activeStatus.value = status;

    try {
      const res = await fetch('/api/run', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'text/event-stream',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status }),
      });

      if (!res.ok || !res.body) {
        // h3 serializes createError() as JSON `{ statusCode, statusMessage, ... }`.
        // Prefer statusMessage for the inline banner; fall back to raw body so a
        // non-JSON error (proxy 502, etc.) is still surfaced.
        const raw = await res.text().catch(() => '');
        let detail = raw;
        try {
          const parsed = JSON.parse(raw) as { statusMessage?: string; message?: string };
          detail = parsed.statusMessage || parsed.message || raw;
        } catch {
          // raw stays as-is.
        }
        error.value = `HTTP ${res.status}: ${detail || res.statusText}`;
        return;
      }

      void refresh();
      await readSse(res, handleSseEvent);
    } catch (err) {
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      running.value = false;
      activeStatus.value = null;
      cancelling.value = false;
      void refresh();
    }
  }

  async function cancelRun() {
    if (!running.value || cancelling.value) return;
    cancelling.value = true;
    try {
      await api('/api/run/cancel', { method: 'POST' });
      appendLine('', '--- cancel requested (SIGTERM) ---');
    } catch (err) {
      cancelling.value = false;
      error.value = err instanceof Error ? err.message : String(err);
    }
    // running/cancelling are cleared by the upcoming `exit` SSE event.
  }

  return { lines, running, cancelling, activeStatus, lastExit, error, startRun, cancelRun };
}
