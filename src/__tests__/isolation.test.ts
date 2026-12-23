import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { mockSpawnBoth } from './helpers/mockSpawn';
import {
  agentCommandExists,
  agentContainerEnv,
  aidevContainerEnv,
  buildDockerRun,
  createIsolationState,
  ensureImage,
  ensureImages,
  setIsolationState,
  setupIsolation,
  spawnAgent,
  type IsolationState,
  planBuild,
  planRtk,
} from '../isolation';
import { AnthropicSdkRunner } from '../ai/anthropicSdk';
import { ClaudeRunner } from '../ai/claude';
import { CodexRunner } from '../ai/codex';
import type { Config } from '../types';

// Isolation mode is not supported on native Windows.
const posixOnly = { skip: process.platform === 'win32' };

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-iso-')));
const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-iso-skills-')));

function state(overrides: Partial<IsolationState> = {}): IsolationState {
  return {
    image: 'aidev-isolation:test',
    roots: [tmp],
    protectedPaths: [],
    homeDir: path.join(tmp, 'home'),
    extraEnv: [],
    aidevEnv: {},
    extraDockerArgs: [],
    bins: new Set(['claude', 'codex']),
    gitIdentity: {},
    ...overrides,
  };
}

const mountsOf = (args: string[]) => args.filter((_, i) => args[i - 1] === '--mount');
const envFlags = (args: string[]) => args.filter((_, i) => args[i - 1] === '-e');

afterEach(() => {
  setIsolationState(null);
  mock.restoreAll();
});

describe('agentContainerEnv', posixOnly, () => {
  const host = {
    ANTHROPIC_API_KEY: 'sk-a',
    CURSOR_API_KEY: 'cur',
    OPENAI_API_KEY: 'sk-o',
    CLICKUP_API_KEY: 'pk',
  };

  it('forwards only the keys of the agent being run', () => {
    assert.deepEqual(agentContainerEnv('cursor', host), { CURSOR_API_KEY: 'cur' });
    assert.deepEqual(agentContainerEnv('claude', host), { ANTHROPIC_API_KEY: 'sk-a' });
  });

  it('maps OPENAI_API_KEY to CODEX_API_KEY for codex', () => {
    assert.deepEqual(agentContainerEnv('codex', host), { CODEX_API_KEY: 'sk-o' });
  });

  it('hands out one key of a comma-separated pool at a time', () => {
    const pool = { ANTHROPIC_API_KEY: 'k1,k2' };
    const seen = [1, 2].map(() => agentContainerEnv('claude', pool).ANTHROPIC_API_KEY);
    assert.deepEqual(seen.sort(), ['k1', 'k2']);
  });

  it('adds explicitly listed variables', () => {
    assert.equal(agentContainerEnv('cursor', host, ['CLICKUP_API_KEY']).CLICKUP_API_KEY, 'pk');
  });
});

describe('aidevContainerEnv', posixOnly, () => {
  const config = { provider: 'clickup', clickupTag: 'proj', gitRemote: 'origin' } as Config;
  const host = {
    CLICKUP_API_KEY: 'pk',
    CLICKUP_TEAM_ID: '1',
    JIRA_API_TOKEN: 'jira',
    GITHUB_TOKEN: 'gh',
    AWS_SECRET_ACCESS_KEY: 'aws',
    THINKING_TAG: 'think',
  };

  it('passes the active provider and aidev settings, not unrelated secrets', () => {
    assert.deepEqual(aidevContainerEnv(config, host), {
      CLICKUP_API_KEY: 'pk',
      CLICKUP_TEAM_ID: '1',
      THINKING_TAG: 'think',
      PROVIDER: 'clickup',
      GIT_REMOTE: 'origin',
      CLICKUP_TAG: 'proj',
    });
  });

  it('can be turned off', () => {
    assert.deepEqual(aidevContainerEnv({ ...config, isolationProviderAccess: false }, host), {});
  });

  it('reaches every container without appearing in argv', () => {
    const run = buildDockerRun(state({ aidevEnv: { CLICKUP_API_KEY: 'pk-secret' } }), {
      command: 'claude',
      commandArgs: [],
      cwd: tmp,
      env: {},
    });
    assert.ok(envFlags(run.args).includes('CLICKUP_API_KEY'));
    assert.ok(!run.args.join(' ').includes('pk-secret'));
    assert.equal(run.env.CLICKUP_API_KEY, 'pk-secret');
  });
});

describe('buildDockerRun', posixOnly, () => {
  it('mounts the repo at its host path and keeps secrets out of argv', () => {
    const run = buildDockerRun(state(), {
      command: 'claude',
      commandArgs: ['-p', 'hi'],
      cwd: tmp,
      env: { ANTHROPIC_API_KEY: 'sk-secret' },
    });
    assert.ok(mountsOf(run.args).includes(`type=bind,source=${tmp},target=${tmp}`));
    assert.equal(run.args[run.args.indexOf('-w') + 1], tmp);
    assert.ok(envFlags(run.args).includes('ANTHROPIC_API_KEY'));
    assert.ok(!run.args.join(' ').includes('sk-secret'));
    assert.equal(run.env.ANTHROPIC_API_KEY, 'sk-secret');
    assert.deepEqual(run.args.slice(-4), ['aidev-isolation:test', 'claude', '-p', 'hi']);
  });

  it('mounts outside paths and protected files read-only', () => {
    const envFile = path.join(tmp, '.env.aidev');
    fs.writeFileSync(envFile, '');
    const run = buildDockerRun(state({ protectedPaths: [envFile] }), {
      command: 'claude',
      commandArgs: [],
      cwd: tmp,
      env: {},
      mounts: [outside, path.join(tmp, 'home'), '/does/not/exist'],
    });
    const mounts = mountsOf(run.args);
    assert.ok(mounts.includes(`type=bind,source=${outside},target=${outside},readonly`));
    assert.ok(mounts.includes(`type=bind,source=${envFile},target=${envFile},readonly`));
    assert.ok(!mounts.some((m) => m.includes('/does/not/exist')));
    // The protected file must come after the root mount so it is layered on top.
    assert.ok(mounts.indexOf(`type=bind,source=${tmp},target=${tmp}`) < mounts.findIndex((m) => m.includes('.env.aidev')));
  });

  it('tells a nested aidev not to isolate again', () => {
    const run = buildDockerRun(state(), { command: 'claude', commandArgs: [], cwd: tmp, env: {} });
    assert.ok(envFlags(run.args).includes('AIDEV_ISOLATION=false'));
    assert.ok(envFlags(run.args).includes('HOME=/home/aidev'));
  });
});

describe('createIsolationState', posixOnly, () => {
  it('protects the env file and the git config and hooks', () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-iso-repo-')));
    const { spawnSync } = require('node:child_process') as typeof import('node:child_process');
    spawnSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, '.env.aidev'), '');
    const previousHome = process.env.HOME;
    process.env.HOME = repo; // os.homedir() follows HOME, so nothing lands in the real one
    let iso: IsolationState;
    try {
      iso = createIsolationState({} as Config, 'img', repo);
    } finally {
      process.env.HOME = previousHome;
    }

    assert.deepEqual(iso.roots, [repo]);
    for (const rel of ['.env.aidev', '.git/hooks', '.git/config']) {
      assert.ok(iso.protectedPaths.includes(path.join(repo, rel)), rel);
    }
  });
});

describe('spawnAgent', posixOnly, () => {
  it('runs through docker when isolated, and directly otherwise', async () => {
    const calls: string[] = [];
    mockSpawnBoth((cmd) => {
      calls.push(String(cmd));
      return { status: 0 };
    });
    await spawnAgent('claude', ['-p', 'x'], { cwd: tmp, env: {} });
    setIsolationState(state());
    await spawnAgent('claude', ['-p', 'x'], { cwd: tmp, env: {} });
    assert.deepEqual(calls, ['claude', 'docker']);
  });

  it('removes the container when the run fails to complete', async () => {
    const calls: string[][] = [];
    mockSpawnBoth((_cmd, args) => {
      const argv = args as string[];
      calls.push(argv);
      return argv[0] === 'run' ? { error: new Error('boom') } : { status: 0 };
    });
    setIsolationState(state());
    await spawnAgent('claude', [], { cwd: tmp, env: {} });
    const name = calls[0][calls[0].indexOf('--name') + 1];
    assert.deepEqual(calls[1], ['rm', '-f', name]);
  });
});

describe('runners in isolation mode', posixOnly, () => {
  it('looks agents up in the image, not on the host', () => {
    setIsolationState(state({ bins: new Set(['claude']) }));
    assert.equal(new ClaudeRunner().isAvailable(), true);
    assert.equal(new CodexRunner().isAvailable(), false);
    assert.equal(agentCommandExists('agent'), false);
  });

  it('disables the in-process anthropic-sdk runner', () => {
    setIsolationState(state());
    assert.equal(new AnthropicSdkRunner().isAvailable(), false);
  });

  it('lets the container be the sandbox for codex', async () => {
    let argv: string[] = [];
    mockSpawnBoth((_cmd, args) => {
      argv = args as string[];
      return { status: 0 };
    });
    setIsolationState(state());
    await new CodexRunner().run('hi', undefined, { cwd: tmp });
    assert.equal(argv[argv.indexOf('--sandbox') + 1], 'danger-full-access');
  });
});

describe('setupIsolation', posixOnly, () => {
  it('clears isolation when it is not configured', () => {
    setIsolationState(state());
    assert.equal(setupIsolation({ agents: ['claude'] } as Config), null);
  });

  it('throws instead of falling back to the host when docker is unreachable', () => {
    mockSpawnBoth(() => ({ status: 1, stderr: 'daemon down' }));
    assert.throws(() => setupIsolation({ agents: ['claude'], isolation: true } as Config), /docker/i);
  });
});

describe('ensureImage', posixOnly, () => {
  const config = { agents: ['claude'], isolation: true } as Config;

  // commandExists() only looks for the file on PATH, so a stand-in is enough.
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-iso-bin-'));
  fs.writeFileSync(path.join(binDir, 'docker'), '');
  const previousPath = process.env.PATH;
  beforeEach(() => { process.env.PATH = binDir; });
  afterEach(() => { process.env.PATH = previousPath; });

  function docker(impl: (argv: string[]) => number) {
    const calls: string[][] = [];
    mockSpawnBoth((_cmd, args) => {
      calls.push(args as string[]);
      return { status: impl(args as string[]) };
    });
    return calls;
  }

  it('picks the slim tag when the browser is turned off', () => {
    docker((argv) => (argv[0] === 'image' ? 1 : 0));
    const slim = { ...config, isolationBrowser: false } as Config;
    assert.match(ensureImage(slim), /^ghcr\.io\/qelos-io\/aidev-isolation:\d+\.\d+\.\d+[^:]*-slim$/);
    assert.ok(planBuild(slim).args.includes('AIDEV_BROWSER=false'));
    assert.notEqual(planBuild(slim).image, planBuild({ ...slim, isolationBrowser: true }).image);
  });

  it('pulls one image per agent in AGENTS, the first being the default', () => {
    const calls = docker((argv) => (argv[0] === 'image' ? 1 : 0));
    const { image, agentImages } = ensureImages({ ...config, agents: ['codex', 'claude'] } as Config);
    assert.match(agentImages.codex!, /:\d+\.\d+\.\d+[^:]*-codex$/);
    assert.match(agentImages.claude!, /-claude$/);
    assert.equal(image, agentImages.codex);
    assert.equal(calls.filter((argv) => argv[0] === 'pull').length, 2);
  });

  it('builds one local image when an agent image cannot be pulled', () => {
    docker((argv) => (argv[0] === 'image' || argv[0] === 'pull' ? 1 : 0));
    const { image, agentImages } = ensureImages(config);
    assert.match(image, /^aidev-isolation:[0-9a-f]{12}$/);
    assert.deepEqual(agentImages, {});
  });

  it('pulls the published image for this version', () => {
    docker((argv) => (argv[0] === 'image' ? 1 : 0));
    assert.match(ensureImage(config), /^ghcr\.io\/qelos-io\/aidev-isolation:\d+\.\d+\.\d+/);
  });

  it('builds locally when the published image cannot be pulled', () => {
    const calls = docker((argv) => (argv[0] === 'image' || argv[0] === 'pull' ? 1 : 0));
    assert.match(ensureImage(config), /^aidev-isolation:[0-9a-f]{12}$/);
    assert.ok(calls.some((argv) => argv[0] === 'build'));
  });
});

describe('ensureImage with a custom image', posixOnly, () => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-iso-bin-'));
  fs.writeFileSync(path.join(binDir, 'docker'), '');
  const previousPath = process.env.PATH;
  beforeEach(() => { process.env.PATH = binDir; });
  afterEach(() => { process.env.PATH = previousPath; });

  it('uses it instead of the published one', () => {
    mockSpawnBoth(() => ({ status: 0 }));
    const config = { agents: ['claude'], isolation: true, isolationImage: 'me/agents:1' } as Config;
    assert.equal(ensureImage(config), 'me/agents:1');
  });
});

describe('planRtk', () => {
  it('hooks only the agents rtk supports', () => {
    assert.deepEqual(planRtk(['claude', 'codex', 'devin', 'aider'], true), [
      ['init', '-g', '--auto-patch'],
      ['init', '-g', '--codex'],
    ]);
  });

  it('removes the hooks when turned off', () => {
    assert.deepEqual(planRtk(['cursor'], false), [['init', '-g', '--agent', 'cursor', '--uninstall']]);
  });
});

describe('per-agent images', () => {
  const state = {
    image: 'img:claude', agentImages: { claude: 'img:claude', codex: 'img:codex' },
    roots: [os.tmpdir()], protectedPaths: [], homeDir: os.tmpdir(), extraEnv: [], aidevEnv: {},
    extraDockerArgs: [], bins: new Set<string>(), gitIdentity: {},
  } as IsolationState;
  const imageFor = (command: string) => {
    const { args } = buildDockerRun(state, { command, commandArgs: ['x'], cwd: os.tmpdir() });
    return args[args.indexOf(command) - 1];
  };

  it("runs each agent in its own image, and anything else in the default", () => {
    assert.equal(imageFor('codex'), 'img:codex');
    assert.equal(imageFor('claude'), 'img:claude');
    assert.equal(imageFor('rtk'), 'img:claude');
  });
});
