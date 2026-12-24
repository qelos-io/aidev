/**
 * Isolation mode: agent CLIs run inside a Docker container while aidev itself
 * (task provider, git, pull requests) stays on the host.
 *
 * Fails closed — when isolation is enabled, an agent either runs in the container
 * or does not run at all. There is deliberately no fallback to the host.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import type { AgentName, Config } from './types';
import { parseAnthropicTokens, pickNextToken, resolveEnvPath } from './config';
import { logger } from './logger';
import { AGENT_RUN_TIMEOUT_MS } from './ai/base';
import { AGENT_SCRIPT_WRAPPER, SCRIPT_OUTPUT_PREFIX, currentScripts, scriptEnv, type AgentScripts } from './agentScripts';
import { dropWithheld, ISOLATED_AGENTS } from './isolationAgents';
import {
  commandExists,
  getUserShellEnv,
  spawnCommand,
  spawnCommandAsync,
  type SpawnAsyncOptions,
  type SpawnAsyncResult,
} from './platform';

export { ISOLATED_AGENTS };

export const CONTAINER_HOME = '/home/aidev';
export const PUBLISHED_IMAGE = 'ghcr.io/qelos-io/aidev-isolation';

/** aidev settings any provider may read. Credentials are matched by provider prefix instead. */
const AIDEV_SETTINGS = [
  'ACCEPTED_TAG',
  'AGENT_REVIEW_TAG',
  'AIDEV_TRIGGER_WORD',
  'ASSIGNEE_TAG',
  // Monday reads these too.
  'CLICKUP_IN_REVIEW_STATUS',
  'CLICKUP_OPEN_STATUS',
  'CLICKUP_PENDING_STATUS',
  'DONE_STATUS',
  'GITHUB_BASE_BRANCH',
  'GITHUB_REPO',
  'NON_BLOCKING_STATUSES',
  'PLANNING_TAG',
  'THINKING_TAG',
];

/**
 * The aidev configuration an `aidev` started by the agent needs to reach the task
 * provider. The host's `AIDEV_ENV_EXTEND` file is not mounted, so without this
 * it would have no credentials.
 */
export function aidevContainerEnv(config: Config, hostEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (config.isolationProviderAccess === false) return {};

  const provider = (config.provider || 'clickup').toUpperCase();
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(hostEnv)) {
    const wanted =
      key.startsWith(`${provider}_`) || key.startsWith(`NON_CODE_${provider}_`) || AIDEV_SETTINGS.includes(key);
    if (wanted && value) out[key] = value;
  }

  // Defaults derived from the folder name are resolved here: inside a worktree they would differ.
  const resolved: Record<string, string | undefined> = {
    PROVIDER: config.provider,
    GIT_REMOTE: config.gitRemote,
    AIDEV_COMMENT_PREFIX: config.commentPrefix,
    CLICKUP_TAG: config.clickupTag,
    NON_CODE_TAG: config.nonCodeTag,
    CONSULT_TAG: config.consultTag,
    CONSULTED_TAG: config.consultedTag,
    ...(provider === 'JIRA' ? { JIRA_LABEL: config.jiraLabel } : {}),
    ...(provider === 'LINEAR' ? { LINEAR_LABEL: config.linearLabel } : {}),
    ...(provider === 'TRELLO' ? { TRELLO_LABEL: config.trelloLabel } : {}),
  };
  for (const [key, value] of Object.entries(resolved)) if (value) out[key] = value;
  return out;
}

export interface IsolationState {
  /** The image for anything that is not a particular agent. */
  image: string;
  /** Published images hold one agent each; unset when one image holds them all. */
  agentImages?: Partial<Record<AgentName, string>>;
  /** Directories mounted read-write at their host paths. */
  roots: string[];
  /** Paths mounted read-only on top of the roots. */
  protectedPaths: string[];
  /** Host directory mounted as the container HOME (keeps logins and sessions between runs). */
  homeDir: string;
  extraEnv: string[];
  /** aidev provider settings handed to every container, see {@link aidevContainerEnv}. */
  aidevEnv: Record<string, string>;
  extraDockerArgs: string[];
  /** Binaries found in the image. */
  bins: Set<string>;
  gitIdentity: Record<string, string>;
  /** Mounted as /etc/passwd when the image has no entry for the host user. */
  passwdFile?: string;
}

let state: IsolationState | null = null;
let tokenCursor = 0;
let containerCounter = 0;

export function getIsolationState(): IsolationState | null {
  return state;
}

/** Test seam, and reset when a config without isolation is loaded. */
export function setIsolationState(next: IsolationState | null): void {
  state = next;
}

function agentForBin(bin: string): AgentName | undefined {
  return (Object.keys(ISOLATED_AGENTS) as AgentName[]).find((name) => ISOLATED_AGENTS[name]!.bins.includes(bin));
}

/** Whether `bin` can be run: in the image when isolated, otherwise on the host PATH. */
export function agentCommandExists(bin: string): boolean {
  return state ? state.bins.has(bin) : commandExists(bin);
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function bindMount(source: string, target: string, readonly: boolean): string[] {
  if (source.includes(',') || target.includes(',')) {
    throw new Error(`Isolation mode cannot mount a path that contains a comma: ${source}`);
  }
  return ['--mount', `type=bind,source=${source},target=${target}${readonly ? ',readonly' : ''}`];
}

/** Picks the values the container gets for this agent from the host environment. */
export function agentContainerEnv(
  agent: AgentName,
  hostEnv: NodeJS.ProcessEnv,
  extraEnv: string[] = [],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [...(ISOLATED_AGENTS[agent]?.env ?? []), ...extraEnv]) {
    const value = hostEnv[key];
    if (value) out[key] = value;
  }
  // aidev accepts a comma-separated key pool; the agent CLIs expect a single key.
  if (out.ANTHROPIC_API_KEY) {
    const { token, nextCursor } = pickNextToken(parseAnthropicTokens(out.ANTHROPIC_API_KEY), tokenCursor);
    tokenCursor = nextCursor;
    if (token) out.ANTHROPIC_API_KEY = token;
  }
  // `codex exec` does not sign in with OPENAI_API_KEY, only CODEX_API_KEY.
  if (agent === 'codex' && !out.CODEX_API_KEY && hostEnv.OPENAI_API_KEY) {
    out.CODEX_API_KEY = hostEnv.OPENAI_API_KEY;
  }
  return out;
}

export interface DockerInvocation {
  args: string[];
  /** Environment for the docker client itself, which `-e NAME` flags read from. */
  env: NodeJS.ProcessEnv;
  name: string;
}

export interface DockerRunRequest {
  command: string;
  commandArgs: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Extra paths the agent needs to read (mounted read-only unless already inside a root). */
  mounts?: string[];
  stdin?: boolean;
  tty?: boolean;
  /** Bash to run around the command, in the same container. */
  scripts?: AgentScripts;
}

export function buildDockerRun(iso: IsolationState, request: DockerRunRequest): DockerInvocation {
  const { command, commandArgs, cwd, mounts = [], stdin, tty, scripts: around } = request;
  const hostEnv = dropWithheld(request.env ?? process.env);
  const agent = agentForBin(command);
  const name = `aidev-iso-${process.pid}-${++containerCounter}-${crypto.randomBytes(3).toString('hex')}`;

  const args = ['run', '--rm', '--init', '--name', name, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
  if (stdin || tty) args.push('-i');
  if (tty) args.push('-t');

  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid !== undefined && gid !== undefined) args.push('--user', `${uid}:${gid}`);

  const roots = [...iso.roots];
  if (!roots.some((root) => isInside(cwd, root))) roots.push(cwd);
  for (const root of roots) args.push(...bindMount(root, root, false));

  const readonly = new Set(iso.protectedPaths);
  const passDirs: Record<string, string> = {};
  if (agent === 'opencode' && hostEnv.OPENCODE_CONFIG_DIR) {
    const dir = resolveEnvPath(hostEnv.OPENCODE_CONFIG_DIR, cwd);
    if (fs.existsSync(dir)) {
      passDirs.OPENCODE_CONFIG_DIR = dir;
      mounts.push(dir);
    }
  }
  for (const extra of mounts) {
    const resolved = path.resolve(extra);
    if (fs.existsSync(resolved) && !roots.some((root) => isInside(resolved, root))) readonly.add(resolved);
  }
  for (const target of readonly) args.push(...bindMount(target, target, true));
  args.push(...bindMount(iso.homeDir, CONTAINER_HOME, false));
  if (iso.passwdFile) args.push(...bindMount(iso.passwdFile, '/etc/passwd', true));
  args.push('-w', cwd);

  const literal: Record<string, string> = {
    HOME: CONTAINER_HOME,
    // An aidev started by the agent is already inside the container.
    AIDEV_ISOLATION: 'false',
    // Keeps the mounted .env.aidev from turning isolation back on in there.
    AIDEV_IN_CONTAINER: 'true',
    ...iso.gitIdentity,
    ...passDirs,
    // Claude Code refuses to skip permissions as root unless told it is sandboxed.
    ...(uid === 0 ? { IS_SANDBOX: '1' } : {}),
  };
  for (const [key, value] of Object.entries(literal)) args.push('-e', `${key}=${value}`);

  // Secrets are passed by name so their values never show up in the process list.
  const forwarded = {
    ...iso.aidevEnv,
    ...(agent
      ? agentContainerEnv(agent, hostEnv, iso.extraEnv)
      : Object.fromEntries(iso.extraEnv.filter((k) => hostEnv[k]).map((k) => [k, hostEnv[k] as string]))),
  };
  for (const key of Object.keys(forwarded)) args.push('-e', key);

  const scripts = around ? scriptEnv(around) : {};
  const wrapped = Object.keys(scripts).length > 0;
  if (wrapped && agent) args.push('-e', `AIDEV_AGENT=${agent}`);
  for (const key of Object.keys(scripts)) args.push('-e', key);

  args.push(...iso.extraDockerArgs, (agent && iso.agentImages?.[agent]) || iso.image);
  if (wrapped) args.push('bash', '-c', AGENT_SCRIPT_WRAPPER, 'aidev-agent');
  args.push(command, ...commandArgs);
  return { args, env: { ...hostEnv, ...forwarded, ...scripts }, name };
}

/** Stopping the docker client does not reliably stop the container, so remove it by name. */
function removeContainer(name: string): void {
  spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 30_000 });
}

const EXIT_GRACE_MS = 2000;

const hasScripts = (scripts: AgentScripts) => scripts.before.length > 0 || scripts.after.length > 0;

/** Runs one command, wrapped in `scripts`, in a container or on the host. */
async function spawnWithScripts(
  command: string,
  args: string[],
  scripts: AgentScripts,
  options: SpawnAsyncOptions & { mounts?: string[] },
): Promise<SpawnAsyncResult> {
  const wrapped = hasScripts(scripts);
  const spawnOptions = wrapped ? { ...options, exitGraceMs: EXIT_GRACE_MS } : options;

  let result: SpawnAsyncResult;
  if (!state) {
    if (!wrapped) return spawnCommandAsync(command, args, options);
    if (!commandExists('bash')) {
      return failed('Before/after agent scripts need bash on PATH.');
    }
    const agent = agentForBin(command);
    result = await spawnCommandAsync('bash', ['-c', AGENT_SCRIPT_WRAPPER, 'aidev-agent', command, ...args], {
      ...spawnOptions,
      env: { ...(options.env ?? process.env), ...scriptEnv(scripts), ...(agent ? { AIDEV_AGENT: agent } : {}) },
    });
  } else {
    const run = buildDockerRun(state, {
      command,
      commandArgs: args,
      cwd: options.cwd ?? process.cwd(),
      env: options.env,
      mounts: [...(options.mounts ?? [])],
      stdin: !!options.input,
      scripts,
    });
    result = await spawnCommandAsync('docker', run.args, { ...spawnOptions, env: run.env });
    if (result.aborted || result.error) removeContainer(run.name);
  }

  if (wrapped) {
    for (const line of result.stderr.split('\n')) {
      if (line.startsWith(SCRIPT_OUTPUT_PREFIX) || line.startsWith('[aidev] ')) logger.info(line);
    }
  }
  return result;
}

function failed(message: string): SpawnAsyncResult {
  logger.error(message);
  return { status: 1, stdout: '', stderr: message, aborted: false };
}

/** Starts an agent CLI, with the configured scripts around it. */
export async function spawnAgent(
  command: string,
  args: string[],
  options: SpawnAsyncOptions & { mounts?: string[] } = {},
): Promise<SpawnAsyncResult> {
  let scripts: AgentScripts;
  try {
    scripts = currentScripts();
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  return spawnWithScripts(command, args, scripts, options);
}

/**
 * Runs scripts on their own, where the agent would run: for an in-process agent,
 * and for a task's "after" script. `agentExitCode` is what "after" scripts see.
 */
export async function runScripts(
  scripts: AgentScripts,
  { cwd = process.cwd(), agentExitCode = 0 } = {},
): Promise<SpawnAsyncResult> {
  if (!hasScripts(scripts)) return { status: 0, stdout: '', stderr: '', aborted: false };
  return spawnWithScripts('sh', ['-c', `exit ${Math.trunc(agentExitCode)}`], scripts, { cwd, timeout: AGENT_RUN_TIMEOUT_MS });
}

export function spawnAgentSync(
  command: string,
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string> {
  if (!state) return spawnCommand(command, args, options);

  const run = buildDockerRun(state, {
    command,
    commandArgs: args,
    cwd: String(options.cwd ?? process.cwd()),
    env: options.env,
  });
  const result = spawnCommand('docker', run.args, { ...options, env: run.env });
  if (result.error) removeContainer(run.name);
  return result;
}

// ── Setup ───────────────────────────────────────────────────────────────────

function git(args: string[], cwd: string): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return res.status === 0 ? (res.stdout || '').trim() : '';
}

function packageRoot(): string {
  return path.resolve(__dirname, '..');
}

function aidevVersion(): string {
  return (require('../package.json') as { version: string }).version;
}

function configuredAgents(config: Config): AgentName[] {
  return [...new Set(config.agents)].filter((a) => ISOLATED_AGENTS[a]).sort();
}

/** `docker build` arguments for a local image, tagged by everything that shapes it. */
export function planBuild(config: Config, cwd = process.cwd()): { image: string; args: string[] } {
  const dockerfile = config.isolationDockerfile
    ? resolveEnvPath(config.isolationDockerfile, cwd)
    : path.join(packageRoot(), 'docker', 'Dockerfile');
  if (!fs.existsSync(dockerfile)) throw new Error(`Isolation Dockerfile not found: ${dockerfile}`);

  const values: Record<string, string> = {
    AIDEV_AGENTS: configuredAgents(config).join(' '),
    AIDEV_VERSION: aidevVersion(),
    AIDEV_BROWSER: String(config.isolationBrowser !== false),
  };
  const hash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(dockerfile))
    .update(JSON.stringify(values))
    .digest('hex')
    .slice(0, 12);
  const image = `aidev-isolation:${hash}`;

  const args = ['build', '-t', image, '-f', dockerfile];
  for (const [key, value] of Object.entries(values)) args.push('--build-arg', `${key}=${value}`);
  // The bundled Dockerfile needs nothing from the context, so give it an empty one.
  args.push(config.isolationDockerfile ? path.dirname(dockerfile) : emptyContextDir());
  return { image, args };
}

function emptyContextDir(): string {
  const dir = path.join(os.homedir(), '.aidev', 'isolation', 'build-context');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function assertDockerReady(): void {
  if (process.platform === 'win32') {
    throw new Error('AIDEV_ISOLATION is not supported on native Windows — run aidev inside WSL.');
  }
  if (!commandExists('docker')) throw new Error('AIDEV_ISOLATION is enabled but docker was not found on PATH.');
  const res = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 30_000 });
  if (res.status !== 0) {
    throw new Error(`AIDEV_ISOLATION is enabled but the Docker daemon is not reachable: ${(res.stderr || '').trim()}`);
  }
}

function hasImage(image: string): boolean {
  return spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0;
}

function pullImage(image: string): boolean {
  logger.info(`Pulling isolation image ${image}...`);
  return spawnSync('docker', ['pull', image], { stdio: ['inherit', 2, 'inherit'] }).status === 0;
}

function buildImage(config: Config, fresh: boolean): string {
  const plan = planBuild(config);
  if (!fresh && hasImage(plan.image)) return plan.image;

  logger.info(`Building isolation image ${plan.image} (this takes a few minutes)...`);
  const args = fresh ? ['build', '--no-cache', '--pull', ...plan.args.slice(1)] : plan.args;
  const res = spawnSync('docker', args, { stdio: ['inherit', 2, 'inherit'] });
  if (res.status !== 0) throw new Error(`Failed to build the isolation image (docker build exited ${res.status}).`);
  return plan.image;
}

/** `<version>[-slim][-<agent>]`; without an agent it is the image holding all of them. */
export function publishedImage(config: Config, agent?: AgentName): string {
  const slim = config.isolationBrowser === false ? '-slim' : '';
  return `${PUBLISHED_IMAGE}:${aidevVersion()}${slim}${agent ? `-${agent}` : ''}`;
}

/**
 * The images for the agents in `AGENTS`: one published image per agent, so only
 * those listed are downloaded. A custom image or Dockerfile holds them all, and so
 * does the local build used when a published one cannot be pulled.
 */
export function ensureImages(
  config: Config,
  refresh = false,
): { image: string; agentImages: Partial<Record<AgentName, string>> } {
  // In priority order: the first one is also the default image.
  const agents = [...new Set(config.agents)].filter((a) => ISOLATED_AGENTS[a]);
  if (config.isolationImage || config.isolationDockerfile || agents.length === 0) {
    return { image: ensureImage(config, refresh), agentImages: {} };
  }

  assertDockerReady();
  const agentImages: Partial<Record<AgentName, string>> = {};
  for (const agent of agents) {
    const ref = publishedImage(config, agent);
    if ((!refresh && hasImage(ref)) || pullImage(ref)) {
      agentImages[agent] = ref;
      continue;
    }
    logger.warn(`Could not pull ${ref} — building one image with your agents locally instead.`);
    return { image: buildImage(config, refresh), agentImages: {} };
  }
  return { image: agentImages[agents[0]]!, agentImages };
}

/**
 * Returns the image to run agents in: the configured one, a build of the
 * configured Dockerfile, or else the published image for this aidev version
 * (built locally when that cannot be pulled). `refresh` fetches newer agent CLIs.
 */
export function ensureImage(config: Config, refresh = false): string {
  assertDockerReady();

  if (config.isolationImage) {
    if ((refresh || !hasImage(config.isolationImage)) && !pullImage(config.isolationImage)) {
      throw new Error(`Could not pull the isolation image ${config.isolationImage}`);
    }
    return config.isolationImage;
  }
  if (config.isolationDockerfile) return buildImage(config, refresh);

  const published = publishedImage(config);
  if (!refresh && hasImage(published)) return published;
  if (pullImage(published)) return published;
  logger.warn(`Could not pull ${published} — building the image locally instead.`);
  return buildImage(config, refresh);
}

/**
 * The container runs with the host user's uid. Some CLIs call os.userInfo(),
 * which throws for a uid with no passwd entry, so add one when it is missing.
 */
function preparePasswd(iso: IsolationState): string | undefined {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) return undefined;

  const res = spawnSync('docker', ['run', '--rm', iso.image, 'cat', '/etc/passwd'], {
    encoding: 'utf8',
    timeout: 10 * 60 * 1000,
  });
  if (res.status !== 0) {
    throw new Error(`Could not start the isolation image ${iso.image}: ${(res.stderr || '').trim()}`);
  }
  const passwd = res.stdout || '';
  if (passwd.split('\n').some((line) => line.split(':')[2] === String(uid))) return undefined;

  const file = path.join(path.dirname(iso.homeDir), 'passwd');
  const separator = passwd === '' || passwd.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(file, `${passwd}${separator}aidev:x:${uid}:${gid}::${CONTAINER_HOME}:/bin/bash\n`, 'utf8');
  return file;
}

/** Image plus everything needed to start containers from it. */
export function prepareIsolation(config: Config, cwd = process.cwd()): IsolationState {
  const { image, agentImages } = ensureImages(config);
  const iso = createIsolationState(config, image, cwd);
  iso.agentImages = agentImages;
  iso.passwdFile = preparePasswd(iso);
  return iso;
}

function findBins(image: string, bins: string[]): Set<string> {
  if (bins.length === 0) return new Set();
  const script = 'for b in "$@"; do command -v "$b" >/dev/null 2>&1 && echo "$b"; done; true';
  const res = spawnSync('docker', ['run', '--rm', image, 'sh', '-c', script, 'sh', ...bins], {
    encoding: 'utf8',
    timeout: 10 * 60 * 1000,
  });
  if (res.status !== 0) {
    throw new Error(`Could not start the isolation image ${image}: ${(res.stderr || '').trim()}`);
  }
  return new Set((res.stdout || '').split(/\s+/).filter(Boolean));
}

/** Files the host executes or trusts, which a contained agent must not be able to rewrite. */
function protectedPaths(config: Config, projectDir: string, gitDir: string): string[] {
  const candidates = [config._envPath, path.join(projectDir, '.env.aidev')];
  if (config.hooksPath) candidates.push(resolveEnvPath(config.hooksPath, projectDir));
  if (gitDir) {
    const hooksDir = path.join(gitDir, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    candidates.push(hooksDir, path.join(gitDir, 'config'));
  }
  // Only files the agent can already see: mounting an outside one would expose it.
  const visible = (p: string) => isInside(p, projectDir) || (!!gitDir && isInside(p, gitDir));
  return [...new Set(candidates.filter((p): p is string => !!p && fs.existsSync(p) && visible(p)))];
}

/** Where this project's container HOME (agent logins and sessions) lives. */
export function isolationHomeDir(cwd = process.cwd()): string {
  const projectDir = git(['rev-parse', '--show-toplevel'], cwd) || cwd;
  const id = crypto.createHash('sha256').update(projectDir).digest('hex').slice(0, 12);
  return path.join(os.homedir(), '.aidev', 'isolation', `${path.basename(projectDir)}-${id}`, 'home');
}

export function createIsolationState(config: Config, image: string, cwd = process.cwd()): IsolationState {
  const projectDir = git(['rev-parse', '--show-toplevel'], cwd) || cwd;
  const commonRaw = git(['rev-parse', '--git-common-dir'], cwd);
  const gitDir = commonRaw ? path.resolve(cwd, commonRaw) : '';
  // A linked worktree keeps its git data outside the project directory.
  const roots = gitDir && !isInside(gitDir, projectDir) ? [projectDir, gitDir] : [projectDir];

  const homeDir = isolationHomeDir(cwd);
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });

  const gitIdentity: Record<string, string> = {};
  const userName = git(['config', 'user.name'], cwd);
  const userEmail = git(['config', 'user.email'], cwd);
  if (userName) gitIdentity.GIT_AUTHOR_NAME = gitIdentity.GIT_COMMITTER_NAME = userName;
  if (userEmail) gitIdentity.GIT_AUTHOR_EMAIL = gitIdentity.GIT_COMMITTER_EMAIL = userEmail;

  return {
    image,
    roots,
    protectedPaths: protectedPaths(config, projectDir, gitDir),
    homeDir,
    extraEnv: config.isolationEnv ?? [],
    aidevEnv: aidevContainerEnv(config),
    extraDockerArgs: config.isolationDockerArgs ?? [],
    bins: new Set(),
    gitIdentity,
  };
}

/** Antigravity only reads GEMINI_API_KEY when its settings select the gemini provider. */
function seedAntigravitySettings(homeDir: string): void {
  const file = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ modelProvider: 'gemini' }, null, 2) + '\n', 'utf8');
}

/** How `rtk init` is told about each agent it can hook. Devin and Aider are not supported by rtk. */
const RTK_AGENTS: Partial<Record<AgentName, string[]>> = {
  antigravity: ['--agent', 'antigravity'],
  claude: [],
  codex: ['--codex'],
  cursor: ['--agent', 'cursor'],
  opencode: ['--opencode'],
};

/** `rtk init` invocations that add (or remove) its hooks for the configured agents. */
export function planRtk(agents: AgentName[], enabled: boolean): string[][] {
  return agents
    .filter((agent) => RTK_AGENTS[agent])
    .map((agent) => {
      const flags = ['init', '-g', ...RTK_AGENTS[agent]!];
      if (!enabled) return [...flags, '--uninstall'];
      // Codex writes its own files and has no settings file to patch.
      return agent === 'codex' ? flags : [...flags, '--auto-patch'];
    });
}

/**
 * Hooks rtk into the agents so command output is shortened before they read it.
 * It only writes to the container HOME. A failure costs tokens, not the run.
 */
function setupRtk(iso: IsolationState, agents: AgentName[], enabled: boolean): void {
  for (const args of planRtk(agents, enabled)) {
    const run = buildDockerRun(iso, { command: 'rtk', commandArgs: args, cwd: process.cwd() });
    const res = spawnSync('docker', run.args, { encoding: 'utf8', env: run.env, input: '', timeout: 120_000 });
    if (res.status !== 0) {
      logger.warn(`Isolation: \`rtk ${args.join(' ')}\` failed: ${(res.stderr || res.error?.message || '').trim()}`);
    }
  }
}

/**
 * Activates (or clears) isolation for this process. Throws when isolation is
 * enabled but cannot be provided.
 */
export function setupIsolation(config: Config): IsolationState | null {
  if (!config.isolation) return (state = null);

  const next = prepareIsolation(config);
  const { image } = next;
  const agents = configuredAgents(config);
  const wanted = new Map<string, string[]>([[image, ['rtk']]]);
  for (const agent of agents) {
    const ref = next.agentImages?.[agent] ?? image;
    wanted.set(ref, [...(wanted.get(ref) ?? []), ...ISOLATED_AGENTS[agent]!.bins]);
  }
  next.bins = new Set([...wanted].flatMap(([ref, bins]) => [...findBins(ref, bins)]));
  if (next.bins.has('rtk')) setupRtk(next, agents, config.isolationRtk !== false);

  const agentEnv = getUserShellEnv();
  for (const agent of agents) {
    if (!ISOLATED_AGENTS[agent]!.auth.some((key) => agentEnv[key])) {
      logger.warn(
        `Isolation: none of ${ISOLATED_AGENTS[agent]!.auth.join(', ')} is set for ${agent}. ` +
          'It will only work if you logged in once via `aidev isolation shell`.',
      );
    }
  }
  if (agents.includes('claude') && !ISOLATED_AGENTS.claude!.auth.some((key) => agentEnv[key])) {
    logger.warn(
      'Isolation: a Claude subscription login on this computer is not shared with the container. ' +
        'Set ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) to use a subscription.',
    );
  }
  if (agents.includes('antigravity') && agentEnv.GEMINI_API_KEY) seedAntigravitySettings(next.homeDir);
  if (config.agents.includes('anthropic-sdk')) {
    logger.warn('Isolation: anthropic-sdk runs inside the aidev process and cannot be isolated — it is disabled.');
  }

  state = next;
  logger.info(`Isolation mode: agents run in Docker image ${[...wanted.keys()].join(', ')}`);
  return state;
}
