import { createError } from 'h3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as dotenv from 'dotenv';
import { readEnvFile } from './envFile';

function expand(raw: string, base: string): string {
  if (raw === '~' || raw.startsWith('~/')) return path.join(os.homedir(), raw.slice(2));
  return path.resolve(base, raw);
}

/**
 * The hooks file of the project the dashboard was started in. Read from
 * `.env.aidev` (and its AIDEV_ENV_EXTEND file) on every call: `process.env`
 * only holds these values once another route has loaded the config, and the
 * server's own working directory is `ui/`, not the project.
 */
export function resolveHooksPath(): { display: string; file: string } {
  const cwd = process.env.AIDEV_CWD;
  if (!cwd) throw createError({ statusCode: 500, statusMessage: 'AIDEV_CWD not set' });

  const local = readEnvFile(cwd).values;
  let extended: Record<string, string> = {};
  const extend = local.AIDEV_ENV_EXTEND || process.env.AIDEV_ENV_EXTEND;
  if (extend) {
    const file = expand(extend, cwd);
    if (fs.existsSync(file)) extended = dotenv.parse(fs.readFileSync(file, 'utf8'));
  }

  const raw = local.AIDEV_HOOKS_PATH || extended.AIDEV_HOOKS_PATH || process.env.AIDEV_HOOKS_PATH;
  if (!raw) throw createError({ statusCode: 400, statusMessage: 'AIDEV_HOOKS_PATH not configured' });
  return { display: raw, file: expand(raw, cwd) };
}
