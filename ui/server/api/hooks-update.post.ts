import { defineEventHandler } from 'h3';
import * as fs from 'node:fs';
import { updateHooksFile } from '../../../src/hooksTemplate';
import { resolveHooksPath } from '../utils/hooksFile';

export default defineEventHandler(() => {
  const { file: hooksPath } = resolveHooksPath();
  const existing = fs.existsSync(hooksPath) ? fs.readFileSync(hooksPath, 'utf8') : '';
  const { content, added } = updateHooksFile(existing);
  fs.writeFileSync(hooksPath, content, 'utf8');
  return { ok: true, content, added };
});
