import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { applyIsolationPrecedence } from '../config';

describe('isolation env precedence', () => {
  let dir: string;
  let saved: NodeJS.ProcessEnv;

  beforeEach(() => {
    saved = { ...process.env };
    for (const key of Object.keys(process.env)) {
      if (/API_KEY|TOKEN|_MODEL$|^AIDEV_|BASE_URL/.test(key)) delete process.env[key];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-precedence-'));
  });

  afterEach(() => {
    process.env = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(name: string, content: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    return file;
  }

  it('lets the env files override shell keys, models and isolation settings', () => {
    write('shared', 'CODEX_MODEL=shared-model\nDEVIN_MODEL=shared-devin\n');
    const local = write('.env.aidev', [
      'AIDEV_ISOLATION=true',
      'AIDEV_ENV_EXTEND=shared',
      'ANTHROPIC_API_KEY=client-key',
      'DEVIN_MODEL=local-devin',
      'AIDEV_ISOLATION_IMAGE=client/image',
    ].join('\n'));
    process.env.ANTHROPIC_API_KEY = 'personal-key';
    process.env.CODEX_MODEL = 'personal-model';
    process.env.AIDEV_ISOLATION = 'false';
    process.env.AIDEV_ISOLATION_IMAGE = 'personal/image';

    applyIsolationPrecedence(local);

    assert.equal(process.env.ANTHROPIC_API_KEY, 'client-key');
    assert.equal(process.env.CODEX_MODEL, 'shared-model');
    assert.equal(process.env.DEVIN_MODEL, 'local-devin');
    assert.equal(process.env.AIDEV_ISOLATION, 'true');
    assert.equal(process.env.AIDEV_ISOLATION_IMAGE, 'client/image');
  });

  it('drops other shell credentials of the same vendor, and keeps unrelated ones', () => {
    const local = write('.env.aidev', 'AIDEV_ISOLATION=true\nANTHROPIC_API_KEY=client-key\n');
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'personal-subscription';
    process.env.CURSOR_API_KEY = 'personal-cursor';

    applyIsolationPrecedence(local);

    assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(process.env.CURSOR_API_KEY, 'personal-cursor');
  });

  it('ignores empty values, and does nothing without isolation or inside the container', () => {
    process.env.ANTHROPIC_API_KEY = 'shell-key';
    applyIsolationPrecedence(write('a', 'AIDEV_ISOLATION=true\nANTHROPIC_API_KEY=\n'));
    assert.equal(process.env.ANTHROPIC_API_KEY, 'shell-key');

    delete process.env.AIDEV_ISOLATION;
    applyIsolationPrecedence(write('b', 'ANTHROPIC_API_KEY=file-key\n'));
    assert.equal(process.env.ANTHROPIC_API_KEY, 'shell-key');

    process.env.AIDEV_IN_CONTAINER = 'true';
    applyIsolationPrecedence(write('c', 'AIDEV_ISOLATION=true\nANTHROPIC_API_KEY=file-key\n'));
    assert.equal(process.env.ANTHROPIC_API_KEY, 'shell-key');
    assert.equal(process.env.AIDEV_ISOLATION, undefined);
  });
});
