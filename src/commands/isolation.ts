import { spawnSync } from 'node:child_process';
import { loadConfigWithInheritance } from '../config';
import { buildDockerRun, ensureImage, prepareIsolation } from '../isolation';
import { logger } from '../logger';

/** `aidev isolation update` — re-pull (or rebuild) the image to get newer agent CLIs. */
export async function isolationUpdateCommand(envPath?: string): Promise<void> {
  const config = await loadConfigWithInheritance(envPath);
  const image = ensureImage(config, true);
  logger.success(`Isolation image ready: ${image}`);
}

/**
 * `aidev isolation shell` — interactive shell in the agent container. Logins made
 * here (`claude /login`, `codex login`, `devin auth login`, ...) persist in the
 * isolation HOME and are reused by later runs.
 */
export async function isolationShellCommand(envPath?: string): Promise<void> {
  const config = await loadConfigWithInheritance(envPath);
  const iso = prepareIsolation(config);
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
