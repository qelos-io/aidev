/** What each containable agent needs. Kept free of imports from config.ts, which reads it. */
import type { AgentName } from './types';

export interface AgentSpec {
  /** Executable names, any of which provides the agent. */
  bins: string[];
  /** Env vars forwarded to this agent's container, and only to it. */
  env: string[];
  /** At least one of these authenticates the agent without an interactive login. */
  auth: string[];
}

const PROVIDER_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'XAI_API_KEY',
];
const PROVIDER_ENV = [...PROVIDER_KEYS, 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'OPENAI_API_BASE'];

/** `anthropic-sdk` is absent on purpose: it runs inside the aidev process and cannot be contained. */
export const ISOLATED_AGENTS: Partial<Record<AgentName, AgentSpec>> = {
  aider: { bins: ['aider'], env: PROVIDER_ENV, auth: PROVIDER_KEYS },
  antigravity: { bins: ['agy', 'antigravity'], env: ['GEMINI_API_KEY'], auth: ['GEMINI_API_KEY'] },
  claude: {
    bins: ['claude'],
    env: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_OAUTH_TOKEN'],
    auth: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  },
  codex: {
    bins: ['codex'],
    env: ['CODEX_API_KEY', 'OPENAI_BASE_URL'],
    auth: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  },
  cursor: { bins: ['agent'], env: ['CURSOR_API_KEY'], auth: ['CURSOR_API_KEY'] },
  devin: { bins: ['devin'], env: ['WINDSURF_API_KEY'], auth: ['WINDSURF_API_KEY'] },
  opencode: { bins: ['opencode'], env: PROVIDER_ENV, auth: PROVIDER_KEYS },
};

/**
 * Variables that authenticate with the same vendor. When the env files set one of
 * a group, the others are not taken from the shell.
 */
export const CREDENTIAL_GROUPS: string[][] = [
  ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'],
  ['CODEX_API_KEY', 'OPENAI_API_KEY'],
];

/** Names of the variables the env files keep from the shell, comma separated. Set by config loading. */
export const WITHHELD_ENV = 'AIDEV_WITHHELD_ENV';

/** `env` without the withheld variables, for anything that may re-read the shell. */
export function dropWithheld(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = (process.env[WITHHELD_ENV] || '').split(',').filter(Boolean);
  if (names.length === 0) return env;
  const out = { ...env };
  for (const name of names) delete out[name];
  return out;
}
