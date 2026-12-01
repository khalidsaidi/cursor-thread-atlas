import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { AtlasStateManager } from '../state/atlasState';
import { buildResumeText, buildThreadDetails } from '../views/threadDetailPanel';
import { readCodexHistory } from './codexHistory';
import { readGrokHistory } from './grokHistory';
import { probeAgentHistory } from './localStore';
import { ConversationSources, type ConversationSource } from './registry';
import { codexSessionLink } from './sessionLinks';

const id = '00000000-0000-0000-0000-000000000001';
const at = '2026-11-28T12:00:00.000Z';
const reply = 'The package check passed.';
const records = (...rows: object[]) => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';

it('reads completed Codex and Grok Build sessions from their native stores', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-sources-'));
  try {
    const codex = { directory: path.join(directory, 'codex') };
    const codexSessions = path.join(codex.directory, 'sessions', '2026', '11', '28');
    await fs.mkdir(codexSessions, { recursive: true });
    await fs.writeFile(
      path.join(codex.directory, 'session_index.jsonl'),
      records({ id, thread_name: 'Verify with Codex' }),
    );
    const codexMeta = {
      type: 'session_meta',
      timestamp: at,
      payload: { id, source: 'vscode', cwd: directory },
    };
    const completion = {
      type: 'event_msg',
      timestamp: at,
      payload: { type: 'task_complete', last_agent_message: reply },
    };
    const started = { type: 'event_msg', timestamp: at, payload: { type: 'task_started' } };
    await fs.writeFile(
      path.join(codexSessions, 'rollout-complete.jsonl'),
      records(codexMeta, completion),
    );
    const pendingId = '00000000-0000-0000-0000-000000000002';
    await fs.writeFile(
      path.join(codexSessions, 'rollout-pending.jsonl'),
      records(
        { ...codexMeta, payload: { ...codexMeta.payload, id: pendingId } },
        completion,
        started,
      ),
    );

    const grok = { directory: path.join(directory, 'grok') };
    const grokSession = path.join(grok.directory, 'sessions', encodeURIComponent(directory), id);
    await fs.mkdir(grokSession, { recursive: true });
    await fs.writeFile(
      path.join(grokSession, 'summary.json'),
      JSON.stringify({
        info: { id, cwd: directory },
        generated_title: 'Verify with Grok Build',
        session_summary: 'Earlier summary',
        created_at: at,
      }),
    );
    const grokEvents = path.join(grokSession, 'events.jsonl');
    const userMessage = {
      type: 'user',
      prompt_index: 0,
      content: [{ type: 'text', text: 'Check the package.' }],
    };
    const assistantMessage = { type: 'assistant', content: [{ type: 'text', text: reply }] };
    await fs.writeFile(
      path.join(grokSession, 'chat_history.jsonl'),
      records(userMessage, assistantMessage),
    );
    await fs.writeFile(grokEvents, records({ type: 'turn_ended', ts: at, outcome: 'error' }));
    expect((await readGrokHistory([grok])).chats).toEqual([]);
    await fs.writeFile(grokEvents, records({ type: 'turn_ended', ts: at, outcome: 'completed' }));

    expect(await probeAgentHistory('Codex', [codex])).toMatchObject({ availability: 'available' });
    expect((await readCodexHistory([codex])).chats).toEqual([
      expect.objectContaining({
        id,
        title: 'Verify with Codex',
        root: directory,
        metadata: { store: codex.directory },
        latestResponse: { text: reply, at },
      }),
    ]);
    expect((await readGrokHistory([grok])).chats).toEqual([
      expect.objectContaining({
        id,
        title: 'Verify with Grok Build',
        root: directory,
        metadata: { store: grok.directory },
        latestResponse: { text: reply, at },
      }),
    ]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it('routes an additional connector through refresh, archive, reopen, and recap', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'atlas-source-contract-'));
  try {
    let missing = false;
    let openedId: string | undefined;
    const provider: ConversationSource = {
      id: 'another-provider',
      label: 'Another Provider',
      probe: async () => ({
        availability: missing ? 'missing' : 'available',
        detail: 'Local history status.',
      }),
      read: () => ({
        status: 'Read local history.',
        chats: [
          {
            id,
            title: 'Package verification',
            root: directory,
            startedAt: at,
            lastEventAt: at,
          },
        ],
      }),
      reference: (chat) => [`Original session reference ${chat.id}`],
      async open(chat) {
        openedId = chat.id;
        return 'opened';
      },
    };
    const sources = new ConversationSources([provider]);
    const refresh = async (atlas: AtlasStateManager) =>
      atlas.refreshFromEvents(await sources.read(await sources.probe()));
    const atlas = await AtlasStateManager.create(directory);
    expect((await refresh(atlas)).imported).toBe(1);
    const sessionId = `another-provider:${id}`;
    const work = await atlas.createThread({ title: 'Owner title' });
    await atlas.moveSession(sessionId, work.threadId, true);
    await atlas.setThreadPinned(work.threadId, true);
    const notes = {
      goal: 'Verify packaging',
      established: '',
      decisions: ['Use the reviewed package.'],
      references: [],
      nextActions: ['Check the checksum.'],
    };
    await atlas.saveWorkNotes(work.threadId, notes);

    missing = true;
    const reopened = await AtlasStateManager.create(directory);
    await refresh(reopened);
    expect(reopened.getState().historySources?.[provider.id]).toMatchObject({
      availability: 'missing',
      lastSuccessAt: expect.any(String),
    });
    missing = false;
    expect((await refresh(reopened)).imported).toBe(0);
    expect(reopened.getSessions()).toHaveLength(1);
    expect(reopened.getThread(work.threadId)).toMatchObject({
      title: 'Owner title',
      pinned: true,
      plan: notes,
    });
    const details = buildThreadDetails(reopened.getState(), work.threadId)!;
    const [session] = details.sessions;
    const chat = session.originalChat!;
    expect(await sources.open(chat, session)).toBe('opened');
    expect(openedId).toBe(id);
    expect(buildResumeText(details, sources)).toContain(
      `Another Provider · Package verification\nOriginal session reference ${id}`,
    );
    expect(codexSessionLink({ ...chat, source: 'codex' })).toBe(`codex://threads/${id}`);
    expect(
      codexSessionLink({ ...chat, source: 'codex', metadata: { wslDistro: 'Ubuntu' } }),
    ).toBeUndefined();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
