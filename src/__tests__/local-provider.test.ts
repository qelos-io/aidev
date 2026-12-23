import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createProvider } from '../providers';
import type { Config } from '../types';
import {
  LocalProvider,
  ensureTaskFolders,
  tasksRoot,
  parseFrontmatter,
  renderFrontmatter,
  parseSession,
  renderSessionEntry,
} from '../providers/local';

function withTmpDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-test-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeTask(baseDir: string, folder: string, filename: string, content: string): void {
  const dir = path.join(tasksRoot(baseDir), folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), content, 'utf8');
}

function writeSession(baseDir: string, folder: string, filename: string, content: string): void {
  const dir = path.join(tasksRoot(baseDir), folder);
  fs.writeFileSync(path.join(dir, filename), content, 'utf8');
}

const sampleTask = `---
title: Fix login bug
priority: 2
assignee: david
tags: frontend, auth
created: 2026-03-12T10:00:00.000Z
---

The login form should redirect to the dashboard after authentication.
`;

const sampleSession = `<!-- aidev session log -->

---

## aidev — 2026-03-12T10:05:00.000Z

[aidev] Starting implementation on branch \`a1b2c3d4/fix-login-bug\`

---

## david — 2026-03-12T10:10:00.000Z

Please use the new auth API endpoint.
`;

// ─── ensureTaskFolders ───────────────────────────────────────────────────────

describe('ensureTaskFolders', () => {
  it('creates all status folders under .aidev/tasks/', () => {
    withTmpDir((dir) => {
      ensureTaskFolders(dir);
      for (const folder of ['open', 'pending', 'progress', 'review', 'done']) {
        const p = path.join(dir, '.aidev', 'tasks', folder);
        assert.ok(fs.existsSync(p), `Missing folder: ${folder}`);
        assert.ok(fs.statSync(p).isDirectory());
      }
    });
  });

  it('is idempotent — does not fail if folders already exist', () => {
    withTmpDir((dir) => {
      ensureTaskFolders(dir);
      assert.doesNotThrow(() => ensureTaskFolders(dir));
    });
  });
});

// ─── parseFrontmatter ────────────────────────────────────────────────────────

describe('parseFrontmatter', () => {
  it('parses YAML frontmatter and body from task content', () => {
    const { meta, body } = parseFrontmatter(sampleTask);
    assert.equal(meta.title, 'Fix login bug');
    assert.equal(meta.priority, '2');
    assert.equal(meta.assignee, 'david');
    assert.equal(meta.tags, 'frontend, auth');
    assert.ok(body.includes('login form'));
  });

  it('returns empty meta and full body when no frontmatter present', () => {
    const { meta, body } = parseFrontmatter('Just a plain description.');
    assert.deepEqual(meta, {});
    assert.equal(body, 'Just a plain description.');
  });

  it('handles frontmatter with no body', () => {
    const { meta, body } = parseFrontmatter('---\ntitle: Test\n---\n');
    assert.equal(meta.title, 'Test');
    assert.equal(body, '');
  });

  it('handles values containing colons', () => {
    const { meta } = parseFrontmatter('---\nurl: https://example.com\n---\n');
    assert.equal(meta.url, 'https://example.com');
  });
});

// ─── renderFrontmatter ──────────────────────────────────────────────────────

describe('renderFrontmatter', () => {
  it('renders frontmatter and body', () => {
    const result = renderFrontmatter({ title: 'Test', priority: '1' }, 'Description here.');
    assert.ok(result.startsWith('---\n'));
    assert.ok(result.includes('title: Test'));
    assert.ok(result.includes('priority: 1'));
    assert.ok(result.includes('Description here.'));
  });

  it('omits empty-value keys', () => {
    const result = renderFrontmatter({ title: 'Test', empty: '' }, 'Body');
    assert.ok(!result.includes('empty'));
  });

  it('round-trips through parseFrontmatter', () => {
    const original = { title: 'Round trip', priority: '3' };
    const body = 'Some body text.';
    const rendered = renderFrontmatter(original, body);
    const { meta, body: parsedBody } = parseFrontmatter(rendered);
    assert.equal(meta.title, 'Round trip');
    assert.equal(meta.priority, '3');
    assert.equal(parsedBody, body);
  });
});

// ─── parseSession ────────────────────────────────────────────────────────────

describe('parseSession', () => {
  it('parses session entries with author and timestamp', () => {
    const comments = parseSession(sampleSession);
    assert.equal(comments.length, 2);
    assert.equal(comments[0].author, 'aidev');
    assert.ok(comments[0].text.includes('[aidev] Starting implementation'));
    assert.equal(comments[1].author, 'david');
    assert.ok(comments[1].text.includes('new auth API'));
  });

  it('returns empty array for empty content', () => {
    assert.deepEqual(parseSession(''), []);
    assert.deepEqual(parseSession('   '), []);
  });

  it('parses entries without timestamp', () => {
    const content = '---\n\n## david\n\nSome comment text.\n';
    const comments = parseSession(content);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].author, 'david');
    assert.equal(comments[0].text, 'Some comment text.');
  });

  it('parses entries with ISO timestamp', () => {
    const content = '---\n\n## bot — 2026-01-15T08:30:00.000Z\n\nHello world\n';
    const comments = parseSession(content);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].author, 'bot');
    assert.equal(comments[0].date, new Date('2026-01-15T08:30:00.000Z').getTime());
  });

  it('handles multiple entries separated by ---', () => {
    const content = [
      '---',
      '',
      '## alice — 2026-01-01T00:00:00.000Z',
      '',
      'First comment.',
      '',
      '---',
      '',
      '## bob — 2026-01-02T00:00:00.000Z',
      '',
      'Second comment.',
    ].join('\n');
    const comments = parseSession(content);
    assert.equal(comments.length, 2);
    assert.equal(comments[0].author, 'alice');
    assert.equal(comments[1].author, 'bob');
  });

  it('parses CRLF line endings correctly', () => {
    const content = '---\r\n\r\n## aidev — 2026-03-12T10:05:00.000Z\r\n\r\nStarting implementation\r\n\r\n---\r\n\r\n## david — 2026-03-12T10:10:00.000Z\r\n\r\nPlease use the new API.\r\n';
    const comments = parseSession(content);
    assert.equal(comments.length, 2);
    assert.equal(comments[0].author, 'aidev');
    assert.ok(comments[0].text.includes('Starting implementation'));
    assert.equal(comments[1].author, 'david');
    assert.ok(comments[1].text.includes('new API'));
  });

  it('parses mixed LF and CRLF line endings', () => {
    const content = '---\r\n\r\n## bot — 2026-01-15T08:30:00.000Z\r\n\nMixed line endings\n';
    const comments = parseSession(content);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].author, 'bot');
    assert.equal(comments[0].text, 'Mixed line endings');
  });

  it('parses CRLF entry without timestamp', () => {
    const content = '---\r\n\r\n## david\r\n\r\nSome comment.\r\n';
    const comments = parseSession(content);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].author, 'david');
    assert.equal(comments[0].text, 'Some comment.');
  });
});

// ─── renderSessionEntry ─────────────────────────────────────────────────────

describe('renderSessionEntry', () => {
  it('produces a parseable session entry', () => {
    const entry = renderSessionEntry('aidev', '[aidev] Test comment');
    assert.ok(entry.includes('## aidev —'));
    assert.ok(entry.includes('[aidev] Test comment'));

    const comments = parseSession(entry);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].author, 'aidev');
    assert.equal(comments[0].text, '[aidev] Test comment');
  });
});

// ─── LocalProvider.fetchTasks ────────────────────────────────────────────────

describe('LocalProvider.fetchTasks', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-fetch-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns empty array when no tasks exist', async () => {
    const provider = new LocalProvider(tmpDir);
    const tasks = await provider.fetchTasks();
    assert.equal(tasks.length, 0);
  });

  it('reads a task from the open folder', async () => {
    writeTask(tmpDir, 'open', 'a1b2c3d4-fix-login-bug.md', sampleTask);
    const provider = new LocalProvider(tmpDir);
    const tasks = await provider.fetchTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, 'a1b2c3d4');
    assert.equal(tasks[0].name, 'Fix login bug');
    assert.equal(tasks[0].status, 'open');
    assert.deepEqual(tasks[0].tags, ['frontend', 'auth']);
    assert.ok(tasks[0].description.includes('login form'));
  });

  it('maps folder names to correct status strings', async () => {
    writeTask(tmpDir, 'open', 'aaaa0001-t1.md', '---\ntitle: T1\n---\n');
    writeTask(tmpDir, 'pending', 'aaaa0002-t2.md', '---\ntitle: T2\n---\n');
    writeTask(tmpDir, 'progress', 'aaaa0003-t3.md', '---\ntitle: T3\n---\n');
    writeTask(tmpDir, 'review', 'aaaa0004-t4.md', '---\ntitle: T4\n---\n');
    writeTask(tmpDir, 'done', 'aaaa0005-t5.md', '---\ntitle: T5\n---\n');

    const provider = new LocalProvider(tmpDir);
    const tasks = await provider.fetchTasks();
    const statusMap = new Map(tasks.map((t) => [t.id, t.status]));

    assert.equal(statusMap.get('aaaa0001'), 'open');
    assert.equal(statusMap.get('aaaa0002'), 'pending');
    assert.equal(statusMap.get('aaaa0003'), 'in progress');
    assert.equal(statusMap.get('aaaa0004'), 'review');
    assert.equal(statusMap.get('aaaa0005'), 'done');
  });

  it('ignores session files when listing tasks', async () => {
    writeTask(tmpDir, 'open', 'a1b2c3d4-task.md', '---\ntitle: Task\n---\n');
    writeSession(tmpDir, 'open', 'a1b2c3d4-task.session.md', sampleSession);

    const provider = new LocalProvider(tmpDir);
    const tasks = await provider.fetchTasks();
    assert.equal(tasks.length, 1);
  });

  it('uses filename as fallback name when title is missing', async () => {
    writeTask(tmpDir, 'open', 'a1b2c3d4-some-task.md', 'No frontmatter here.');

    const provider = new LocalProvider(tmpDir);
    const tasks = await provider.fetchTasks();
    assert.equal(tasks[0].name, 'a1b2c3d4-some-task');
  });

  it('treats task without type field as code task', async () => {
    writeTask(tmpDir, 'open', 'aaaa0001-no-type.md', '---\ntitle: No type field\npriority: 1\n---\n\nTask body.\n');

    const codeProvider = new LocalProvider(tmpDir, 'code');
    const codeTasks = await codeProvider.fetchTasks();
    assert.equal(codeTasks.length, 1);
    assert.equal(codeTasks[0].name, 'No type field');

    const nonCodeProvider = new LocalProvider(tmpDir, 'non-code');
    const nonCodeTasks = await nonCodeProvider.fetchTasks();
    assert.equal(nonCodeTasks.length, 0);
  });

  it('treats task with no frontmatter at all as code task', async () => {
    writeTask(tmpDir, 'open', 'aaaa0002-bare.md', 'Just a plain description, no frontmatter.');

    const codeProvider = new LocalProvider(tmpDir, 'code');
    const codeTasks = await codeProvider.fetchTasks();
    assert.equal(codeTasks.length, 1);
    assert.equal(codeTasks[0].description, 'Just a plain description, no frontmatter.');

    const nonCodeProvider = new LocalProvider(tmpDir, 'non-code');
    const nonCodeTasks = await nonCodeProvider.fetchTasks();
    assert.equal(nonCodeTasks.length, 0);
  });

  it('treats task with empty type value as code task', async () => {
    writeTask(tmpDir, 'open', 'aaaa0003-empty-type.md', '---\ntitle: Empty type\ntype:\n---\n\nBody.\n');

    const codeProvider = new LocalProvider(tmpDir, 'code');
    const codeTasks = await codeProvider.fetchTasks();
    assert.equal(codeTasks.length, 1);

    const nonCodeProvider = new LocalProvider(tmpDir, 'non-code');
    const nonCodeTasks = await nonCodeProvider.fetchTasks();
    assert.equal(nonCodeTasks.length, 0);
  });

  it('treats task with type: code explicitly as code task', async () => {
    writeTask(tmpDir, 'open', 'aaaa0004-explicit-code.md', '---\ntitle: Explicit code\ntype: code\n---\n\nCode task.\n');

    const codeProvider = new LocalProvider(tmpDir, 'code');
    const codeTasks = await codeProvider.fetchTasks();
    assert.equal(codeTasks.length, 1);

    const nonCodeProvider = new LocalProvider(tmpDir, 'non-code');
    const nonCodeTasks = await nonCodeProvider.fetchTasks();
    assert.equal(nonCodeTasks.length, 0);
  });
});

// ─── LocalProvider.postComment ───────────────────────────────────────────────

describe('LocalProvider.postComment', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-comment-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates a session file when none exists', async () => {
    writeTask(tmpDir, 'open', 'a1b2c3d4-task.md', '---\ntitle: Task\n---\n');
    const provider = new LocalProvider(tmpDir);

    await provider.postComment('a1b2c3d4', '[aidev] Starting');

    const sessionPath = path.join(tasksRoot(tmpDir), 'open', 'a1b2c3d4-task.session.md');
    assert.ok(fs.existsSync(sessionPath));
    const content = fs.readFileSync(sessionPath, 'utf8');
    assert.ok(content.includes('[aidev] Starting'));
    assert.ok(content.includes('## aidev'));
  });

  it('appends to an existing session file', async () => {
    writeTask(tmpDir, 'open', 'a1b2c3d4-task.md', '---\ntitle: Task\n---\n');
    writeSession(tmpDir, 'open', 'a1b2c3d4-task.session.md', sampleSession);

    const provider = new LocalProvider(tmpDir);
    await provider.postComment('a1b2c3d4', '[aidev] Done!');

    const content = fs.readFileSync(
      path.join(tasksRoot(tmpDir), 'open', 'a1b2c3d4-task.session.md'),
      'utf8'
    );
    assert.ok(content.includes('[aidev] Done!'));
    assert.ok(content.includes('new auth API')); // original content preserved
  });

  it('throws when task ID is not found', async () => {
    const provider = new LocalProvider(tmpDir);
    await assert.rejects(
      () => provider.postComment('nonexistent', 'Hello'),
      /Local task not found/
    );
  });
});

// ─── LocalProvider.getComments ───────────────────────────────────────────────

describe('LocalProvider.getComments', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-getcomments-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns empty array when no session file exists', async () => {
    writeTask(tmpDir, 'open', 'a1b2c3d4-task.md', '---\ntitle: Task\n---\n');
    const provider = new LocalProvider(tmpDir);
    const comments = await provider.getComments('a1b2c3d4');
    assert.deepEqual(comments, []);
  });

  it('parses comments from session file', async () => {
    writeTask(tmpDir, 'open', 'a1b2c3d4-task.md', '---\ntitle: Task\n---\n');
    writeSession(tmpDir, 'open', 'a1b2c3d4-task.session.md', sampleSession);

    const provider = new LocalProvider(tmpDir);
    const comments = await provider.getComments('a1b2c3d4');
    assert.equal(comments.length, 2);
    assert.equal(comments[0].author, 'aidev');
    assert.equal(comments[1].author, 'david');
  });

  it('returns empty array when task ID is not found', async () => {
    const provider = new LocalProvider(tmpDir);
    const comments = await provider.getComments('nonexistent');
    assert.deepEqual(comments, []);
  });
});

// ─── LocalProvider.updateStatus ──────────────────────────────────────────────

describe('LocalProvider.updateStatus', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-status-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('moves task file to the target status folder', async () => {
    writeTask(tmpDir, 'open', 'a1b2c3d4-task.md', '---\ntitle: Task\n---\n');
    const provider = new LocalProvider(tmpDir);

    await provider.updateStatus('a1b2c3d4', 'in progress');

    assert.ok(!fs.existsSync(path.join(tasksRoot(tmpDir), 'open', 'a1b2c3d4-task.md')));
    assert.ok(fs.existsSync(path.join(tasksRoot(tmpDir), 'progress', 'a1b2c3d4-task.md')));
  });

  it('also moves the session file', async () => {
    writeTask(tmpDir, 'open', 'a1b2c3d4-task.md', '---\ntitle: Task\n---\n');
    writeSession(tmpDir, 'open', 'a1b2c3d4-task.session.md', sampleSession);
    const provider = new LocalProvider(tmpDir);

    await provider.updateStatus('a1b2c3d4', 'review');

    assert.ok(!fs.existsSync(path.join(tasksRoot(tmpDir), 'open', 'a1b2c3d4-task.session.md')));
    assert.ok(fs.existsSync(path.join(tasksRoot(tmpDir), 'review', 'a1b2c3d4-task.session.md')));
  });

  it('is a no-op when task is already in the target folder', async () => {
    writeTask(tmpDir, 'review', 'a1b2c3d4-task.md', '---\ntitle: Task\n---\n');
    const provider = new LocalProvider(tmpDir);

    await provider.updateStatus('a1b2c3d4', 'review');

    assert.ok(fs.existsSync(path.join(tasksRoot(tmpDir), 'review', 'a1b2c3d4-task.md')));
  });

  it('maps "done", "closed", "cancelled", "complete" to done folder', async () => {
    for (const status of ['done', 'closed', 'cancelled', 'complete']) {
      const id = `aa00${status.slice(0, 4)}`;
      writeTask(tmpDir, 'open', `${id}-task.md`, `---\ntitle: ${status} test\n---\n`);
      const provider = new LocalProvider(tmpDir);
      await provider.updateStatus(id, status);
      assert.ok(
        fs.existsSync(path.join(tasksRoot(tmpDir), 'done', `${id}-task.md`)),
        `Status "${status}" should map to done folder`
      );
    }
  });

  it('throws when task ID is not found', async () => {
    const provider = new LocalProvider(tmpDir);
    await assert.rejects(
      () => provider.updateStatus('nonexistent', 'done'),
      /Local task not found/
    );
  });
});

// ─── LocalProvider.createTask ────────────────────────────────────────────────

describe('LocalProvider.createTask', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-create-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates a task file in the open folder', async () => {
    const provider = new LocalProvider(tmpDir);
    const result = await provider.createTask({
      title: 'New feature',
      description: 'Build the new feature.',
      tags: ['backend'],
    });

    assert.ok(result.id);
    assert.ok(result.url.includes('.aidev'));
    assert.ok(fs.existsSync(result.url));

    const content = fs.readFileSync(result.url, 'utf8');
    const { meta, body } = parseFrontmatter(content);
    assert.equal(meta.title, 'New feature');
    assert.equal(meta.tags, 'backend');
    assert.ok(meta.created);
    assert.ok(body.includes('Build the new feature.'));
  });

  it('slugifies the title for the filename', async () => {
    const provider = new LocalProvider(tmpDir);
    const result = await provider.createTask({
      title: 'Fix Bug #123: Login Page',
      description: '',
      tags: [],
    });

    assert.ok(result.url.includes('fix-bug-123-login-page'));
  });

  it('includes priority and due_date when provided', async () => {
    const provider = new LocalProvider(tmpDir);
    const result = await provider.createTask({
      title: 'Urgent task',
      description: '',
      tags: [],
      priority: 1,
      dueDate: new Date('2026-04-01').getTime(),
    });

    const content = fs.readFileSync(result.url, 'utf8');
    const { meta } = parseFrontmatter(content);
    assert.equal(meta.priority, '1');
    assert.equal(meta.due_date, '2026-04-01');
  });

  it('new task is discoverable via fetchTasks', async () => {
    const provider = new LocalProvider(tmpDir);
    await provider.createTask({
      title: 'Discoverable task',
      description: 'Test discovery.',
      tags: ['test'],
    });

    const tasks = await provider.fetchTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].name, 'Discoverable task');
    assert.equal(tasks[0].status, 'open');
  });
});

// ─── Code / non-code mode filtering ──────────────────────────────────────────

const nonCodeTask = `---
title: Research auth providers
type: non-code
priority: 1
tags: research
created: 2026-03-12T10:00:00.000Z
---

Compare OAuth2 providers and write a recommendation.
`;

describe('LocalProvider mode filtering', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-mode-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('code-mode provider returns only code tasks (no type or type=code)', async () => {
    writeTask(tmpDir, 'open', 'aaaa0001-code-task.md', sampleTask);
    writeTask(tmpDir, 'open', 'aaaa0002-noncode-task.md', nonCodeTask);

    const provider = new LocalProvider(tmpDir, 'code');
    const tasks = await provider.fetchTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, 'aaaa0001');
  });

  it('non-code-mode provider returns only non-code tasks', async () => {
    writeTask(tmpDir, 'open', 'aaaa0001-code-task.md', sampleTask);
    writeTask(tmpDir, 'open', 'aaaa0002-noncode-task.md', nonCodeTask);

    const provider = new LocalProvider(tmpDir, 'non-code');
    const tasks = await provider.fetchTasks();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, 'aaaa0002');
    assert.equal(tasks[0].name, 'Research auth providers');
  });

  it('default mode is code — tasks without type field are included', async () => {
    writeTask(tmpDir, 'open', 'aaaa0001-task.md', '---\ntitle: Default task\n---\nBody.\n');
    const provider = new LocalProvider(tmpDir);
    const tasks = await provider.fetchTasks();
    assert.equal(tasks.length, 1);
  });

  it('non-code mode excludes tasks without type field', async () => {
    writeTask(tmpDir, 'open', 'aaaa0001-task.md', '---\ntitle: Default task\n---\nBody.\n');
    const provider = new LocalProvider(tmpDir, 'non-code');
    const tasks = await provider.fetchTasks();
    assert.equal(tasks.length, 0);
  });

  it('createTask in non-code mode sets type: non-code in frontmatter', async () => {
    const provider = new LocalProvider(tmpDir, 'non-code');
    const result = await provider.createTask({
      title: 'Research task',
      description: 'Do some research.',
      tags: ['research'],
    });

    const content = fs.readFileSync(result.url, 'utf8');
    const { meta } = parseFrontmatter(content);
    assert.equal(meta.type, 'non-code');
  });

  it('createTask in code mode does not set type field', async () => {
    const provider = new LocalProvider(tmpDir, 'code');
    const result = await provider.createTask({
      title: 'Code task',
      description: 'Fix something.',
      tags: [],
    });

    const content = fs.readFileSync(result.url, 'utf8');
    const { meta } = parseFrontmatter(content);
    assert.ok(!('type' in meta), 'code tasks should not have a type field');
  });

  it('non-code task created by non-code provider is discoverable by non-code provider only', async () => {
    const codeProvider = new LocalProvider(tmpDir, 'code');
    const nonCodeProvider = new LocalProvider(tmpDir, 'non-code');

    await nonCodeProvider.createTask({
      title: 'Research task',
      description: 'Research only.',
      tags: [],
    });

    const codeTasks = await codeProvider.fetchTasks();
    const nonCodeTasks = await nonCodeProvider.fetchTasks();

    assert.equal(codeTasks.length, 0);
    assert.equal(nonCodeTasks.length, 1);
    assert.equal(nonCodeTasks[0].name, 'Research task');
  });

  it('mode filtering works across all status folders', async () => {
    writeTask(tmpDir, 'open', 'aaaa0001-code.md', '---\ntitle: Code open\n---\n');
    writeTask(tmpDir, 'open', 'aaaa0002-noncode.md', '---\ntitle: NC open\ntype: non-code\n---\n');
    writeTask(tmpDir, 'pending', 'aaaa0003-code.md', '---\ntitle: Code pending\n---\n');
    writeTask(tmpDir, 'progress', 'aaaa0004-noncode.md', '---\ntitle: NC progress\ntype: non-code\n---\n');

    const codeProvider = new LocalProvider(tmpDir, 'code');
    const nonCodeProvider = new LocalProvider(tmpDir, 'non-code');

    const codeTasks = await codeProvider.fetchTasks();
    const nonCodeTasks = await nonCodeProvider.fetchTasks();

    assert.equal(codeTasks.length, 2);
    assert.equal(nonCodeTasks.length, 2);
    assert.ok(codeTasks.every((t) => !t.name.startsWith('NC')));
    assert.ok(nonCodeTasks.every((t) => t.name.startsWith('NC')));
  });
});

// ─── Consult mode filtering ───────────────────────────────────────────────────

describe('LocalProvider consult mode', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-consult-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns only pending tasks with the consult tag', async () => {
    writeTask(tmpDir, 'pending', 'aaaa0001-consult.md', `---
title: Need consumer perspective
tags: qelos, isaac-consult
---

Describe repro from isaac side.`);
    writeTask(tmpDir, 'open', 'aaaa0002-open.md', `---
title: Open with consult tag
tags: isaac-consult
---

Should not appear — not pending.`);
    writeTask(tmpDir, 'pending', 'aaaa0003-other.md', `---
title: Pending without consult tag
tags: qelos
---

No consult tag.`);

    const provider = new LocalProvider(tmpDir, 'consult', 'isaac-consult');
    const tasks = await provider.fetchTasks();

    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].name, 'Need consumer perspective');
    assert.equal(tasks[0].status, 'pending');
  });

  it('removeTag and addTag update frontmatter tags', async () => {
    writeTask(tmpDir, 'pending', 'bbbb0001-consult.md', `---
title: Consult task
tags: isaac-consult
---

Body.`);

    const provider = new LocalProvider(tmpDir, 'consult', 'isaac-consult');
    const tasks = await provider.fetchTasks();
    assert.equal(tasks.length, 1);

    await provider.removeTag!(tasks[0].id, 'isaac-consult');
    await provider.addTag!(tasks[0].id, 'isaac-consulted');

    const updated = await provider.fetchTasks();
    assert.equal(updated.length, 0);

    const filePath = path.join(tasksRoot(tmpDir), 'pending', 'bbbb0001-consult.md');
    const { meta } = parseFrontmatter(fs.readFileSync(filePath, 'utf8'));
    assert.equal(meta.tags, 'isaac-consulted');
  });
});

// ─── LocalProvider.deleteTask ────────────────────────────────────────────────

describe('LocalProvider.deleteTask', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-delete-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('removes the task file and its session file', async () => {
    writeTask(tmpDir, 'open', 'a1b2c3d4-task.md', sampleTask);
    writeSession(tmpDir, 'open', 'a1b2c3d4-task.session.md', sampleSession);
    const provider = new LocalProvider(tmpDir);

    await provider.deleteTask('a1b2c3d4');

    assert.ok(!fs.existsSync(path.join(tasksRoot(tmpDir), 'open', 'a1b2c3d4-task.md')));
    assert.ok(!fs.existsSync(path.join(tasksRoot(tmpDir), 'open', 'a1b2c3d4-task.session.md')));
  });

  it('removes the task file when no session file exists', async () => {
    writeTask(tmpDir, 'open', 'a1b2c3d4-task.md', sampleTask);
    const provider = new LocalProvider(tmpDir);

    await assert.doesNotReject(() => provider.deleteTask('a1b2c3d4'));
    assert.ok(!fs.existsSync(path.join(tasksRoot(tmpDir), 'open', 'a1b2c3d4-task.md')));
  });

  it('throws when task ID is not found', async () => {
    const provider = new LocalProvider(tmpDir);
    await assert.rejects(
      () => provider.deleteTask('nonexistent'),
      /Local task not found/
    );
  });
});

// ─── LocalProvider.fetchTaskById ─────────────────────────────────────────────

describe('LocalProvider.fetchTaskById', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-fetchbyid-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns a fully-populated task when found', async () => {
    writeTask(tmpDir, 'progress', 'a1b2c3d4-fix-login-bug.md', sampleTask);
    const provider = new LocalProvider(tmpDir);

    const task = await provider.fetchTaskById('a1b2c3d4');

    assert.ok(task);
    assert.equal(task!.id, 'a1b2c3d4');
    assert.equal(task!.name, 'Fix login bug');
    assert.equal(task!.status, 'in progress');
    assert.deepEqual(task!.tags, ['frontend', 'auth']);
    assert.equal(task!.priority, 2);
    assert.ok(task!.description.includes('login form'));
    assert.ok(task!.url.includes('a1b2c3d4-fix-login-bug.md'));
  });

  it('returns null when task ID is not found', async () => {
    const provider = new LocalProvider(tmpDir);
    const task = await provider.fetchTaskById('nonexistent');
    assert.equal(task, null);
  });
});

// ─── Full lifecycle ──────────────────────────────────────────────────────────

describe('LocalProvider full lifecycle', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-lifecycle-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('create → comment → updateStatus → getComments round-trip', async () => {
    const provider = new LocalProvider(tmpDir);

    const { id } = await provider.createTask({
      title: 'Lifecycle test',
      description: 'Test the full lifecycle.',
      tags: ['test'],
    });

    await provider.postComment(id, '[aidev] Starting implementation');
    await provider.updateStatus(id, 'in progress');

    let tasks = await provider.fetchTasks();
    const task = tasks.find((t) => t.id === id);
    assert.ok(task);
    assert.equal(task!.status, 'in progress');

    const comments = await provider.getComments(id);
    assert.equal(comments.length, 1);
    assert.ok(comments[0].text.includes('[aidev] Starting'));

    await provider.postComment(id, '[aidev] Implementation complete!');
    await provider.updateStatus(id, 'review');

    tasks = await provider.fetchTasks();
    const updated = tasks.find((t) => t.id === id);
    assert.equal(updated!.status, 'review');

    const allComments = await provider.getComments(id);
    assert.equal(allComments.length, 2);
  });
});

// ─── createProvider baseDir ──────────────────────────────────────────────────
// The dashboard server runs from its own package folder, so it must be able to
// point the local provider at the project directory instead of process.cwd().

describe('createProvider (local) baseDir', () => {
  it('reads tasks from the given baseDir, not process.cwd()', async () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-project-'));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-cwd-'));
    const origCwd = process.cwd();
    try {
      ensureTaskFolders(project);
      writeTask(project, 'open', 'abc123-hello.md', '---\ntitle: Hello\n---\nBody');
      process.chdir(elsewhere);
      const provider = createProvider({ provider: 'local' } as Config, undefined, project);
      const tasks = await provider.fetchTasks();
      assert.deepEqual(tasks.map((t) => t.name), ['Hello']);
      // And it must not scaffold task folders in the unrelated working directory.
      assert.equal(fs.existsSync(path.join(elsewhere, '.aidev')), false);
    } finally {
      process.chdir(origCwd);
      fs.rmSync(project, { recursive: true, force: true });
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('still defaults to process.cwd() when no baseDir is given', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-default-'));
    const origCwd = process.cwd();
    try {
      process.chdir(dir);
      createProvider({ provider: 'local' } as Config);
      assert.equal(fs.existsSync(path.join(fs.realpathSync(dir), '.aidev', 'tasks', 'open')), true);
    } finally {
      process.chdir(origCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('LocalProvider task ids', () => {
  for (const filename of ['demo1-add-hello.md', 'a1b2-add-hello.md', 'hello.md']) {
    it(`finds ${filename} again by the id it lists`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-local-id-'));
      try {
        ensureTaskFolders(dir);
        writeTask(dir, 'open', filename, sampleTask);
        const provider = new LocalProvider(dir);
        const [task] = await provider.fetchTasks();

        await provider.updateStatus(task.id, 'in progress');

        assert.equal((await provider.fetchTaskById(task.id))?.status, 'in progress');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
