import { afterAll, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { claudeReference } from '../sources/sessionLinks';
import { AtlasStateManager } from './atlasState';
import { progressExcerpt } from './progressExcerpt';
import { buildResumeText, buildThreadDetails } from '../views/threadDetailPanel';

const sourcePresentation = {
  label: (source?: string) => source === 'claude' ? 'Claude Code' : 'Cursor',
  reference: (chat: import('./types').OriginalChat) => chat.source === 'claude'
    ? claudeReference(chat) : [`Session ID: ${chat.id}`],
};

async function writeEvents(
  dataDir: string,
  conversationId: string,
  workspaceRoot: string,
  prompt: string,
  response: string,
  filePath: string,
) {
  const threadDir = path.join(dataDir, 'threads', conversationId);
  await fs.mkdir(threadDir, { recursive: true });
  const eventsPath = path.join(threadDir, 'events.jsonl');
  const now = new Date();
  const events = [
    {
      id: `${conversationId}-1`,
      ts: new Date(now.getTime()).toISOString(),
      hook_event_name: 'beforeSubmitPrompt',
      conversation_id: conversationId,
      workspace_roots: [workspaceRoot],
      prompt: { text: prompt, length: prompt.length, truncated: false },
    },
    {
      id: `${conversationId}-2`,
      ts: new Date(now.getTime() + 1000).toISOString(),
      hook_event_name: 'afterAgentResponse',
      conversation_id: conversationId,
      workspace_roots: [workspaceRoot],
      response: { text: response, length: response.length, truncated: false },
    },
    {
      id: `${conversationId}-3`,
      ts: new Date(now.getTime() + 2000).toISOString(),
      hook_event_name: 'afterFileEdit',
      conversation_id: conversationId,
      workspace_roots: [workspaceRoot],
      file_edit: {
        file_path: filePath,
        edits_count: 1,
        chars_added: 120,
        chars_removed: 20,
      },
    },
    {
      id: `${conversationId}-4`,
      ts: new Date(now.getTime() + 3000).toISOString(),
      hook_event_name: 'stop',
      conversation_id: conversationId,
      workspace_roots: [workspaceRoot],
      status: 'completed',
      loop_count: 1,
    },
  ];
  const lines = events.map((event) => `${JSON.stringify(event)}\n`).join('');
  await fs.appendFile(eventsPath, lines, 'utf8');
}

describe('AtlasStateManager cross-repo simulation', () => {
  const tempDir = path.join(
    os.tmpdir(),
    `thread-atlas-test-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
  );

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('clusters three cross-repo sessions into one thread', async () => {
    await writeEvents(
      tempDir,
      'conv-a',
      '/repo-a',
      'Auth refresh bug: investigate token cache retries and reliability.',
      'Auth refresh bug across repos. Focus on token cache, retries, and auth reliability fixes.',
      '/repo-a/src/auth/refresh.ts',
    );
    await writeEvents(
      tempDir,
      'conv-b',
      '/repo-b',
      'Token cache + retries: align auth refresh behavior for reliability.',
      'Token cache retries for auth refresh reliability. Ensure consistent behavior across repos.',
      '/repo-b/src/auth/token-cache.ts',
    );
    await writeEvents(
      tempDir,
      'conv-c',
      '/repo-c',
      'Docs: update auth reliability notes for refresh + token cache.',
      'Document auth refresh reliability, token cache retries, and recovery steps.',
      '/repo-c/docs/auth-reliability.md',
    );

    const manager = await AtlasStateManager.create(tempDir);
    await manager.refreshFromEvents();

    const threads = manager.getThreads();
    const sessions = manager.getSessions();
    const debugPath = path.join(tempDir, 'state', 'score-debug.jsonl');
    let debugLines: unknown[] = [];
    try {
      const debugRaw = await fs.readFile(debugPath, 'utf8');
      debugLines = debugRaw
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line));
    } catch {
      // ignore
    }

    const threadId = threads[0]?.threadId;
    const allAssigned = sessions.every((session) => session.threadId === threadId);
    if (threads.length !== 1 || !allAssigned) {
      console.log('Score debug:', JSON.stringify(debugLines, null, 2));
    }

    expect(threads.length).toBe(1);
    expect(sessions.length).toBe(3);
    expect(allAssigned).toBe(true);
  });

  it('keeps unrelated cross-repo sessions separated', async () => {
    const localDir = path.join(
      os.tmpdir(),
      `thread-atlas-test-unrelated-${Date.now()}-${Math.floor(
        Math.random() * 1000,
      )}`,
    );
    await writeEvents(
      localDir,
      'conv-auth',
      '/repo-auth',
      'Auth: refresh token bug investigation.',
      'Investigate auth refresh token bug in login flow.',
      '/repo-auth/src/auth/refresh.ts',
    );
    await writeEvents(
      localDir,
      'conv-ui',
      '/repo-ui',
      'UI: update landing page typography and layout.',
      'Adjust hero typography and spacing for the landing page.',
      '/repo-ui/src/components/Hero.tsx',
    );
    await writeEvents(
      localDir,
      'conv-infra',
      '/repo-infra',
      'Infra: tighten CI pipeline caching for build artifacts.',
      'Tune CI caching and artifact retention policies.',
      '/repo-infra/ci/cache.yaml',
    );

    const manager = await AtlasStateManager.create(localDir);
    await manager.refreshFromEvents();

    const threads = manager.getThreads();
    const sessions = manager.getSessions();
    const uniqueThreads = new Set(sessions.map((session) => session.threadId));
    expect(threads.length).toBe(3);
    expect(uniqueThreads.size).toBe(3);

    await fs.rm(localDir, { recursive: true, force: true });
  });

  it('keeps same-repo different topics in separate threads', async () => {
    const localDir = path.join(
      os.tmpdir(),
      `thread-atlas-test-same-repo-${Date.now()}-${Math.floor(
        Math.random() * 1000,
      )}`,
    );
    await writeEvents(
      localDir,
      'conv-topic-a',
      '/repo-shared',
      'Topic A: authentication refresh edge cases.',
      'Review auth refresh edge cases and retry logic.',
      '/repo-shared/src/auth/refresh.ts',
    );
    await writeEvents(
      localDir,
      'conv-topic-b',
      '/repo-shared',
      'Topic B: UI redesign for settings panel.',
      'Draft redesign for settings panel layout and spacing.',
      '/repo-shared/src/ui/SettingsPanel.tsx',
    );

    const manager = await AtlasStateManager.create(localDir);
    await manager.refreshFromEvents();

    const threads = manager.getThreads();
    const sessions = manager.getSessions();
    const uniqueThreads = new Set(sessions.map((session) => session.threadId));
    expect(threads.length).toBe(2);
    expect(uniqueThreads.size).toBe(2);

    await fs.rm(localDir, { recursive: true, force: true });
  });
});

it('preserves a moved session when replay starts at a later event', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-atlas-test-shifted-session-'));
  const conversationId = 'conv-shifted-session';

  try {
    await writeEvents(
      dataDir,
      conversationId,
      '/repo-auth',
      'Investigate the refresh token cache.',
      'Reproduced the expired token retry.',
      '/repo-auth/src/auth/refresh.ts',
    );

    const manager = await AtlasStateManager.create(dataDir);
    await manager.refreshFromEvents();
    const [originalSession] = manager.getSessions();
    const [sourceThread] = manager.getThreads();
    const targetThread = await manager.createThread({ title: 'Owner-selected thread' });
    await manager.moveSession(originalSession.sessionId, targetThread.threadId);
    expect(manager.getThread(sourceThread.threadId)?.sessionIds).toEqual([]);

    const eventsPath = path.join(dataDir, 'threads', conversationId, 'events.jsonl');
    const originalLog = await fs.readFile(eventsPath, 'utf8');
    await fs.writeFile(eventsPath, originalLog.slice(originalLog.indexOf('\n') + 1));

    const reopened = await AtlasStateManager.create(dataDir);
    expect(reopened.getSession(originalSession.sessionId)?.threadId).toBe(targetThread.threadId);
    await reopened.refreshFromEvents();

    expect(reopened.getSessions()).toEqual([
      expect.objectContaining({
        sessionId: originalSession.sessionId,
        threadId: targetThread.threadId,
      }),
    ]);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

it('imports completed Cursor chats without replacing saved titles or assignments', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-atlas-test-cursor-history-'));
  const root = '/repo-qemu';
  const existingId = 'existing-chat';

  try {
    await writeEvents(dataDir, existingId, root, 'Original prompt', 'Old reply', root + '/readme.md');
    const manager = await AtlasStateManager.create(dataDir);
    await manager.refreshFromEvents();
    const [oldSession] = manager.getSessions();
    const saved = await manager.createThread({ title: 'Owner named this thread' });
    await manager.moveSession(oldSession.sessionId, saved.threadId);
    await manager.setThreadPinned(saved.threadId, true);

    const timestamp = new Date().toISOString();
    const history = {
      status: 'Cursor local history: 2 completed chats available',
      chats: [
        { id: existingId, root, title: 'Cursor renamed the chat', startedAt: timestamp, lastEventAt: timestamp },
        { id: 'fresh-chat', root, title: 'New completed qemu check', startedAt: timestamp, lastEventAt: timestamp,
          latestResponse: { text: 'Check passed', at: timestamp } },
      ],
    };

    expect((await manager.refreshFromEvents({ cursor: history })).imported).toBe(1);
    const reopened = await AtlasStateManager.create(dataDir);
    expect((await reopened.refreshFromEvents({ cursor: history })).imported).toBe(0);
    expect(reopened.getSessions()).toHaveLength(2);
    expect(reopened.getSession(oldSession.sessionId)).toMatchObject({
      threadId: saved.threadId,
      cursorTitle: 'Cursor renamed the chat',
    });
    expect(reopened.getThread(saved.threadId)).toMatchObject({ title: 'Owner named this thread', pinned: true });
    expect(reopened.getSession('cursor:fresh-chat')).toMatchObject({
      confirmedChat: { latestResponse: { text: 'Check passed' } },
      projectIds: oldSession.projectIds,
    });
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

it('keeps Claude and Cursor originals distinct across Refresh and preserves a saved rename', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-atlas-test-originals-'));
  const at = new Date().toISOString();
  const cursor = {
    status: 'Cursor history available',
    chats: [{ id: 'same-id', title: 'Cursor title', root: '/repo-qemu', startedAt: at, lastEventAt: at }],
  };
  const claude = {
    status: 'Claude history available',
    chats: [{ source: 'claude' as const, id: 'same-id', title: 'Claude title', root: '/repo-qemu', startedAt: at, lastEventAt: at }],
  };

  try {
    const manager = await AtlasStateManager.create(dataDir);
    expect((await manager.refreshFromEvents({ cursor, claude })).imported).toBe(2);
    const saved = manager.getSession('claude:same-id');
    expect(saved?.originalChat).toMatchObject({ source: 'claude', title: 'Claude title' });
    expect(manager.getSession('cursor:same-id')?.originalChat).toMatchObject({ source: 'cursor', title: 'Cursor title' });
    const threadId = saved?.threadId ?? '';
    await manager.renameThread(threadId, 'Owner title');
    await manager.setThreadPinned(threadId, true);

    const reopened = await AtlasStateManager.create(dataDir);
    expect((await reopened.refreshFromEvents({ cursor, claude })).imported).toBe(0);
    expect(reopened.getSessions()).toHaveLength(2);
    expect(reopened.getSession('claude:same-id')?.threadId).toBe(threadId);
    expect(reopened.getThread(threadId)).toMatchObject({ title: 'Owner title', pinned: true });
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

it('copies a complete progress excerpt and identifies the original when no next action was saved', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-atlas-test-recap-'));
  try {
    const at = new Date().toISOString();
    const id = 'local_00000000-0000-0000-0000-000000000001';
    const cliSessionId = '00000000-0000-0000-0000-000000000002';
    const complete = 'The first check passed.';
    const response = `${complete} The second check ${'continued '.repeat(50)}until it passed.`;
    expect(progressExcerpt(response)).toBe(complete);
    expect(progressExcerpt(`${complete}\n2. ${'Details '.repeat(80)}`)).toBe(complete);

    const manager = await AtlasStateManager.create(dataDir);
    await manager.refreshFromEvents({ claude: {
      status: 'Claude history available',
      chats: [{
        id,
        cliSessionId,
        title: 'Original testing chat',
        startedAt: at,
        lastEventAt: at,
        latestResponse: { text: response.slice(0, 499) + '…', at },
      }],
    } });
    const thread = manager.getThreads()[0];
    const details = buildThreadDetails(manager.getState(), thread.threadId);
    expect(details).toBeDefined();
    if (!details) {
      return;
    }
    const recap = buildResumeText(details, sourcePresentation);
    expect(recap).toContain('Saved next actions\nNo next action was saved in Thread Atlas.');
    expect(recap).toContain(`\n> ${complete}`);
    expect(recap).toContain(`Claude Code · Original testing chat\nclaude://claude.ai/epitaxy/${id}`);
    expect(recap).toContain(`Claude Code session ID: ${cliSessionId}`);
    expect(recap).not.toContain('The second check');

    details.thread.plan.nextActions.push('Run the second check.');
    expect(buildResumeText(details, sourcePresentation)).toContain('Saved next actions\n- Run the second check.');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

it('keeps linked originals and saved work on a partial refresh and a retry', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-atlas-linked-work-'));
  try {
    const at = new Date().toISOString();
    const cursorId = '00000000-0000-0000-0000-000000000001';
    const claudeId = 'local_00000000-0000-0000-0000-000000000002';
    const cursor = {
      status: 'Found Cursor history',
      chats: [{ id: cursorId, title: 'Check output', startedAt: at, lastEventAt: at }],
    };
    const claude = {
      status: 'Found Claude Code history',
      chats: [{
        id: claudeId, source: 'claude' as const, title: 'Review output', startedAt: at, lastEventAt: at,
        latestResponse: { text: 'A transcript reply.', at },
      }],
    };
    const manager = await AtlasStateManager.create(dataDir);
    await manager.refreshFromEvents({ cursor, claude });
    const workId = manager.getSession(`cursor:${cursorId}`)?.threadId ?? '';
    const claudeSuccess = manager.getState().historySources?.claude?.lastSuccessAt;
    expect(claudeSuccess).toBeTruthy();
    await manager.renameThread(workId, 'Verify release');
    await manager.setThreadPinned(workId, true);
    await manager.moveSession(`claude:${claudeId}`, workId, true);
    const notes = {
      goal: 'Verify both outputs.',
      established: 'The local command finished.',
      decisions: ['Use local evidence.'],
      references: ['docs/results.md', 'main'],
      nextActions: ['Compare the two outputs.'],
    };
    await manager.saveWorkNotes(workId, notes);

    const retry = await AtlasStateManager.create(dataDir);
    await retry.refreshFromEvents({ cursor, claude: { chats: [], availability: 'missing', status: 'Claude Code history is missing.' } });
    expect(retry.getState().historySources?.claude).toMatchObject({
      availability: 'missing',
      lastSuccessAt: claudeSuccess,
    });
    expect(retry.getState().historySources?.cursor?.availability).toBe('available');
    expect((await retry.refreshFromEvents({ cursor, claude })).imported).toBe(0);
    expect(retry.getSessionsForThread(workId)).toHaveLength(2);
    expect(retry.getState().activeThreadId).toBe(workId);
    expect(retry.getThread(workId)).toMatchObject({ title: 'Verify release', pinned: true, plan: notes });
    const details = buildThreadDetails(retry.getState(), workId);
    if (!details) {
      throw new Error('Linked work was not found.');
    }
    const recap = buildResumeText(details, sourcePresentation);
    expect(recap).toContain('Established findings (saved)\nThe local command finished.');
    expect(recap).toContain('Saved decisions\n- Use local evidence.');
    expect(recap).toContain('Saved next actions\n- Compare the two outputs.');
    expect(recap).toContain(`Session ID: ${cursorId}`);
    expect(recap).toContain(`claude://claude.ai/epitaxy/${claudeId}`);
    expect(recap).toContain('Transcript excerpts (recorded replies)');
    expect(recap).toContain('> A transcript reply.');
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

it('upgrades legacy snapshots on the first save and preserves user-edited titles', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-atlas-upgrade-'));
  try {
    const stateDir = path.join(dataDir, 'state');
    await fs.mkdir(stateDir);
    const legacyThread = {
      threadId: 'legacy', title: 'My saved work', summary: '', status: 'paused',
      pinned: true, createdAt: '2026-01-01', updatedAt: '2026-01-01',
      lastActivityAt: '2026-01-01', relatedProjects: [], sessionIds: [],
      plan: { goal: '', constraints: [], currentPlan: [], nextActions: [], updatedAt: '2026-01-01' },
      externalLinks: [],
    };
    const legacyPath = path.join(stateDir, 'threads.json');
    const legacyContents = JSON.stringify([legacyThread]);
    await fs.writeFile(legacyPath, legacyContents);

    const manager = await AtlasStateManager.create(dataDir);
    expect(manager.getThread('legacy')).toEqual(legacyThread);
    expect(await fs.readdir(stateDir)).toEqual(['threads.json']);
    const stale = await AtlasStateManager.create(dataDir);
    await manager.renameThread('legacy', 'Renamed work');
    await expect(stale.setThreadPinned('legacy', false)).rejects.toThrow('changed in another window');

    const reopened = await AtlasStateManager.create(dataDir);
    expect(reopened.getThread('legacy')).toMatchObject({
      title: 'Renamed work', status: 'paused', pinned: true,
    });
    expect(await fs.readFile(legacyPath, 'utf8')).toBe(legacyContents);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

it('reports an unreadable archive and leaves it available for recovery', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-atlas-corrupt-'));
  try {
    const stateDir = path.join(dataDir, 'state');
    await fs.mkdir(stateDir);
    for (const file of ['threads.json', 'snapshot.json']) {
      const filePath = path.join(stateDir, file);
      await fs.writeFile(filePath, '{broken');
      await expect(AtlasStateManager.create(dataDir)).rejects.toThrow(file);
      expect(await fs.readFile(filePath, 'utf8')).toBe('{broken');
      await fs.rm(filePath);
    }
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
