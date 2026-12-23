import { AGENT_RUN_TIMEOUT_MS, AIRunner, AIRunOptions, AIRunResult } from './base';
import { logger } from '../logger';
import { getUserShellEnv } from '../platform';
import { runSpawnAttempts } from './spawnAttempts';
import { getAssetDirs, getExtraContextDirs } from './skillsContext';
import { agentCommandExists } from '../isolation';

/**
 * Google Antigravity agent runner. Uses the `agy` CLI (or `antigravity` on some
 * installs). Opens the workspace and runs the agent with the prompt on stdin.
 * See https://antigravity.codes and antigravity.google/download.
 */
export class AntigravityRunner implements AIRunner {
  readonly name = 'antigravity';

  isAvailable(): boolean {
    return agentCommandExists('agy') || agentCommandExists('antigravity');
  }

  async run(prompt: string, notes?: string, options?: AIRunOptions): Promise<AIRunResult> {
    const fullPrompt = notes ? `${prompt}\n\nAdditional context:\n${notes}` : prompt;

    logger.info('Running Antigravity agent...');
    logger.debug(`Prompt: ${fullPrompt.slice(0, 200)}...`);

    const cwd = options?.cwd ?? process.cwd();
    const bin = agentCommandExists('agy') ? 'agy' : 'antigravity';
    const baseArgs = ['.'];
    const attempts: string[][] = [
      ['--agent', '--print', ...baseArgs],
      ['--print', ...baseArgs],
      baseArgs,
    ];

    const result = await runSpawnAttempts(bin, attempts, {
      encoding: 'utf8',
      timeout: AGENT_RUN_TIMEOUT_MS,
      cwd,
      env: getUserShellEnv(),
      input: fullPrompt,
      signal: options?.signal,
      mounts: [...getExtraContextDirs(options?.extraContext), ...getAssetDirs(options?.assetDirs)],
    });

    if (result.aborted) {
      return { success: false, output: result.stdout, error: result.stderr || 'aborted', aborted: true };
    }

    const success = result.status === 0;
    const output = result.stdout || '';
    const error = result.stderr || '';

    if (!success) {
      logger.warn(`Antigravity exited with status ${result.status}`);
      if (error) logger.warn(`antigravity stderr: ${error.slice(0, 500)}`);
      if (result.error) logger.warn(`antigravity spawn error: ${result.error.message}`);
    }

    return { success, output, error };
  }
}
