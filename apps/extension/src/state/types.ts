export type ThreadPlan = {
  goal: string;
  currentPlan: string[];
  constraints: string[];
  nextActions: string[];
  updatedAt: string;
};

export type Project = {
  projectId: string;
  name: string;
  roots: string[];
  gitRemoteUrl?: string;
  lastSeenAt: string;
};

export type Session = {
  sessionId: string;
  conversationId: string;
  generationIds?: string[];
  projectIds: string[];
  startedAt: string;
  lastEventAt: string;
  titleCandidate: string;
  summary: string;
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
