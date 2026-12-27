<template>
  <div class="iso">
    <UAlert
      v-if="docker === 'missing' || docker === 'stopped'"
      :color="enabled ? 'error' : 'warning'"
      variant="soft"
      icon="i-lucide-container"
      :title="docker === 'missing' ? 'Docker is not installed' : 'Docker is not running'"
      :description="docker === 'missing'
        ? 'Isolation needs Docker. Install it, then reload this page.'
        : 'Start Docker, then reload this page. Until then, runs with isolation on will fail.'"
    />

    <template v-if="enabled">
      <p v-if="dirty" class="note" role="status">Save your changes first: these actions use the saved settings.</p>

      <div class="actions">
        <UButton icon="i-lucide-shield-check" :loading="busy === 'status'" :disabled="blocked" @click="check">Check sign-ins</UButton>
        <UButton color="neutral" variant="soft" icon="i-lucide-download" :loading="busy === 'update'" :disabled="blocked" @click="act('update')">Update images</UButton>
        <UButton color="neutral" variant="ghost" icon="i-lucide-trash-2" :loading="busy === 'clean'" :disabled="!!busy || dirty" @click="clean">Delete container data</UButton>
      </div>
      <p v-if="busy === 'status' || busy === 'update'" class="note" role="status">The first time, this downloads the images and can take a few minutes.</p>

      <UAlert v-if="result" :color="result.ok ? 'success' : 'error'" variant="soft" :icon="result.ok ? 'i-lucide-circle-check' : 'i-lucide-circle-x'" :title="result.title">
        <template v-if="result.detail" #description><pre class="output">{{ result.detail }}</pre></template>
      </UAlert>

      <ul class="agents" aria-label="Sign-in for each assistant">
        <li v-for="id in agents" :key="id" class="agent">
          <div class="row">
            <strong>{{ agentMeta(id).name }}</strong>
            <span v-if="statuses[id]?.key" class="note">uses {{ statuses[id]!.key }}</span>
            <span v-else-if="statuses[id]?.login" class="note">logged in inside the container</span>
            <span class="spacer" />
            <UButton v-if="statuses[id]?.login" color="neutral" variant="ghost" size="sm" icon="i-lucide-log-out" :disabled="blocked" @click="logout(id)">Log out</UButton>
          </div>
          <template v-if="loginSteps(id)">
            <p class="note">To log in instead of using a key, run these in a terminal in your project:</p>
            <div v-for="cmd in loginSteps(id)!" :key="cmd" class="row">
              <code class="cmd">{{ cmd }}</code>
              <UButton color="neutral" variant="soft" size="sm" :icon="copied === cmd ? 'i-lucide-check' : 'i-lucide-copy'" @click="copy(cmd)">
                {{ copied === cmd ? 'Copied' : 'Copy' }}
              </UButton>
            </div>
          </template>
        </li>
      </ul>
    </template>
  </div>
</template>

<script setup lang="ts">
import { useApi } from '~/composables/useApi';

export interface IsolationAgentStatus {
  agent: string;
  installed: boolean;
  key: string | null;
  login: boolean | null;
  signedIn: boolean;
}

const props = defineProps<{
  docker: 'ready' | 'stopped' | 'missing' | null;
  enabled: boolean;
  dirty: boolean;
  agents: string[];
  statuses: Record<string, IsolationAgentStatus>;
}>();
const emit = defineEmits<{ (e: 'status', agents: IsolationAgentStatus[]): void }>();

const api = useApi();
const busy = ref('');
const result = ref<{ ok: boolean; title: string; detail?: string } | null>(null);
const copied = ref('');
const blocked = computed(() => !!busy.value || props.dirty || props.docker !== 'ready');

const LOGIN_COMMANDS: Record<string, string> = {
  claude: 'claude auth login',
  codex: 'codex login --device-auth',
  cursor: 'NO_OPEN_BROWSER=1 agent login',
  devin: 'devin auth login --force-manual-token-flow',
  opencode: 'opencode auth login',
};
function loginSteps(id: string): string[] | null {
  return LOGIN_COMMANDS[id] ? [`aidev isolation shell ${id}`, LOGIN_COMMANDS[id]] : null;
}

function failure(title: string, err: unknown) {
  const e = err as { data?: { data?: { detail?: string }; statusMessage?: string } };
  result.value = { ok: false, title, detail: e?.data?.data?.detail ?? e?.data?.statusMessage ?? String(err) };
}

async function refreshStatus() {
  const res = await api<{ agents: IsolationAgentStatus[] }>('/api/isolation/status', { method: 'POST' });
  emit('status', res.agents);
  return res.agents;
}

async function check() {
  busy.value = 'status';
  result.value = null;
  try {
    const agents = await refreshStatus();
    const out = agents.filter((a) => !a.signedIn).map((a) => agentMeta(a.agent).name);
    result.value = out.length
      ? { ok: false, title: `Not ready: ${out.join(', ')}. Add a key above, or log in.` }
      : { ok: true, title: 'Every assistant can sign in. Keys are not tested until a run.' };
  } catch (err) {
    failure('Could not check sign-ins', err);
  } finally {
    busy.value = '';
  }
}

async function act(action: 'update' | 'logout' | 'clean', agent?: string) {
  busy.value = action;
  result.value = null;
  const done = { update: 'Images are up to date', logout: 'Logged out', clean: 'Container data deleted' }[action];
  try {
    const res = await api<{ ok: boolean; message: string }>('/api/isolation/action', { method: 'POST', body: { action, agent } });
    result.value = res.ok ? { ok: true, title: done } : { ok: false, title: 'That did not work', detail: res.message };
    if (res.ok && action !== 'update') emit('status', []);
  } catch (err) {
    failure('That did not work', err);
  } finally {
    busy.value = '';
  }
}

function logout(id: string) {
  if (window.confirm(`Log ${agentMeta(id).name} out inside the container? Keys in your settings are not removed.`)) void act('logout', id);
}
function clean() {
  if (window.confirm('Delete this project’s container data? Logins, sessions and caches made in the container are lost.')) void act('clean');
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    copied.value = text;
    setTimeout(() => (copied.value = ''), 2000);
  } catch {
    // The command is on screen to select by hand.
  }
}
</script>

<style scoped>
.iso { display: flex; flex-direction: column; gap: 0.875rem; margin-top: 1.25rem; }
.actions, .row { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
.spacer { flex: 1; }
.note { margin: 0; font-size: 0.875rem; color: var(--wb-ink-soft); }
.agents { list-style: none; margin: 0; padding: 0; }
.agent { display: flex; flex-direction: column; gap: 0.5rem; padding: 0.875rem 0; border-top: 1px solid var(--ui-border); }
.agent strong { color: var(--ui-text-highlighted); }
.cmd { font-family: var(--font-mono); font-size: 0.8125rem; padding: 0.375rem 0.625rem; border-radius: 0.5rem; background: var(--ui-bg-muted); border: 1px solid var(--ui-border); max-width: 100%; overflow-x: auto; }
.output { margin: 0.25rem 0 0; font-size: 0.75rem; white-space: pre-wrap; word-break: break-word; }
</style>
