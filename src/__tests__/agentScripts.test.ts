import { describe, it, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { AFTER_SCRIPT_ENV, AGENT_SCRIPT_WRAPPER, BEFORE_SCRIPT_ENV } from '../agentScripts';
import { loadHooks } from '../hooks';
import { updateHooksFile } from '../hooksTemplate';
import { buildDockerRun, type IsolationState } from '../isolation';

const posix = { skip: process.platform === 'win32' };

/** Runs the wrapper as the container would, with `agent` standing in for the CLI. */
function wrap(scripts: { before?: string; after?: string }, agent: string, input = '') {
  return spawnSync('bash', ['-c', AGENT_SCRIPT_WRAPPER, 'aidev-agent', 'sh', '-c', agent], {
    encoding: 'utf8',
    input,
    env: { ...process.env, [BEFORE_SCRIPT_ENV]: scripts.before ?? '', [AFTER_SCRIPT_ENV]: scripts.after ?? '' },
  });
}

describe('agent script wrapper', posix, () => {
  it('gives the agent what beforeAgentRun exports, its own stdin, and a clean stdout', () => {
    const res = wrap(
      { before: 'echo setting up\nexport FROM_BEFORE=yes\ncd /\nread ignored || true', after: 'echo done' },
      'echo "$FROM_BEFORE:$(cat)"',
      'the prompt',
    );
    assert.equal(res.stdout, 'yes:the prompt\n');
    assert.match(res.stderr, /setting up/);
    assert.match(res.stderr, /done/);
    assert.equal(res.status, 0);
  });

  it('does not start the agent when beforeAgentRun fails or exits', () => {
    for (const before of ['false\necho unreachable', 'exit 0', 'exit 3']) {
      const res = wrap({ before }, 'echo agent ran');
      assert.notEqual(res.status, 0, before);
      assert.equal(res.stdout, '', before);
      assert.match(res.stderr, /beforeAgentRun failed/);
    }
  });

  it("runs afterAgentRun after a failed agent and keeps the agent's exit code", () => {
    const res = wrap({ after: 'echo "agent exited $AIDEV_AGENT_EXIT_CODE"; false' }, 'exit 7');
    assert.equal(res.status, 7);
    assert.match(res.stderr, /agent exited 7/);
    assert.match(res.stderr, /afterAgentRun failed/);
  });

  it('keeps the scripts out of the agent environment', () => {
    const res = wrap({ before: 'true', after: 'true' }, `echo "[\${${BEFORE_SCRIPT_ENV}}\${${AFTER_SCRIPT_ENV}}]"`);
    assert.equal(res.stdout, '[]\n');
  });

  it('passes an interrupt on to the agent, then runs afterAgentRun', async () => {
    const child = spawn('bash', ['-c', AGENT_SCRIPT_WRAPPER, 'aidev-agent', 'sh', '-c', 'echo ready; exec sleep 30'], {
      env: { ...process.env, [AFTER_SCRIPT_ENV]: 'echo cleaned up' },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.once('data', () => child.kill('SIGINT'));
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 143);
    assert.match(stderr, /cleaned up/);
  });
});

describe('agent script hooks', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-agent-scripts-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('loads strings, and ignores blank values and functions', () => {
    const file = path.join(dir, 'hooks.js');
    fs.writeFileSync(file, "module.exports = { beforeAgentRun: 'npm ci', afterAgentRun: '  ' };");
    assert.deepEqual({ ...loadHooks(file) }, { beforeAgentRun: 'npm ci' });

    const other = path.join(dir, 'other.js');
    fs.writeFileSync(other, 'module.exports = { beforeAgentRun: async () => {} };');
    assert.deepEqual({ ...loadHooks(other) }, {});
  });

  it('adds empty stubs to an existing hooks file once', () => {
    const { content, added } = updateHooksFile('export default {\n};\n');
    assert.ok(added.includes('beforeAgentRun') && added.includes('afterAgentRun'));
    assert.match(content, /beforeAgentRun: '',/);
    assert.deepEqual(updateHooksFile(content).added, []);
  });

  it('wraps only the call that starts the agent, naming the scripts and not their text', () => {
    const state = {
      image: 'img', roots: [os.tmpdir()], protectedPaths: [], homeDir: os.tmpdir(), extraEnv: [], aidevEnv: {},
      extraDockerArgs: [], bins: new Set<string>(), gitIdentity: {},
      agentScripts: { before: 'echo SECRET-TEXT' },
    } as IsolationState;
    const request = { command: 'claude', commandArgs: ['-p'], cwd: os.tmpdir() };

    const run = buildDockerRun(state, { ...request, agentRun: true });
    assert.deepEqual(run.args.slice(run.args.indexOf('img')), [
      'img', 'bash', '-c', AGENT_SCRIPT_WRAPPER, 'aidev-agent', 'claude', '-p',
    ]);
    assert.equal(run.env[BEFORE_SCRIPT_ENV], 'echo SECRET-TEXT');
    assert.ok(run.args.includes('AIDEV_AGENT=claude'));
    assert.ok(!run.args.join(' ').includes('SECRET-TEXT'));

    const check = buildDockerRun(state, request);
    assert.deepEqual(check.args.slice(check.args.indexOf('img')), ['img', 'claude', '-p']);
  });
});
