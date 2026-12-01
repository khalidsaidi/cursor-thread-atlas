import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { LocalHistory } from './cursorHistory';
import { workspaceRoot } from './cursorHistory';
import { progressExcerpt } from './progressExcerpt';
import { CHAT_UUID, CLAUDE_DESKTOP_ID, type ChatEvidence, type HistoryStatus } from './types';

type ClaudeSession = {
  sessionId: string;
  cliSessionId: string;
  cwd: string;
  title: string;
  createdAt: number;
  lastActivityAt: number;
  completedTurns?: number;
  isArchived?: boolean;
  wslConfig?: { distro?: string };
  sshRemoteTranscriptPath?: string;
};

function workspacePath(file: string, distro?: string) {
  if (distro) {
    return path.posix.isAbsolute(file)
      ? workspaceRoot({
          scheme: 'vscode-remote',
          authority: `wsl+${distro}`,
          path: file,
        })
      : undefined;
  }
  return path.isAbsolute(file) ? file : undefined;
}

async function latestResponse(session: ClaudeSession): Promise<ChatEvidence['latestResponse']> {
  const transcript = session.sshRemoteTranscriptPath;
  if (
    !transcript ||
    !CHAT_UUID.test(session.cliSessionId) ||
    !/\/\.claude\/projects\//.test(transcript) ||
    !transcript.endsWith(`/${session.cliSessionId}.jsonl`) ||
    path.posix.normalize(transcript) !== transcript
  ) {
    return undefined;
  }
  const file = workspacePath(transcript, session.wslConfig?.distro);
  if (!file) {
    return undefined;
  }

  try {
    const handle = await fs.open(file, 'r');
    try {
      const size = (await handle.stat()).size;
      const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
      const offset = size - buffer.length;
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
      if (offset > 0) {
        lines.shift();
      }
      for (const line of lines.reverse()) {
        if (!line) {
          continue;
        }
        try {
          const entry = JSON.parse(line);
          if (
            entry.type !== 'assistant' ||
            entry.sessionId !== session.cliSessionId ||
            !Array.isArray(entry.message?.content)
          ) {
            continue;
          }
          const text = entry.message.content
            .filter(
              (block: { type?: string; text?: string }) =>
                block?.type === 'text' && typeof block.text === 'string',
            )
            .map((block: { text: string }) => block.text)
            .join('\n')
            .trim();
          if (text) {
            return {
              text: progressExcerpt(text),
              at:
                typeof entry.timestamp === 'string'
                  ? entry.timestamp
                  : new Date(session.lastActivityAt).toISOString(),
            };
          }
        } catch {
          // Ignore partial or non-JSON transcript entries.
        }
      }
    } finally {
      await handle.close();
    }
  } catch {
    // Desktop can still reopen the session when the transcript is not locally readable here.
  }
  return undefined;
}

function desktopHistoryPath(): string | undefined {
  const appData = process.env.APPDATA;
  return process.platform === 'win32' && appData
    ? path.join(appData, 'Claude', 'claude-code-sessions')
    : undefined;
}

export async function probeClaudeHistory(): Promise<HistoryStatus> {
  const directory = desktopHistoryPath();
  if (!directory) {
    return { availability: 'unsupported', detail: 'Claude Code Desktop import requires a Windows extension host.' };
  }
  try {
    if ((await fs.stat(directory)).isDirectory()) {
      return { availability: 'available', detail: 'Local Claude Code Desktop history directory found.' };
    }
    return { availability: 'error', detail: 'Claude Code Desktop history path is not a directory.' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT'
      ? { availability: 'missing', detail: 'Local Claude Code Desktop history directory was not found.' }
      : { availability: 'error', detail: `Cannot inspect Claude Code Desktop history (${code ?? 'unknown error'}).` };
  }
}

export async function readClaudeHistory(): Promise<LocalHistory> {
  const directory = desktopHistoryPath();
  if (!directory) {
    return { chats: [], availability: 'unsupported', status: 'Claude Code Desktop import requires a Windows extension host.' };
  }
  const chats: LocalHistory['chats'] = [];
  let unreadable = 0;
  try {
    const organizations = await fs.readdir(directory, { withFileTypes: true });
    for (const organization of organizations.filter((entry) => entry.isDirectory())) {
      const base = path.join(directory, organization.name);
      const profiles = await fs.readdir(base, { withFileTypes: true });
      for (const profile of profiles.filter((entry) => entry.isDirectory())) {
        const profileDir = path.join(base, profile.name);
        for (const entry of await fs.readdir(profileDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) {
            continue;
          }
          const id = entry.name.slice(0, -5);
          if (!CLAUDE_DESKTOP_ID.test(id)) {
            continue;
          }
          try {
            const session = JSON.parse(
              await fs.readFile(path.join(profileDir, entry.name), 'utf8'),
            ) as ClaudeSession;
            if (
              session?.sessionId !== id ||
              session.isArchived ||
              !session.completedTurns ||
              !CHAT_UUID.test(session.cliSessionId) ||
              typeof session.title !== 'string' ||
              typeof session.cwd !== 'string' ||
              !session.title.trim() ||
              !Number.isFinite(session.createdAt) ||
              !Number.isFinite(session.lastActivityAt)
            ) {
              continue;
            }
            chats.push({
              source: 'claude',
              id,
              cliSessionId: session.cliSessionId,
              title: session.title.trim(),
              root: workspacePath(session.cwd, session.wslConfig?.distro),
              startedAt: new Date(session.createdAt).toISOString(),
              lastEventAt: new Date(session.lastActivityAt).toISOString(),
              latestResponse: await latestResponse(session),
            });
          } catch {
            unreadable++;
          }
        }
      }
    }
    return unreadable
      ? { chats, availability: 'error', status: `Could not read ${unreadable} Claude Code session record(s).` }
      : { chats, status: `Found ${chats.length} completed Claude Code sessions.` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      chats,
      availability: code === 'ENOENT' && !chats.length ? 'missing' : 'error',
      status: `Could not read Claude Code Desktop history${code ? ` (${code})` : ''}.`,
    };
  }
}
