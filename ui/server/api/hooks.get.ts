import { defineEventHandler } from 'h3';
import * as fs from 'node:fs';
import { resolveHooksPath } from '../utils/hooksFile';

export default defineEventHandler(() => {
  const { file: hooksPath, display } = resolveHooksPath();

  const content = fs.existsSync(hooksPath) ? fs.readFileSync(hooksPath, 'utf8') : '';
  return { content, path: display };
});
