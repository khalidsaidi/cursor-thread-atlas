import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  AtlasState,
  Project,
  Session,
  Thread,
  ThreadStatus,
  UserAction,
  UserActionType,
} from './types';
import { createEmptyPlan } from './types';
import type { NormalizedHookEvent } from './hookTypes';

const execFileAsync = promisify(execFile);

const STATE_VERSION = 1;
const MAX_RECENT_FILES = 40;
const MAX_THREAD_SESSION_TEXT = 5;
const DEFAULT_BASELINE_CONFIG = {
  version: 1,
  threshold: 0.3,
  weights: {
    textSim: 0.45,
    sameProject: 0.25,
    recency: 0.15,
    fileOverlap: 0.1,
    pinned: 0.05,
    threadStatusActive: 0,
    sessionTimeOfDay: 0,
    threadSizeLog: 0,
    continuation: 0,
  },
  linkGate: {
    minTextSim: 0.35,
    minFileOverlap: 0.1,
  },
};
const STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'this',
  'that',
  'from',
  'your',
  'you',
  'are',
  'was',
  'were',
  'have',
  'has',
  'had',
  'but',
  'not',
  'into',
  'its',
  'it',
  'our',
  'out',
  'about',
  'across',
  'after',
  'before',
  'over',
  'under',
  'use',
  'using',
  'can',
  'will',
  'should',
  'would',
  'could',
  'then',
  'than',
  'when',
  'what',
  'which',
  'who',
  'why',
  'how',
  'their',
  'them',
  'they',
  'there',
]);

function isInternalEvent(event: NormalizedHookEvent): boolean {
  return event.internal_event === true || event.hook_event_name === 'self_check';
}

type IndexState = {
  version: number;
  updatedAt: string;
  activeThreadId?: string;
  lastIngestedAt?: string;
};

type SessionDraft = {
  sessionId: string;
  conversationId: string;
  startedAt: string;
  lastEventAt: string;
  promptTexts: string[];
  responseTexts: string[];
  touchedFiles: Set<string>;
  workspaceRoots: Set<string>;
  generationIds: Set<string>;
};

type ProjectInfo = {
  projectId: string;
  name: string;
  root: string;
  gitRemoteUrl?: string;
};

type ScoreFeatures = {
  textSim: number;
  recency: number;
  fileOverlap: number;
  sameProject: number;
  pinned: number;
  threadStatusActive: number;
  sessionTimeOfDay: number;
  threadSizeLog: number;
  continuation: number;
};

type ThreadScore = {
  thread: Thread;
  score: number;
  features: ScoreFeatures;
};

type ThreadingMode = 'baseline' | 'learned';

type BaselineConfig = {
  version: number;
  threshold: number;
  weights: ScoreFeatures;
  linkGate: {
    minTextSim: number;
    minFileOverlap: number;
  };
};

type StateFiles = {
  stateDir: string;
  threadsPath: string;
  sessionsPath: string;
  projectsPath: string;
  indexPath: string;
  scoreDebugPath: string;
};

function getStateFiles(dataDir: string): StateFiles {
  const stateDir = path.join(dataDir, 'state');
  return {
    stateDir,
    threadsPath: path.join(stateDir, 'threads.json'),
    sessionsPath: path.join(stateDir, 'sessions.json'),
    projectsPath: path.join(stateDir, 'projects.json'),
    indexPath: path.join(stateDir, 'index.json'),
    scoreDebugPath: path.join(stateDir, 'score-debug.jsonl'),
  };
}

type TrainingFiles = {
  trainingDir: string;
  actionsPath: string;
  examplesPath: string;
};

function getTrainingFiles(dataDir: string): TrainingFiles {
  const trainingDir = path.join(dataDir, 'training');
  return {
    trainingDir,
    actionsPath: path.join(trainingDir, 'actions.jsonl'),
    examplesPath: path.join(trainingDir, 'examples.jsonl'),
  };
}

type ModelFiles = {
  modelDir: string;
  baselinePath: string;
};

function getModelFiles(dataDir: string): ModelFiles {
  const modelDir = path.join(dataDir, 'model');
  return {
    modelDir,
    baselinePath: path.join(modelDir, 'baseline.json'),
  };
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return fallback;
    }
    // If a file exists but is empty/partial, treat as missing instead of crashing activation.
    return fallback;
  }
}

async function writeJsonFile<T>(filePath: string, value: T) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value, null, 2), 'utf8');
}

async function loadBaselineConfig(dataDir: string): Promise<BaselineConfig> {
  const { baselinePath } = getModelFiles(dataDir);
  try {
    const raw = await fs.readFile(baselinePath, 'utf8');
    const parsed = JSON.parse(raw) as BaselineConfig;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.threshold !== 'number' ||
      !parsed.weights
    ) {
      throw new Error('Invalid baseline config');
    }
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      threshold: parsed.threshold,
      weights: {
        ...DEFAULT_BASELINE_CONFIG.weights,
        ...parsed.weights,
      },
      linkGate: {
        ...DEFAULT_BASELINE_CONFIG.linkGate,
        ...(parsed.linkGate ?? {}),
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // fall back to defaults if invalid
    }
    await writeJsonFile(baselinePath, DEFAULT_BASELINE_CONFIG);
    return DEFAULT_BASELINE_CONFIG;
  }
}

async function readEvents(dataDir: string): Promise<NormalizedHookEvent[]> {
  const threadsDir = path.join(dataDir, 'threads');
  try {
    const entries = await fs.readdir(threadsDir, { withFileTypes: true });
    const events: NormalizedHookEvent[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const eventsPath = path.join(threadsDir, entry.name, 'events.jsonl');
      try {
        const raw = await fs.readFile(eventsPath, 'utf8');
        const lines = raw.split('\n').filter((line) => line.trim().length > 0);
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line) as NormalizedHookEvent;
            if (isInternalEvent(parsed)) {
              continue;
            }
            events.push(parsed);
          } catch {
            continue;
          }
        }
      } catch {
        continue;
      }
    }
    return events;
  } catch {
    return [];
  }
}

async function appendScoreDebug(
  dataDir: string,
  record: Record<string, unknown>,
) {
  const { scoreDebugPath } = getStateFiles(dataDir);
  await appendJsonLine(scoreDebugPath, record);
}

async function appendTrainingAction(dataDir: string, action: UserAction) {
  const { actionsPath } = getTrainingFiles(dataDir);
  await appendJsonLine(actionsPath, action as Record<string, unknown>);
}

async function appendTrainingExample(
  dataDir: string,
  record: Record<string, unknown>,
) {
  const { examplesPath } = getTrainingFiles(dataDir);
  await appendJsonLine(examplesPath, record);
}

async function appendJsonLine(filePath: string, record: Record<string, unknown>) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.appendFile(filePath, `${JSON.stringify(record)}\n`, 'utf8');
}

function hashId(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function shorten(text: string, limit: number) {
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}…`;
}

function sanitizeId(value: string) {
  return value.replace(/[:.]/g, '').replace(/[^a-zA-Z0-9_-]/g, '-');
}

function buildSessionId(conversationId: string, startedAt: string) {
  return `${sanitizeId(conversationId)}-${sanitizeId(startedAt)}`;
}

function tokenize(text: string): string[] {
  if (!text) {
    return [];
  }
  const matches = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return matches.filter((token) => token.length > 2 && !STOPWORDS.has(token));
}

function textSimilarity(a: string, b: string): number {
  const tokensA = new Set(tokenize(a));
  const tokensB = new Set(tokenize(b));
  if (tokensA.size === 0 || tokensB.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) {
      intersection += 1;
    }
  }
  const union = tokensA.size + tokensB.size - intersection;
  if (union <= 0) {
    return 0;
  }
  return intersection / union;
}

function normalizeFileName(filePath: string): string {
  return path.basename(filePath).toLowerCase();
}

function fileOverlap(sessionFiles: string[], threadFiles: string[]): number {
  if (!sessionFiles.length || !threadFiles.length) {
    return 0;
  }
  const sessionSet = new Set(sessionFiles.map(normalizeFileName));
  const threadSet = new Set(threadFiles.map(normalizeFileName));
  let intersection = 0;
  for (const file of sessionSet) {
    if (threadSet.has(file)) {
      intersection += 1;
    }
  }
  return intersection / Math.max(sessionSet.size, threadSet.size);
}

function recencyBoost(lastActivityAt: string, now: Date): number {
  const last = new Date(lastActivityAt).getTime();
  if (Number.isNaN(last)) {
    return 0;
  }
  const hours = Math.max(0, (now.getTime() - last) / (1000 * 60 * 60));
  return Math.exp(-hours / 72);
}

function computeScoreFeatures(
  session: Session,
  thread: Thread,
  now: Date,
  activeThreadId?: string,
): ScoreFeatures {
  const sessionText = `${session.titleCandidate} ${session.summary}`.trim();
  const threadText = thread.textBlob ?? `${thread.title} ${thread.summary}`.trim();
  const textScore = textSimilarity(sessionText, threadText);
  const sameProject =
    session.projectIds.some((projectId) =>
      thread.relatedProjects.includes(projectId),
    )
      ? 1
      : 0;
  const recency = recencyBoost(thread.lastActivityAt, now);
  const overlap = fileOverlap(session.touchedFiles, thread.recentFiles ?? []);
  const pinned = thread.pinned ? 1 : 0;
  const threadStatusActive = thread.status === 'active' ? 1 : 0;
  const sessionTimeOfDay = (() => {
    const date = new Date(session.startedAt || session.lastEventAt);
    if (Number.isNaN(date.getTime())) {
      return 0;
    }
    return date.getHours() / 23;
  })();
  const threadSizeLog = (() => {
    const size = thread.sessionIds.length;
    return Math.min(1, Math.log1p(size) / Math.log1p(50));
  })();
  const continuation =
    activeThreadId && activeThreadId === thread.threadId ? 1 : 0;
  return {
    textSim: textScore,
    recency,
    fileOverlap: overlap,
    sameProject,
    pinned,
    threadStatusActive,
    sessionTimeOfDay,
    threadSizeLog,
    continuation,
  };
}

function scoreWithConfig(
  features: ScoreFeatures,
  config: BaselineConfig,
  status: ThreadStatus,
): number {
  const statusPenalty = status === 'done' ? 0.6 : 1;
  const score =
    (config.weights.textSim * features.textSim +
      config.weights.sameProject * features.sameProject +
      config.weights.recency * features.recency +
      config.weights.fileOverlap * features.fileOverlap +
      config.weights.pinned * features.pinned +
      config.weights.threadStatusActive * features.threadStatusActive +
      config.weights.sessionTimeOfDay * features.sessionTimeOfDay +
      config.weights.threadSizeLog * features.threadSizeLog +
      config.weights.continuation * features.continuation) *
    statusPenalty;
  return Math.max(0, Math.min(1, score));
}

function scoreSessionThread(
  session: Session,
  thread: Thread,
  now: Date,
  config: BaselineConfig,
  activeThreadId?: string,
  mode: ThreadingMode = 'baseline',
  learnedScorer?: (features: ScoreFeatures) => number,
): ThreadScore {
  const features = computeScoreFeatures(session, thread, now, activeThreadId);
  const baselineScore = scoreWithConfig(features, config, thread.status);
  const score =
    mode === 'learned' && learnedScorer ? learnedScorer(features) : baselineScore;
  return { thread, features, score };
}

function computeConfidence(scores: ThreadScore[], picked: ThreadScore): number {
  if (scores.length <= 1) {
    return 1;
  }
  const sum = scores.reduce((total, entry) => total + Math.exp(entry.score), 0);
  if (sum <= 0) {
    return 0.5;
  }
  return Math.exp(picked.score) / sum;
}

function computeConfidenceLabel(scoreGap: number | undefined): 'low' | 'medium' | 'high' {
  if (scoreGap === undefined) {
    return 'medium';
  }
  if (scoreGap < 0.05) {
    return 'low';
  }
  if (scoreGap < 0.15) {
    return 'medium';
  }
  return 'high';
}

function passesLinkGate(
  features: ScoreFeatures,
  config: BaselineConfig,
): boolean {
  if (features.textSim >= config.linkGate.minTextSim) {
    return true;
  }
  if (features.fileOverlap >= config.linkGate.minFileOverlap) {
    return true;
  }
  if (features.continuation >= 1) {
    return true;
  }
  if (features.pinned >= 1) {
    return true;
  }
  return false;
}

function emptyFeatures(): ScoreFeatures {
  return {
    textSim: 0,
    recency: 0,
    fileOverlap: 0,
    sameProject: 0,
    pinned: 0,
    threadStatusActive: 0,
    sessionTimeOfDay: 0,
    threadSizeLog: 0,
    continuation: 0,
  };
}

function buildCandidateScores(
  session: Session,
  threads: Iterable<Thread>,
  now: Date,
  config: BaselineConfig,
  activeThreadId?: string,
  mode: ThreadingMode = 'baseline',
  learnedScorer?: (features: ScoreFeatures) => number,
): ThreadScore[] {
  const scores: ThreadScore[] = [];
  for (const thread of threads) {
    scores.push(
      scoreSessionThread(
        session,
        thread,
        now,
        config,
        activeThreadId,
        mode,
        learnedScorer,
      ),
    );
  }
  return scores.sort((a, b) => b.score - a.score);
}

function buildSessionSummary(draft: SessionDraft): string {
  const response = draft.responseTexts[0];
  const prompt = draft.promptTexts[0];
  if (response) {
    return shorten(response.trim(), 220);
  }
  if (prompt) {
    return shorten(prompt.trim(), 220);
  }
  return 'Session activity captured.';
}

function buildTitleCandidate(draft: SessionDraft): string {
  const prompt = draft.promptTexts[0];
  if (prompt) {
    return shorten(prompt.trim(), 80);
  }
  const response = draft.responseTexts[0];
  if (response) {
    return shorten(response.trim(), 80);
  }
  return 'Untitled Session';
}

function collectRecentFiles(sessions: Session[]): string[] {
  const files: string[] = [];
  for (const session of sessions) {
    for (const file of session.touchedFiles) {
      if (!files.includes(file)) {
        files.push(file);
      }
    }
    if (files.length >= MAX_RECENT_FILES) {
      break;
    }
  }
  return files.slice(0, MAX_RECENT_FILES);
}

function buildThreadText(thread: Thread, sessionsById: Map<string, Session>) {
  const recentSessionText = thread.sessionIds
    .slice(-MAX_THREAD_SESSION_TEXT)
    .map((sessionId) => sessionsById.get(sessionId)?.summary ?? '')
    .filter((text) => text.length > 0)
    .join(' ');
  return `${thread.title} ${thread.summary} ${recentSessionText}`.trim();
}

function inferSignalPrompt(event: NormalizedHookEvent): string | null {
  if (event.command?.text) {
    return `Shell: ${shorten(event.command.text.trim(), 220)}`;
  }
  if (event.tool) {
    const input = event.tool_input?.text?.trim();
    const suffix = input ? ` ${shorten(input, 140)}` : '';
    return `Tool: ${event.tool}${suffix}`;
  }
  if (event.file_edit?.file_path) {
    return `Edited ${event.file_edit.file_path}`;
  }
  if (event.file_read?.file_path) {
    return `Opened ${event.file_read.file_path}`;
  }
  if (event.status && event.hook_event_name === 'stop') {
    return `Stop: ${event.status}`;
  }
  return null;
}

async function getGitRemote(root: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', [
      '-C',
      root,
      'config',
      '--get',
      'remote.origin.url',
    ]);
    const url = stdout.trim();
    return url.length > 0 ? url : undefined;
  } catch {
    return undefined;
  }
}

async function resolveProjectInfo(root: string): Promise<ProjectInfo> {
  const gitRemoteUrl = await getGitRemote(root);
  const hash = createHash('sha256')
    .update(`${gitRemoteUrl ?? ''}|${root}`)
    .digest('hex')
    .slice(0, 16);
  return {
    projectId: `proj_${hash}`,
    name: path.basename(root) || root,
    root,
    gitRemoteUrl,
  };
}

function buildSessionDrafts(events: NormalizedHookEvent[]): SessionDraft[] {
  const grouped = new Map<string, NormalizedHookEvent[]>();
  for (const event of events) {
    const conversationId = event.conversation_id || 'unknown';
    if (!grouped.has(conversationId)) {
      grouped.set(conversationId, []);
    }
    grouped.get(conversationId)?.push(event);
  }

  const drafts: SessionDraft[] = [];

  for (const [conversationId, conversationEvents] of grouped.entries()) {
    const sorted = conversationEvents
      .filter((event) => !isInternalEvent(event))
      .sort((a, b) => (a.ts ?? '').localeCompare(b.ts ?? ''));
    let current: SessionDraft | null = null;

    const startSession = (event: NormalizedHookEvent): SessionDraft => {
      const startedAt = event.ts ?? new Date().toISOString();
      const sessionId = buildSessionId(conversationId, startedAt);
      const draft: SessionDraft = {
        sessionId,
        conversationId,
        startedAt,
        lastEventAt: startedAt,
        promptTexts: [],
        responseTexts: [],
        touchedFiles: new Set<string>(),
        workspaceRoots: new Set<string>(),
        generationIds: new Set<string>(),
      };
      drafts.push(draft);
      return draft;
    };

    const ensureSession = (event: NormalizedHookEvent) => {
      if (!current) {
        current = startSession(event);
      }
    };

    for (const event of sorted) {
      if (event.hook_event_name === 'beforeSubmitPrompt') {
        if (current) {
          current = null;
        }
        current = startSession(event);
      } else {
        ensureSession(event);
      }

      if (!current) {
        continue;
      }

      current.lastEventAt = event.ts ?? current.lastEventAt;

      if (event.prompt?.text) {
        current.promptTexts.push(event.prompt.text);
      }
      if (event.response?.text) {
        current.responseTexts.push(event.response.text);
      }
      if (!event.prompt?.text) {
        const inferredPrompt = inferSignalPrompt(event);
        if (inferredPrompt) {
          current.promptTexts.push(inferredPrompt);
        }
      }
      if (event.file_edit?.file_path) {
        current.touchedFiles.add(event.file_edit.file_path);
      }
      if (event.file_read?.file_path) {
        current.touchedFiles.add(event.file_read.file_path);
      }
      if (event.workspace_roots?.length) {
        for (const root of event.workspace_roots) {
          if (root) {
            current.workspaceRoots.add(root);
          }
        }
      }
      if (event.generation_id) {
        current.generationIds.add(event.generation_id);
      }

      if (event.hook_event_name === 'stop') {
        current = null;
      }
    }
  }

  return drafts;
}

export class AtlasStateManager {
  private projects: Project[] = [];
  private sessions: Session[] = [];
  private threads: Thread[] = [];
  private baselineConfig: BaselineConfig = DEFAULT_BASELINE_CONFIG;
  private threadingMode: ThreadingMode = 'baseline';
  private learnedScorer?: (features: ScoreFeatures) => number;
  private index: IndexState = {
    version: STATE_VERSION,
    updatedAt: new Date().toISOString(),
  };

  constructor(private readonly dataDir: string) {}

  static async create(dataDir: string): Promise<AtlasStateManager> {
    const manager = new AtlasStateManager(dataDir);
    await manager.load();
    return manager;
  }

  async load() {
    const files = getStateFiles(this.dataDir);
    this.projects = await readJsonFile<Project[]>(files.projectsPath, []);
    this.sessions = await readJsonFile<Session[]>(files.sessionsPath, []);
    this.threads = await readJsonFile<Thread[]>(files.threadsPath, []);
    this.index = await readJsonFile<IndexState>(files.indexPath, {
      version: STATE_VERSION,
      updatedAt: new Date().toISOString(),
    });
    this.baselineConfig = await loadBaselineConfig(this.dataDir);
  }

  getState(): AtlasState {
    return {
      version: STATE_VERSION,
      updatedAt: this.index.updatedAt,
      activeThreadId: this.index.activeThreadId,
      projects: this.projects,
      sessions: this.sessions,
      threads: this.threads,
    };
  }

  getThreads(): Thread[] {
    return [...this.threads];
  }

  getSessions(): Session[] {
    return [...this.sessions];
  }

  getThread(threadId: string): Thread | undefined {
    return this.threads.find((thread) => thread.threadId === threadId);
  }

  getSession(sessionId: string): Session | undefined {
    return this.sessions.find((session) => session.sessionId === sessionId);
  }

  getSessionsForThread(threadId: string): Session[] {
    return this.sessions
      .filter((session) => session.threadId === threadId)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  setThreadingMode(mode: ThreadingMode) {
    this.threadingMode = mode;
  }

  setLearnedScorer(scorer?: (features: ScoreFeatures) => number) {
    this.learnedScorer = scorer;
  }

  async refreshFromEvents() {
    this.baselineConfig = await loadBaselineConfig(this.dataDir);
    const events = await readEvents(this.dataDir);
    const drafts = buildSessionDrafts(events);
    const now = new Date();

    const existingSessions = new Map(
      this.sessions.map((session) => [session.sessionId, session]),
    );
    const existingThreads = new Map(
      this.threads.map((thread) => [thread.threadId, thread]),
    );
    const existingProjects = new Map(
      this.projects.map((project) => [project.projectId, project]),
    );

    const projectCache = new Map<string, ProjectInfo>();

    const sessions: Session[] = [];
    for (const draft of drafts) {
      const existing = existingSessions.get(draft.sessionId);
      const projectIds: string[] = [];
      for (const root of draft.workspaceRoots) {
        if (!projectCache.has(root)) {
          projectCache.set(root, await resolveProjectInfo(root));
        }
        const info = projectCache.get(root);
        if (!info) {
          continue;
        }
        projectIds.push(info.projectId);
        const existingProject = existingProjects.get(info.projectId);
        if (existingProject) {
          existingProject.lastSeenAt = now.toISOString();
          if (!existingProject.roots.includes(info.root)) {
            existingProject.roots.push(info.root);
          }
          if (info.gitRemoteUrl) {
            existingProject.gitRemoteUrl = info.gitRemoteUrl;
          }
        } else {
          existingProjects.set(info.projectId, {
            projectId: info.projectId,
            name: info.name,
            roots: [info.root],
            gitRemoteUrl: info.gitRemoteUrl,
            lastSeenAt: now.toISOString(),
          });
        }
      }

      const summary = buildSessionSummary(draft);
      const titleCandidate = buildTitleCandidate(draft);
      const uniqueProjectIds = Array.from(new Set(projectIds));

      const session: Session = {
        sessionId: draft.sessionId,
        conversationId: draft.conversationId,
        generationIds: Array.from(draft.generationIds),
        projectIds: uniqueProjectIds,
        startedAt: draft.startedAt,
        lastEventAt: draft.lastEventAt,
        titleCandidate,
        summary,
        threadId: existing?.threadId,
        confidence: existing?.confidence,
        tags: existing?.tags ?? [],
        touchedFiles: Array.from(draft.touchedFiles),
      };

      sessions.push(session);
    }

    const sessionsById = new Map(sessions.map((session) => [session.sessionId, session]));

    const threads = new Map(existingThreads);
    const baselineConfig = this.baselineConfig;

    for (const session of sessions) {
      const previous = existingSessions.get(session.sessionId);
      let assignedThreadId = session.threadId;
      if (assignedThreadId && !threads.has(assignedThreadId)) {
        assignedThreadId = undefined;
      }

      const candidateScores = buildCandidateScores(
        session,
        threads.values(),
        now,
        baselineConfig,
        this.index.activeThreadId,
        this.threadingMode,
        this.learnedScorer,
      );

      const best = candidateScores[0];
      const second = candidateScores[1];
      const scoreGap =
        best && second ? Math.max(0, best.score - second.score) : undefined;

      if (!assignedThreadId) {
        const linkAllowed = best ? passesLinkGate(best.features, baselineConfig) : false;
        if (!best || best.score < baselineConfig.threshold || !linkAllowed) {
          const createdAt = session.startedAt || now.toISOString();
          const threadId = randomUUID();
          const plan = createEmptyPlan(now.toISOString());
          const newThread: Thread = {
            threadId,
            title: session.titleCandidate || 'New Thread',
            summary: session.summary,
            status: 'active',
            pinned: false,
            createdAt,
            updatedAt: now.toISOString(),
            lastActivityAt: session.lastEventAt || createdAt,
            relatedProjects: [...session.projectIds],
            sessionIds: [],
            plan,
            externalLinks: [],
            recentFiles: [...session.touchedFiles],
          };
          threads.set(threadId, newThread);
          assignedThreadId = threadId;
        } else {
          assignedThreadId = best.thread.threadId;
        }
      }

      session.threadId = assignedThreadId;
      session.assignedThreadId = assignedThreadId;
      session.bestScore = best?.score;
      session.secondBestScore = second?.score;
      session.scoreGap = scoreGap;
      session.confidenceLabel = computeConfidenceLabel(scoreGap);

      const assignedCandidate = candidateScores.find(
        (candidate) => candidate.thread.threadId === assignedThreadId,
      );
      if (assignedCandidate) {
        session.assignedScore = assignedCandidate.score;
        session.scoreFeatures = assignedCandidate.features;
        session.confidence = computeConfidence(candidateScores, assignedCandidate);
        if (session.confidenceLabel === 'low') {
          session.confidence = Math.min(session.confidence, 0.49);
        }
      } else {
        session.assignedScore = assignedThreadId ? 1 : undefined;
        session.scoreFeatures = emptyFeatures();
        session.confidence = assignedThreadId ? 1 : undefined;
      }

      const lowConfidence = session.confidenceLabel === 'low';
      const shouldLogDebug =
        !previous ||
        previous.threadId !== assignedThreadId ||
        previous.lastEventAt !== session.lastEventAt ||
        (lowConfidence && previous?.confidenceLabel !== 'low') ||
        (lowConfidence && previous?.scoreGap !== session.scoreGap);
      if (shouldLogDebug) {
        const topCandidates = candidateScores.slice(0, 3).map((candidate) => ({
          threadId: candidate.thread.threadId,
          title: candidate.thread.title,
          score: candidate.score,
          features: candidate.features,
        }));
        await appendScoreDebug(this.dataDir, {
          ts: now.toISOString(),
          sessionId: session.sessionId,
          conversationId: session.conversationId,
          assignedThreadId,
          bestScore: session.bestScore,
          secondBestScore: session.secondBestScore,
          scoreGap: session.scoreGap,
          confidenceLabel: session.confidenceLabel,
          candidates: topCandidates,
        });
      }
    }

    const sessionsByThread = new Map<string, Session[]>();
    for (const session of sessions) {
      if (!session.threadId) {
        continue;
      }
      if (!sessionsByThread.has(session.threadId)) {
        sessionsByThread.set(session.threadId, []);
      }
      sessionsByThread.get(session.threadId)?.push(session);
    }

    const nextThreads = new Map<string, Thread>();
    for (const [threadId, threadSessions] of sessionsByThread.entries()) {
      const existing = threads.get(threadId);
      const sortedSessions = threadSessions.sort((a, b) =>
        a.lastEventAt.localeCompare(b.lastEventAt),
      );
      const lastActivityAt =
        sortedSessions[sortedSessions.length - 1]?.lastEventAt ??
        existing?.lastActivityAt ??
        now.toISOString();
      const relatedProjects = Array.from(
        new Set(sortedSessions.flatMap((session) => session.projectIds)),
      );
      const recentFiles = collectRecentFiles(
        [...sortedSessions].reverse(),
      );

      const summary =
        existing?.summary && existing.summary.trim().length > 0
          ? existing.summary
          : sortedSessions[sortedSessions.length - 1]?.summary ?? 'Thread summary';

      const title =
        existing?.title && existing.title.trim().length > 0
          ? existing.title
          : sortedSessions[0]?.titleCandidate ?? 'New Thread';

      const createdAt = existing?.createdAt ?? sortedSessions[0]?.startedAt;

      const thread: Thread = {
        threadId,
        title,
        summary,
        status: existing?.status ?? 'active',
        pinned: existing?.pinned ?? false,
        createdAt: createdAt ?? now.toISOString(),
        updatedAt: now.toISOString(),
        lastActivityAt,
        relatedProjects,
        sessionIds: sortedSessions.map((session) => session.sessionId),
        plan: existing?.plan ?? createEmptyPlan(now.toISOString()),
        externalLinks: existing?.externalLinks ?? [],
        textBlob: existing?.textBlob,
        recentFiles,
      };
      thread.textBlob = buildThreadText(thread, sessionsById);
      nextThreads.set(threadId, thread);
    }

    for (const [threadId, thread] of threads.entries()) {
      if (!nextThreads.has(threadId)) {
        nextThreads.set(threadId, thread);
      }
    }

    const nextThreadsList = Array.from(nextThreads.values());
    const nextSessionsList = sessions;
    const nextProjectsList = Array.from(existingProjects.values());

    const latestThread = nextThreadsList
      .slice()
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))[0];
    this.index.activeThreadId = latestThread?.threadId ?? this.index.activeThreadId;
    this.index.lastIngestedAt = now.toISOString();
    this.index.updatedAt = now.toISOString();

    this.threads = nextThreadsList;
    this.sessions = nextSessionsList;
    this.projects = nextProjectsList;

    await this.save();
  }

  async save() {
    const files = getStateFiles(this.dataDir);
    await writeJsonFile(files.projectsPath, this.projects);
    await writeJsonFile(files.sessionsPath, this.sessions);
    await writeJsonFile(files.threadsPath, this.threads);
    await writeJsonFile(files.indexPath, this.index);
  }

  async recordAction(type: UserActionType, details: Record<string, unknown>) {
    const action: UserAction = {
      actionId: randomUUID(),
      ts: new Date().toISOString(),
      type,
      details,
    };
    await appendTrainingAction(this.dataDir, action);
    return action;
  }

  private async writeMoveExamples(
    session: Session,
    chosenThreadId: string,
    actionId: string,
  ) {
    const now = new Date();
    const candidateScores = buildCandidateScores(
      session,
      this.threads,
      now,
      this.baselineConfig,
      this.index.activeThreadId,
      this.threadingMode,
      this.learnedScorer,
    );
    const chosen = candidateScores.find(
      (candidate) => candidate.thread.threadId === chosenThreadId,
    );
    const negatives = candidateScores
      .filter((candidate) => candidate.thread.threadId !== chosenThreadId)
      .slice(0, 3)
      .map((candidate) => ({
        threadHash: hashId(candidate.thread.threadId),
        score: candidate.score,
        features: candidate.features,
      }));

    await appendTrainingExample(this.dataDir, {
      id: randomUUID(),
      ts: now.toISOString(),
      type: 'move_session',
      actionId,
      sessionHash: hashId(session.sessionId),
      chosenThreadHash: hashId(chosenThreadId),
      chosenScore: chosen?.score,
      chosenFeatures: chosen?.features ?? emptyFeatures(),
      negatives,
      baselineVersion: this.baselineConfig.version,
    });
  }

  private async writeMergeExample(
    sourceThreadId: string,
    targetThreadId: string,
    actionId: string,
  ) {
    await appendTrainingExample(this.dataDir, {
      id: randomUUID(),
      ts: new Date().toISOString(),
      type: 'merge_threads',
      actionId,
      threadAHash: hashId(sourceThreadId),
      threadBHash: hashId(targetThreadId),
      baselineVersion: this.baselineConfig.version,
    });
  }

  async moveSession(sessionId: string, threadId: string) {
    const session = this.getSession(sessionId);
    if (!session) {
      throw new Error('Session not found');
    }
    const previousThreadId = session.threadId;
    session.threadId = threadId;
    session.confidence = 1;
    const action = await this.recordAction('MOVE_SESSION', {
      sessionId,
      fromThreadId: previousThreadId,
      toThreadId: threadId,
    });
    await this.writeMoveExamples(session, threadId, action.actionId);
    await this.refreshFromEvents();
  }

  async renameThread(threadId: string, title: string) {
    const thread = this.getThread(threadId);
    if (!thread) {
      throw new Error('Thread not found');
    }
    thread.title = title;
    thread.updatedAt = new Date().toISOString();
    await this.recordAction('RENAME_THREAD', { threadId, title });
    await this.save();
  }

  async setThreadPinned(threadId: string, pinned: boolean) {
    const thread = this.getThread(threadId);
    if (!thread) {
      throw new Error('Thread not found');
    }
    thread.pinned = pinned;
    thread.updatedAt = new Date().toISOString();
    await this.recordAction(pinned ? 'PIN_THREAD' : 'UNPIN_THREAD', {
      threadId,
    });
    await this.save();
  }

  async setThreadStatus(threadId: string, status: ThreadStatus) {
    const thread = this.getThread(threadId);
    if (!thread) {
      throw new Error('Thread not found');
    }
    thread.status = status;
    thread.updatedAt = new Date().toISOString();
    const actionType: UserActionType =
      status === 'done'
        ? 'MARK_DONE'
        : status === 'paused'
          ? 'MARK_PAUSED'
          : 'MARK_ACTIVE';
    await this.recordAction(actionType, { threadId, status });
    await this.save();
  }

  async mergeThreads(sourceThreadId: string, targetThreadId: string) {
    if (sourceThreadId === targetThreadId) {
      return;
    }
    const source = this.getThread(sourceThreadId);
    const target = this.getThread(targetThreadId);
    if (!source || !target) {
      throw new Error('Thread not found');
    }
    for (const session of this.sessions) {
      if (session.threadId === sourceThreadId) {
        session.threadId = targetThreadId;
      }
    }
    this.threads = this.threads.filter((thread) => thread.threadId !== sourceThreadId);
    const action = await this.recordAction('MERGE_THREADS', {
      sourceThreadId,
      targetThreadId,
    });
    await this.writeMergeExample(sourceThreadId, targetThreadId, action.actionId);
    await this.refreshFromEvents();
  }

  async setActiveThread(threadId?: string) {
    this.index.activeThreadId = threadId;
    this.index.updatedAt = new Date().toISOString();
    await this.save();
  }

  async createThread(options: {
    title: string;
    summary?: string;
    projectIds?: string[];
    touchedFiles?: string[];
  }): Promise<Thread> {
    const now = new Date().toISOString();
    const thread: Thread = {
      threadId: randomUUID(),
      title: options.title,
      summary: options.summary ?? '',
      status: 'active',
      pinned: false,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      relatedProjects: options.projectIds ?? [],
      sessionIds: [],
      plan: createEmptyPlan(now),
      externalLinks: [],
      recentFiles: options.touchedFiles ?? [],
      textBlob: options.summary ?? options.title,
    };
    this.threads.push(thread);
    await this.save();
    return thread;
  }
}
