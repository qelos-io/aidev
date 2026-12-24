export interface Task {
  id: string;
  name: string;
  description: string;
  status: string;
  url: string;
  tags: string[];
  priority?: number;
  sourceListId?: string;
  blockedBy?: string[];
  /** Provider-native id of the parent task, when this task is a subtask. */
  parentTaskId?: string;
}

/** Controls how much task payload providers fetch (UI board vs CLI run). */
export interface FetchTasksOptions {
  /** Do not download attachment files to `.aidev/assets`. */
  skipAttachments?: boolean;
  /** Leave `description` empty (Kanban cards load details on demand). */
  omitDescription?: boolean;
  /** Only return tasks updated at or after this epoch-ms timestamp. */
  updatedAfter?: number;
  /** Include closed/completed tasks (ClickUp: `include_closed=true`). Default false. */
  includeClosed?: boolean;
}

/** Parameters for provider-optimized dashboard stat aggregation. */
export interface DashboardStatsParams {
  openStatuses: string[];
  pendingStatuses: string[];
  reviewStatuses: string[];
  inProgressStatuses: string[];
  doneStatuses: string[];
  currentPeriodStart: number;
  previousPeriodStart: number;
}

/** Counts returned by {@link TaskProvider.fetchDashboardCounts}. */
export interface DashboardCounts {
  open: number;
  pending: number;
  inReview: number;
  allTimeDone: number;
  executedCurrent: number;
  executedPrevious: number;
}

export interface LocalTask {
  id?: string;
  title: string;
  description: string;
  type: 'code' | 'non-code';
  priority?: number;
  assignee?: string;
  dueDate?: string;
  tags?: string[];
  listId?: string;
  cron?: string;
  lastPushedAt?: number;
}

export interface CreateTaskParams {
  title: string;
  description: string;
  tags: string[];
  priority?: number;
  dueDate?: number;
  listId?: string;
  blockedBy?: number[];
}

export interface CreateTaskResult {
  id: string;
  url: string;
}

export interface Comment {
  id: string;
  text: string;
  author: string;
  authorId: string;
  date: number; // epoch ms
}

export type AgentName = 'aider' | 'antigravity' | 'anthropic-sdk' | 'claude' | 'codex' | 'cursor' | 'devin' | 'opencode';

export interface Config {
  provider: string;
  // ClickUp
  clickupApiKey: string;
  clickupTeamId: string;
  clickupTag: string;
  clickupPendingStatus: string;
  clickupOpenStatus: string;
  clickupInReviewStatus: string;
  // Jira
  jiraBaseUrl: string;
  jiraEmail: string;
  jiraApiToken: string;
  jiraProject: string;
  jiraLabel: string;
  jiraPendingStatus: string;
  jiraInReviewStatus: string;
  // Linear
  linearApiKey: string;
  linearTeamId: string;
  linearLabel: string;
  linearPendingStatus: string;
  linearInReviewStatus: string;
  // Monday
  mondayApiToken: string;
  mondayBoardId: string;
  mondayStatusColumnId: string;
  mondayGroupId: string;
  mondayTagColumnId: string;
  // Notion
  notionApiKey: string;
  notionDatabaseId: string;
  notionStatusProperty: string;
  notionPendingStatus: string;
  notionInReviewStatus: string;
  // Trello
  trelloApiKey: string;
  trelloToken: string;
  trelloBoardId: string;
  trelloLabel: string;
  trelloOpenList: string;
  trelloPendingList: string;
  trelloInProgressList: string;
  trelloInReviewList: string;
  trelloOpenStatus: string;
  trelloPendingStatus: string;
  trelloInReviewStatus: string;
  // Non-code tasks
  nonCodeTag: string;
  nonCodeClickupTeamId: string;
  nonCodeJiraProject: string;
  nonCodeLinearTeamId: string;
  // Consult tasks (cross-agent perspective on pending tickets)
  consultTag: string;
  consultedTag: string;
  /** Directory name used for default tags and $PROJECT_NAME in env templates */
  projectName: string;
  // Shared
  clickupListId: string;
  assigneeTag: string;
  gitRemote: string;
  githubBaseBranch: string;
  githubRepo: string;
  agents: AgentName[];
  devNotesMode: 'smart' | 'always';
  triggerWord: string;
  thinkingTag: string;
  planningTag: string;
  commentPrefix: string;
  hooksPath: string;
  acceptedTag: string;
  /** When true, apply {@link acceptedTag} as soon as an open task is picked up */
  autoApprove: boolean;
  agentReviewTag: string;
  /** When true, apply {@link agentReviewTag} as soon as an open task is picked up */
  autoReview: boolean;
  doneStatus: string;
  /** Statuses (lowercase) that mean a blocker task no longer blocks. Default: closed,done,deployed,prod,released (+ doneStatus). */
  nonBlockingStatuses?: string[];
  autoCompress: boolean;
  compressThreshold: number;
  logTtlDays: number;
  safeMode: boolean;
  /** After a code task's AI run, send a follow-up prompt in the same agent session asking it to finish any unfinished work. */
  continueAfterRun: boolean;
  /** After the whole run, stop leftover processes (dev servers, docker containers) started by agent clients. */
  autoShutdown: boolean;
  /** Run task branches in a `git worktree` under `.aidev/worktrees/` (env `AIDEV_WORKTREE`). */
  useWorktree: boolean;
  /** Task tag that enables worktree mode for that task only (env `WORKTREE_TAG`, default 'worktree'). */
  worktreeTag: string;
  /** CLI override (`--worktree` / `--no-worktree`). Wins over the task tag and `useWorktree`. */
  worktreeOverride?: boolean;
  // MCP (Model Context Protocol)
  mcpJsonPath: string;
  betterMcp: boolean;
  betterMcpConfigPath: string;
  // Skills source (external read-only skills/rules folder or git repo)
  /** Local path or git URL of an external skills/rules source. Empty = disabled. */
  skillsSource: string;
  /** Branch to track for git skills sources (default 'main'). */
  skillsBranch: string;
  /** Optional subdirectory inside the skills source where skills live. */
  skillsSubdir: string;
  // Isolation (agent CLIs run in Docker)
  /** Run agent CLIs inside a Docker container (env `AIDEV_ISOLATION`). */
  isolation?: boolean;
  /** Ready-made image to use instead of building the bundled Dockerfile. */
  isolationImage?: string;
  /** Custom Dockerfile to build instead of the bundled one. */
  isolationDockerfile?: string;
  /** Extra env var names forwarded into the container. */
  isolationEnv?: string[];
  /** Pass the task provider settings into the container (env `AIDEV_ISOLATION_PROVIDER_ACCESS`, default true). */
  isolationProviderAccess?: boolean;
  /** Bash, or a `.sh` path, run before each agent call (env `AIDEV_BEFORE_AGENT_RUN`). */
  beforeAgentRun?: string;
  /** Bash, or a `.sh` path, run after each agent call (env `AIDEV_AFTER_AGENT_RUN`). */
  afterAgentRun?: string;
  /** Use the image with a headless browser (env `AIDEV_ISOLATION_BROWSER`, default true). */
  isolationBrowser?: boolean;
  /** Hook rtk into the agents to shorten command output (env `AIDEV_ISOLATION_RTK`, default true). */
  isolationRtk?: boolean;
  /** Extra `docker run` flags, e.g. `--network`, `--memory`. */
  isolationDockerArgs?: string[];
  /** Internal: path to the env file used by loadConfig. Not part of the public config surface. */
  _envPath?: string;
}
