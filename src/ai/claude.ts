import { AGENT_RUN_TIMEOUT_MS, AIRunner, AIRunOptions, AIRunResult, isStrictModel } from './base';
import { logger } from '../logger';
import { getUserShellEnv } from '../platform';
import { runSpawnAttempts } from './spawnAttempts';
import { agentCommandExists, spawnAgentSync } from '../isolation';
import { getMcpState } from '../mcp';
import { buildSkillsHint, getAssetDirs, getExtraContextDirs } from './skillsContext';

const DEFAULT_MODEL = 'opusplan';

// Windows caps a whole command line at ~32K characters (ENAMETOOLONG / E2BIG elsewhere), and
// agent-review prompts embed the full PR diff. Longer prompts are piped through stdin instead
// (`claude -p` reads the prompt from stdin when no prompt argument is given).
export const MAX_PROMPT_ARG_LENGTH = 20_000;

// Claude prints most user-facing errors (auth, rate limits, model errors) to
// stdout rather than stderr. These patterns identify failures that may be
// credential/auth related so we can run `claude auth status` for diagnostics.
const AUTH_ERROR_PATTERNS = [
  /oauth access token has expired/i,
  /failed to authenticate/i,
  /re-authenticate to continue/i,
  /\b401\b.*unauthorized/i,
  /unauthorized.*\b401\b/i,
  /api key.*(invalid|missing|expired)/i,
  /authentication.*failed/i,
  /not authenticated/i,
];

function looksLikeAuthError(...texts: string[]): boolean {
  return AUTH_ERROR_PATTERNS.some((re) => texts.some((t) => re.test(t)));
}

/**
 * Runs `claude auth status` and logs the result. Helps distinguish a real auth
 * failure (expired token, revoked credentials) from an API/transport error that
 * merely mentions authentication. Best-effort: never throws.
 */
function logClaudeAuthStatus(cwd: string = process.cwd()): void {
  logger.warn('Running `claude auth status` for diagnostics...');
  try {
    const result = spawnAgentSync('claude', ['auth', 'status'], {
      encoding: 'utf8',
      timeout: 15000,
      cwd,
      env: getUserShellEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = (result.stdout || '').trim();
    const err = (result.stderr || '').trim();
    if (out) logger.warn(`claude auth status stdout: ${out.slice(0, 500)}`);
    if (err) logger.warn(`claude auth status stderr: ${err.slice(0, 500)}`);
    if (result.status !== 0) {
      logger.warn(`claude auth status exited with status ${result.status}`);
    }
    if (result.error) {
      logger.warn(`claude auth status spawn error: ${result.error.message}`);
    }
  } catch (e) {
    logger.warn(`claude auth status failed to run: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export class ClaudeRunner implements AIRunner {
  readonly name = 'claude';
  readonly supportsSessions = true;
  readonly supportsExternalContext = true;

  isAvailable(): boolean {
    return agentCommandExists('claude');
  }

  async run(prompt: string, notes?: string, options?: AIRunOptions): Promise<AIRunResult> {
    const fullPrompt = notes ? `${prompt}\n\nAdditional context:\n${notes}` : prompt;

    logger.info('Running Claude CLI...');
    logger.debug(`Prompt: ${fullPrompt.slice(0, 200)}...`);

    const model = (process.env.CLAUDE_MODEL || '').trim() || DEFAULT_MODEL;

    // --dangerously-skip-permissions already bypasses the permission system
    // entirely, so no --allowedTools is needed (and passing one could narrow
    // the effective tool set on some CLI versions instead of just widening it).
    const mcp = getMcpState();
    const mcpArgs = mcp ? ['--mcp-config', mcp.claudeConfigPath, '--strict-mcp-config'] : [];

    const session = options?.session;
    const sessionArgs = session
      ? [session.resume ? '--resume' : '--session-id', session.id]
      : [];

    // --add-dir is variadic, so each dir gets its own flag and the prompt
    // stays ahead of it.
    const contextArgs: string[] = [];
    const addDirs = new Set<string>([
      ...getExtraContextDirs(options?.extraContext),
      ...getAssetDirs(options?.assetDirs),
    ]);
    for (const dir of addDirs) contextArgs.push('--add-dir', dir);
    const hint = buildSkillsHint(options?.extraContext);
    if (hint) contextArgs.push('--append-system-prompt', hint);

    const promptViaStdin = fullPrompt.length > MAX_PROMPT_ARG_LENGTH;
    const baseArgs = [...(promptViaStdin ? ['-p'] : ['-p', fullPrompt]), '--dangerously-skip-permissions', ...mcpArgs, ...sessionArgs, ...contextArgs];
    const chosen = [...baseArgs, '--model', model];
    const attempts: string[][] = isStrictModel()
      ? [chosen]
      : [chosen, baseArgs, [...baseArgs, '--reasoning', 'auto'], [...baseArgs, '--model', 'auto']];

    const result = await runSpawnAttempts('claude', attempts, {
      encoding: 'utf8',
      timeout: AGENT_RUN_TIMEOUT_MS,
      cwd: options?.cwd ?? process.cwd(),
      env: getUserShellEnv(),
      signal: options?.signal,
      mounts: [...getExtraContextDirs(options?.extraContext), ...getAssetDirs(options?.assetDirs)],
      ...(promptViaStdin ? { input: fullPrompt } : {}),
    });

    if (result.aborted) {
      return { success: false, output: result.stdout, error: result.stderr || 'aborted', aborted: true };
    }

    const success = result.status === 0;
    const output = result.stdout || '';
    const error = result.stderr || '';

    if (!success) {
      logger.warn(`Claude exited with status ${result.status}`);
      // Claude prints most failure reasons (auth, model errors, rate limits) to
      // stdout, not stderr. Log both so the aidev.log actually captures why the
      // run failed instead of just the exit status.
      if (output) logger.warn(`claude stdout: ${output.slice(0, 1000)}`);
      if (error) logger.warn(`claude stderr: ${error.slice(0, 500)}`);
      if (result.error) logger.warn(`claude spawn error: ${result.error.message}`);
      if (looksLikeAuthError(output, error)) {
        logClaudeAuthStatus(options?.cwd ?? process.cwd());
      }
    }

    return { success, output, error };
  }
}
