import * as vscode from 'vscode';
import { projectRootKey } from '../state/atlasState';
import { probeClaudeHistory, readClaudeHistory } from '../state/claudeHistory';
import { probeCursorHistory, readCursorHistory } from '../state/cursorHistory';
import { CHAT_UUID, type Project } from '../state/types';
import { codexSource } from './codex';
import { grokSource } from './grok';
import { ConversationSources } from './registry';
import { claudeReference, claudeSessionLink } from './sessionLinks';

export function createConversationSources(
  dataDir: string,
  workspaceRoots: () => string[],
  projects: () => Project[],
): ConversationSources {
  return new ConversationSources([
    {
      id: 'cursor',
      label: 'Cursor',
      probe: () => probeCursorHistory(dataDir),
      read: () => readCursorHistory(dataDir),
      reference: (chat) => [
        `Session ID: ${chat.id}`,
        ...(chat.root ? [`Cursor workspace: ${chat.root}`] : []),
      ],
      async open(chat, session) {
        if (!CHAT_UUID.test(chat.id)) {
          return 'unavailable';
        }
        const roots = chat.root
          ? [chat.root]
          : projects()
              .filter(({ projectId }) => session.projectIds.includes(projectId))
              .flatMap((project) => project.roots);
        const openRoots = new Set(workspaceRoots().map(projectRootKey));
        const inSourceWorkspace = roots.length
          ? roots.some((root) => openRoots.has(projectRootKey(root)))
          : openRoots.size === 0;
        if (!inSourceWorkspace) {
          return {
            message:
              'Open the original from its Cursor workspace. Atlas details and Copy Recap are available here.',
          };
        }
        if (!(await vscode.commands.getCommands(true)).includes('composer.openComposer')) {
          return 'unavailable';
        }
        await vscode.commands.executeCommand('composer.openComposer', chat.id, {
          openInNewTab: true,
        });
        return 'opened';
      },
    },
    {
      id: 'claude',
      label: 'Claude Code',
      probe: probeClaudeHistory,
      read: readClaudeHistory,
      reference: claudeReference,
      async open(chat) {
        const link = claudeSessionLink(chat);
        return link && (await vscode.env.openExternal(vscode.Uri.parse(link)))
          ? 'opened'
          : 'unavailable';
      },
    },
    codexSource(workspaceRoots),
    grokSource(workspaceRoots),
  ]);
}
