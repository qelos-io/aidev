import { createError } from 'h3';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as dotenv from 'dotenv';
import { readEnvFile } from './envFile';

/**
 * The environment the server started with. Other routes copy `.env.aidev` into
 * `process.env`, and a CLI started from that would see a value that has since
 * been removed from the file as if the shell exported it.
 */
const BOOT_ENV = { ...process.env };

export const ISOLATION_AGENTS = ['antigravity', 'claude', 'codex', 'cursor', 'devin', 'opencode'];

const AGENT_KEYS = [
  'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'CURSOR_API_KEY',
  'WINDSURF_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY',
];

function projectDir(): string {
  const cwd = process.env.AIDEV_CWD;
  if (!cwd) throw createError({ statusCode: 500, statusMessage: 'AIDEV_CWD not set' });
  return cwd;
}

/**
 * What the project gets from outside `.env.aidev`: the shared file it extends and
 * the server's environment. Agent keys are reported by name only.
 */
export function inheritedIsolation(): { values: Record<string, string>; keys: string[] } {
  const cwd = projectDir();
  const extend = readEnvFile(cwd).values.AIDEV_ENV_EXTEND ?? BOOT_ENV.AIDEV_ENV_EXTEND ?? '';
  let shared: Record<string, string> = {};
  if (extend) {
    const file = extend === '~' || extend.startsWith('~/') ? path.join(os.homedir(), extend.slice(2)) : path.resolve(cwd, extend);
    if (fs.existsSync(file)) shared = dotenv.parse(fs.readFileSync(file, 'utf8'));
  }

  const all: Record<string, string | undefined> = { ...BOOT_ENV, ...shared };
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(all)) {
    if (value && (key.startsWith('AIDEV_ISOLATION') || key === 'AIDEV_STRICT_MODEL')) values[key] = value;
  }
  return { values, keys: AGENT_KEYS.filter((key) => all[key]?.trim()) };
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function runProcess(command: string, args: string[], cwd: string, timeout: number): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: BOOT_ENV, stdio: ['ignore', 'pipe', 'pipe'], timeout });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => resolve({ code: null, stdout, stderr: err.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** Runs `aidev isolation …` in the project. Pulling images can take many minutes. */
export function runIsolationCli(args: string[]): Promise<CliResult> {
  const cli = path.join(process.env.AIDEV_PACKAGE_DIR ?? projectDir(), 'dist', 'cli.js');
  if (!fs.existsSync(cli)) {
    throw createError({ statusCode: 503, statusMessage: `aidev CLI not found at ${cli}. Run \`npm run build\` first.` });
  }
  return runProcess(process.execPath, [cli, 'isolation', ...args], projectDir(), 20 * 60 * 1000);
}

export async function dockerState(): Promise<'ready' | 'stopped' | 'missing'> {
  const res = await runProcess('docker', ['info', '--format', '{{.ServerVersion}}'], projectDir(), 15_000);
  if (res.code === 0) return 'ready';
  return /ENOENT/.test(res.stderr) ? 'missing' : 'stopped';
}

/** The last lines of a CLI's output, without colour codes: enough to say what went wrong. */
export function tail(res: CliResult, lines = 8): string {
  // eslint-disable-next-line no-control-regex
  return `${res.stdout}\n${res.stderr}`.replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter((l) => l.trim()).slice(-lines).join('\n');
}
