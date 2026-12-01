export type ThreadPlan = {
  goal: string;
  currentPlan: string[];
  constraints: string[];
  nextActions: string[];
  established?: string;
  decisions?: string[];
  references?: string[];
  updatedAt: string;
};

export type WorkNotes = Pick<ThreadPlan, 'goal' | 'nextActions'> &
  Required<Pick<ThreadPlan, 'established' | 'decisions' | 'references'>>;

export type Project = {
  projectId: string;
  name: string;
  roots: string[];
  gitRemoteUrl?: string;
  lastSeenAt: string;
};

export type ChatEvidence = {
  latestResponse?: { text: string; at: string };
};

export type ChatSource = string;

export type HistoryStatus = {
  availability: 'available' | 'missing' | 'unsupported' | 'error';
  detail: string;
  lastSuccessAt?: string;
};

export function lastHistorySuccess(
  state: Pick<AtlasState, 'historySources' | 'cursorHistoryStatus' | 'claudeHistoryStatus' | 'lastIngestedAt'>,
  source: ChatSource,
): string | undefined {
  const saved = state.historySources?.[source];
  if (saved) {
    return saved.lastSuccessAt;
  }
  const legacy = source === 'cursor' ? state.cursorHistoryStatus
    : source === 'claude' ? state.claudeHistoryStatus : undefined;
  return /^.+ history: \d+ (completed chats|sessions) available$/.test(legacy ?? '') ? state.lastIngestedAt : undefined;
}

export type OriginalChat = {
  source: ChatSource;
  id: string;
  title: string;
  root?: string;
  cliSessionId?: string;
  metadata?: Record<string, string>;
};

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
export const CLAUDE_DESKTOP_ID = new RegExp('^local_' + UUID + '$', 'i');
export const CHAT_UUID = new RegExp('^' + UUID + '$', 'i');

export type Session = {
  sessionId: string;
  conversationId: string;
  generationIds?: string[];
  projectIds: string[];
  startedAt: string;
  lastEventAt: string;
  titleCandidate: string;
  summary: string;
  confirmedChat?: ChatEvidence;
  cursorChatId?: string;
  cursorTitle?: string;
  originalChat?: OriginalChat;
  threadId?: string;
  assignedThreadId?: string;
  assignedScore?: number;
  confidence?: number;
  scoreGap?: number;
  confidenceLabel?: 'low' | 'medium' | 'high';
  bestScore?: number;
  secondBestScore?: number;
  scoreFeatures?: {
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
  tags?: string[];
  touchedFiles: string[];
};

export type ThreadStatus = 'active' | 'paused' | 'done';

export type Thread = {
  threadId: string;
  title: string;
  summary: string;
  status: ThreadStatus;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  relatedProjects: string[];
  sessionIds: string[];
  hadSessions?: true;
  plan: ThreadPlan;
  externalLinks: string[];
  textBlob?: string;
  recentFiles?: string[];
};

export type UserActionType =
  | 'MOVE_SESSION'
  | 'MERGE_THREADS'
  | 'RENAME_THREAD'
  | 'PIN_THREAD'
  | 'UNPIN_THREAD'
  | 'MARK_DONE'
  | 'MARK_PAUSED'
  | 'MARK_ACTIVE'
  | 'OVERRIDE_ASSIGNMENT';

export type UserAction = {
  actionId: string;
  ts: string;
  type: UserActionType;
  details: Record<string, unknown>;
};

export type AtlasState = {
  version: number;
  updatedAt: string;
  projects: Project[];
  sessions: Session[];
  threads: Thread[];
  activeThreadId?: string;
  lastIngestedAt?: string;
  cursorHistoryStatus?: string;
  claudeHistoryStatus?: string;
  historySources?: Partial<Record<ChatSource, HistoryStatus>>;
};

export function createEmptyPlan(timestamp = new Date().toISOString()): ThreadPlan {
  return {
    goal: '',
    currentPlan: [],
    constraints: [],
    nextActions: [],
    updatedAt: timestamp,
  };
}

export function isManuallyEmptyThread(thread: Thread, hasSessions: boolean): boolean {
  return !hasSessions && thread.sessionIds.length === 0 && (!thread.hadSessions || hasSavedWork(thread));
}

export function hasSavedWork(thread: Thread): boolean {
  const plan = thread.plan;
  return Boolean(
    plan.goal || plan.established || plan.currentPlan.length || plan.constraints.length ||
    plan.nextActions.length || plan.decisions?.length || plan.references?.length ||
    thread.externalLinks.length,
  );
}

export function isPlaceholderChatTitle(title: string): boolean {
  return !title.trim() || /^(new (chat|agent|thread)|untitled( session)?)$/i.test(title.trim());
}

export function getOriginalChat(session: Session): OriginalChat | undefined {
  if (session.originalChat) {
    return session.originalChat;
  }
  return session.cursorChatId
    ? {
        source: 'cursor',
        id: session.cursorChatId,
        title: session.cursorTitle ?? session.titleCandidate,
      }
    : undefined;
}
