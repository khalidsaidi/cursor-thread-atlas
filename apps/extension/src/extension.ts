import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  HOOK_EVENTS,
  getDefaultHooksPath,
  installHooks,
  uninstallHooks,
} from './hooks/installer';
import { ThreadAtlasTreeProvider } from './views/threadAtlasTree';

async function ensureStorageFolders(context: vscode.ExtensionContext) {
  await vscode.workspace.fs.createDirectory(context.globalStorageUri);
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'threads'),
  );
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'bin'),
  );
}

async function copyRunnerToGlobalStorage(context: vscode.ExtensionContext) {
  const source = vscode.Uri.joinPath(
    context.extensionUri,
    'out',
    'bin',
    'thread-atlas-hook.mjs',
  );
  const destination = vscode.Uri.joinPath(
    context.globalStorageUri,
    'bin',
    'thread-atlas-hook.mjs',
  );
  await vscode.workspace.fs.copy(source, destination, { overwrite: true });
  return destination.fsPath;
}

function buildRunnerCommand(nodePath: string, runnerPath: string, dataDir: string) {
  if (process.platform === 'win32') {
    return `cmd /c "${nodePath}" "${runnerPath}" --data-dir "${dataDir}"`;
  }
  return `"${nodePath}" "${runnerPath}" --data-dir "${dataDir}"`;
}

async function readHooksConfig(hooksPath: string) {
  try {
    const raw = await vscode.workspace.fs.readFile(vscode.Uri.file(hooksPath));
    const parsed = JSON.parse(Buffer.from(raw).toString('utf8')) as Record<
      string,
      unknown
    >;
    const hooksRoot =
      parsed && typeof parsed.hooks === 'object' && parsed.hooks
        ? (parsed.hooks as Record<string, unknown>)
        : parsed;
    return { parsed, hooksRoot };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'FileNotFound') {
      return { parsed: {}, hooksRoot: {} };
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { parsed: {}, hooksRoot: {} };
    }
    throw error;
  }
}

function extractCommands(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string') {
          return item;
        }
        if (item && typeof item === 'object' && 'command' in item) {
          const command = (item as { command?: unknown }).command;
          return typeof command === 'string' ? command : undefined;
        }
        return undefined;
      })
      .filter((item): item is string => Boolean(item));
  }
  if (value && typeof value === 'object' && 'command' in value) {
    const command = (value as { command?: unknown }).command;
    return typeof command === 'string' ? [command] : [];
  }
  return [];
}

async function areHooksInstalled(hooksPath: string, runnerCommand: string) {
  const { hooksRoot } = await readHooksConfig(hooksPath);
  return HOOK_EVENTS.every((eventName) =>
    extractCommands(hooksRoot[eventName]).includes(runnerCommand),
  );
}

async function writeSimulatedEvents(globalStoragePath: string) {
  const conversationId = `sim-${Date.now()}`;
  const threadDir = path.join(globalStoragePath, 'threads', conversationId);
  await fs.mkdir(threadDir, { recursive: true });
  const eventsPath = path.join(threadDir, 'events.jsonl');
  const now = new Date();
  const events = [
    {
      id: `sim-${Date.now()}-1`,
      ts: new Date(now.getTime()).toISOString(),
      hook_event_name: 'beforeSubmitPrompt',
      conversation_id: conversationId,
      workspace_roots: [vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''],
      prompt: {
        text: 'Simulated prompt: draft a hook installer design.',
        length: 49,
        truncated: false,
      },
    },
    {
      id: `sim-${Date.now()}-2`,
      ts: new Date(now.getTime() + 1000).toISOString(),
      hook_event_name: 'afterAgentResponse',
      conversation_id: conversationId,
      response: {
        text: 'Simulated response: outline chaining strategy and JSONL storage.',
        length: 70,
        truncated: false,
      },
    },
    {
      id: `sim-${Date.now()}-3`,
      ts: new Date(now.getTime() + 2000).toISOString(),
      hook_event_name: 'afterFileEdit',
      conversation_id: conversationId,
      file_edit: {
        file_path: 'apps/extension/src/extension.ts',
        edits_count: 1,
        chars_added: 120,
        chars_removed: 20,
      },
    },
    {
      id: `sim-${Date.now()}-4`,
      ts: new Date(now.getTime() + 3000).toISOString(),
      hook_event_name: 'stop',
      conversation_id: conversationId,
      status: 'completed',
      loop_count: 2,
    },
  ];
  const lines = events.map((event) => `${JSON.stringify(event)}\n`).join('');
  await fs.appendFile(eventsPath, lines, 'utf8');
  return conversationId;
}

export async function activate(context: vscode.ExtensionContext) {
  console.log('Cursor Thread Atlas extension is now active.');

  await ensureStorageFolders(context);

  let runnerPath = '';
  try {
    runnerPath = await copyRunnerToGlobalStorage(context);
  } catch (error) {
    vscode.window.showErrorMessage(
      `Thread Atlas: Failed to copy hook runner. ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const runnerCommand = buildRunnerCommand(
    process.execPath,
    runnerPath,
    context.globalStorageUri.fsPath,
  );
  const hooksPath = getDefaultHooksPath();

  const outputChannel = vscode.window.createOutputChannel('Thread Atlas Audit');
  const treeProvider = new ThreadAtlasTreeProvider(
    context.globalStorageUri.fsPath,
    outputChannel,
  );
  const treeView = vscode.window.createTreeView('threadAtlasView', {
    treeDataProvider: treeProvider,
  });

  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100,
  );
  statusBarItem.tooltip = 'Thread Atlas Hook Status';
  statusBarItem.show();

  async function refreshStatus() {
    try {
      const installed = await areHooksInstalled(hooksPath, runnerCommand);
      statusBarItem.text = installed
        ? 'Thread Atlas: ON'
        : 'Thread Atlas: OFF';
      statusBarItem.command = installed
        ? 'threadAtlas.openThreads'
        : 'threadAtlas.installHooks';
    } catch {
      statusBarItem.text = 'Thread Atlas: OFF';
      statusBarItem.command = 'threadAtlas.installHooks';
    }
  }

  const helloCommand = vscode.commands.registerCommand(
    'threadAtlas.hello',
    () => {
      vscode.window.showInformationMessage('Hello from Cursor Thread Atlas!');
    },
  );

  const installCommand = vscode.commands.registerCommand(
    'threadAtlas.installHooks',
    async () => {
      try {
        await installHooks({
          hooksPath,
          dataDir: context.globalStorageUri.fsPath,
          runnerCommand,
        });
        await refreshStatus();
        treeProvider.refresh();
        vscode.window.showInformationMessage(
          'Thread Atlas hooks installed. Restart Cursor to activate.',
        );
      } catch (error) {
        vscode.window.showErrorMessage(
          `Failed to install hooks: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  );

  const uninstallCommand = vscode.commands.registerCommand(
    'threadAtlas.uninstallHooks',
    async () => {
      try {
        await uninstallHooks({
          hooksPath,
          dataDir: context.globalStorageUri.fsPath,
          runnerCommand,
        });
        await refreshStatus();
        treeProvider.refresh();
        vscode.window.showInformationMessage('Thread Atlas hooks removed.');
      } catch (error) {
        vscode.window.showErrorMessage(
          `Failed to uninstall hooks: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  );

  const openAuditLogCommand = vscode.commands.registerCommand(
    'threadAtlas.openAuditLog',
    async () => {
      await vscode.commands.executeCommand('workbench.view.extension.threadAtlas');
      await treeProvider.showAuditLog();
    },
  );

  const openThreadsCommand = vscode.commands.registerCommand(
    'threadAtlas.openThreads',
    async () => {
      await vscode.commands.executeCommand('workbench.view.extension.threadAtlas');
    },
  );

  const refreshCommand = vscode.commands.registerCommand(
    'threadAtlas.refresh',
    () => {
      treeProvider.refresh();
    },
  );

  const simulateCommand = vscode.commands.registerCommand(
    'threadAtlas.simulateHooks',
    async () => {
      if (context.extensionMode !== vscode.ExtensionMode.Development) {
        vscode.window.showInformationMessage(
          'Thread Atlas: Simulate Hook Payloads is available only in development mode.',
        );
        return;
      }
      const conversationId = await writeSimulatedEvents(
        context.globalStorageUri.fsPath,
      );
      treeProvider.refresh();
      vscode.window.showInformationMessage(
        `Simulated hook events written for ${conversationId}.`,
      );
    },
  );

  const showEventDetailsCommand = vscode.commands.registerCommand(
    'threadAtlas.showEventDetails',
    (event) => {
      treeProvider.showEventDetails(event);
    },
  );

  context.subscriptions.push(
    helloCommand,
    installCommand,
    uninstallCommand,
    openAuditLogCommand,
    openThreadsCommand,
    refreshCommand,
    simulateCommand,
    showEventDetailsCommand,
    treeView,
    outputChannel,
    statusBarItem,
  );

  await refreshStatus();
}

export function deactivate() {}
