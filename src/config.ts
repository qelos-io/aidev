import * as dotenv from 'dotenv';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { Config, AgentName } from './types';
import { detectRemote } from './git';
import { logger } from './logger';
import { readLock, isProcessAlive } from './lockfile';
import { isAncestorPid } from './processTree';
import { requestConfig } from './ipc';
import { CREDENTIAL_GROUPS, ISOLATED_AGENTS, WITHHELD_ENV } from './isolationAgents';

export function mergeNullDelimited(stdout: string): void {
  for (const entry of stdout.split('\0')) {
    const eq = entry.indexOf('=');
    if (eq === -1) continue;
    const key = entry.slice(0, eq);
    const val = entry.slice(eq + 1);
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

/** What each set of profiles exports, so a long run starts that shell only once. */
const profileEnvCache = new Map<string, string>();

function defaultProfiles(platform: NodeJS.Platform): string[] {
  const home = os.homedir();
  // Full paths: these reach the shell as arguments, where `~` is not expanded.
  return platform === 'darwin'
    ? ['.zprofile', '.zshrc'].map((f) => path.join(process.env.ZDOTDIR || home, f))
    : ['.profile', '.bash_profile', '.bashrc'].map((f) => path.join(home, f));
}

function readProfileEnv(shell: string, paths: string[]): string {
  const key = [shell, ...paths].join('\0');
  const cached = profileEnvCache.get(key);
  if (cached !== undefined) return cached;

  // Paths are positional args, never interpolated. What a profile prints would
  // end up inside the environment listing, so it is discarded.
  const script = 'for f in "$@"; do [ -f "$f" ] && source "$f" >/dev/null 2>&1; done; env -0';
  // A stock Debian/Ubuntu .bashrc returns at once unless the shell is interactive,
  // so bash has to be; `+m` keeps it from taking over the terminal.
  const flags = path.basename(shell) === 'bash' ? ['--norc', '--noprofile', '+m', '-i'] : [];
  const result = spawnSync(shell, [...flags, '-c', script, '--', ...paths], {
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 10_000,
    killSignal: 'SIGKILL',
  });
  const output = result.status === 0 && result.stdout ? result.stdout : '';
  if (!output) logger.warn(`Could not read environment variables from your shell profile (${shell}).`);
  profileEnvCache.set(key, output);
  return output;
}

// profiles: list of rc file paths to source (injectable for tests; defaults to platform standard files)
export function sourceShellProfile(profiles?: string[]): void {
  const platform = process.platform;

  if (platform === 'darwin' || platform === 'linux') {
    const userShell = process.env.SHELL || 'bash';
    // These files are written for bash or zsh, whatever the login shell is.
    const shell = platform === 'darwin' ? 'zsh' : /(^|\/)(ba|z)sh$/.test(userShell) ? userShell : 'bash';
    const paths = (profiles ?? defaultProfiles(platform)).filter((f) => fs.existsSync(f));
    if (paths.length > 0) mergeNullDelimited(readProfileEnv(shell, paths));
    return;
  }

  if (platform === 'win32') {
    // Read user-level env vars from the registry via PowerShell
    const ps =
      '[System.Environment]::GetEnvironmentVariables("User").GetEnumerator() | ' +
      'ForEach-Object { [System.Text.Encoding]::UTF8.GetBytes($_.Key + "=" + $_.Value + [char]0) | ' +
      '[System.Console]::OpenStandardOutput().Write($_, 0, $_.Length) }';
    const result = spawnSync('powershell', ['-NoProfile', '-Command', ps], {
      encoding: 'buffer',
      env: process.env,
    });
    if (result.status === 0 && result.stdout) mergeNullDelimited(result.stdout.toString('utf8'));
  }
}

/**
 * Merges env vars from a global extend file and a local project file into
 * process.env.  Priority order (highest → lowest):
 *   1. process.env (already-set shell variables — never overwritten)
 *   2. local .env.aidev values
 *   3. AIDEV_ENV_EXTEND file values (global base)
 *
 * `envExtend` can be supplied explicitly (e.g. from process.env.AIDEV_ENV_EXTEND
 * set by sourceShellProfile) OR discovered inside the local file itself.
 */
/**
 * Resolves a path that may be absolute, `~/…`, or relative.
 * Relative paths are resolved against `relativeBase` (the directory of the
 * local env file, or CWD when the path comes from the shell environment).
 */
export function resolveEnvPath(rawPath: string, relativeBase: string): string {
  if (rawPath.startsWith('~/') || rawPath === '~') {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  if (path.isAbsolute(rawPath)) return rawPath;
  return path.resolve(relativeBase, rawPath);
}

export function applyEnvFiles(localPath: string | undefined, envExtend?: string): void {
  const localVars: Record<string, string> =
    localPath && fs.existsSync(localPath)
      ? dotenv.parse(fs.readFileSync(localPath, 'utf8'))
      : {};

  // Extend path: caller-supplied wins, then local file's own AIDEV_ENV_EXTEND entry
  const rawExtend = envExtend || localVars['AIDEV_ENV_EXTEND'] || '';
  // Relative paths in local file resolve against the local file's directory;
  // paths from shell env resolve against CWD.
  const extendBase = localPath ? path.dirname(localPath) : process.cwd();
  const extendPath = rawExtend ? resolveEnvPath(rawExtend, extendBase) : '';

  const extendVars: Record<string, string> =
    extendPath && fs.existsSync(extendPath)
      ? dotenv.parse(fs.readFileSync(extendPath, 'utf8'))
      : {};

  // local overrides extend; neither overrides already-set process.env values
  const merged = { ...extendVars, ...localVars };
  for (const [key, val] of Object.entries(merged)) {
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

function parseEnvFile(file: string): Record<string, string> {
  return file && fs.existsSync(file) ? dotenv.parse(fs.readFileSync(file, 'utf8')) : {};
}

const isOn = (value: string | undefined) => ['true', '1', 'yes', 'docker'].includes((value || '').trim().toLowerCase());

/** What the env files say, and whether this is an isolation project at all. */
function readIsolationFiles(localPath: string | undefined, shellExtend: string | undefined) {
  const local = parseEnvFile(localPath || '');
  const base = localPath ? path.dirname(localPath) : process.cwd();
  const read = (raw: string) => parseEnvFile(raw ? resolveEnvPath(raw, base) : '');
  // A blank AIDEV_ENV_EXTEND in the project file means "extend nothing".
  const declaresExtend = 'AIDEV_ENV_EXTEND' in local;
  const extend = declaresExtend ? local.AIDEV_ENV_EXTEND : shellExtend || '';
  const extended = read(extend);
  // The shell's extend file counts too: replacing it must never turn isolation off unasked.
  const isolated = [process.env, local, extended, read(shellExtend || '')].some((vars) => isOn(vars.AIDEV_ISOLATION));
  return { isolated, declaresExtend, extend, files: { ...extended, ...local } as Record<string, string> };
}

/** The AIDEV_ENV_EXTEND to load: in isolation mode the project file's choice beats the shell's. */
export function extendPathFor(localPath: string | undefined, shellExtend: string | undefined): string | undefined {
  const { isolated, declaresExtend, extend } = readIsolationFiles(localPath, shellExtend);
  return isolated && declaresExtend ? extend : shellExtend;
}

/**
 * In isolation mode the env files decide which agent credentials, models and
 * isolation settings are used, over anything the shell exports: a key added to a
 * shell profile later must not end up paying for this project's runs. A variable
 * written blank is not passed at all.
 */
export function applyIsolationPrecedence(localPath: string | undefined, shellExtend?: string): void {
  // Inside the container the host already applied this.
  if (process.env.AIDEV_IN_CONTAINER) return;
  delete process.env[WITHHELD_ENV];

  const { isolated, files } = readIsolationFiles(localPath, shellExtend);
  if (!isolated) return;
  if (!('AIDEV_ISOLATION' in files)) process.env.AIDEV_ISOLATION ??= 'true';

  const agentKeys = new Set(Object.values(ISOLATED_AGENTS).flatMap((spec) => [...spec!.env, ...spec!.auth]));
  const passThrough = files.AIDEV_ISOLATION_ENV ?? process.env.AIDEV_ISOLATION_ENV ?? '';
  for (const name of passThrough.split(',')) agentKeys.add(name.trim());
  const decides = (key: string) =>
    agentKeys.has(key) ||
    key.endsWith('_MODEL') ||
    key.startsWith('AIDEV_ISOLATION') ||
    key === 'AIDEV_STRICT_MODEL' ||
    key === 'AIDEV_ENV_EXTEND';

  const withheld = new Set<string>();
  const withhold = (key: string) => {
    delete process.env[key];
    withheld.add(key);
  };
  for (const [key, value] of Object.entries(files)) {
    if (!decides(key)) continue;
    if (value.trim() === '') withhold(key);
    else process.env[key] = value;
  }
  for (const group of CREDENTIAL_GROUPS) {
    const chosen = group.filter((key) => files[key]?.trim());
    if (chosen.length === 0) continue;
    for (const key of group) if (!chosen.includes(key)) withhold(key);
  }
  if (withheld.size > 0) process.env[WITHHELD_ENV] = [...withheld].join(',');
}

/** All keys declared in the local env file and its AIDEV_ENV_EXTEND target. */
export function envFileKeys(localPath: string): string[] {
  if (!localPath || !fs.existsSync(localPath)) return [];

  const localVars = dotenv.parse(fs.readFileSync(localPath, 'utf8'));
  const rawExtend = localVars['AIDEV_ENV_EXTEND'] || '';
  const extendBase = path.dirname(localPath);
  const extendPath = rawExtend ? resolveEnvPath(rawExtend, extendBase) : '';
  const extendVars: Record<string, string> =
    extendPath && fs.existsSync(extendPath)
      ? dotenv.parse(fs.readFileSync(extendPath, 'utf8'))
      : {};

  return [...new Set([...Object.keys(localVars), ...Object.keys(extendVars)])];
}

/** Remove env keys managed by the local + extend files so loadConfig sees fresh values. */
export function clearEnvFiles(localPath: string): void {
  for (const key of envFileKeys(localPath)) {
    delete process.env[key];
  }
}

/**
 * Parse a comma-separated `ANTHROPIC_API_KEY` value into a list of tokens.
 * Trims whitespace and drops empty entries so trailing commas / blank slots
 * don't introduce phantom tokens.
 */
export function parseAnthropicTokens(raw: string): string[] {
  return (raw || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

/**
 * Round-robin token selector. Returns the token at `cursor` and the next
 * cursor position. When the list is empty, `token` is `undefined` and the
 * cursor stays at 0.
 */
export function pickNextToken(
  tokens: string[],
  cursor: number,
): { token: string | undefined; nextCursor: number } {
  if (tokens.length === 0) return { token: undefined, nextCursor: 0 };
  const idx = ((cursor % tokens.length) + tokens.length) % tokens.length;
  return { token: tokens[idx], nextCursor: (idx + 1) % tokens.length };
}

/** Expands $PROJECT_NAME and $FOLDER_NAME in env string templates. */
export function expandEnvTemplate(template: string, projectName: string): string {
  return template.replace(/\$PROJECT_NAME/g, projectName).replace(/\$FOLDER_NAME/g, projectName);
}

export function loadConfig(customEnvPath?: string): Config {
  sourceShellProfile();

  const envPath = customEnvPath
    ? path.resolve(customEnvPath)
    : path.join(process.cwd(), '.env.aidev');

  if (customEnvPath && !fs.existsSync(envPath)) {
    throw new Error(`Env file not found: ${envPath}`);
  }

  const envFile = fs.existsSync(envPath) ? envPath : undefined;
  const shellExtend = process.env.AIDEV_ENV_EXTEND;
  applyEnvFiles(envFile, extendPathFor(envFile, shellExtend));
  applyIsolationPrecedence(envFile, shellExtend);

  const provider = (process.env.PROVIDER || 'clickup').toLowerCase();

  const folderName = customEnvPath
    ? path.basename(path.dirname(path.resolve(customEnvPath)))
    : path.basename(process.cwd());

  const required =
    provider === 'local'
      ? []
      : provider === 'jira'
        ? ['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN', 'JIRA_PROJECT']
        : provider === 'linear'
          ? ['LINEAR_API_KEY', 'LINEAR_TEAM_ID']
          : provider === 'monday'
            ? ['MONDAY_API_TOKEN', 'MONDAY_BOARD_ID', 'MONDAY_STATUS_COLUMN_ID']
            : provider === 'notion'
              ? ['NOTION_API_KEY', 'NOTION_DATABASE_ID']
              : provider === 'trello'
                ? ['TRELLO_TOKEN', 'TRELLO_BOARD_ID']
                : ['CLICKUP_API_KEY', 'CLICKUP_TEAM_ID'];
  for (const key of required) {
    if (!process.env[key]) {
      throw new Error(`Missing required config: ${key}. Run 'aidev init' to create .env.aidev`);
    }
  }

  const validAgents: AgentName[] = ['aider', 'antigravity', 'anthropic-sdk', 'claude', 'codex', 'cursor', 'devin', 'opencode'];
  const agentsRaw = process.env.AGENTS || 'claude,cursor';
  let agents = agentsRaw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean) as AgentName[];
  const invalid = agents.filter((a) => !validAgents.includes(a));
  if (invalid.length) {
    logger.warn(
      `Ignoring unknown agent(s): ${invalid.join(', ')}. Valid: ${validAgents.join(', ')}`,
    );
    agents = agents.filter((a) => validAgents.includes(a));
  }
  if (agents.length === 0) {
    throw new Error(`AGENTS must contain at least one agent. Valid: ${validAgents.join(', ')}`);
  }

  const devNotesMode = (process.env.DEV_NOTES_MODE || 'smart') as Config['devNotesMode'];
  if (!['smart', 'always'].includes(devNotesMode)) {
    throw new Error(`Invalid DEV_NOTES_MODE: ${devNotesMode}. Must be smart or always`);
  }

  const triggerWord = process.env.AIDEV_TRIGGER_WORD || 'aidev-continue';
  const thinkingTag = process.env.THINKING_TAG || 'thinking';
  const planningTag = process.env.PLANNING_TAG || 'planning';
  const commentPrefixRaw = process.env.AIDEV_COMMENT_PREFIX || '[aidev-$PROJECT_NAME]';
  const commentPrefix = expandEnvTemplate(commentPrefixRaw, folderName);
  const nonCodeTag = process.env.NON_CODE_TAG || `${folderName}-other`;
  const consultTag = process.env.CONSULT_TAG || `${folderName}-consult`;
  const consultedTag = process.env.CONSULTED_TAG || `${folderName}-consulted`;
  const hooksPath = process.env.AIDEV_HOOKS_PATH || '';
  const acceptedTag = process.env.ACCEPTED_TAG || 'accepted';
  const autoApproveRaw = (process.env.AUTO_APPROVE || '').trim().toLowerCase();
  const autoApprove = ['true', '1', 'yes'].includes(autoApproveRaw);
  const agentReviewTag = process.env.AGENT_REVIEW_TAG || 'agent-review';
  const autoReviewRaw = (process.env.AUTO_REVIEW || '').trim().toLowerCase();
  const autoReview = ['true', '1', 'yes'].includes(autoReviewRaw);
  const doneStatus = process.env.DONE_STATUS || '';
  const nonBlockingStatuses = (process.env.NON_BLOCKING_STATUSES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const autoCompressRaw = (process.env.AIDEV_AUTO_COMPRESS || '').trim().toLowerCase();
  const autoCompress = !['false', '0', 'no'].includes(autoCompressRaw);
  const safeModeRaw = (process.env.AIDEV_SAFE_MODE || '').trim().toLowerCase();
  const safeMode = !['false', '0', 'no'].includes(safeModeRaw);
  const continueAfterRunRaw = (process.env.AIDEV_CONTINUE_AFTER_RUN || '').trim().toLowerCase();
  const continueAfterRun = !['false', '0', 'no'].includes(continueAfterRunRaw);
  const autoShutdownRaw = (process.env.AIDEV_AUTO_SHUTDOWN || '').trim().toLowerCase();
  const autoShutdown = !['false', '0', 'no'].includes(autoShutdownRaw);
  const thresholdParsed = parseInt(process.env.AIDEV_COMPRESS_THRESHOLD || '', 10);
  const compressThreshold = Number.isFinite(thresholdParsed) ? thresholdParsed : 12000;
  const ttlRaw = (process.env.AIDEV_LOG_TTL_DAYS || '').trim();
  const ttlParsed = ttlRaw === '' ? 14 : parseInt(ttlRaw, 10);
  const logTtlDays = Number.isFinite(ttlParsed) ? ttlParsed : 14;

  const useWorktree = ['true', '1', 'yes'].includes((process.env.AIDEV_WORKTREE || '').trim().toLowerCase());
  const worktreeTag = (process.env.WORKTREE_TAG || '').trim() || 'worktree';

  const mcpJsonPath = process.env.MCP_JSON_PATH || '';
  const betterMcpRaw = (process.env.BETTER_MCP || '').trim().toLowerCase();
  const betterMcp = ['true', '1', 'yes'].includes(betterMcpRaw);
  const betterMcpConfigPath = process.env.BETTER_MCP_CONFIG_PATH || '';

  const skillsSource = (process.env.AIDEV_SKILLS_SOURCE || '').trim();
  const skillsBranch = (process.env.AIDEV_SKILLS_BRANCH || '').trim() || 'main';
  const skillsSubdir = (process.env.AIDEV_SKILLS_SUBDIR || '').trim();

  const isolation = ['true', '1', 'yes', 'docker'].includes((process.env.AIDEV_ISOLATION || '').trim().toLowerCase());
  const isolationProviderAccess = !['false', '0', 'no'].includes(
    (process.env.AIDEV_ISOLATION_PROVIDER_ACCESS || '').trim().toLowerCase(),
  );
  const isolationBrowser = !['false', '0', 'no'].includes((process.env.AIDEV_ISOLATION_BROWSER || '').trim().toLowerCase());
  const isolationRtk = !['false', '0', 'no'].includes((process.env.AIDEV_ISOLATION_RTK || '').trim().toLowerCase());
  const isolationImage = (process.env.AIDEV_ISOLATION_IMAGE || '').trim();
  const isolationDockerfile = (process.env.AIDEV_ISOLATION_DOCKERFILE || '').trim();
  const isolationEnv = (process.env.AIDEV_ISOLATION_ENV || '').split(',').map((s) => s.trim()).filter(Boolean);
  const isolationDockerArgs = (process.env.AIDEV_ISOLATION_DOCKER_ARGS || '').split(/\s+/).filter(Boolean);

  return {
    provider,
    clickupApiKey: process.env.CLICKUP_API_KEY || '',
    clickupTeamId: process.env.CLICKUP_TEAM_ID || '',
    clickupTag: process.env.CLICKUP_TAG || folderName,
    clickupPendingStatus: process.env.CLICKUP_PENDING_STATUS || 'pending',
    clickupOpenStatus: process.env.CLICKUP_OPEN_STATUS || 'open',
    clickupInReviewStatus: process.env.CLICKUP_IN_REVIEW_STATUS || 'review',
    nonCodeTag,
    nonCodeClickupTeamId: process.env.NON_CODE_CLICKUP_TEAM_ID || '',
    nonCodeJiraProject: process.env.NON_CODE_JIRA_PROJECT || '',
    nonCodeLinearTeamId: process.env.NON_CODE_LINEAR_TEAM_ID || '',
    consultTag,
    consultedTag,
    projectName: folderName,
    jiraBaseUrl: process.env.JIRA_BASE_URL || '',
    jiraEmail: process.env.JIRA_EMAIL || '',
    jiraApiToken: process.env.JIRA_API_TOKEN || '',
    jiraProject: process.env.JIRA_PROJECT || '',
    jiraLabel: process.env.JIRA_LABEL || folderName,
    jiraPendingStatus: process.env.JIRA_PENDING_STATUS || 'To Do',
    jiraInReviewStatus: process.env.JIRA_IN_REVIEW_STATUS || 'In Review',
    linearApiKey: process.env.LINEAR_API_KEY || '',
    linearTeamId: process.env.LINEAR_TEAM_ID || '',
    linearLabel: process.env.LINEAR_LABEL || folderName,
    linearPendingStatus: process.env.LINEAR_PENDING_STATUS || 'Pending',
    linearInReviewStatus: process.env.LINEAR_IN_REVIEW_STATUS || 'In Review',
    mondayApiToken: process.env.MONDAY_API_TOKEN || '',
    mondayBoardId: process.env.MONDAY_BOARD_ID || '',
    mondayStatusColumnId: process.env.MONDAY_STATUS_COLUMN_ID || 'status',
    mondayGroupId: process.env.MONDAY_GROUP_ID || '',
    mondayTagColumnId: process.env.MONDAY_TAG_COLUMN_ID || '',
    notionApiKey: process.env.NOTION_API_KEY || '',
    notionDatabaseId: process.env.NOTION_DATABASE_ID || '',
    notionStatusProperty: process.env.NOTION_STATUS_PROPERTY || 'Status',
    notionPendingStatus: process.env.NOTION_PENDING_STATUS || 'pending',
    notionInReviewStatus: process.env.NOTION_IN_REVIEW_STATUS || 'review',
    trelloApiKey: process.env.TRELLO_API_KEY || '',
    trelloToken: process.env.TRELLO_TOKEN || '',
    trelloBoardId: process.env.TRELLO_BOARD_ID || '',
    trelloLabel: process.env.TRELLO_LABEL || folderName,
    trelloOpenList: process.env.TRELLO_OPEN_LIST || 'To Do',
    trelloPendingList: process.env.TRELLO_PENDING_LIST || 'Blocked',
    trelloInProgressList: process.env.TRELLO_IN_PROGRESS_LIST || 'Doing',
    trelloInReviewList: process.env.TRELLO_IN_REVIEW_LIST || 'In Review',
    trelloOpenStatus: process.env.TRELLO_OPEN_STATUS || 'open',
    trelloPendingStatus: process.env.TRELLO_PENDING_STATUS || 'pending',
    trelloInReviewStatus: process.env.TRELLO_IN_REVIEW_STATUS || 'review',
    clickupListId: process.env.CLICKUP_LIST_ID || '',
    assigneeTag: process.env.ASSIGNEE_TAG || '',
    gitRemote: process.env.GIT_REMOTE || detectRemote() || 'origin',
    githubBaseBranch: process.env.GITHUB_BASE_BRANCH || 'main',
    githubRepo: process.env.GITHUB_REPO || '',
    agents,
    devNotesMode,
    triggerWord,
    thinkingTag,
    planningTag,
    commentPrefix,
    hooksPath,
    acceptedTag,
    autoApprove,
    agentReviewTag,
    autoReview,
    doneStatus,
    nonBlockingStatuses: nonBlockingStatuses.length > 0 ? nonBlockingStatuses : undefined,
    autoCompress,
    compressThreshold,
    logTtlDays,
    safeMode,
    continueAfterRun,
    autoShutdown,
    useWorktree,
    worktreeTag,
    mcpJsonPath,
    betterMcp,
    betterMcpConfigPath,
    skillsSource,
    skillsBranch,
    skillsSubdir,
    isolation,
    isolationImage,
    isolationDockerfile,
    isolationEnv,
    isolationDockerArgs,
    isolationRtk,
    beforeAgentRun: process.env.AIDEV_BEFORE_AGENT_RUN || '',
    afterAgentRun: process.env.AIDEV_AFTER_AGENT_RUN || '',
    isolationBrowser,
    isolationProviderAccess,
    _envPath: envPath,
  };
}

/**
 * Async config loader that tries to inherit a parent aidev process's resolved
 * Config before falling back to disk-based loading.
 *
 * Approach note: We keep the synchronous `loadConfig` as the disk loader (many
 * tests and a few sync call sites use it directly) and expose this async
 * wrapper for command entry points. This is the smaller diff compared to
 * making `loadConfig` itself async, which would require updating ~40 sync
 * test call sites. All production command entry points use this async loader
 * so child aidev invocations inherit the parent's config.
 *
 * Inheritance is attempted only when a lock file in the current working
 * directory points to a live ancestor process. The lock being in CWD
 * guarantees the parent is running in the same directory; `isAncestorPid`
 * guarantees it is a true ancestor (parent, grandparent, …). When either
 * check fails — or there is simply no lock — we skip straight to disk loading
 * with no IPC attempt, keeping the common case cheap.
 */
export async function loadConfigWithInheritance(customEnvPath?: string): Promise<Config> {
  const cwd = process.cwd();
  const parentPid = readLock(cwd);
  if (
    parentPid !== null &&
    parentPid !== process.pid &&
    isProcessAlive(parentPid) &&
    isAncestorPid(parentPid)
  ) {
    const payload = await requestConfig(parentPid, 3000);
    if (payload && payload.config) {
      // Apply the parent's env vars, overwriting the child's (the parent is authoritative).
      for (const [k, v] of Object.entries(payload.env)) process.env[k] = v;
      return payload.config;
    }
  }
  // fall back to disk
  return loadConfig(customEnvPath);
}
