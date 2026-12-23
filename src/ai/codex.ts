import { AGENT_RUN_TIMEOUT_MS, AIRunner, AIRunOptions, AIRunResult } from './base';
import { logger } from '../logger';
import { getUserShellEnv } from '../platform';
import { runSpawnAttempts } from './spawnAttempts';
import { agentCommandExists, getIsolationState } from '../isolation';
import { getMcpState } from '../mcp';
import { withSkillsHint, getAssetDirs, getExtraContextDirs } from './skillsContext';

/**
 * OpenAI Codex CLI runner. Uses `codex exec` for non-interactive agent runs.
 * Install: npm install -g @openai/codex. Set OPENAI_API_KEY or use codex login.
 */
export class CodexRunner implements AIRunner {
  readonly name = 'codex';
  readonly supportsSessions = true;
  // No read-only external-dir flag (`--add-dir` would make it writable); the
  // workspace-write sandbox can already read outside cwd, so a prompt hint suffices.
  readonly supportsExternalContext = true;

  isAvailable(): boolean {
    return agentCommandExists('codex');
  }

  async run(prompt: string, notes?: string, options?: AIRunOptions): Promise<AIRunResult> {
    const fullPrompt = withSkillsHint(
      notes ? `${prompt}\n\nAdditional context:\n${notes}` : prompt,
      options?.extraContext,
    );

    logger.info('Running Codex CLI (exec)...');
    logger.debug(`Prompt: ${fullPrompt.slice(0, 200)}...`);

    const cwd = options?.cwd ?? process.cwd();
    // Codex's own sandbox cannot start inside Docker, where the container is the sandbox.
    const isolated = getIsolationState() !== null;
    const sandbox = isolated ? 'danger-full-access' : 'workspace-write';
    // Codex generates its own session ids; a follow-up resumes the most recent
    // session (`codex exec resume --last`).
    // `-c approval_policy` rather than `--ask-for-approval`, which newer `codex exec` rejects.
    const model = (process.env.CODEX_MODEL || '').trim();
    const modelArgs = model ? ['--model', model] : [];
    const args = options?.session?.resume
      // `resume` has no --sandbox flag, so the isolated case overrides the config instead.
      ? ['exec', 'resume', ...(isolated ? ['-c', 'sandbox_mode="danger-full-access"'] : []), ...modelArgs, '--last', fullPrompt]
      : [
          'exec',
          '-c', 'approval_policy="never"',
          '--sandbox', sandbox,
          '--cd', cwd,
          ...modelArgs,
          fullPrompt,
        ];

    // The container HOME has no trust record, and codex skips project MCP config without one.
    if (isolated && getMcpState()) {
      args.splice(1, 0, '-c', `projects.${JSON.stringify(cwd)}.trust_level="trusted"`);
    }

    const result = await runSpawnAttempts('codex', [args], {
      encoding: 'utf8',
      timeout: AGENT_RUN_TIMEOUT_MS,
      cwd,
      env: getUserShellEnv(),
      signal: options?.signal,
      mounts: [...getExtraContextDirs(options?.extraContext), ...getAssetDirs(options?.assetDirs)],
    }, () => false);

    if (result.aborted) {
      return { success: false, output: result.stdout, error: result.stderr || 'aborted', aborted: true };
    }

    const success = result.status === 0;
    const output = result.stdout || '';
    const error = result.stderr || '';

    if (!success) {
      logger.warn(`Codex exited with status ${result.status}`);
      if (error) logger.warn(`codex stderr: ${error.slice(0, 500)}`);
      if (result.error) logger.warn(`codex spawn error: ${result.error.message}`);
    }

    return { success, output, error };
  }
}
