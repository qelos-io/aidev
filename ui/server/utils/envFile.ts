import * as fs from 'node:fs';
import * as path from 'node:path';
import * as dotenv from 'dotenv';

const FILE_NAME = '.env.aidev';

export interface EnvFileResult {
  path: string;
  exists: boolean;
  values: Record<string, string>;
  // Keys in the order they appear in the file. Used by the UI so newly-added
  // keys land at the bottom of the form, matching how they sit in the file.
  keys: string[];
}

export function envFilePath(cwd: string): string {
  return path.join(cwd, FILE_NAME);
}

export function readEnvFile(cwd: string): EnvFileResult {
  const file = envFilePath(cwd);
  if (!fs.existsSync(file)) {
    return { path: file, exists: false, values: {}, keys: [] };
  }
  const raw = fs.readFileSync(file, 'utf8');
  const values = dotenv.parse(raw);
  const keys: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    const key = m?.[1];
    if (key && !keys.includes(key)) keys.push(key);
  }
  return { path: file, exists: true, values, keys };
}

// Mirrors the quoting rule used by src/commands/init.ts so writes from the UI
// match the format `aidev init` emits.
export function escapeEnvValue(val: string): string {
  if (!/[\s#"'`]/.test(val)) return val;
  // dotenv does not unescape `\"`, so pick a quote the value lacks. In double
  // quotes it would also turn a written `\n` into a line break.
  const quote = ['"', "'", '`'].find((q) => !val.includes(q) && !(q === '"' && val.includes('\\n')));
  if (!quote) throw new Error('A value using all of " \' ` cannot be saved here. Put it in a .sh file and use its path.');
  return `${quote}${val}${quote}`;
}

/** How many lines the entry starting at `start` takes: a quoted value may span several. */
function entryLength(lines: string[], start: number): number {
  const opening = lines[start]!.match(/^\s*[A-Za-z_][A-Za-z0-9_]*\s*=\s*(["'`])(.*)$/);
  if (!opening) return 1;
  const [, quote, rest] = opening;
  if (rest!.includes(quote!)) return 1;
  for (let i = start + 1; i < lines.length; i++) if (lines[i]!.includes(quote!)) return i - start + 1;
  return 1;
}

/**
 * Rewrite `.env.aidev` so its keys reflect `kv`.
 *
 * Strategy: walk the existing file line-by-line. For each `KEY=` line, replace
 * the value when `KEY` is present in `kv` (preserving the line's position) and
 * drop the line when it isn't. Comment and blank lines are kept verbatim so
 * section dividers/explanations survive a round trip. Keys present in `kv` but
 * not seen in the file are appended after a blank separator.
 *
 * Callers are expected to submit the full intended state — anything omitted
 * from `kv` is treated as a deletion.
 */
export function writeEnvFile(cwd: string, kv: Record<string, string>): { path: string; written: number } {
  const file = envFilePath(cwd);
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = raw === '' ? [] : raw.split(/\r?\n/);
  const seen = new Set<string>();
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!m) {
      out.push(line);
      continue;
    }
    const key = m[1];
    if (!key) continue;
    const entry = lines.slice(i, i + entryLength(lines, i));
    i += entry.length - 1;
    if (Object.prototype.hasOwnProperty.call(kv, key)) {
      const val = kv[key] ?? '';
      // An unchanged value keeps its own quoting and line breaks.
      if (dotenv.parse(entry.join('\n'))[key] === val) out.push(...entry);
      else out.push(`${key}=${escapeEnvValue(val)}`);
      seen.add(key);
    }
    // else: key was removed from the posted kv — drop the existing line.
  }

  const newKeys = Object.keys(kv).filter((k) => !seen.has(k));
  if (newKeys.length > 0) {
    if (out.length > 0 && out[out.length - 1] !== '') out.push('');
    for (const k of newKeys) {
      out.push(`${k}=${escapeEnvValue(kv[k] ?? '')}`);
    }
  }

  let content = out.join('\n');
  if (!content.endsWith('\n')) content += '\n';

  fs.writeFileSync(file, content, 'utf8');
  return { path: file, written: Object.keys(kv).length };
}
