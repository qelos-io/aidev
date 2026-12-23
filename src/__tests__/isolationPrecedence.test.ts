import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { applyIsolationPrecedence, extendPathFor } from '../config';
import { authKeyFor } from '../commands/isolation';
import { agentContainerEnv } from '../isolation';
import { dropWithheld } from '../isolationAgents';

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

  it('does not pass a variable written blank, whatever the shell or shared file says', () => {
    write('shared', 'OPENAI_API_KEY=shared-openai\nCURSOR_MODEL=shared-model\n');
    const local = write('.env.aidev', [
      'AIDEV_ISOLATION=true',
      'AIDEV_ENV_EXTEND=shared',
      'ANTHROPIC_API_KEY=',
      'OPENAI_API_KEY=',
      'CURSOR_MODEL=',
      'AIDEV_STRICT_MODEL=',
      'AIDEV_ISOLATION_IMAGE=',
    ].join('\n'));
    process.env.ANTHROPIC_API_KEY = 'shell-key';
    process.env.AIDEV_STRICT_MODEL = 'true';
    process.env.AIDEV_ISOLATION_IMAGE = 'shell/image';

    applyIsolationPrecedence(local);

    for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CURSOR_MODEL', 'AIDEV_STRICT_MODEL', 'AIDEV_ISOLATION_IMAGE']) {
      assert.equal(process.env[key], undefined, key);
    }
    // A runner re-reading the shell must not get them back.
    const env = agentContainerEnv('opencode', dropWithheld({ ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o', GROQ_API_KEY: 'g' }));
    assert.deepEqual(env, { GROQ_API_KEY: 'g' });
  });

  it('keeps dropped sibling credentials out of the runner environment', () => {
    applyIsolationPrecedence(write('.env.aidev', 'AIDEV_ISOLATION=true\nANTHROPIC_API_KEY=client\n'));
    assert.deepEqual(dropWithheld({ CLAUDE_CODE_OAUTH_TOKEN: 'personal', PATH: '/bin' }), { PATH: '/bin' });
  });

  it('extends nothing when AIDEV_ENV_EXTEND is blank, and only its own file when set', () => {
    write('personal', 'GROQ_API_KEY=personal\n');
    write('client', 'CURSOR_API_KEY=client\n');
    const shell = path.join(dir, 'personal');

    assert.equal(extendPathFor(write('a', 'AIDEV_ISOLATION=true\nAIDEV_ENV_EXTEND=\n'), shell), '');
    assert.equal(extendPathFor(write('b', 'AIDEV_ISOLATION=true\nAIDEV_ENV_EXTEND=client\n'), shell), 'client');
    // Outside isolation mode the shell still chooses.
    assert.equal(extendPathFor(write('c', 'AIDEV_ENV_EXTEND=client\n'), shell), shell);
  });

  it('stays isolated when only the replaced shell file turned isolation on', () => {
    write('personal', 'AIDEV_ISOLATION=true\n');
    applyIsolationPrecedence(write('.env.aidev', 'AIDEV_ENV_EXTEND=\n'), path.join(dir, 'personal'));
    assert.equal(process.env.AIDEV_ISOLATION, 'true');
  });

  it('does nothing without isolation or inside the container', () => {
    process.env.ANTHROPIC_API_KEY = 'shell-key';
    applyIsolationPrecedence(write('b', 'ANTHROPIC_API_KEY=\n'));
    assert.equal(process.env.ANTHROPIC_API_KEY, 'shell-key');

    process.env.AIDEV_IN_CONTAINER = 'true';
    applyIsolationPrecedence(write('c', 'AIDEV_ISOLATION=true\nANTHROPIC_API_KEY=file-key\n'));
    assert.equal(process.env.ANTHROPIC_API_KEY, 'shell-key');
    assert.equal(process.env.AIDEV_ISOLATION, undefined);
  });

  it('still gives Codex the OpenAI key the env file sets', () => {
    applyIsolationPrecedence(write('.env.aidev', 'AIDEV_ISOLATION=true\nOPENAI_API_KEY=client\n'));
    const env = agentContainerEnv('codex', dropWithheld({ OPENAI_API_KEY: 'client', CODEX_API_KEY: 'personal' }));
    assert.equal(env.CODEX_API_KEY, 'client');
  });

  it('reports the key a run would actually get', () => {
    assert.equal(authKeyFor('cursor', { CURSOR_API_KEY: 'from-login-shell' }), 'CURSOR_API_KEY');
    assert.equal(authKeyFor('codex', { OPENAI_API_KEY: 'o' }), 'OPENAI_API_KEY');
    assert.equal(authKeyFor('cursor', {}), null);

    applyIsolationPrecedence(write('.env.aidev', 'AIDEV_ISOLATION=true\nCURSOR_API_KEY=\nCODEX_API_KEY=\n'));
    assert.equal(authKeyFor('cursor', { CURSOR_API_KEY: 'shell' }), null);
  });
});
