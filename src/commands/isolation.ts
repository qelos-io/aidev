import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfigWithInheritance } from '../config';
import { getUserShellEnv } from '../platform';
import {
  agentContainerEnv,
  buildDockerRun,
  ensureImages,
  ISOLATED_AGENTS,
  isolationHomeDir,
  prepareIsolation,
  type IsolationState,
} from '../isolation';
import { dropWithheld } from '../isolationAgents';
import type { AgentName, Config } from '../types';
import { logger } from '../logger';

/** `aidev isolation update` — re-pull (or rebuild) the image to get newer agent CLIs. */
export async function isolationUpdateCommand(envPath?: string): Promise<void> {
  const config = await loadConfigWithInheritance(envPath);
  const { image, agentImages } = ensureImages(config, true);
  const images = [...new Set([image, ...Object.values(agentImages)])];
  logger.success(`Isolation image ready: ${images.join(', ')}`);
}

/**
 * `aidev isolation shell` — interactive shell in the agent container. Logins made
 * here (`claude /login`, `codex login`, `devin auth login`, ...) persist in the
 * isolation HOME and are reused by later runs.
 */
export async function isolationShellCommand(envPath?: string, agent?: string): Promise<void> {
  const config = await loadConfigWithInheritance(envPath);
  // Each published image holds one agent: the named one, else the first in AGENTS.
  const iso = prepareIsolation(agent ? { ...config, agents: selectAgents(config, agent) } : config);
  // A shell serves every agent, so it gets the explicitly listed variables only.
  const run = buildDockerRun(iso, {
    command: 'bash',
    commandArgs: [],
    cwd: process.cwd(),
    env: process.env,
    tty: true,
  });
  logger.info(`Container HOME is persisted in ${iso.homeDir}`);
  const res = spawnSync('docker', run.args, { stdio: 'inherit', env: run.env });
  process.exitCode = res.status ?? 1;
}

/** How each CLI reports and drops a login kept in the container HOME. */
const LOGINS: Partial<Record<AgentName, { status: string[]; signedIn: (code: number | null, out: string) => boolean; logout?: string[] }>> = {
  claude: { status: ['auth', 'status'], signedIn: (code) => code === 0, logout: ['auth', 'logout'] },
  codex: { status: ['login', 'status'], signedIn: (code) => code === 0, logout: ['logout'] },
  // These two exit 0 when signed out, so read what they say.
  cursor: { status: ['status'], signedIn: (code, out) => code === 0 && !/not logged in/i.test(out), logout: ['logout'] },
  devin: { status: ['auth', 'status'], signedIn: (code, out) => code === 0 && !/not logged in/i.test(out), logout: ['auth', 'logout'] },
  // `opencode auth logout` is an interactive picker; its credentials file is removed instead.
  opencode: { status: ['auth', 'list'], signedIn: (code, out) => code === 0 && !/\b0 credentials\b/i.test(out) },
};

export interface AgentLoginStatus {
  agent: AgentName;
  installed: boolean;
  /** Name of the variable that authenticates this agent, if one is set. */
  key: string | null;
  /** Whether a login is stored in the container HOME; null when the CLI has none. */
  login: boolean | null;
  signedIn: boolean;
}

/**
 * The variable that would authenticate this agent in a run. Runners start from
 * the login shell's environment, not just `process.env`, so this does too.
 */
export function authKeyFor(agent: AgentName, env: NodeJS.ProcessEnv = getUserShellEnv()): string | null {
  const hostEnv = dropWithheld(env);
  const forwarded = agentContainerEnv(agent, hostEnv);
  // Codex's key may be derived from OPENAI_API_KEY; report the one that was set.
  if (agent === 'codex' && forwarded.CODEX_API_KEY && !hostEnv.CODEX_API_KEY) return 'OPENAI_API_KEY';
  return ISOLATED_AGENTS[agent]!.auth.find((name) => forwarded[name]) ?? null;
}

/** Runs an agent's own command in the container, without any API keys. */
function runInContainer(iso: IsolationState, agent: AgentName, bin: string, args: string[]) {
  const env = { ...getUserShellEnv() };
  for (const key of ISOLATED_AGENTS[agent]!.auth) delete env[key];
  delete env.CODEX_API_KEY;
  const run = buildDockerRun(iso, { command: bin, commandArgs: args, cwd: process.cwd(), env });
  return spawnSync('docker', run.args, { encoding: 'utf8', env: run.env, timeout: 120_000 });
}

function selectAgents(config: Config, requested?: string): AgentName[] {
  if (requested) {
    if (!(requested in ISOLATED_AGENTS)) {
      throw new Error(`Unknown agent "${requested}". Expected one of: ${Object.keys(ISOLATED_AGENTS).join(', ')}`);
    }
    return [requested as AgentName];
  }
  return [...new Set(config.agents)].filter((a) => ISOLATED_AGENTS[a]);
}

/** Exit code 127 is the container saying the binary is not in the image. */
const MISSING = 127;

export function readAgentStatus(iso: IsolationState, agent: AgentName): AgentLoginStatus {
  const spec = ISOLATED_AGENTS[agent]!;
  const key = authKeyFor(agent);
  const login = LOGINS[agent];

  for (const bin of spec.bins) {
    const res = runInContainer(iso, agent, bin, login ? login.status : ['--version']);
    if (res.status === MISSING) continue;
    if (res.error) throw res.error;
    const stored = login ? login.signedIn(res.status, `${res.stdout}\n${res.stderr}`) : null;
    return { agent, installed: true, key, login: stored, signedIn: !!key || !!stored };
  }
  return { agent, installed: false, key, login: null, signedIn: false };
}

/** `aidev isolation status` — whether each agent can sign in inside the container. */
export async function isolationStatusCommand(envPath?: string, options: { output?: string } = {}): Promise<void> {
  // Keep stdout for the JSON alone: loading and pulling may log progress.
  const log = console.log;
  if (options.output === 'json') console.log = console.error;
  let iso: IsolationState;
  let agents: AgentLoginStatus[];
  try {
    const config = await loadConfigWithInheritance(envPath);
    const prepared = prepareIsolation(config);
    iso = prepared;
    agents = selectAgents(config).map((agent) => readAgentStatus(prepared, agent));
  } finally {
    console.log = log;
  }

  if (options.output === 'json') {
    console.log(JSON.stringify({ image: iso.image, home: iso.homeDir, agents }, null, 2));
  } else {
    for (const a of agents) {
      const how = !a.installed
        ? 'not in the image'
        : a.key
          ? `signed in with ${a.key}`
          : a.login
            ? 'signed in (login stored in the container)'
            : 'not signed in';
      console.log(`${a.agent.padEnd(12)} ${how}`);
    }
    console.log(`\nContainer HOME: ${iso.homeDir}`);
  }
  if (agents.some((a) => !a.signedIn)) process.exitCode = 1;
}

/** `aidev isolation logout [agent]` — drop logins stored in the container HOME. */
export async function isolationLogoutCommand(envPath?: string, _options?: unknown, agent?: string): Promise<void> {
  const config = await loadConfigWithInheritance(envPath);
  const agents = selectAgents(config, agent);
  // A named agent may not be in AGENTS, and still needs its own image.
  const iso = prepareIsolation({ ...config, agents });

  for (const name of agents) {
    if (name === 'opencode') {
      fs.rmSync(path.join(iso.homeDir, '.local', 'share', 'opencode', 'auth.json'), { force: true });
    } else if (LOGINS[name]?.logout) {
      const res = runInContainer(iso, name, ISOLATED_AGENTS[name]!.bins[0], LOGINS[name]!.logout!);
      if (res.status === MISSING) continue;
      if (res.status !== 0) {
        logger.error(`Could not log ${name} out: ${(res.stderr || res.stdout || '').trim()}`);
        process.exitCode = 1;
        continue;
      }
    } else {
      continue;
    }
    logger.success(`Logged out of ${name}`);
  }
}

/** `aidev isolation clean` — delete this project's container HOME: logins, sessions and caches. */
export async function isolationCleanCommand(): Promise<void> {
  const dir = path.dirname(isolationHomeDir());
  if (!fs.existsSync(dir)) {
    logger.info('Nothing to clean: this project has no isolation data.');
    return;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  logger.success(`Removed ${dir}`);
}
