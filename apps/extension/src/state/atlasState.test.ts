import { afterAll, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AtlasStateManager } from './atlasState';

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
