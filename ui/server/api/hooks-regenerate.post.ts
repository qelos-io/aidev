import { defineEventHandler } from 'h3';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { generateFullHooksFile } from '../../../src/hooksTemplate';
import { resolveHooksPath } from '../utils/hooksFile';

export default defineEventHandler(() => {
  const { file: hooksPath } = resolveHooksPath();
  const content = generateFullHooksFile();
  fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
  fs.writeFileSync(hooksPath, content, 'utf8');
  return { ok: true, content };
});
