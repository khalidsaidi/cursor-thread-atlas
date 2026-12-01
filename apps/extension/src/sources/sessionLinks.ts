import { CHAT_UUID, CLAUDE_DESKTOP_ID, type OriginalChat } from '../state/types';

export function claudeSessionLink(chat: OriginalChat): string | undefined {
  return CLAUDE_DESKTOP_ID.test(chat.id) ? `claude://claude.ai/epitaxy/${chat.id}` : undefined;
}

export function codexSessionLink(chat: OriginalChat): string | undefined {
  return !chat.metadata?.wslDistro && CHAT_UUID.test(chat.id)
    ? `codex://threads/${chat.id}`
    : undefined;
}

export function claudeReference(chat: OriginalChat): string[] {
  const lines = [claudeSessionLink(chat) ?? `Session ID: ${chat.id}`];
  if (chat.cliSessionId) {
    lines.push(`Claude Code session ID: ${chat.cliSessionId}`);
  }
  return lines;
}
