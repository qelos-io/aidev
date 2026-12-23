import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AGENT_RUN_TIMEOUT_MS, AIRunner, AIRunOptions, AIRunResult } from './base';
import { logger } from '../logger';
import { getUserShellEnv } from '../platform';
import { runSpawnAttempts } from './spawnAttempts';
import { getAssetDirs, getExtraContextDirs } from './skillsContext';
import { agentCommandExists } from '../isolation';

export class DevinRunner implements AIRunner {
  readonly name = 'devin';
  readonly supportsSessions = true;

  isAvailable(): boolean {
    return agentCommandExists('devin');
  }

  async run(prompt: string, notes?: string, options?: AIRunOptions): Promise<AIRunResult> {
    const fullPrompt = notes ? `${prompt}\n\nAdditional context:\n${notes}` : prompt;
    return runViaCli(fullPrompt, options);
  }
}

async function runViaCli(fullPrompt: string, options?: AIRunOptions): Promise<AIRunResult> {
  logger.info('Running Devin CLI...');
  logger.debug(`Prompt: ${fullPrompt.slice(0, 200)}...`);

  const cwd = options?.cwd ?? process.cwd();
  const promptFile = path.join(os.tmpdir(), `aidev-devin-${process.pid}-${Date.now()}.txt`);

  try {
    fs.writeFileSync(promptFile, fullPrompt, 'utf8');

    const args = [
      '-p',
      '--permission-mode', 'bypass',
      '--respect-workspace-trust', 'false',
      '--prompt-file', promptFile,
    ];
    const model = (process.env.DEVIN_MODEL || '').trim();
    if (model) args.push('--model', model);
    // Devin generates its own session ids; a follow-up continues the most recent one.
    if (options?.session?.resume) args.unshift('--continue');

    const result = await runSpawnAttempts('devin', [args], {
      encoding: 'utf8',
      timeout: AGENT_RUN_TIMEOUT_MS,
      cwd,
      env: getUserShellEnv(),
      signal: options?.signal,
      mounts: [...getExtraContextDirs(options?.extraContext), ...getAssetDirs(options?.assetDirs), promptFile],
    }, () => false);

    if (result.aborted) {
      return { success: false, output: result.stdout, error: result.stderr || 'aborted', aborted: true };
    }

    const success = result.status === 0;
    const output = result.stdout || '';
    const error = result.stderr || '';

    if (!success) {
      logger.warn(`Devin exited with status ${result.status}`);
      if (error) logger.warn(`devin stderr: ${error.slice(0, 500)}`);
      if (result.error) logger.warn(`devin spawn error: ${result.error.message}`);
    }

    return { success, output, error };
  } finally {
    try { fs.unlinkSync(promptFile); } catch { /* ignore */ }
  }
}
