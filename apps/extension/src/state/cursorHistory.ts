import { createRequire } from 'node:module';
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import * as vscode from 'vscode';
import { progressExcerpt, PROGRESS_EXCERPT_LIMIT } from './progressExcerpt';
import { isPlaceholderChatTitle, type ChatEvidence, type ChatSource, type HistoryStatus } from './types';

export type LocalChat = {
  source?: ChatSource;
  id: string;
  cliSessionId?: string;
  title: string;
  root?: string;
  startedAt: string;
  lastEventAt: string;
  latestResponse?: ChatEvidence['latestResponse'];
};

export type LocalHistory = {
  chats: LocalChat[];
  status: string;
  availability?: HistoryStatus['availability'];
};

function databasePath(dataDir: string) {
  return path.join(path.dirname(dataDir), 'state.vscdb');
}

function sqliteModule(): typeof import('node:sqlite') {
  return createRequire(__filename)('node:sqlite');
}

function hasComposerIndex(db: DatabaseSync) {
  const row = db.prepare(
    "SELECT count(*) AS tables FROM sqlite_master WHERE type = 'table' AND name IN ('composerHeaders', 'cursorDiskKV')",
  ).get();
  return row?.tables === 2;
}

const unsupportedIndex = 'This database lacks Cursor’s chat history index.';

export async function probeCursorHistory(dataDir: string): Promise<HistoryStatus> {
  let sqlite: typeof import('node:sqlite');
  try {
    sqlite = sqliteModule();
  } catch {
    return { availability: 'unsupported', detail: 'This extension host cannot read Cursor’s SQLite history.' };
  }
  try {
    const file = databasePath(dataDir);
    if (!(await fs.stat(file)).isFile()) {
      return { availability: 'error', detail: 'Cursor history path is not a database file.' };
    }
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      return hasComposerIndex(db)
        ? { availability: 'available', detail: 'Local Cursor history database found.' }
        : { availability: 'unsupported', detail: unsupportedIndex };
    } finally {
      db.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT'
      ? { availability: 'missing', detail: 'Local Cursor history database was not found.' }
      : { availability: 'error', detail: `Cannot inspect Cursor history (${code ?? 'unknown error'}).` };
  }
}

type Header = {
  composerId: string;
  workspaceId?: string;
  createdAt: number;
  lastUpdatedAt: number;
  value: string;
};

type Metadata = {
  name?: string;
  status?: string;
  isDraft?: boolean;
  generatingBubbleIds?: string[];
  workspaceIdentifier?: { uri?: WorkspaceUri };
};

type WorkspaceUri = { scheme: string; authority?: string; path: string };

function decode(value: unknown): Metadata | undefined {
  try {
    return JSON.parse(
      value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : String(value),
    );
  } catch {
    return undefined;
  }
}

export function workspaceRoot(uri?: WorkspaceUri): string | undefined {
  if (uri?.scheme === 'file') {
    return vscode.Uri.from(uri).fsPath;
  }
  if (uri?.scheme === 'vscode-remote' && uri.authority?.toLowerCase().startsWith('wsl+')) {
    const distro = uri.authority.slice(4);
    return process.platform === 'win32'
      ? path.win32.normalize('//wsl.localhost/' + distro + uri.path)
      : uri.path;
  }
  return undefined;
}

function workspaceFolder(dataDir: string, id?: string): string | undefined {
  if (!id || !/^[a-z0-9-]+$/i.test(id)) {
    return undefined;
  }
  try {
    const file = path.resolve(dataDir, '..', '..', 'workspaceStorage', id, 'workspace.json');
    const metadata = JSON.parse(readFileSync(file, 'utf8')) as { folder?: string };
    return metadata.folder ? workspaceRoot(vscode.Uri.parse(metadata.folder)) : undefined;
  } catch {
    return undefined;
  }
}

function timestamp(value: number | string | undefined, fallback: number): string {
  const date = new Date(value ?? fallback);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date(fallback).toISOString();
}

export function readCursorHistory(dataDir: string): LocalHistory {
  let db: DatabaseSync | undefined;
  try {
    const sqlite = sqliteModule();
    db = new sqlite.DatabaseSync(databasePath(dataDir), { readOnly: true });
    if (!hasComposerIndex(db)) {
      return { chats: [], availability: 'unsupported', status: unsupportedIndex };
    }
    db.exec('PRAGMA busy_timeout = 1000; BEGIN');
    const headers = db
      .prepare(
        'SELECT composerId, workspaceId, createdAt, lastUpdatedAt, value FROM composerHeaders WHERE isSubagent = 0',
      )
      .all() as Header[];
    const readComposer = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');
    const previewLength = PROGRESS_EXCERPT_LIMIT + 1;
    const readBubble = db.prepare(`
      SELECT json_extract(CAST(value AS TEXT), '$.createdAt') AS createdAt,
             substr(trim(json_extract(CAST(value AS TEXT), '$.text')), 1, ${previewLength}) AS text
      FROM cursorDiskKV
      WHERE key >= ? AND key < ?
        AND json_valid(CAST(value AS TEXT))
        AND json_extract(CAST(value AS TEXT), '$.type') = 2
        AND length(trim(json_extract(CAST(value AS TEXT), '$.text'))) > 0
      ORDER BY createdAt DESC
      LIMIT 1
    `);
    const readFirstPrompt = db.prepare(`
      SELECT substr(trim(json_extract(CAST(value AS TEXT), '$.text')), 1, 110) AS text
      FROM cursorDiskKV
      WHERE key >= ? AND key < ?
        AND json_valid(CAST(value AS TEXT))
        AND json_extract(CAST(value AS TEXT), '$.type') = 1
        AND length(trim(json_extract(CAST(value AS TEXT), '$.text'))) > 0
      ORDER BY json_extract(CAST(value AS TEXT), '$.createdAt')
      LIMIT 1
    `);
    const chats: LocalChat[] = [];
    for (const row of headers) {
      if (!Number.isFinite(row.createdAt) || !Number.isFinite(row.lastUpdatedAt)) {
        continue;
      }
      const header = decode(row.value);
      if (!header || header.isDraft) {
        continue;
      }
      const record = readComposer.get(`composerData:${row.composerId}`);
      const chat = decode(record?.value);
      if (
        !chat ||
        chat.status !== 'completed' ||
        chat.isDraft ||
        chat.generatingBubbleIds?.length
      ) {
        continue;
      }
      const firstKey = `bubbleId:${row.composerId}:`;
      const lastKey = `bubbleId:${row.composerId};`;
      const nativeTitle = header.name?.trim() ?? '';
      const title = isPlaceholderChatTitle(nativeTitle)
        ? String(readFirstPrompt.get(firstKey, lastKey)?.text ?? '')
            .replace(/\s+/g, ' ')
            .trim()
        : nativeTitle;
      if (!title) {
        continue;
      }
      const reply = readBubble.get(firstKey, lastKey);
      const responseText = typeof reply?.text === 'string' ? reply.text : undefined;
      chats.push({
        id: row.composerId,
        title,
        root:
          workspaceRoot(header.workspaceIdentifier?.uri ?? chat.workspaceIdentifier?.uri) ??
          workspaceFolder(dataDir, row.workspaceId),
        startedAt: timestamp(row.createdAt, row.lastUpdatedAt),
        lastEventAt: timestamp(row.lastUpdatedAt, row.createdAt),
        latestResponse: responseText
          ? {
              text: progressExcerpt(responseText, [...responseText].length === previewLength),
              at: timestamp(
                typeof reply?.createdAt === 'string' || typeof reply?.createdAt === 'number'
                  ? reply.createdAt
                  : undefined,
                row.lastUpdatedAt,
              ),
            }
          : undefined,
      });
    }
    return { chats, status: `Found ${chats.length} completed Cursor chats.` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { chats: [], availability: 'error', status: `Could not read Cursor history${code ? ` (${code})` : ''}.` };
  } finally {
    db?.close();
  }
}
