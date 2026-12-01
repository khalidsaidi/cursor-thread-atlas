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
} from './localStore';
import type { LocalChat, LocalHistory } from './registry';

type GrokSummary = {
  info?: { id?: string; cwd?: string };
  generated_title?: string;
  session_summary?: string;
  created_at?: string;
  updated_at?: string;
  last_active_at?: string;
  session_kind?: string;
};

type GrokEvent = { type?: string; ts?: string; outcome?: string };

type GrokMessage = {
  type?: string;
  role?: string;
  prompt_index?: number;
  content?: string | { type?: string; text?: string }[];
};

function grokText(message?: GrokMessage): string {
  if (typeof message?.content === 'string') {
    return message.content;
  }
  return Array.isArray(message?.content)
    ? message.content
        .filter((item) => item?.type === 'text' && typeof item.text === 'string')
        .map((item) => item.text)
        .join('\n')
    : '';
}

async function readGrokChat(
  directory: string,
  id: string,
  store: AgentStore,
): Promise<LocalChat | undefined> {
  const summary = JSON.parse(
    await fs.readFile(path.join(directory, 'summary.json'), 'utf8'),
  ) as GrokSummary;
  if (summary?.info?.id !== id || summary.session_kind === 'subagent') {
    return undefined;
  }

  const { tail: events } = await logEdges(path.join(directory, 'events.jsonl'));
  const latestTurn = jsonRecords<GrokEvent>(events)
    .reverse()
    .find(({ type }) => type === 'turn_ended' || type === 'turn_started');
  if (latestTurn?.type !== 'turn_ended' || latestTurn.outcome !== 'completed') {
    return undefined;
  }

  const { head, tail } = await logEdges(path.join(directory, 'chat_history.jsonl'));
  const prompt = jsonRecords<GrokMessage>(head).find(
    (message) => typeof message.prompt_index === 'number',
  );
  const response = jsonRecords<GrokMessage>(tail)
    .reverse()
    .filter((message) => message.type === 'assistant' || message.role === 'assistant')
    .map(grokText)
    .find((text) => text.trim());
  const startedAt = date(summary.created_at);
  const lastEventAt =
    date(latestTurn.ts) ?? date(summary.updated_at) ?? date(summary.last_active_at);
  if (!startedAt || !lastEventAt || !response) {
    return undefined;
  }
  return {
    id,
    title: titleFromPrompt(
      summary.generated_title || summary.session_summary,
      grokText(prompt),
      'Grok Build',
      id,
    ),
    root: chatRoot(summary.info.cwd, store),
    metadata: storeMetadata(store),
    startedAt,
    lastEventAt,
    latestResponse: { text: progressExcerpt(response), at: lastEventAt },
  };
}

export function readGrokHistory(stores: AgentStore[]): Promise<LocalHistory> {
  return readStores('Grok Build', stores, async (store, read) => {
    const root = sessionsDirectory(store);
    const workspaces = await fs.readdir(root, { withFileTypes: true });
    for (const workspace of workspaces.filter((entry) => entry.isDirectory())) {
      const directory = path.join(root, workspace.name);
      const entries = await fs.readdir(directory, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && CHAT_UUID.test(entry.name)) {
          await read(() => readGrokChat(path.join(directory, entry.name), entry.name, store));
        }
      }
    }
  });
}
