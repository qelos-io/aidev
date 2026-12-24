import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as dotenv from 'dotenv';
import { envVal, renderEnv, ensureGitignore, ensureCursorignore, ensureHooksBoilerplate, getWindowsCursorInitMessage, isAidevAssetsGitignored, isolationDefault, preservedEnvLines, isolationKeyHints, envScript, Answers } from '../commands/init';
import { MCP_GITIGNORE_RULES } from '../mcp';

// ─── envVal ──────────────────────────────────────────────────────────────────

describe('envVal', () => {
  it('returns plain value unchanged', () => {
    assert.equal(envVal('simple'), 'simple');
  });

  it('wraps values containing spaces in double quotes', () => {
    assert.equal(envVal('in review'), '"in review"');
  });

  it('wraps values containing # in double quotes', () => {
    assert.equal(envVal('hello#comment'), '"hello#comment"');
  });

  it('wraps values containing single quotes', () => {
    assert.equal(envVal("it's"), `"it's"`);
  });

  it('escapes existing double quotes inside the value', () => {
    assert.equal(envVal('say "hi"'), '"say \\"hi\\""');
  });

  it('returns empty string unchanged', () => {
    assert.equal(envVal(''), '');
  });
});

// ─── renderEnv ───────────────────────────────────────────────────────────────

const baseAnswers: Answers = {
  provider: 'clickup',
  clickupApiKey: 'pk_abc123',
  clickupTeamId: 'team_456',
  clickupTag: 'myproject',
  clickupPendingStatus: 'pending',
  clickupInReviewStatus: 'review',
  jiraBaseUrl: '',
  jiraEmail: '',
  jiraApiToken: '',
  jiraProject: '',
  jiraLabel: '',
  jiraPendingStatus: '',
  jiraInReviewStatus: '',
  linearApiKey: '',
  linearTeamId: '',
  linearLabel: '',
  linearPendingStatus: '',
  linearInReviewStatus: '',
  mondayApiToken: '',
  mondayBoardId: '',
  mondayStatusColumnId: 'status',
  mondayGroupId: '',
  trelloApiKey: '',
  trelloToken: '',
  trelloBoardId: '',
  trelloLabel: '',
  trelloOpenList: 'To Do',
  trelloPendingList: 'Blocked',
  trelloInProgressList: 'Doing',
  trelloInReviewList: 'In Review',
  trelloOpenStatus: '',
  trelloPendingStatus: '',
  trelloInReviewStatus: '',
  nonCodeTag: '',
  nonCodeClickupTeamId: '',
  nonCodeJiraProject: '',
  nonCodeLinearTeamId: '',
  assigneeTag: '',
  gitRemote: 'origin',
  githubBaseBranch: 'main',
  githubRepo: 'owner/repo',
  agents: 'claude,cursor',
  devNotesMode: 'smart',
  triggerWord: 'aidev-continue',
  thinkingTag: '',
  planningTag: '',
  commentPrefix: '[aidev]',
  aidevEnvExtend: '',
  acceptedTag: '',
  autoApprove: false,
  doneStatus: '',
  agentReviewTag: '',
  autoReview: false,
  anthropicApiKey: '',
  anthropicBaseUrl: '',
  claudeModel: '',
  anthropicModel: '',
  safeMode: true,
  mcpJsonPath: '',
  betterMcp: false,
  betterMcpConfigPath: '',
};

describe('renderEnv', () => {
  it('writes non-empty values', () => {
    const out = renderEnv(baseAnswers);
    assert.ok(out.includes('CLICKUP_API_KEY=pk_abc123'));
    assert.ok(out.includes('CLICKUP_TEAM_ID=team_456'));
    assert.ok(out.includes('CLICKUP_TAG=myproject'));
    assert.ok(out.includes('AGENTS=claude,cursor'));
    assert.ok(out.includes('GITHUB_REPO=owner/repo'));
  });

  it('omits empty optional values', () => {
    const out = renderEnv(baseAnswers);
    assert.ok(!out.includes('ASSIGNEE_TAG'));
  });

  it('quotes status values that contain spaces', () => {
    const out = renderEnv({ ...baseAnswers, clickupInReviewStatus: 'in review' });
    assert.ok(out.includes('CLICKUP_IN_REVIEW_STATUS="in review"'));
  });

  it('quotes pending status if it has spaces', () => {
    const out = renderEnv({ ...baseAnswers, clickupPendingStatus: 'needs info' });
    assert.ok(out.includes('CLICKUP_PENDING_STATUS="needs info"'));
  });

  it('includes comment before AGENTS', () => {
    const out = renderEnv(baseAnswers);
    assert.ok(out.includes('# Agents to use'));
  });

  it('includes default AIDEV_HOOKS_PATH', () => {
    const out = renderEnv(baseAnswers);
    assert.ok(out.includes('AIDEV_HOOKS_PATH=.aidev/aidev.hooks.ts'));
  });

  it('writes AIDEV_SAFE_MODE defaulting to true', () => {
    const out = renderEnv(baseAnswers);
    assert.ok(out.includes('AIDEV_SAFE_MODE=true'));
    assert.ok(out.includes('.aidev/assets/secrets/'));
  });

  it('writes AIDEV_SAFE_MODE=false when disabled', () => {
    const out = renderEnv({ ...baseAnswers, safeMode: false });
    assert.ok(out.includes('AIDEV_SAFE_MODE=false'));
  });

  it('includes ACCEPTED_TAG and DONE_STATUS when set', () => {
    const out = renderEnv({ ...baseAnswers, acceptedTag: 'accepted', doneStatus: 'done' });
    assert.ok(out.includes('ACCEPTED_TAG=accepted'));
    assert.ok(out.includes('DONE_STATUS=done'));
  });

  it('writes AUTO_APPROVE=false by default', () => {
    const out = renderEnv(baseAnswers);
    assert.ok(out.includes('AUTO_APPROVE=false'));
  });

  it('writes AUTO_APPROVE=true when enabled', () => {
    const out = renderEnv({ ...baseAnswers, autoApprove: true });
    assert.ok(out.includes('AUTO_APPROVE=true'));
  });

  it('includes AGENT_REVIEW_TAG and AUTO_REVIEW when set', () => {
    const out = renderEnv({
      ...baseAnswers,
      agentReviewTag: 'agent-review',
      autoReview: true,
    });
    assert.ok(out.includes('AGENT_REVIEW_TAG=agent-review'));
    assert.ok(out.includes('AUTO_REVIEW=true'));
  });

  it('writes AUTO_REVIEW=false when disabled', () => {
    const out = renderEnv({ ...baseAnswers, agentReviewTag: 'review', autoReview: false });
    assert.ok(out.includes('AGENT_REVIEW_TAG=review'));
    assert.ok(out.includes('AUTO_REVIEW=false'));
  });

  it('renders PLANNING_TAG with the configured value', () => {
    const out = renderEnv({ ...baseAnswers, planningTag: 'planning' });
    assert.ok(out.includes('PLANNING_TAG=planning'));
    assert.ok(out.includes('# PLANNING_TAG'));
  });

  it('renders a custom PLANNING_TAG value', () => {
    const out = renderEnv({ ...baseAnswers, planningTag: 'breakdown' });
    assert.ok(out.includes('PLANNING_TAG=breakdown'));
  });

  it('omits GITHUB_REPO when empty', () => {
    const out = renderEnv({ ...baseAnswers, githubRepo: '' });
    assert.ok(!out.includes('GITHUB_REPO'));
  });

  it('omits AIDEV_ENV_EXTEND when empty', () => {
    const out = renderEnv({ ...baseAnswers, aidevEnvExtend: '' });
    assert.ok(!out.includes('AIDEV_ENV_EXTEND'));
  });

  it('includes AIDEV_ENV_EXTEND at the top when set', () => {
    const out = renderEnv({ ...baseAnswers, aidevEnvExtend: '/home/user/.aidev.global' });
    assert.ok(out.includes('AIDEV_ENV_EXTEND=/home/user/.aidev.global'));
    // must appear before provider config
    const extIdx = out.indexOf('AIDEV_ENV_EXTEND');
    const provIdx = out.indexOf('PROVIDER=');
    assert.ok(extIdx < provIdx, 'AIDEV_ENV_EXTEND should appear before PROVIDER');
  });

  it('includes a descriptive comment before AIDEV_ENV_EXTEND when set', () => {
    const out = renderEnv({ ...baseAnswers, aidevEnvExtend: '/home/user/.aidev.global' });
    assert.ok(out.includes('# Global env base'));
  });
});

// ─── renderEnv Anthropic SDK runner ──────────────────────────────────────────

describe('renderEnv anthropic-sdk runner', () => {
  it('writes ANTHROPIC_API_KEY and ANTHROPIC_MODEL when anthropic-sdk is in AGENTS', () => {
    const out = renderEnv({
      ...baseAnswers,
      agents: 'anthropic-sdk,claude',
      anthropicApiKey: 'sk-ant-key-1',
      anthropicModel: 'claude-opus-4-6',
    });
    assert.ok(out.includes('AGENTS=anthropic-sdk,claude'));
    assert.ok(out.includes('ANTHROPIC_API_KEY=sk-ant-key-1'));
    assert.ok(out.includes('ANTHROPIC_MODEL=claude-opus-4-6'));
  });

  it('writes ANTHROPIC_BASE_URL when set, otherwise leaves a commented placeholder', () => {
    const withBase = renderEnv({
      ...baseAnswers,
      agents: 'anthropic-sdk',
      anthropicApiKey: 'sk',
      anthropicBaseUrl: 'https://proxy.example.com',
      anthropicModel: 'claude-opus-4-6',
    });
    assert.ok(withBase.includes('ANTHROPIC_BASE_URL=https://proxy.example.com'));

    const withoutBase = renderEnv({
      ...baseAnswers,
      agents: 'anthropic-sdk',
      anthropicApiKey: 'sk',
      anthropicModel: 'claude-opus-4-6',
    });
    assert.ok(!/^ANTHROPIC_BASE_URL=/m.test(withoutBase));
    assert.ok(withoutBase.includes('# ANTHROPIC_BASE_URL'));
  });

  it('defaults ANTHROPIC_MODEL to claude-opus-4-6 when blank', () => {
    const out = renderEnv({
      ...baseAnswers,
      agents: 'anthropic-sdk',
      anthropicApiKey: 'sk',
      anthropicModel: '',
    });
    assert.ok(out.includes('ANTHROPIC_MODEL=claude-opus-4-6'));
  });

  it('quotes a comma-containing ANTHROPIC_API_KEY value so dotenv keeps it as one entry', () => {
    const out = renderEnv({
      ...baseAnswers,
      agents: 'anthropic-sdk',
      anthropicApiKey: 'sk-1,sk-2,sk-3',
      anthropicModel: 'claude-opus-4-6',
    });
    // commas don't trigger envVal's quoting (only whitespace/quotes/#), so a raw line is fine
    const parsed = dotenv.parse(out);
    assert.equal(parsed.ANTHROPIC_API_KEY, 'sk-1,sk-2,sk-3');
  });

  it('omits Anthropic SDK keys when anthropic-sdk is not in AGENTS', () => {
    const out = renderEnv({ ...baseAnswers, agents: 'cursor' });
    assert.ok(!out.includes('ANTHROPIC_API_KEY'));
    assert.ok(!out.includes('ANTHROPIC_MODEL'));
    assert.ok(!out.includes('ANTHROPIC_BASE_URL'));
  });

  it('round-trips Anthropic SDK config through parse + re-render', () => {
    const answers: Answers = {
      ...baseAnswers,
      agents: 'anthropic-sdk,claude',
      anthropicApiKey: 'sk-1,sk-2',
      anthropicBaseUrl: 'https://proxy.example.com',
      anthropicModel: 'claude-opus-4-6',
      claudeModel: 'opusplan',
    };
    const first = renderEnv(answers);
    const parsed = dotenv.parse(first);
    assert.equal(parsed.ANTHROPIC_API_KEY, 'sk-1,sk-2');
    assert.equal(parsed.ANTHROPIC_BASE_URL, 'https://proxy.example.com');
    assert.equal(parsed.ANTHROPIC_MODEL, 'claude-opus-4-6');
    assert.equal(parsed.CLAUDE_MODEL, 'opusplan');
    const second = renderEnv(answersFromParsed(parsed));
    assert.equal(second, first);
  });
});

describe('renderEnv claude CLI runner', () => {
  it('writes CLAUDE_MODEL defaulting to opusplan when claude is in AGENTS', () => {
    const out = renderEnv({ ...baseAnswers, agents: 'claude,cursor', claudeModel: '' });
    assert.ok(out.includes('CLAUDE_MODEL=opusplan'));
  });

  it('writes a custom CLAUDE_MODEL when set', () => {
    const out = renderEnv({
      ...baseAnswers,
      agents: 'claude',
      claudeModel: 'claude-sonnet-4-6',
    });
    assert.ok(out.includes('CLAUDE_MODEL=claude-sonnet-4-6'));
  });

  it('omits CLAUDE_MODEL when claude is not in AGENTS', () => {
    const out = renderEnv({ ...baseAnswers, agents: 'cursor,codex' });
    assert.ok(!out.includes('CLAUDE_MODEL'));
  });
});

// ─── renderEnv local provider ─────────────────────────────────────────────────

describe('renderEnv local provider', () => {
  it('writes PROVIDER=local with comment about .aidev/tasks', () => {
    const out = renderEnv({ ...baseAnswers, provider: 'local' });
    assert.ok(out.includes('PROVIDER=local'));
    assert.ok(out.includes('.aidev/tasks'));
  });

  it('does not include ClickUp or Jira keys for local provider', () => {
    const out = renderEnv({ ...baseAnswers, provider: 'local' });
    assert.ok(!out.includes('CLICKUP_API_KEY'));
    assert.ok(!out.includes('JIRA_BASE_URL'));
  });
});

describe('renderEnv monday provider', () => {
  it('writes PROVIDER=monday and Monday keys', () => {
    const out = renderEnv({
      ...baseAnswers,
      provider: 'monday',
      mondayApiToken: 'tok',
      mondayBoardId: '123',
      mondayStatusColumnId: 'status',
      mondayGroupId: 'grp',
      clickupPendingStatus: 'Working on it',
      clickupInReviewStatus: 'Done',
    });
    assert.ok(out.includes('PROVIDER=monday'));
    assert.ok(out.includes('MONDAY_API_TOKEN=tok'));
    assert.ok(out.includes('MONDAY_BOARD_ID=123'));
    assert.ok(out.includes('CLICKUP_PENDING_STATUS='));
    assert.ok(out.includes('CLICKUP_IN_REVIEW_STATUS='));
  });

  it('still includes shared config (AGENTS, GIT_REMOTE, etc.)', () => {
    const out = renderEnv({
      ...baseAnswers,
      provider: 'monday',
      mondayApiToken: 'x',
      mondayBoardId: '1',
      mondayStatusColumnId: 'status',
      mondayGroupId: '',
    });
    assert.ok(out.includes('AGENTS=claude,cursor'));
    assert.ok(out.includes('GIT_REMOTE=origin'));
    assert.ok(out.includes('GITHUB_BASE_BRANCH=main'));
  });
});

// ─── getWindowsCursorInitMessage ──────────────────────────────────────────────

describe('getWindowsCursorInitMessage', () => {
  const winNoAgent = { isWindows: true, commandExists: (_: string) => false };
  const winWithAgent = { isWindows: true, commandExists: (c: string) => c === 'agent' };
  const notWin = { isWindows: false, commandExists: (_: string) => false };

  it('returns null when not Windows', () => {
    assert.equal(getWindowsCursorInitMessage('cursor,claude', notWin), null);
  });

  it('returns null when cursor not in agents list', () => {
    assert.equal(getWindowsCursorInitMessage('claude,devin', winNoAgent), null);
  });

  it('returns null when Windows and agent exists', () => {
    assert.equal(getWindowsCursorInitMessage('cursor,claude', winWithAgent), null);
  });

  it('returns message when Windows, cursor in list, and agent missing', () => {
    const msg = getWindowsCursorInitMessage('cursor,claude', winNoAgent);
    assert.ok(msg !== null);
    assert.ok(msg!.includes('Windows: Cursor Agent CLI'));
    assert.ok(msg!.includes('cursor.com/install?win32=true'));
    assert.ok(msg!.includes('iex'));
    assert.ok(msg!.includes('agent --version'));
  });

  it('handles agents string with spaces', () => {
    const msg = getWindowsCursorInitMessage('claude , cursor , devin', winNoAgent);
    assert.ok(msg !== null);
    assert.ok(msg!.includes('cursor.com/install'));
  });
});

// ─── existing env round-trip (edit flow) ─────────────────────────────────────
//
// Core guarantee: when the user presses Enter for every prompt during a
// re-edit, the written .env.aidev must be byte-for-byte identical to the
// original.  We verify this by:
//   1. renderEnv(answers) → parse with dotenv → feed parsed values back in →
//      renderEnv again → assert equal.
// This mirrors exactly what initCommand does: it reads the file with
// dotenv.parse() and uses the result as the `defaultVal` for each prompt.

/** Reconstruct an Answers object from a dotenv-parsed record (same logic as initCommand). */
function answersFromParsed(p: Record<string, string>, folderName = 'myproject'): Answers {
  return {
    provider: (p.PROVIDER || 'clickup') as Answers['provider'],
    aidevEnvExtend: p.AIDEV_ENV_EXTEND || '',
    clickupApiKey: p.CLICKUP_API_KEY || '',
    clickupTeamId: p.CLICKUP_TEAM_ID || '',
    clickupTag: p.CLICKUP_TAG || folderName,
    clickupPendingStatus: p.CLICKUP_PENDING_STATUS || 'pending',
    clickupInReviewStatus: p.CLICKUP_IN_REVIEW_STATUS || 'review',
    jiraBaseUrl: p.JIRA_BASE_URL || '',
    jiraEmail: p.JIRA_EMAIL || '',
    jiraApiToken: p.JIRA_API_TOKEN || '',
    jiraProject: p.JIRA_PROJECT || '',
    jiraLabel: p.JIRA_LABEL || folderName,
    jiraPendingStatus: p.JIRA_PENDING_STATUS || 'To Do',
    jiraInReviewStatus: p.JIRA_IN_REVIEW_STATUS || 'In Review',
    linearApiKey: p.LINEAR_API_KEY || '',
    linearTeamId: p.LINEAR_TEAM_ID || '',
    linearLabel: p.LINEAR_LABEL || folderName,
    linearPendingStatus: p.LINEAR_PENDING_STATUS || 'Pending',
    linearInReviewStatus: p.LINEAR_IN_REVIEW_STATUS || 'In Review',
    mondayApiToken: p.MONDAY_API_TOKEN || '',
    mondayBoardId: p.MONDAY_BOARD_ID || '',
    mondayStatusColumnId: p.MONDAY_STATUS_COLUMN_ID || 'status',
    mondayGroupId: p.MONDAY_GROUP_ID || '',
    trelloApiKey: p.TRELLO_API_KEY || '',
    trelloToken: p.TRELLO_TOKEN || '',
    trelloBoardId: p.TRELLO_BOARD_ID || '',
    trelloLabel: p.TRELLO_LABEL || folderName,
    trelloOpenList: p.TRELLO_OPEN_LIST || 'To Do',
    trelloPendingList: p.TRELLO_PENDING_LIST || 'Blocked',
    trelloInProgressList: p.TRELLO_IN_PROGRESS_LIST || 'Doing',
    trelloInReviewList: p.TRELLO_IN_REVIEW_LIST || 'In Review',
    trelloOpenStatus: p.TRELLO_OPEN_STATUS || '',
    trelloPendingStatus: p.TRELLO_PENDING_STATUS || '',
    trelloInReviewStatus: p.TRELLO_IN_REVIEW_STATUS || '',
    nonCodeTag: p.NON_CODE_TAG || '',
    nonCodeClickupTeamId: p.NON_CODE_CLICKUP_TEAM_ID || '',
    nonCodeJiraProject: p.NON_CODE_JIRA_PROJECT || '',
    nonCodeLinearTeamId: p.NON_CODE_LINEAR_TEAM_ID || '',
    assigneeTag: p.ASSIGNEE_TAG || '',
    gitRemote: p.GIT_REMOTE || 'origin',
    githubBaseBranch: p.GITHUB_BASE_BRANCH || 'main',
    githubRepo: p.GITHUB_REPO || '',
    agents: p.AGENTS || '',
    anthropicApiKey: p.ANTHROPIC_API_KEY || '',
    anthropicBaseUrl: p.ANTHROPIC_BASE_URL || '',
    anthropicModel: p.ANTHROPIC_MODEL || '',
    claudeModel: p.CLAUDE_MODEL || '',
    devNotesMode: p.DEV_NOTES_MODE || 'smart',
    triggerWord: p.AIDEV_TRIGGER_WORD || 'aidev-continue',
    thinkingTag: p.THINKING_TAG || '',
    planningTag: p.PLANNING_TAG || '',
    commentPrefix: p.AIDEV_COMMENT_PREFIX || '[aidev-$PROJECT_NAME]',
    acceptedTag: p.ACCEPTED_TAG || '',
    autoApprove: ['true', '1', 'yes'].includes((p.AUTO_APPROVE || '').trim().toLowerCase()),
    doneStatus: p.DONE_STATUS || '',
    agentReviewTag: p.AGENT_REVIEW_TAG || '',
    autoReview: ['true', '1', 'yes'].includes((p.AUTO_REVIEW || '').trim().toLowerCase()),
    safeMode: !['false', '0', 'no'].includes((p.AIDEV_SAFE_MODE || '').trim().toLowerCase()),
    mcpJsonPath: p.MCP_JSON_PATH || '',
    betterMcp: ['true', '1', 'yes'].includes((p.BETTER_MCP || '').trim().toLowerCase()),
    betterMcpConfigPath: p.BETTER_MCP_CONFIG_PATH || '',
  };
}

describe('existing env round-trip (edit flow)', () => {
  it('dotenv.parse recovers all ClickUp field values from rendered output', () => {
    const out = renderEnv(baseAnswers);
    const p = dotenv.parse(out);
    assert.equal(p.PROVIDER, 'clickup');
    assert.equal(p.CLICKUP_API_KEY, 'pk_abc123');
    assert.equal(p.CLICKUP_TEAM_ID, 'team_456');
    assert.equal(p.CLICKUP_TAG, 'myproject');
    assert.equal(p.CLICKUP_PENDING_STATUS, 'pending');
    assert.equal(p.CLICKUP_IN_REVIEW_STATUS, 'review');
    assert.equal(p.GIT_REMOTE, 'origin');
    assert.equal(p.GITHUB_BASE_BRANCH, 'main');
    assert.equal(p.GITHUB_REPO, 'owner/repo');
    assert.equal(p.AGENTS, 'claude,cursor');
    assert.equal(p.DEV_NOTES_MODE, 'smart');
    assert.equal(p.AIDEV_TRIGGER_WORD, 'aidev-continue');
    assert.equal(p.AIDEV_HOOKS_PATH, '.aidev/aidev.hooks.ts');
  });

  it('re-rendering ClickUp answers with parsed values produces identical output', () => {
    const first = renderEnv(baseAnswers);
    const second = renderEnv(answersFromParsed(dotenv.parse(first)));
    assert.equal(second, first);
  });

  it('re-rendering Jira answers with parsed values produces identical output', () => {
    const jiraAnswers: Answers = {
      ...baseAnswers,
      provider: 'jira',
      clickupApiKey: '',
      clickupTeamId: '',
      clickupTag: '',
      clickupPendingStatus: '',
      clickupInReviewStatus: '',
      jiraBaseUrl: 'https://acme.atlassian.net',
      jiraEmail: 'dev@acme.com',
      jiraApiToken: 'tok_secret',
      jiraProject: 'PROJ',
      jiraLabel: 'aidev',
      jiraPendingStatus: 'To Do',
      jiraInReviewStatus: 'In Review',
    };
    const first = renderEnv(jiraAnswers);
    const second = renderEnv(answersFromParsed(dotenv.parse(first)));
    assert.equal(second, first);
  });

  it('re-rendering Monday answers with parsed values produces identical output', () => {
    const mondayAnswers: Answers = {
      ...baseAnswers,
      provider: 'monday',
      clickupApiKey: '',
      clickupTeamId: '',
      clickupTag: '',
      mondayApiToken: 'token123',
      mondayBoardId: '123456',
      mondayStatusColumnId: 'status',
      mondayGroupId: 'topics',
      clickupPendingStatus: 'Working on it',
      clickupInReviewStatus: 'Done',
    };
    const first = renderEnv(mondayAnswers);
    const second = renderEnv(answersFromParsed(dotenv.parse(first)));
    assert.equal(second, first);
  });

  it('quoted values (spaces) survive parse → re-render', () => {
    const answers: Answers = {
      ...baseAnswers,
      clickupPendingStatus: 'needs info',
      clickupInReviewStatus: 'in review',
    };
    const first = renderEnv(answers);
    const parsed = dotenv.parse(first);
    // dotenv strips quotes — parsed values should be plain strings
    assert.equal(parsed.CLICKUP_PENDING_STATUS, 'needs info');
    assert.equal(parsed.CLICKUP_IN_REVIEW_STATUS, 'in review');
    const second = renderEnv(answersFromParsed(parsed));
    assert.equal(second, first);
  });

  it('AIDEV_ENV_EXTEND survives parse → re-render', () => {
    const answers: Answers = { ...baseAnswers, aidevEnvExtend: '/home/user/.aidev.global' };
    const first = renderEnv(answers);
    const second = renderEnv(answersFromParsed(dotenv.parse(first)));
    assert.equal(second, first);
  });

  it('assigneeTag survives parse → re-render', () => {
    const answers: Answers = { ...baseAnswers, assigneeTag: 'alice <alice@example.com>' };
    const first = renderEnv(answers);
    const parsed = dotenv.parse(first);
    assert.equal(parsed.ASSIGNEE_TAG, 'alice <alice@example.com>');
    const second = renderEnv(answersFromParsed(parsed));
    assert.equal(second, first);
  });

  it('changing one field during edit leaves all others unchanged', () => {
    const first = renderEnv(baseAnswers);
    const parsed = dotenv.parse(first);
    // Simulate user typing a new value only for CLICKUP_TAG
    const editedAnswers = answersFromParsed(parsed);
    editedAnswers.clickupTag = 'new-tag';
    const second = renderEnv(editedAnswers);

    const p2 = dotenv.parse(second);
    assert.equal(p2.CLICKUP_TAG, 'new-tag');
    // Everything else unchanged
    assert.equal(p2.CLICKUP_API_KEY, parsed.CLICKUP_API_KEY);
    assert.equal(p2.CLICKUP_TEAM_ID, parsed.CLICKUP_TEAM_ID);
    assert.equal(p2.AGENTS, parsed.AGENTS);
    assert.equal(p2.GIT_REMOTE, parsed.GIT_REMOTE);
    assert.equal(p2.GITHUB_BASE_BRANCH, parsed.GITHUB_BASE_BRANCH);
  });

  it('THINKING_TAG survives parse → re-render when set', () => {
    const answers: Answers = { ...baseAnswers, thinkingTag: 'think' };
    const first = renderEnv(answers);
    const parsed = dotenv.parse(first);
    assert.equal(parsed.THINKING_TAG, 'think');
    const second = renderEnv(answersFromParsed(parsed));
    assert.equal(second, first);
  });

  it('PLANNING_TAG survives parse → re-render when set', () => {
    const answers: Answers = { ...baseAnswers, planningTag: 'plan' };
    const first = renderEnv(answers);
    const parsed = dotenv.parse(first);
    assert.equal(parsed.PLANNING_TAG, 'plan');
    const second = renderEnv(answersFromParsed(parsed));
    assert.equal(second, first);
  });

  it('empty optional fields are absent from parsed output (no stale keys)', () => {
    const out = renderEnv(baseAnswers); // assigneeTag='', thinkingTag='', planningTag='', aidevEnvExtend='', nonCodeTag=''
    const p = dotenv.parse(out);
    assert.ok(!('ASSIGNEE_TAG' in p), 'ASSIGNEE_TAG should be absent when empty');
    assert.ok(!('AIDEV_ENV_EXTEND' in p), 'AIDEV_ENV_EXTEND should be absent when empty');
    assert.ok(!('THINKING_TAG' in p), 'THINKING_TAG should be absent when empty');
    assert.ok(!('PLANNING_TAG' in p), 'PLANNING_TAG should be absent when empty');
    assert.ok(!('NON_CODE_TAG' in p), 'NON_CODE_TAG should be absent when empty');
    assert.ok(!('NON_CODE_CLICKUP_TEAM_ID' in p), 'NON_CODE_CLICKUP_TEAM_ID should be absent when empty');
    assert.ok(!('NON_CODE_JIRA_PROJECT' in p), 'NON_CODE_JIRA_PROJECT should be absent when empty');
    assert.ok(!('NON_CODE_LINEAR_TEAM_ID' in p), 'NON_CODE_LINEAR_TEAM_ID should be absent when empty');
  });
});

// ─── non-code tag fields ──────────────────────────────────────────────────────

describe('renderEnv non-code fields', () => {
  it('includes NON_CODE_TAG when set', () => {
    const out = renderEnv({ ...baseAnswers, nonCodeTag: 'non-code' });
    assert.ok(out.includes('NON_CODE_TAG=non-code'));
  });

  it('omits NON_CODE_TAG when empty', () => {
    const out = renderEnv(baseAnswers);
    assert.ok(!out.includes('NON_CODE_TAG='));
  });

  it('includes descriptive comment for NON_CODE_TAG', () => {
    const out = renderEnv({ ...baseAnswers, nonCodeTag: 'non-code' });
    assert.ok(out.includes('# NON_CODE_TAG'));
  });

  it('includes NON_CODE_CLICKUP_TEAM_ID when set', () => {
    const out = renderEnv({ ...baseAnswers, nonCodeTag: 'non-code', nonCodeClickupTeamId: '999' });
    assert.ok(out.includes('NON_CODE_CLICKUP_TEAM_ID=999'));
  });

  it('omits NON_CODE_CLICKUP_TEAM_ID when empty', () => {
    const out = renderEnv({ ...baseAnswers, nonCodeTag: 'non-code' });
    assert.ok(!out.includes('NON_CODE_CLICKUP_TEAM_ID'));
  });

  it('includes NON_CODE_JIRA_PROJECT when set', () => {
    const out = renderEnv({ ...baseAnswers, nonCodeTag: 'non-code', nonCodeJiraProject: 'OPS' });
    assert.ok(out.includes('NON_CODE_JIRA_PROJECT=OPS'));
  });

  it('NON_CODE_TAG survives parse → re-render', () => {
    const answers: Answers = { ...baseAnswers, nonCodeTag: 'non-code' };
    const first = renderEnv(answers);
    const parsed = dotenv.parse(first);
    assert.equal(parsed.NON_CODE_TAG, 'non-code');
    const second = renderEnv(answersFromParsed(parsed));
    assert.equal(second, first);
  });

  it('NON_CODE_CLICKUP_TEAM_ID survives parse → re-render', () => {
    const answers: Answers = { ...baseAnswers, nonCodeTag: 'ops', nonCodeClickupTeamId: '777' };
    const first = renderEnv(answers);
    const parsed = dotenv.parse(first);
    assert.equal(parsed.NON_CODE_CLICKUP_TEAM_ID, '777');
    const second = renderEnv(answersFromParsed(parsed));
    assert.equal(second, first);
  });

  it('NON_CODE_JIRA_PROJECT survives parse → re-render', () => {
    const answers: Answers = { ...baseAnswers, nonCodeTag: 'ops', nonCodeJiraProject: 'DEVOPS' };
    const first = renderEnv(answers);
    const parsed = dotenv.parse(first);
    assert.equal(parsed.NON_CODE_JIRA_PROJECT, 'DEVOPS');
    const second = renderEnv(answersFromParsed(parsed));
    assert.equal(second, first);
  });

  it('includes NON_CODE_LINEAR_TEAM_ID when set', () => {
    const out = renderEnv({ ...baseAnswers, provider: 'linear', nonCodeTag: 'non-code', nonCodeLinearTeamId: 'team-uuid' });
    assert.ok(out.includes('NON_CODE_LINEAR_TEAM_ID=team-uuid'));
  });
});

// ─── renderEnv Linear provider ───────────────────────────────────────────────

describe('renderEnv Linear provider', () => {
  it('writes PROVIDER=linear and LINEAR_* keys', () => {
    const out = renderEnv({
      ...baseAnswers,
      provider: 'linear',
      linearApiKey: 'lin_api_xxx',
      linearTeamId: 'team-uuid',
      linearLabel: 'aidev',
      linearPendingStatus: 'Backlog',
      linearInReviewStatus: 'In Review',
    });
    assert.ok(out.includes('PROVIDER=linear'));
    assert.ok(out.includes('LINEAR_API_KEY=lin_api_xxx'));
    assert.ok(out.includes('LINEAR_TEAM_ID=team-uuid'));
    assert.ok(out.includes('LINEAR_LABEL=aidev'));
    assert.ok(out.includes('LINEAR_PENDING_STATUS=Backlog'));
    assert.ok(out.includes('LINEAR_IN_REVIEW_STATUS'));
    assert.ok(out.includes('In Review'));
  });

  it('re-rendering Linear answers with parsed values produces identical output', () => {
    const linearAnswers: Answers = {
      ...baseAnswers,
      provider: 'linear',
      clickupApiKey: '',
      clickupTeamId: '',
      clickupTag: '',
      clickupPendingStatus: '',
      clickupInReviewStatus: '',
      linearApiKey: 'lin_api_xxx',
      linearTeamId: 'team-uuid',
      linearLabel: 'myproject',
      linearPendingStatus: 'Backlog',
      linearInReviewStatus: 'In Review',
    };
    const first = renderEnv(linearAnswers);
    const second = renderEnv(answersFromParsed(dotenv.parse(first)));
    assert.equal(second, first);
  });
});

// ─── renderEnv Trello provider ───────────────────────────────────────────────

describe('renderEnv Trello provider', () => {
  it('writes PROVIDER=trello and TRELLO_* keys', () => {
    const out = renderEnv({
      ...baseAnswers,
      provider: 'trello',
      clickupApiKey: '',
      clickupTeamId: '',
      clickupTag: '',
      clickupPendingStatus: '',
      clickupInReviewStatus: '',
      trelloApiKey: 'key123',
      trelloToken: 'tok456',
      trelloBoardId: 'board789',
      trelloLabel: 'myproject',
      trelloOpenList: 'To Do',
      trelloPendingList: 'Blocked',
      trelloInProgressList: 'Doing',
      trelloInReviewList: 'In Review',
    });
    assert.ok(out.includes('PROVIDER=trello'));
    assert.ok(out.includes('TRELLO_API_KEY=key123'));
    assert.ok(out.includes('TRELLO_TOKEN=tok456'));
    assert.ok(out.includes('TRELLO_BOARD_ID=board789'));
    assert.ok(out.includes('TRELLO_LABEL=myproject'));
    assert.ok(out.includes('TRELLO_OPEN_LIST="To Do"'));
    assert.ok(out.includes('TRELLO_PENDING_LIST=Blocked'));
    assert.ok(out.includes('TRELLO_IN_PROGRESS_LIST=Doing'));
    assert.ok(out.includes('TRELLO_IN_REVIEW_LIST="In Review"'));
  });

  it('omits semantic status keys when empty', () => {
    const out = renderEnv({
      ...baseAnswers,
      provider: 'trello',
      trelloApiKey: 'k',
      trelloToken: 't',
      trelloBoardId: 'b',
    });
    assert.ok(!out.includes('TRELLO_OPEN_STATUS'));
    assert.ok(!out.includes('TRELLO_PENDING_STATUS'));
    assert.ok(!out.includes('TRELLO_IN_REVIEW_STATUS'));
  });

  it('does not include ClickUp keys when provider is trello', () => {
    const out = renderEnv({
      ...baseAnswers,
      provider: 'trello',
      clickupApiKey: '',
      clickupTeamId: '',
      clickupTag: '',
      clickupPendingStatus: '',
      clickupInReviewStatus: '',
      trelloApiKey: 'k',
      trelloToken: 't',
      trelloBoardId: 'b',
    });
    assert.ok(!out.includes('CLICKUP_API_KEY'));
    assert.ok(!out.includes('CLICKUP_PENDING_STATUS'));
  });

  it('re-rendering Trello answers with parsed values produces identical output', () => {
    const trelloAnswers: Answers = {
      ...baseAnswers,
      provider: 'trello',
      clickupApiKey: '',
      clickupTeamId: '',
      clickupTag: '',
      clickupPendingStatus: '',
      clickupInReviewStatus: '',
      trelloApiKey: 'key123',
      trelloToken: 'tok456',
      trelloBoardId: 'board789',
      trelloLabel: 'myproject',
      trelloOpenList: 'To Do',
      trelloPendingList: 'Blocked',
      trelloInProgressList: 'Doing',
      trelloInReviewList: 'In Review',
    };
    const first = renderEnv(trelloAnswers);
    const second = renderEnv(answersFromParsed(dotenv.parse(first)));
    assert.equal(second, first);
  });

  it('preserves customized semantic statuses through round-trip', () => {
    const trelloAnswers: Answers = {
      ...baseAnswers,
      provider: 'trello',
      clickupApiKey: '',
      clickupTeamId: '',
      clickupTag: '',
      clickupPendingStatus: '',
      clickupInReviewStatus: '',
      trelloApiKey: 'k',
      trelloToken: 't',
      trelloBoardId: 'b',
      trelloLabel: 'lbl',
      trelloOpenList: 'To Do',
      trelloPendingList: 'Blocked',
      trelloInProgressList: 'Doing',
      trelloInReviewList: 'In Review',
      trelloOpenStatus: 'todo',
      trelloPendingStatus: 'waiting',
      trelloInReviewStatus: 'qa',
    };
    const first = renderEnv(trelloAnswers);
    const parsed = dotenv.parse(first);
    assert.equal(parsed.TRELLO_OPEN_STATUS, 'todo');
    assert.equal(parsed.TRELLO_PENDING_STATUS, 'waiting');
    assert.equal(parsed.TRELLO_IN_REVIEW_STATUS, 'qa');
    const second = renderEnv(answersFromParsed(parsed));
    assert.equal(second, first);
  });
});

// ─── renderEnv MCP fields ────────────────────────────────────────────────────

describe('renderEnv MCP fields', () => {
  it('comments out MCP_JSON_PATH and omits BETTER_MCP block when unset', () => {
    const out = renderEnv(baseAnswers);
    assert.ok(out.includes('# MCP_JSON_PATH=.aidev/mcp.json'));
    assert.ok(!out.includes('BETTER_MCP='));
  });

  it('writes an uncommented MCP_JSON_PATH and BETTER_MCP block when set', () => {
    const out = renderEnv({ ...baseAnswers, mcpJsonPath: '.aidev/mcp.json', betterMcp: true, betterMcpConfigPath: '.aidev/better-mcp.json' });
    assert.ok(out.includes('MCP_JSON_PATH=.aidev/mcp.json'));
    assert.ok(!out.includes('# MCP_JSON_PATH='));
    assert.ok(out.includes('BETTER_MCP=true'));
    assert.ok(out.includes('BETTER_MCP_CONFIG_PATH=.aidev/better-mcp.json'));
  });

  it('re-rendering MCP answers with parsed values produces identical output', () => {
    const answers: Answers = {
      ...baseAnswers,
      mcpJsonPath: '.aidev/mcp.json',
      betterMcp: true,
      betterMcpConfigPath: '.aidev/better-mcp.json',
    };
    const first = renderEnv(answers);
    const parsed = dotenv.parse(first);
    assert.equal(parsed.MCP_JSON_PATH, '.aidev/mcp.json');
    assert.equal(parsed.BETTER_MCP, 'true');
    assert.equal(parsed.BETTER_MCP_CONFIG_PATH, '.aidev/better-mcp.json');
    const second = renderEnv(answersFromParsed(parsed));
    assert.equal(second, first);
  });

  it('BETTER_MCP=false round-trips without flipping to true', () => {
    const answers: Answers = { ...baseAnswers, mcpJsonPath: '.aidev/mcp.json', betterMcp: false };
    const first = renderEnv(answers);
    const parsed = dotenv.parse(first);
    assert.equal(parsed.BETTER_MCP, 'false');
    const second = renderEnv(answersFromParsed(parsed));
    assert.equal(second, first);
  });
});

// ─── ensureHooksBoilerplate ─────────────────────────────────────────────────

describe('ensureHooksBoilerplate', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-init-hooks-'));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('creates .aidev/aidev.hooks.ts with interfaces and stub hooks', () => {
    ensureHooksBoilerplate(tmp);
    const p = path.join(tmp, '.aidev', 'aidev.hooks.ts');
    assert.ok(fs.existsSync(p));
    const body = fs.readFileSync(p, 'utf8');
    assert.ok(body.includes('export async function'));
    assert.ok(body.includes('async function beforeRun'));
    assert.ok(body.includes('interface RunContext'));
    assert.ok(body.includes('beforeResolveConflicts'));
  });

  it('does not overwrite an existing hooks file', () => {
    const aidevDir = path.join(tmp, '.aidev');
    fs.mkdirSync(aidevDir, { recursive: true });
    const p = path.join(aidevDir, 'aidev.hooks.ts');
    fs.writeFileSync(p, '// custom', 'utf8');
    ensureHooksBoilerplate(tmp);
    assert.equal(fs.readFileSync(p, 'utf8'), '// custom');
  });
});

// ─── ensureGitignore ─────────────────────────────────────────────────────────

function withTmpDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-test-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('isAidevAssetsGitignored', () => {
  it('returns true after ensureGitignore writes the assets rule', () => {
    withTmpDir((dir) => {
      ensureGitignore(dir);
      assert.equal(isAidevAssetsGitignored(dir), true);
    });
  });
});

describe('ensureGitignore', () => {
  it('creates .gitignore with required entries when file does not exist', () => {
    withTmpDir((dir) => {
      ensureGitignore(dir);
      const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
      assert.ok(content.includes('.env.*'));
      assert.ok(content.includes('*.log'));
      assert.ok(content.includes('.aidev/assets/'));
      assert.ok(content.includes('.aidev/worktrees/'));
      assert.ok(!content.includes('.aidev/\n'));
    });
  });

  it('appends missing entries to an existing .gitignore', () => {
    withTmpDir((dir) => {
      fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
      ensureGitignore(dir);
      const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
      assert.ok(content.includes('node_modules/'));
      assert.ok(content.includes('.env.*'));
      assert.ok(content.includes('*.log'));
      assert.ok(content.includes('.aidev/assets/'));
    });
  });

  it('does not duplicate .env.* if already present', () => {
    withTmpDir((dir) => {
      fs.writeFileSync(path.join(dir, '.gitignore'), '.env.*\n*.log\n');
      ensureGitignore(dir);
      const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
      assert.equal((content.match(/\.env\.\*/g) ?? []).length, 1);
      assert.equal((content.match(/\*\.log/g) ?? []).length, 1);
    });
  });

  it('handles existing file without trailing newline', () => {
    withTmpDir((dir) => {
      fs.writeFileSync(path.join(dir, '.gitignore'), 'dist');
      ensureGitignore(dir);
      const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
      assert.ok(content.includes('\n.env.*'));
    });
  });

  it('replaces the legacy .aidev ignore rule with .aidev/assets/', () => {
    withTmpDir((dir) => {
      fs.writeFileSync(path.join(dir, '.gitignore'), '.aidev/\n');
      ensureGitignore(dir);
      const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
      assert.ok(content.includes('.aidev/assets/'));
      assert.ok(!content.includes('.aidev/\n'));
    });
  });

  it('covers every MCP-managed file pattern', () => {
    withTmpDir((dir) => {
      ensureGitignore(dir);
      const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
      for (const [pattern] of MCP_GITIGNORE_RULES) {
        assert.ok(content.includes(pattern), `expected .gitignore to include "${pattern}"`);
      }
    });
  });

  it('does not duplicate MCP patterns on a second run', () => {
    withTmpDir((dir) => {
      ensureGitignore(dir);
      ensureGitignore(dir);
      const content = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
      for (const [pattern] of MCP_GITIGNORE_RULES) {
        const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const count = (content.match(new RegExp(escaped, 'g')) ?? []).length;
        assert.equal(count, 1, `expected exactly one "${pattern}" line, found ${count}`);
      }
    });
  });
});

// ─── ensureCursorignore ──────────────────────────────────────────────────────

describe('ensureCursorignore', () => {
  it('creates .cursorignore with asset negation rules when file does not exist', () => {
    withTmpDir((dir) => {
      ensureCursorignore(dir);
      const content = fs.readFileSync(path.join(dir, '.cursorignore'), 'utf8');
      assert.ok(content.includes('!.aidev/assets/'));
      assert.ok(content.includes('!.aidev/assets/**'));
    });
  });

  it('appends missing negation rules to an existing .cursorignore', () => {
    withTmpDir((dir) => {
      fs.writeFileSync(path.join(dir, '.cursorignore'), 'node_modules/\n');
      ensureCursorignore(dir);
      const content = fs.readFileSync(path.join(dir, '.cursorignore'), 'utf8');
      assert.ok(content.includes('node_modules/'));
      assert.ok(content.includes('!.aidev/assets/'));
      assert.ok(content.includes('!.aidev/assets/**'));
    });
  });

  it('does not duplicate negation rules if already present', () => {
    withTmpDir((dir) => {
      fs.writeFileSync(
        path.join(dir, '.cursorignore'),
        '!.aidev/assets/\n!.aidev/assets/**\n'
      );
      ensureCursorignore(dir);
      const lines = fs.readFileSync(path.join(dir, '.cursorignore'), 'utf8').split(/\r?\n/);
      assert.equal(lines.filter((l) => l === '!.aidev/assets/').length, 1);
      assert.equal(lines.filter((l) => l === '!.aidev/assets/**').length, 1);
    });
  });

  it('appends only the missing rule when one negation is already present', () => {
    withTmpDir((dir) => {
      fs.writeFileSync(path.join(dir, '.cursorignore'), '!.aidev/assets/\n');
      ensureCursorignore(dir);
      const lines = fs.readFileSync(path.join(dir, '.cursorignore'), 'utf8').split(/\r?\n/);
      assert.equal(lines.filter((l) => l === '!.aidev/assets/').length, 1);
      assert.equal(lines.filter((l) => l === '!.aidev/assets/**').length, 1);
    });
  });

  it('is idempotent on re-run', () => {
    withTmpDir((dir) => {
      ensureCursorignore(dir);
      const first = fs.readFileSync(path.join(dir, '.cursorignore'), 'utf8');
      ensureCursorignore(dir);
      const second = fs.readFileSync(path.join(dir, '.cursorignore'), 'utf8');
      assert.equal(second, first);
    });
  });

  it('handles existing file without trailing newline', () => {
    withTmpDir((dir) => {
      fs.writeFileSync(path.join(dir, '.cursorignore'), 'dist');
      ensureCursorignore(dir);
      const content = fs.readFileSync(path.join(dir, '.cursorignore'), 'utf8');
      assert.ok(content.includes('\n!.aidev/assets/'));
    });
  });

  it('treats leading-slash negation as equivalent', () => {
    withTmpDir((dir) => {
      fs.writeFileSync(
        path.join(dir, '.cursorignore'),
        '!/.aidev/assets/\n!/.aidev/assets/**\n'
      );
      ensureCursorignore(dir);
      const lines = fs.readFileSync(path.join(dir, '.cursorignore'), 'utf8').split(/\r?\n/).filter(Boolean);
      assert.equal(lines.length, 2);
      assert.ok(lines.every((l) => l.startsWith('!/')));
    });
  });
});

// ─── isolation ───────────────────────────────────────────────────────────────

describe('init and isolation mode', () => {
  it('writes the answer, and only a comment when nothing turns it on', () => {
    assert.equal(dotenv.parse(renderEnv({ ...baseAnswers, isolation: true })).AIDEV_ISOLATION, 'true');
    assert.equal(dotenv.parse(renderEnv({ ...baseAnswers, isolation: false })).AIDEV_ISOLATION, 'false');
    assert.equal(dotenv.parse(renderEnv(baseAnswers)).AIDEV_ISOLATION, undefined);
  });

  it('defaults to what the project or its global file already says', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aidev-init-iso-'));
    const previous = process.env.AIDEV_ISOLATION;
    delete process.env.AIDEV_ISOLATION;
    try {
      fs.writeFileSync(path.join(dir, 'global'), 'AIDEV_ISOLATION=true\n');
      assert.equal(isolationDefault({}, 'global', dir), true);
      assert.equal(isolationDefault({ AIDEV_ISOLATION: 'false' }, 'global', dir), false);
      assert.equal(isolationDefault({}, '', dir), false);
    } finally {
      if (previous !== undefined) process.env.AIDEV_ISOLATION = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps keys, models and blank entries that reconfiguring would drop', () => {
    const existing = {
      ANTHROPIC_API_KEY: '', OPENROUTER_API_KEY: 'sk-or-x', CODEX_MODEL: 'm', AIDEV_ISOLATION_RTK: 'false',
      AIDEV_ISOLATION: 'true', CLAUDE_MODEL: 'old', SOMETHING_ELSE: 'y',
    };
    const rendered = renderEnv({ ...baseAnswers, agents: 'claude', claudeModel: 'opus', isolation: true });
    assert.deepEqual(preservedEnvLines(existing, rendered), [
      'ANTHROPIC_API_KEY=', 'OPENROUTER_API_KEY=sk-or-x', 'CODEX_MODEL=m', 'AIDEV_ISOLATION_RTK=false',
    ]);
  });

  it('says how each picked agent signs in', () => {
    assert.deepEqual(isolationKeyHints(['cursor', 'anthropic-sdk']), [
      'cursor: CURSOR_API_KEY',
      'anthropic-sdk: not available in isolation mode',
    ]);
  });
});

describe('init and agent scripts', () => {
  it('stores a script so that dotenv reads it back unchanged', () => {
    for (const script of ['.aidev/setup.sh', 'npm ci', 'echo "a b" # c', "echo 'x'", 'echo "it\'s"', 'printf "a\\n"', 'a\nb']) {
      assert.equal(dotenv.parse(`K=${envScript(script)}`).K, script, script);
    }
    assert.throws(() => envScript(`echo "'\`"`), /\.sh file/);
  });

  it('writes the scripts, or an example as a comment', () => {
    const written = dotenv.parse(renderEnv({ ...baseAnswers, beforeAgentRun: 'npm ci', afterAgentRun: '' }));
    assert.equal(written.AIDEV_BEFORE_AGENT_RUN, 'npm ci');
    assert.equal(written.AIDEV_AFTER_AGENT_RUN, undefined);
  });
});
