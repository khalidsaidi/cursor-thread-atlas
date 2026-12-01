import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { agentStores, probeAgentHistory } from './localStore';
import { readCodexHistory } from './codexHistory';
import type { OriginalChat } from '../state/types';
import type { ConversationSource } from './registry';
import { codexSessionLink } from './sessionLinks';
import { openInTerminal } from './terminalResume';

function desktopLink(chat: OriginalChat) {
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    return undefined;
  }
  if (chat.metadata?.store !== path.join(os.homedir(), '.codex')) {
    return undefined;
  }
  return codexSessionLink(chat);
}

export function codexSource(workspaceRoots: () => string[]): ConversationSource {
  const stores = () => agentStores('.codex', 'CODEX_HOME', workspaceRoots());
  return {
    id: 'codex',
    label: 'Codex',
    probe: () => probeAgentHistory('Codex', stores()),
    read: () => readCodexHistory(stores()),
    reference: (chat) => [
      `Session ID: ${chat.id}`,
      desktopLink(chat) ?? `Resume with Codex: codex resume ${chat.id}`,
    ],
    async open(chat) {
      const link = desktopLink(chat);
      if (
        link &&
        (await vscode.env.openExternal(vscode.Uri.parse(link)).then(undefined, () => false))
      ) {
        return 'opened';
      }
      return openInTerminal(chat, {
        name: 'Codex',
        executable: 'codex',
        homeVariable: 'CODEX_HOME',
        homeDirectory: '.codex',
        args: (id) => ['resume', id],
        binaryDirectories: (home, _store, join) => [
          join(home, '.local', 'bin'),
          join(home, '.npm-global', 'bin'),
        ],
      });
    },
  };
}
