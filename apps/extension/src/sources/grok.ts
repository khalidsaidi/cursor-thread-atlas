import { agentStores, probeAgentHistory } from './localStore';
import { readGrokHistory } from './grokHistory';
import type { ConversationSource } from './registry';
import { openInTerminal } from './terminalResume';

export function grokSource(workspaceRoots: () => string[]): ConversationSource {
  const stores = () => agentStores('.grok', 'GROK_HOME', workspaceRoots());
  return {
    id: 'grok',
    label: 'Grok Build',
    probe: () => probeAgentHistory('Grok Build', stores()),
    read: () => readGrokHistory(stores()),
    reference: (chat) => [
      `Session ID: ${chat.id}`,
      `Resume with Grok Build: grok --resume ${chat.id}`,
    ],
    open: (chat) =>
      openInTerminal(chat, {
        name: 'Grok Build',
        executable: 'grok',
        homeVariable: 'GROK_HOME',
        homeDirectory: '.grok',
        args: (id) => ['--no-auto-update', '--resume', id],
        binaryDirectories: (home, store, join, native) => [
          ...(native && process.env.GROK_BIN_DIR ? [process.env.GROK_BIN_DIR] : []),
          join(home, '.grok', 'bin'),
          join(store, 'bin'),
          join(home, '.local', 'bin'),
        ],
        version: /^grok \d+\.\d+\.\d+(?:[-+][\w.-]+)? \([0-9a-f]+\)$/i,
      }),
  };
}
