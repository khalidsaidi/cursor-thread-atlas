import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  AtlasState,
  ChatEvidence,
  Project,
  Session,
  Thread,
  ThreadStatus,
  UserAction,
  UserActionType,
  WorkNotes,
} from './types';
import { createEmptyPlan, getOriginalChat, hasSavedWork, isManuallyEmptyThread, isPlaceholderChatTitle, legacyHistorySuccess } from './types';
import type { LocalHistory } from './cursorHistory';
import type { NormalizedHookEvent } from './hookTypes';
import { progressExcerpt } from './progressExcerpt';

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
  cursorHistoryStatus?: string;
  claudeHistoryStatus?: string;
  historySources?: AtlasState['historySources'];
};

type SavedSnapshot = {
  projects: Project[];
  sessions: Session[];
  threads: Thread[];
  index: IndexState;
};

type SessionDraft = {
  sessionId: string;
  conversationId: string;
  startedAt: string;
  lastEventAt: string;
  startsWithPrompt: boolean;
  confirmedChat?: ChatEvidence;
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
  snapshotPath: string;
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
    snapshotPath: path.join(stateDir, 'snapshot.json'),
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

async function readOptionalFile(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

function parseSavedFile<T>(filePath: string, raw: string, valid: (value: unknown) => boolean): T {
  try {
    const value: unknown = JSON.parse(raw);
    if (valid(value)) {
      return value as T;
    }
  } catch {
    // Report the affected file without displaying its contents.
  }
  throw new Error(`Unable to read the saved archive (${path.basename(filePath)}). Keep this file for recovery.`);
}

async function readLegacyFile<T>(
  filePath: string,
  fallback: T,
  valid: (value: unknown) => boolean,
): Promise<T> {
  const raw = await readOptionalFile(filePath);
  return raw === undefined ? fallback : parseSavedFile<T>(filePath, raw, valid);
}

function isSavedIndex(value: unknown): value is IndexState {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const index = value as Partial<IndexState>;
  return index.version === STATE_VERSION && typeof index.updatedAt === 'string';
}

function isSavedSnapshot(value: unknown): value is SavedSnapshot {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const snapshot = value as Partial<SavedSnapshot>;
  return (
    Array.isArray(snapshot.projects) &&
    Array.isArray(snapshot.sessions) &&
    Array.isArray(snapshot.threads) &&
    isSavedIndex(snapshot.index)
  );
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
  } catch {
    return DEFAULT_BASELINE_CONFIG;
  }
}

export async function readRecordedEvents(dataDir: string): Promise<NormalizedHookEvent[]> {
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
            const event = JSON.parse(line) as NormalizedHookEvent | null;
            if (event && typeof event.hook_event_name === 'string' && !isInternalEvent(event)) {
              events.push(event);
            }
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

async function readManuallyNamedThreads(dataDir: string): Promise<Set<string>> {
  const namedThreads = new Set<string>();
  try {
    const raw = await fs.readFile(getTrainingFiles(dataDir).actionsPath, 'utf8');
    for (const line of raw.split('\n').filter(Boolean)) {
      try {
        const action = JSON.parse(line) as UserAction;
        if (action?.type === 'RENAME_THREAD' && typeof action.details?.threadId === 'string') {
          namedThreads.add(action.details.threadId);
        }
      } catch {
        // A partial line has no usable action.
      }
    }
  } catch {
    // No saved rename actions.
  }
  return namedThreads;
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

export function isAmbientConversation(conversationId: string): boolean {
  return conversationId.startsWith('ambient-');
}

function isConfirmedChatSession(event: NormalizedHookEvent): boolean {
  const id = event.conversation_id;
  return Boolean(id && id !== 'unknown' && !isAmbientConversation(id) &&
    !/^(force|verify|sim|cli-test|manual|win-test)-/.test(id) &&
    !isInternalEvent(event) &&
    (event.hook_event_name === 'beforeSubmitPrompt' || event.hook_event_name === 'afterAgentResponse'));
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

export function projectRootKey(root: string): string {
  const normalized = root.replace(/\\/g, '/').replace(/\/+$/, '');
  const wsl = /^\/\/wsl(?:\.localhost|\$)\/([^/]+)(\/.*)$/i.exec(normalized);
  if (wsl) {
    return `//wsl.localhost/${wsl[1].toLowerCase()}${wsl[2]}`;
  }
  return /^[a-z]:(?:\/|$)|^\/\//i.test(normalized) ? normalized.toLowerCase() : normalized;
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
        startsWithPrompt: event.hook_event_name === 'beforeSubmitPrompt',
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

      if (isConfirmedChatSession(event)) {
        current.confirmedChat ??= {};
        const response = event.response?.text.trim();
        if (event.hook_event_name === 'afterAgentResponse' && response) {
          current.confirmedChat.latestResponse = {
            text: progressExcerpt(response, event.response?.truncated),
            at: current.lastEventAt,
          };
        }
      }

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

function matchesShiftedSession(draft: SessionDraft, saved: Session): boolean {
  const savedGenerations = saved.generationIds ?? [];
  if (draft.generationIds.size && savedGenerations.length) {
    return savedGenerations.some((id) => draft.generationIds.has(id));
  }
  return !draft.startsWithPrompt && draft.startedAt > saved.startedAt &&
    draft.startedAt <= saved.lastEventAt;
}

function reconcileDrafts(drafts: SessionDraft[], saved: Map<string, Session>) {
  const savedByConversation = new Map<string, Session[]>();
  for (const session of saved.values()) {
    const group = savedByConversation.get(session.conversationId) ?? [];
    group.push(session);
    savedByConversation.set(session.conversationId, group);
  }

  const exactMatches = new Set(drafts.filter((draft) => saved.has(draft.sessionId)).map((draft) => draft.sessionId));
  const candidates = new Map<SessionDraft, Session[]>();
  const claimCounts = new Map<string, number>();
  for (const draft of drafts) {
    if (exactMatches.has(draft.sessionId)) {
      continue;
    }
    const matches = (savedByConversation.get(draft.conversationId) ?? [])
      .filter((session) => matchesShiftedSession(draft, session));
    candidates.set(draft, matches);
    for (const match of matches) {
      claimCounts.set(match.sessionId, (claimCounts.get(match.sessionId) ?? 0) + 1);
    }
  }

  const accepted: { draft: SessionDraft; existing?: Session }[] = [];
  let skipped = 0;
  for (const draft of drafts) {
    const exact = saved.get(draft.sessionId);
    if (exact) {
      accepted.push({ draft, existing: exact });
      continue;
    }
    const matches = candidates.get(draft) ?? [];
    const [match] = matches;
    if (matches.length === 1 && claimCounts.get(match.sessionId) === 1 && !exactMatches.has(match.sessionId)) {
      accepted.push({ draft, existing: match });
    } else if (matches.length || (!draft.startsWithPrompt && savedByConversation.has(draft.conversationId))) {
      skipped += 1;
    } else {
      accepted.push({ draft });
    }
  }
  return { accepted, skipped };
}

export class AtlasStateManager {
  private savedSnapshot: string | undefined;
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
    const raw = await readOptionalFile(files.snapshotPath);
    const snapshot = raw === undefined
      ? {
        projects: await readLegacyFile<Project[]>(files.projectsPath, [], Array.isArray),
        sessions: await readLegacyFile<Session[]>(files.sessionsPath, [], Array.isArray),
        threads: await readLegacyFile<Thread[]>(files.threadsPath, [], Array.isArray),
        index: await readLegacyFile<IndexState>(files.indexPath, {
          version: STATE_VERSION,
          updatedAt: new Date().toISOString(),
        }, isSavedIndex),
      }
      : parseSavedFile<SavedSnapshot>(files.snapshotPath, raw, isSavedSnapshot);
    this.projects = snapshot.projects;
    this.sessions = snapshot.sessions;
    this.threads = snapshot.threads;
    this.index = snapshot.index;
    this.savedSnapshot = raw;
  }

  getState(): AtlasState {
    return {
      version: STATE_VERSION,
      updatedAt: this.index.updatedAt,
      activeThreadId: this.index.activeThreadId,
      lastIngestedAt: this.index.lastIngestedAt,
      cursorHistoryStatus: this.index.cursorHistoryStatus,
      claudeHistoryStatus: this.index.claudeHistoryStatus,
      historySources: this.index.historySources,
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

  async refreshFromEvents(cursorHistory?: LocalHistory, claudeHistory?: LocalHistory) {
    this.baselineConfig = await loadBaselineConfig(this.dataDir);
    const drafts = buildSessionDrafts(await readRecordedEvents(this.dataDir))
      .filter((draft) => draft.confirmedChat);
    const now = new Date();
    const timestamp = now.toISOString();
    const sessions = new Map(this.sessions.map((session) => [session.sessionId, session]));
    const projects = new Map(this.projects.map((project) => [project.projectId, project]));
    const projectIdsByRoot = new Map(
      this.projects.flatMap((project) => project.roots.map((root) => [projectRootKey(root), project.projectId] as const)),
    );
    const threads = new Map(this.threads.map((thread) => [thread.threadId, thread]));
    const { accepted, skipped } = reconcileDrafts(drafts, sessions);
    const newSessions: Session[] = [];

    async function projectForRoot(root: string) {
      const key = projectRootKey(root);
      const savedId = projectIdsByRoot.get(key);
      const savedProject = savedId ? projects.get(savedId) : undefined;
      if (savedProject) {
        projects.set(savedProject.projectId, { ...savedProject, lastSeenAt: timestamp });
        return savedProject.projectId;
      }
      const info = await resolveProjectInfo(root);
      projectIdsByRoot.set(key, info.projectId);
      projects.set(info.projectId, {
        projectId: info.projectId,
        name: info.name,
        roots: [info.root],
        gitRemoteUrl: info.gitRemoteUrl,
        lastSeenAt: timestamp,
      });
      return info.projectId;
    }

    const nativeIds = new Set(cursorHistory?.chats.map((chat) => chat.id));
    for (const { draft, existing } of accepted) {
      if (!existing && nativeIds.has(draft.conversationId)) {
        continue;
      }
      const projectIds = new Set(existing?.projectIds);
      for (const root of draft.workspaceRoots) {
        projectIds.add(await projectForRoot(root));
      }

      const recordedResponse = draft.confirmedChat?.latestResponse;
      const savedResponse = existing?.confirmedChat?.latestResponse;
      const latestResponse = recordedResponse && (!savedResponse || recordedResponse.at >= savedResponse.at)
        ? recordedResponse
        : savedResponse;
      const lastEventAt = existing && existing.lastEventAt > draft.lastEventAt
        ? existing.lastEventAt
        : draft.lastEventAt;
      const session: Session = {
        ...existing,
        sessionId: existing?.sessionId ?? draft.sessionId,
        conversationId: draft.conversationId,
        generationIds: [...new Set([...(existing?.generationIds ?? []), ...draft.generationIds])],
        projectIds: [...projectIds],
        startedAt: existing?.startedAt ?? draft.startedAt,
        lastEventAt,
        titleCandidate: existing?.titleCandidate ?? buildTitleCandidate(draft),
        summary: existing && draft.lastEventAt < existing.lastEventAt
          ? existing.summary
          : latestResponse?.text ?? buildSessionSummary(draft),
        confirmedChat: latestResponse ? { latestResponse } : {},
        touchedFiles: [...new Set([...(existing?.touchedFiles ?? []), ...draft.touchedFiles])],
      };
      sessions.set(session.sessionId, session);
      if (!existing) {
        newSessions.push(session);
      }
    }

    const occupiedThreads = new Set([...sessions.values()].map((session) => session.threadId));
    const chatThreads = new Set([...sessions.values()]
      .filter((session) => session.confirmedChat)
      .map((session) => session.threadId));
    const candidateThreads = new Map([...threads].filter(([id, thread]) =>
      chatThreads.has(id) || isManuallyEmptyThread(thread, occupiedThreads.has(id)),
    ));

    for (const session of newSessions) {
      const candidateScores = buildCandidateScores(
        session,
        candidateThreads.values(),
        now,
        this.baselineConfig,
        this.index.activeThreadId,
        this.threadingMode,
        this.learnedScorer,
      );
      const [best, second] = candidateScores;
      const scoreGap = best && second ? Math.max(0, best.score - second.score) : undefined;
      const match = best && best.score >= this.baselineConfig.threshold &&
        passesLinkGate(best.features, this.baselineConfig) ? best : undefined;
      let threadId = match?.thread.threadId;
      if (!threadId) {
        threadId = randomUUID();
        const thread: Thread = {
          threadId,
          title: session.titleCandidate || 'New Thread',
          summary: session.summary,
          status: 'active',
          pinned: false,
          createdAt: session.startedAt,
          updatedAt: timestamp,
          lastActivityAt: session.lastEventAt,
          relatedProjects: [...session.projectIds],
          sessionIds: [],
          plan: createEmptyPlan(timestamp),
          externalLinks: [],
          recentFiles: [...session.touchedFiles],
        };
        threads.set(threadId, thread);
        candidateThreads.set(threadId, thread);
      }
      session.threadId = threadId;
      session.assignedThreadId = threadId;
      session.bestScore = best?.score;
      session.secondBestScore = second?.score;
      session.scoreGap = scoreGap;
      session.confidenceLabel = computeConfidenceLabel(scoreGap);
      session.assignedScore = match?.score ?? 1;
      session.scoreFeatures = match?.features ?? emptyFeatures();
      session.confidence = match ? computeConfidence(candidateScores, match) : 1;
      if (match && session.confidenceLabel === 'low') {
        session.confidence = Math.min(session.confidence, 0.49);
      }

      await appendScoreDebug(this.dataDir, {
        ts: timestamp,
        sessionId: session.sessionId,
        conversationId: session.conversationId,
        assignedThreadId: threadId,
        bestScore: session.bestScore,
        secondBestScore: session.secondBestScore,
        scoreGap,
        confidenceLabel: session.confidenceLabel,
        candidates: candidateScores.slice(0, 3).map((candidate) => ({
          threadId: candidate.thread.threadId,
          title: candidate.thread.title,
          score: candidate.score,
          features: candidate.features,
        })),
      });
    }

    let imported = 0;
    const chats = [...(cursorHistory?.chats ?? []), ...(claudeHistory?.chats ?? [])];
    const sessionsByConversation = new Map<string, Session>();
    for (const session of sessions.values()) {
      const original = getOriginalChat(session);
      const id = original ? `${original.source}:${original.id}` : `cursor:${session.conversationId}`;
      const previous = sessionsByConversation.get(id);
      if (!previous || session.lastEventAt > previous.lastEventAt) {
        sessionsByConversation.set(id, session);
      }
    }
    let manuallyNamed: Set<string> | undefined;
    for (const chat of chats) {
      const source = chat.source ?? 'cursor';
      const key = `${source}:${chat.id}`;
      const existing = sessionsByConversation.get(key);
      const assigned = existing?.threadId ? threads.get(existing.threadId) : undefined;
      const threadId = assigned?.threadId ?? existing?.threadId ?? randomUUID();
      const projectIds = new Set(existing?.projectIds);
      if (chat.root && projectIds.size === 0) {
        projectIds.add(await projectForRoot(chat.root));
      }
      const savedResponse = existing?.confirmedChat?.latestResponse;
      const latestResponse = chat.latestResponse && (!savedResponse || chat.latestResponse.at >= savedResponse.at)
        ? chat.latestResponse
        : savedResponse;
      const session: Session = {
        ...existing,
        sessionId: existing?.sessionId ?? key,
        conversationId: existing?.conversationId ?? chat.id,
        ...(source === 'cursor' ? { cursorChatId: chat.id, cursorTitle: chat.title } : {}),
        originalChat: {
          source,
          id: chat.id,
          title: chat.title,
          root: chat.root ?? existing?.originalChat?.root,
          cliSessionId: chat.cliSessionId ?? existing?.originalChat?.cliSessionId,
        },
        threadId,
        projectIds: [...projectIds],
        startedAt: existing?.startedAt ?? chat.startedAt,
        lastEventAt: existing && existing.lastEventAt > chat.lastEventAt ? existing.lastEventAt : chat.lastEventAt,
        titleCandidate: !existing || isPlaceholderChatTitle(existing.titleCandidate) ? chat.title : existing.titleCandidate,
        summary: latestResponse?.text ?? existing?.summary ?? '',
        confirmedChat: latestResponse ? { latestResponse } : {},
        touchedFiles: existing?.touchedFiles ?? [],
      };
      sessions.set(session.sessionId, session);
      sessionsByConversation.set(key, session);
      if (!assigned) {
        imported += existing ? 0 : 1;
        threads.set(threadId, {
          threadId,
          title: chat.title,
          summary: session.summary,
          status: 'active',
          pinned: false,
          createdAt: session.startedAt,
          updatedAt: timestamp,
          lastActivityAt: session.lastEventAt,
          relatedProjects: session.projectIds,
          sessionIds: [],
          plan: createEmptyPlan(timestamp),
          externalLinks: [],
        });
      } else if (isPlaceholderChatTitle(assigned.title)) {
        manuallyNamed ??= await readManuallyNamedThreads(this.dataDir);
        if (!manuallyNamed.has(threadId)) {
          threads.set(threadId, { ...assigned, title: chat.title });
        }
      }
    }
    for (const [source, history] of [['cursor', cursorHistory], ['claude', claudeHistory]] as const) {
      if (!history) {
        continue;
      }
      const availability = history.availability ?? 'available';
      const legacy = source === 'cursor' ? this.index.cursorHistoryStatus : this.index.claudeHistoryStatus;
      const lastSuccessAt = availability === 'available'
        ? timestamp
        : this.index.historySources?.[source]?.lastSuccessAt ?? legacyHistorySuccess(legacy, this.index.lastIngestedAt);
      this.index.historySources = {
        ...this.index.historySources,
        [source]: { availability, detail: history.status, lastSuccessAt },
      };
    }

    this.sessions = [...sessions.values()];
    this.projects = [...projects.values()];
    this.threads = [...threads.values()];
    this.updateThreadMembership();
    this.index.lastIngestedAt = timestamp;
    this.index.updatedAt = timestamp;
    await this.save();
    return { skipped, imported };
  }

  private updateThreadMembership(affected?: Set<string | undefined>) {
    const sessionsById = new Map(this.sessions.map((session) => [session.sessionId, session]));
    const sessionsByThread = new Map<string, Session[]>();
    for (const session of this.sessions) {
      if (session.threadId) {
        const group = sessionsByThread.get(session.threadId) ?? [];
        group.push(session);
        sessionsByThread.set(session.threadId, group);
      }
    }

    this.threads = this.threads.map((thread) => {
      if (affected && !affected.has(thread.threadId)) {
        return thread;
      }
      const members = sessionsByThread.get(thread.threadId);
      if (!members) {
        // Preserve legacy records during replay. A manual move can explicitly empty a thread.
        if (!affected || thread.sessionIds.length === 0) {
          return thread;
        }
        const emptied: Thread = {
          ...thread,
          hadSessions: true,
          sessionIds: [],
          relatedProjects: hasSavedWork(thread) ? thread.relatedProjects : [],
          recentFiles: [],
        };
        emptied.textBlob = buildThreadText(emptied, sessionsById);
        return emptied;
      }
      members.sort((a, b) => a.lastEventAt.localeCompare(b.lastEventAt));
      const updated: Thread = {
        ...thread,
        lastActivityAt: members[members.length - 1].lastEventAt,
        relatedProjects: [...new Set(members.flatMap((session) => session.projectIds))],
        sessionIds: members.map((session) => session.sessionId),
        recentFiles: collectRecentFiles([...members].reverse()),
      };
      updated.textBlob = buildThreadText(updated, sessionsById);
      return updated;
    });
  }

  async save() {
    const files = getStateFiles(this.dataDir);
    await fs.mkdir(files.stateDir, { recursive: true });
    const temporary = `${files.snapshotPath}.${randomUUID()}.tmp`;
    const raw = JSON.stringify({
      projects: this.projects,
      sessions: this.sessions,
      threads: this.threads,
      index: this.index,
    } satisfies SavedSnapshot, null, 2);
    try {
      await fs.writeFile(temporary, raw, { flag: 'wx', flush: true });
      if (await readOptionalFile(files.snapshotPath) !== this.savedSnapshot) {
        throw new Error('The archive changed in another window. Try the action again.');
      }
      await fs.rename(temporary, files.snapshotPath);
      this.savedSnapshot = raw;
    } finally {
      await fs.rm(temporary, { force: true });
    }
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

  async moveSession(sessionId: string, threadId: string, markActive = false) {
    const session = this.getSession(sessionId);
    if (!session || !this.getThread(threadId)) {
      throw new Error('Session or thread not found');
    }
    const previousThreadId = session.threadId;
    session.threadId = threadId;
    session.assignedThreadId = threadId;
    session.confidence = 1;
    this.baselineConfig = await loadBaselineConfig(this.dataDir);
    const action = await this.recordAction('MOVE_SESSION', {
      sessionId,
      fromThreadId: previousThreadId,
      toThreadId: threadId,
    });
    await this.writeMoveExamples(session, threadId, action.actionId);
    this.updateThreadMembership(new Set([previousThreadId, threadId]));
    if (markActive) {
      this.index.activeThreadId = threadId;
    }
    await this.save();
  }

  async saveWorkNotes(threadId: string, notes: WorkNotes, expectedUpdatedAt?: string) {
    const thread = this.getThread(threadId);
    if (!thread) {
      throw new Error('Thread not found.');
    }
    if (expectedUpdatedAt && thread.plan.updatedAt !== expectedUpdatedAt) {
      throw new Error('Work notes changed in another window. Reopen the thread and review the saved notes.');
    }
    const updatedAt = new Date().toISOString();
    thread.plan = { ...thread.plan, ...notes, updatedAt };
    thread.updatedAt = updatedAt;
    if (thread.status === 'active') {
      this.index.activeThreadId = threadId;
    }
    await this.save();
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
    if (status === 'active') {
      this.index.activeThreadId = threadId;
    } else if (this.index.activeThreadId === threadId) {
      delete this.index.activeThreadId;
    }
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
    if (hasSavedWork(source)) {
      throw new Error('The source has saved work notes. Link its conversations individually to keep those notes.');
    }
    target.pinned ||= source.pinned;
    for (const session of this.sessions) {
      if (session.threadId === sourceThreadId) {
        session.threadId = targetThreadId;
        session.assignedThreadId = targetThreadId;
      }
    }
    this.threads = this.threads.filter((thread) => thread.threadId !== sourceThreadId);
    const action = await this.recordAction('MERGE_THREADS', {
      sourceThreadId,
      targetThreadId,
    });
    await this.writeMergeExample(sourceThreadId, targetThreadId, action.actionId);
    this.updateThreadMembership(new Set([targetThreadId]));
    if (this.index.activeThreadId === sourceThreadId) {
      this.index.activeThreadId = targetThreadId;
    }
    await this.save();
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
