import { promises as fs } from 'node:fs';
import path from 'node:path';
import { progressExcerpt } from '../state/progressExcerpt';
import { CHAT_UUID } from '../state/types';
import {
  chatRoot,
  date,
  jsonRecords,
  logEdges,
  readStores,
  sessionsDirectory,
  storeMetadata,
  titleFromPrompt,
  type AgentStore,
  isMissing,
} from './localStore';
import type { LocalChat, LocalHistory } from './registry';

type CodexRecord = {
  type?: string;
  timestamp?: string;
  payload?: {
    type?: string;
    source?: unknown;
    role?: string;
    content?: { type?: string; text?: string }[];
    id?: string;
    cwd?: string;
    timestamp?: string;
    message?: string;
    last_agent_message?: string;
  };
};

function isSubagent(source: unknown): boolean {
  return (
    source === 'subagent' || Boolean(source && typeof source === 'object' && 'subagent' in source)
  );
}

function firstPrompt(records: CodexRecord[]): string | undefined {
  for (const { type, payload } of records) {
    const texts =
      type === 'event_msg' && payload?.type === 'user_message'
        ? [payload.message]
        : type === 'response_item' && payload?.role === 'user' && Array.isArray(payload.content)
          ? payload.content.filter((item) => item?.type === 'input_text').map((item) => item.text)
          : [];
    const prompt = texts.find(
      (text) => typeof text === 'string' && text.trim() && !/^\s*(<|# AGENTS\.md)/.test(text),
    );
    if (prompt) {
      return prompt;
    }
  }
  return undefined;
}

async function readCodexChat(
  file: string,
  store: AgentStore,
  titles: Map<string, string>,
): Promise<LocalChat | undefined> {
  const { head, tail } = await logEdges(file);
  const records = jsonRecords<CodexRecord>(head);
  const meta = records.find(({ type }) => type === 'session_meta')?.payload;
  if (!meta?.id || !CHAT_UUID.test(meta.id) || isSubagent(meta.source)) {
    return undefined;
  }

  const latestTurn = jsonRecords<CodexRecord>(tail)
    .reverse()
    .find(
      ({ type, payload }) =>
        type === 'event_msg' &&
        ['task_complete', 'task_started', 'turn_aborted'].includes(payload?.type ?? ''),
    );
  if (latestTurn?.payload?.type !== 'task_complete') {
    return undefined;
  }
  const startedAt = date(meta.timestamp) ?? date(records[0]?.timestamp);
  const lastEventAt = date(latestTurn.timestamp);
  if (!startedAt || !lastEventAt) {
    return undefined;
  }

  const response = latestTurn.payload.last_agent_message;
  return {
    id: meta.id,
    title: titleFromPrompt(titles.get(meta.id), firstPrompt(records), 'Codex', meta.id),
    root: chatRoot(meta.cwd, store),
    metadata: storeMetadata(store),
    startedAt,
    lastEventAt,
    latestResponse:
      typeof response === 'string' && response
        ? { text: progressExcerpt(response), at: lastEventAt }
        : undefined,
  };
}

export function readCodexHistory(stores: AgentStore[]): Promise<LocalHistory> {
  return readStores('Codex', stores, async (store, read) => {
    const entries = await fs.readdir(sessionsDirectory(store), {
      recursive: true,
      withFileTypes: true,
    });
    const titles = new Map<string, string>();
    try {
      const index = await fs.readFile(path.join(store.directory, 'session_index.jsonl'), 'utf8');
      for (const { id, thread_name } of jsonRecords<{ id?: string; thread_name?: string }>(index)) {
        if (typeof id === 'string' && typeof thread_name === 'string') {
          titles.set(id, thread_name);
        }
      }
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
    for (const entry of entries) {
      if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
        await read(() => readCodexChat(path.join(entry.parentPath, entry.name), store, titles));
      }
    }
  });
}
