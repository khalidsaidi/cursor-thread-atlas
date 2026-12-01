import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HistoryStatus } from '../state/types';
import type { LocalChat, LocalHistory } from './registry';

const LOG_BYTES = 128 * 1024;
export type AgentStore = { directory: string; wsl?: { distro: string; home: string } };
const wslPathPattern =
  /^\/\/wsl(?:\.localhost|\$)\/([A-Za-z0-9][A-Za-z0-9._-]*)(\/home\/[^/]+|\/root)(?:\/|$)/i;

export function toWslPath(distro: string, absolute: string) {
  return path.win32.normalize(`//wsl.localhost/${distro}${absolute}`);
}

export function agentStores(
  dotDirectory: string,
  homeVariable: string,
  workspaceRoots: string[],
): AgentStore[] {
  const configured = process.env[homeVariable];
  const native =
    configured && path.isAbsolute(configured)
      ? path.normalize(configured)
      : path.join(os.homedir(), dotDirectory);
  const stores = new Map<string, AgentStore>([[native, { directory: native }]]);
  if (process.platform === 'win32') {
    for (const root of workspaceRoots) {
      const match = wslPathPattern.exec(root.replace(/\\/g, '/'));
      if (match) {
        const [, distro, home] = match;
        const directory = toWslPath(distro, `${home}/${dotDirectory}`);
        stores.set(directory, { directory, wsl: { distro, home } });
      }
    }
  }
  return [...stores.values()];
}

export function sessionsDirectory(store: AgentStore) {
  return path.join(store.directory, 'sessions');
}

export async function probeAgentHistory(
  name: string,
  stores: AgentStore[],
): Promise<HistoryStatus> {
  let unreadable = false;
  for (const store of stores) {
    try {
      if ((await fs.stat(sessionsDirectory(store))).isDirectory()) {
        return { availability: 'available', detail: `Local ${name} sessions found.` };
      }
      unreadable = true;
    } catch (error) {
      unreadable ||= !isMissing(error);
    }
  }
  return unreadable
    ? { availability: 'error', detail: `Could not read the ${name} sessions directory.` }
    : { availability: 'missing', detail: `Local ${name} sessions were not found.` };
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export function jsonRecords<T>(text: string): T[] {
  const records: T[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === 'object') {
        records.push(value as T);
      }
    } catch {
      // A source may be appending to a JSONL record while it is read.
    }
  }
  return records;
}

export async function logEdges(file: string) {
  const handle = await fs.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.alloc(Math.min(LOG_BYTES, size));
    const first = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.toString('utf8', 0, first.bytesRead);
    if (size <= LOG_BYTES) {
      return { head, tail: head };
    }

    const last = await handle.read(buffer, 0, buffer.length, size - buffer.length);
    const tail = buffer.toString('utf8', 0, last.bytesRead);
    return { head, tail: tail.slice(tail.indexOf('\n') + 1) };
  } finally {
    await handle.close();
  }
}

export function date(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

export function titleFromPrompt(title: unknown, prompt: unknown, source: string, id: string) {
  const label = typeof title === 'string' ? title.trim() : '';
  if (label) {
    return label;
  }
  const firstLine = typeof prompt === 'string' ? prompt.trim().split('\n')[0].trim() : '';
  return firstLine && !firstLine.startsWith('<')
    ? firstLine.slice(0, 110)
    : `${source} session ${id.slice(-8)}`;
}

export function chatRoot(cwd: unknown, store: AgentStore): string | undefined {
  if (typeof cwd !== 'string') {
    return undefined;
  }
  if (store.wsl) {
    return path.posix.isAbsolute(cwd) ? toWslPath(store.wsl.distro, cwd) : undefined;
  }
  return path.isAbsolute(cwd) ? path.normalize(cwd) : undefined;
}

export function storeMetadata(store: AgentStore): Record<string, string> {
  return store.wsl
    ? { store: store.directory, wslDistro: store.wsl.distro, wslHome: store.wsl.home }
    : { store: store.directory };
}

type ReadChat = (load: () => Promise<LocalChat | undefined>) => Promise<void>;

export async function readStores(
  name: string,
  stores: AgentStore[],
  readStore: (store: AgentStore, read: ReadChat) => Promise<void>,
): Promise<LocalHistory> {
  const chats = new Map<string, LocalChat>();
  let unreadable = false;
  let foundStore = false;
  async function read(load: () => Promise<LocalChat | undefined>) {
    try {
      const chat = await load();
      const previous = chat && chats.get(chat.id);
      if (chat && (!previous || previous.lastEventAt < chat.lastEventAt)) {
        chats.set(chat.id, chat);
      }
    } catch (error) {
      unreadable ||= !isMissing(error);
    }
  }
  for (const store of stores) {
    try {
      await readStore(store, read);
      foundStore = true;
    } catch (error) {
      unreadable ||= !isMissing(error);
    }
  }
  if (unreadable) {
    return {
      chats: [...chats.values()],
      availability: 'error',
      status: `Some ${name} sessions could not be read.`,
    };
  }
  if (!foundStore) {
    return { chats: [], availability: 'missing', status: `Local ${name} sessions were not found.` };
  }
  return { chats: [...chats.values()], status: `Found ${chats.size} completed ${name} sessions.` };
}
