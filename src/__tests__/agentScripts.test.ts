import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as dotenv from 'dotenv';
import { spawn, spawnSync } from 'node:child_process';
import {
  AGENT_SCRIPT_WRAPPER, SCRIPT_OUTPUT_PREFIX, clearTaskScript, configureAgentScripts, currentScripts, readScript,
  scriptEnv, setTaskScript, type AgentScripts,
} from '../agentScripts';
import { loadHooks } from '../hooks';
import { updateHooksFile } from '../hooksTemplate';
import { buildDockerRun, runScripts, spawnAgent, type IsolationState } from '../isolation';
import { writeEnvFile } from '../../ui/server/utils/envFile';
import type { Config } from '../types';

const posix = { skip: process.platform === 'win32' };

/** Runs the wrapper as a container or the host would, with `agent` standing in for the CLI. */
function wrap(scripts: Partial<AgentScripts>, agent: string, input = '') {
  return spawnSync('bash', ['-c', AGENT_SCRIPT_WRAPPER, 'aidev-agent', 'sh', '-c', agent], {
    encoding: 'utf8',
    input,
    env: { ...process.env, ...scriptEnv({ before: [], after: [], ...scripts }) },
  });
}

describe('agent script wrapper', posix, () => {
  it('gives the agent what "before" scripts export, its own stdin, and a clean stdout', () => {
    const res = wrap(
      { before: ['echo setting up\nexport A=1\ncd /\nread ignored || true', 'export B=$A-2'], after: ['echo done'] },
      'echo "$B:$(cat)"',
      'the prompt',
    );
    assert.equal(res.stdout, '1-2:the prompt\n');
    assert.ok(res.stderr.includes(`${SCRIPT_OUTPUT_PREFIX}setting up`));
    assert.ok(res.stderr.includes(`${SCRIPT_OUTPUT_PREFIX}done`));
    assert.equal(res.status, 0);
  });

  it('does not start the agent when a "before" script fails or exits', () => {
    for (const before of ['echo context\nfalse\necho unreachable', 'exit 0', 'exit 3']) {
      const res = wrap({ before: [before] }, 'echo agent ran');
      assert.notEqual(res.status, 0, before);
      assert.equal(res.stdout, '', before);
      assert.match(res.stderr, /before-agent script failed/);
    }
  });

  it('runs "after" scripts after a failed agent and keeps its exit code', () => {
    const res = wrap({ after: ['echo "exited $AIDEV_AGENT_EXIT_CODE"; false', 'echo second'] }, 'exit 7');
    assert.equal(res.status, 7);
    assert.match(res.stderr, /exited 7/);
    assert.match(res.stderr, /after-agent script failed/);
    assert.match(res.stderr, /second/);
  });

  it('keeps the scripts out of the agent environment', () => {
    const res = wrap({ before: ['true'], after: ['true'] }, 'env | grep -c AIDEV_SCRIPT_ || true');
    assert.equal(res.stdout, '0\n');
  });

  it('passes an interrupt on to the agent, then runs "after"', async () => {
    const child = spawn('bash', ['-c', AGENT_SCRIPT_WRAPPER, 'aidev-agent', 'sh', '-c', 'echo ready; exec sleep 30'], {
      env: { ...process.env, ...scriptEnv({ before: [], after: ['echo cleaned up'] }) },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.once('data', () => child.kill('SIGINT'));
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 143);
    assert.match(stderr, /cleaned up/);
  });
});

describe('where the scripts come from', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-agent-scripts-')); });
  afterEach(() => {
    clearTaskScript();
    configureAgentScripts({ hooksPath: '' } as Config);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads a .sh path, and leaves a command as it is', () => {
    fs.writeFileSync(path.join(dir, 'setup.sh'), 'export X=1\r\n');
    assert.equal(readScript('setup.sh', dir), 'export X=1\n');
    assert.equal(readScript('bash missing.sh', dir), 'bash missing.sh');
    assert.throws(() => readScript('missing.sh', dir), /not found/);
  });

  it('runs the env variable, then the hooks export, then the task script', () => {
    const hooks = path.join(dir, 'hooks.js');
    fs.writeFileSync(hooks, "module.exports = { beforeAgentRun: 'from-hooks', afterAgentRun: '  ' };");
    configureAgentScripts({ hooksPath: hooks, beforeAgentRun: 'from-env', afterAgentRun: 'after-env' } as Config);
    setTaskScript('from-task');
    assert.deepEqual(currentScripts(dir), { before: ['from-env', 'from-hooks', 'from-task'], after: ['after-env'] });
    clearTaskScript();
    assert.deepEqual(currentScripts(dir).before, ['from-env', 'from-hooks']);
  });

  it('ignores a script export that is not a string, and adds stubs once', () => {
    const file = path.join(dir, 'other.js');
    fs.writeFileSync(file, 'module.exports = { beforeAgentRun: async () => {} };');
    assert.deepEqual({ ...loadHooks(file) }, {});
    const { content, added } = updateHooksFile('export default {\n};\n');
    assert.ok(added.includes('beforeAgentRun') && added.includes('afterAgentRun'));
    assert.deepEqual(updateHooksFile(content).added, []);
  });

  it('runs on this machine without isolation, around the command', posix, async () => {
    configureAgentScripts({ hooksPath: '', beforeAgentRun: 'export FROM_HOST=yes', afterAgentRun: 'echo bye' } as Config);
    const res = await spawnAgent('sh', ['-c', 'echo "$FROM_HOST"']);
    assert.equal(res.stdout, 'yes\n');
    assert.match(res.stderr, /bye/);
  });

  it('does not wait for what a script left running', posix, async () => {
    configureAgentScripts({ hooksPath: '', beforeAgentRun: '(sleep 20 & wait) &' } as Config);
    const started = Date.now();
    const res = await spawnAgent('sh', ['-c', 'echo ran']);
    assert.equal(res.stdout, 'ran\n');
    assert.ok(Date.now() - started < 10_000);
  });

  it('runs a task\'s "after" script on its own', posix, async () => {
    const marker = path.join(dir, 'marker');
    await runScripts({ before: [], after: [`echo "$AIDEV_AGENT_EXIT_CODE" > '${marker}'`] }, { cwd: dir, agentExitCode: 1 });
    assert.equal(fs.readFileSync(marker, 'utf8'), '1\n');
  });

  it('wraps in the container only when there are scripts, naming them and not their text', () => {
    const state = {
      image: 'img', roots: [os.tmpdir()], protectedPaths: [], homeDir: os.tmpdir(), extraEnv: [], aidevEnv: {},
      extraDockerArgs: [], bins: new Set<string>(), gitIdentity: {},
    } as IsolationState;
    const request = { command: 'claude', commandArgs: ['-p'], cwd: os.tmpdir() };

    const run = buildDockerRun(state, { ...request, scripts: { before: ['echo SECRET-TEXT'], after: [] } });
    assert.deepEqual(run.args.slice(run.args.indexOf('img')), [
      'img', 'bash', '-c', AGENT_SCRIPT_WRAPPER, 'aidev-agent', 'claude', '-p',
    ]);
    assert.equal(run.env.AIDEV_SCRIPT_BEFORE_0, 'echo SECRET-TEXT');
    assert.ok(run.args.includes('AIDEV_AGENT=claude'));
    assert.ok(!run.args.join(' ').includes('SECRET-TEXT'));

    const plain = buildDockerRun(state, request);
    assert.deepEqual(plain.args.slice(plain.args.indexOf('img')), ['img', 'claude', '-p']);
  });
});

describe('dashboard env file', () => {
  it('saves around a multi-line script without breaking it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-ui-env-'));
    try {
      const file = path.join(dir, '.env.aidev');
      fs.writeFileSync(file, `A=1\nAIDEV_BEFORE_AGENT_RUN='echo "one"\nKEY=not-a-key\necho two'\nB=2\n`);
      const before = dotenv.parse(fs.readFileSync(file));
      writeEnvFile(dir, { ...before, A: '9' });
      assert.deepEqual(dotenv.parse(fs.readFileSync(file)), { ...before, A: '9' });

      writeEnvFile(dir, { A: '9', B: '2', AIDEV_BEFORE_AGENT_RUN: 'echo "three"' });
      assert.deepEqual(dotenv.parse(fs.readFileSync(file)), { A: '9', B: '2', AIDEV_BEFORE_AGENT_RUN: 'echo "three"' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
