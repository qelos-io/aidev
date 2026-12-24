/**
 * Real-container checks for isolation mode. Skipped unless AIDEV_E2E_IMAGE names
 * an image built from docker/Dockerfile (no agent CLIs are needed):
 *
 *   npm run build && npm pack --pack-destination /tmp/ctx
 *   docker build -t aidev-isolation:e2e -f docker/Dockerfile --build-arg AIDEV_AGENTS= /tmp/ctx
 *   AIDEV_E2E_IMAGE=aidev-isolation:e2e npm test
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { planRtk, prepareIsolation, setIsolationState, spawnAgent, type IsolationState } from '../isolation';
import { configureAgentScripts } from '../agentScripts';
import type { Config } from '../types';

const image = process.env.AIDEV_E2E_IMAGE;

describe('isolation mode in a real container', { skip: !image }, () => {
  const requests: { url: string; auth: string }[] = [];
  const savedEnv = { ...process.env };
  let server: http.Server;
  let repo: string;
  let outside: string;
  let iso: IsolationState;

  const inContainer = (script: string) => spawnAgent('bash', ['-c', script], { cwd: repo, env: process.env });

  before(async () => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-e2e-repo-')));
    outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-e2e-outside-')));
    fs.writeFileSync(path.join(outside, 'private.txt'), 'private');
    spawnSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, '.env.aidev'), 'PROVIDER=jira\nAIDEV_ENV_EXTEND=~/.aidev.not-mounted\n');
    fs.mkdirSync(path.join(repo, '.aidev', 'tasks', 'open'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.aidev', 'tasks', 'open', 'ab12-local.md'), '---\ntitle: A local task\n---\n\nbody\n');

    // Stands in for the task provider: it runs on the host, the request comes from the container.
    server = http.createServer((req, res) => {
      requests.push({ url: req.url ?? '', auth: req.headers.authorization ?? '' });
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          issues: [
            {
              key: 'E2E-1',
              fields: {
                summary: 'Task served to the container',
                description: null,
                status: { name: 'To Do' },
                labels: ['e2e'],
                priority: null,
              },
            },
          ],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', resolve));

    Object.assign(process.env, {
      JIRA_BASE_URL: `http://host.docker.internal:${(server.address() as AddressInfo).port}`,
      JIRA_EMAIL: 'e2e@example.com',
      JIRA_API_TOKEN: 'e2e-token',
      JIRA_PROJECT: 'E2E',
      UNRELATED_SECRET: 'must-stay-on-host',
      CURSOR_API_KEY: 'must-stay-on-host',
    });

    // The repo argument matters: mounts and the persisted HOME are derived from it.
    iso = prepareIsolation({
      agents: ['claude'],
      isolation: true,
      isolationImage: image,
      isolationDockerArgs: ['--add-host', 'host.docker.internal:host-gateway'],
      provider: 'jira',
      jiraLabel: 'e2e',
      _envPath: path.join(repo, '.env.aidev'),
    } as Config, repo);
    setIsolationState(iso);
  });

  after(() => {
    setIsolationState(null);
    server?.close();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    for (const dir of [repo, outside]) if (dir) fs.rmSync(dir, { recursive: true, force: true });
    // Remove the persisted HOME only when it is verifiably the fixture's own.
    const stateDir = iso && path.dirname(iso.homeDir);
    if (stateDir && path.basename(stateDir).startsWith(path.basename(repo))) {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('runs as the host user, known to the passwd database', async () => {
    const res = await inContainer('id -u; node -p "require(\'os\').userInfo().username"');
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.split('\n')[0], String(process.getuid!()));
  });

  it('writes files into the repository that the host user owns', async () => {
    const res = await inContainer('echo from-container > made.txt');
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.readFileSync(path.join(repo, 'made.txt'), 'utf8'), 'from-container\n');
    assert.equal(fs.statSync(path.join(repo, 'made.txt')).uid, process.getuid!());
  });

  it('cannot rewrite the env file or see the rest of the host', async () => {
    const res = await inContainer(`echo tampered >> .env.aidev; cat ${path.join(outside, 'private.txt')}`);
    assert.notEqual(res.status, 0);
    assert.doesNotMatch(res.stdout, /private/);
    assert.doesNotMatch(fs.readFileSync(path.join(repo, '.env.aidev'), 'utf8'), /tampered/);
  });

  it('keeps HOME between containers', async () => {
    await inContainer('echo session > "$HOME/marker"');
    assert.equal((await inContainer('cat "$HOME/marker"')).stdout, 'session\n');
  });

  it('does not receive unrelated secrets or another agent’s keys', async () => {
    const res = await inContainer('env');
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /must-stay-on-host/);
    assert.match(res.stdout, /^JIRA_API_TOKEN=e2e-token$/m);
    assert.match(res.stdout, /^AIDEV_ISOLATION=false$/m);
  });

  it('lets the agent read provider tasks with the aidev CLI', async () => {
    const res = await inContainer('aidev tasks list --remote -o json');
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /Task served to the container/);
    const expected = `Basic ${Buffer.from('e2e@example.com:e2e-token').toString('base64')}`;
    assert.ok(requests.some((r) => r.auth === expected && r.url.includes('E2E')));
  });

  it('lets the agent read local tasks with the aidev CLI', async () => {
    const res = await inContainer('aidev tasks list -o json');
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /A local task/);
  });

  it('leaves no container behind when a run is aborted', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 3000);
    const res = await spawnAgent('bash', ['-c', 'sleep 60'], { cwd: repo, env: process.env, signal: controller.signal });
    assert.equal(res.aborted, true);
    const ps = spawnSync('docker', ['ps', '-aq', '--filter', `name=aidev-iso-${process.pid}-`], { encoding: 'utf8' });
    assert.equal(ps.stdout.trim(), '');
  });

  it('has the command line tools agents expect', async () => {
    const tools = 'rtk jq rg fd git curl wget zip unzip sqlite3 make g++ python3 pip3 tree file lsof patch pnpm yarn';
    const res = await inContainer(`for t in ${tools}; do command -v $t >/dev/null || echo "missing $t"; done`);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), '');
  });

  // Runs with every capability dropped and the host user's uid, like a real agent.
  it('runs the agent scripts in the same container as the agent', async () => {
    // A stand-in CLI, so this works on an image built without agents.
    const before = [
      'mkdir -p /tmp/bin',
      "printf '#!/bin/sh\\necho \"agent got $MARK: $(cat)\"\\n' > /tmp/bin/claude",
      'chmod +x /tmp/bin/claude',
      'export PATH=/tmp/bin:$PATH MARK=from-before',
    ].join('\n');
    configureAgentScripts({ hooksPath: '', beforeAgentRun: before, afterAgentRun: 'ls /tmp/bin/claude; echo "after $AIDEV_AGENT $AIDEV_AGENT_EXIT_CODE"' } as Config);
    const res = await spawnAgent('claude', [], { cwd: repo, env: process.env, input: 'the prompt' });
    configureAgentScripts({ hooksPath: '' } as Config);

    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, 'agent got from-before: the prompt\n');
    assert.match(res.stderr, /\/tmp\/bin\/claude/);
    assert.match(res.stderr, /after claude 0/);
  });

  it('drives a headless browser with Playwright', async (t) => {
    const variant = await inContainer('echo "$PLAYWRIGHT_BROWSERS_PATH"');
    if (!variant.stdout.trim()) return t.skip('image built without the browser');
    fs.writeFileSync(
      path.join(repo, 'browse.js'),
      `const { chromium } = require('playwright');
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent('<h1>rendered in the container</h1>');
  console.log(await page.textContent('h1'));
  await page.screenshot({ path: 'shot.png' });
  await browser.close();
})();
`,
    );
    const res = await inContainer('node browse.js && "$PUPPETEER_EXECUTABLE_PATH" --version');
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /rendered in the container/);
    assert.match(res.stdout, /Chrom/);
    // Puppeteer asks for Chromium's sandbox by default, which cannot start here.
    const launch = await inContainer(
      '"$PUPPETEER_EXECUTABLE_PATH" --headless --dump-dom "data:text/html,<h1>via the wrapper</h1>"',
    );
    assert.equal(launch.status, 0, launch.stderr);
    assert.match(launch.stdout, /via the wrapper/);
    assert.ok(fs.statSync(path.join(repo, 'shot.png')).size > 0);
  });

  it('hooks rtk into an agent in the container HOME, and removes it again', async () => {
    for (const args of planRtk(['claude'], true)) {
      const res = await spawnAgent('rtk', args, { cwd: repo, env: process.env });
      assert.equal(res.status, 0, res.stderr);
    }
    const settings = path.join(iso.homeDir, '.claude', 'settings.json');
    assert.match(fs.readFileSync(settings, 'utf8'), /rtk hook claude/);

    for (const args of planRtk(['claude'], false)) {
      const res = await spawnAgent('rtk', args, { cwd: repo, env: process.env });
      assert.equal(res.status, 0, res.stderr);
    }
    assert.doesNotMatch(fs.readFileSync(settings, 'utf8'), /rtk hook claude/);
  });
});
