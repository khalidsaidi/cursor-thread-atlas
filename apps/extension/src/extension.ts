import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  HOOK_EVENTS,
  getDefaultHooksPath,
  installHooks,
  uninstallHooks,
} from './hooks/installer';
import type { Session, Thread } from './state/types';
import { AtlasStateManager } from './state/atlasState';
import { ThreadAtlasTreeProvider } from './views/threadAtlasTree';
import { buildResumeText, openThreadDetailPanel } from './views/threadDetailPanel';
import { trainGpModel } from './gp/learnThreading';
import type { GpModel, ThreadingMode } from './gp/types';
import { evaluateProgram, type FeatureVector } from './gp/engine';

async function ensureStorageFolders(context: vscode.ExtensionContext) {
  await vscode.workspace.fs.createDirectory(context.globalStorageUri);
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'threads'),
  );
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'bin'),
  );
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'state'),
  );
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'model'),
  );
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'training'),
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

type BaselineConfig = {
  version: number;
  threshold: number;
  weights: FeatureVector;
};

const DEFAULT_BASELINE_CONFIG: BaselineConfig = {
  version: 1,
  threshold: 0.3,
  weights: {
    textSim: 0.45,
    sameProject: 0.25,
    recency: 0.15,
    fileOverlap: 0.1,
    pinned: 0.05,
    threadStatusActive: 0,
    sessionTimeOfDay: 0,
    threadSizeLog: 0,
    continuation: 0,
  },
};

async function loadBaselineConfig(dataDir: string): Promise<BaselineConfig> {
  const baselinePath = path.join(dataDir, 'model', 'baseline.json');
  try {
    const raw = await fs.readFile(baselinePath, 'utf8');
    const parsed = JSON.parse(raw) as BaselineConfig;
    if (!parsed || typeof parsed !== 'object' || !parsed.weights) {
      return DEFAULT_BASELINE_CONFIG;
    }
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      threshold:
        typeof parsed.threshold === 'number' ? parsed.threshold : DEFAULT_BASELINE_CONFIG.threshold,
      weights: { ...DEFAULT_BASELINE_CONFIG.weights, ...parsed.weights },
    };
  } catch {
    return DEFAULT_BASELINE_CONFIG;
  }
}

function baselineScore(features: FeatureVector, config: BaselineConfig): number {
  const score =
    config.weights.textSim * features.textSim +
    config.weights.sameProject * features.sameProject +
    config.weights.recency * features.recency +
    config.weights.fileOverlap * features.fileOverlap +
    config.weights.pinned * features.pinned +
    config.weights.threadStatusActive * features.threadStatusActive +
    config.weights.sessionTimeOfDay * features.sessionTimeOfDay +
    config.weights.threadSizeLog * features.threadSizeLog +
    config.weights.continuation * features.continuation;
  return Math.max(0, Math.min(1, score));
}

async function loadGpModel(dataDir: string): Promise<GpModel | null> {
  const modelPath = path.join(dataDir, 'model', 'gp-model.json');
  try {
    const raw = await fs.readFile(modelPath, 'utf8');
    const parsed = JSON.parse(raw) as GpModel;
    if (!parsed || typeof parsed !== 'object' || !parsed.program) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function buildLearnedScorer(model: GpModel) {
  return (features: FeatureVector) => {
    const score = evaluateProgram(model.program, features);
    return Math.max(0, Math.min(1, score));
  };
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

async function readScoreDebugEntry(
  dataDir: string,
  sessionId: string,
): Promise<Record<string, unknown> | null> {
  const debugPath = path.join(dataDir, 'state', 'score-debug.jsonl');
  try {
    const raw = await fs.readFile(debugPath, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]) as Record<string, unknown>;
        if (parsed.sessionId === sessionId) {
          return parsed;
        }
      } catch {
        continue;
      }
    }
  } catch {
    return null;
  }
  return null;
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

type SimScenario = 'default' | 'cross-repo-auth';

async function appendSimulatedEvents(
  globalStoragePath: string,
  conversationId: string,
  workspaceRoot: string,
  promptText: string,
  responseText: string,
  filePath: string,
) {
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
      workspace_roots: [workspaceRoot],
      prompt: {
        text: promptText,
        length: promptText.length,
        truncated: false,
      },
    },
    {
      id: `sim-${Date.now()}-2`,
      ts: new Date(now.getTime() + 1000).toISOString(),
      hook_event_name: 'afterAgentResponse',
      conversation_id: conversationId,
      workspace_roots: [workspaceRoot],
      response: {
        text: responseText,
        length: responseText.length,
        truncated: false,
      },
    },
    {
      id: `sim-${Date.now()}-3`,
      ts: new Date(now.getTime() + 2000).toISOString(),
      hook_event_name: 'afterFileEdit',
      conversation_id: conversationId,
      workspace_roots: [workspaceRoot],
      file_edit: {
        file_path: filePath,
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
      workspace_roots: [workspaceRoot],
      status: 'completed',
      loop_count: 2,
    },
  ];
  const lines = events.map((event) => `${JSON.stringify(event)}\n`).join('');
  await fs.appendFile(eventsPath, lines, 'utf8');
}

async function writeSimulatedEvents(
  globalStoragePath: string,
  scenario: SimScenario = 'default',
): Promise<string[]> {
  if (scenario === 'cross-repo-auth') {
    const scenarios = [
      {
        root: '/repo-a',
        prompt: 'Auth refresh bug: investigate token cache retries and reliability.',
        response:
          'Auth refresh bug across repos. Focus on token cache, retries, and auth reliability fixes.',
        file: '/repo-a/src/auth/refresh.ts',
      },
      {
        root: '/repo-b',
        prompt:
          'Token cache + retries: align auth refresh behavior for reliability.',
        response:
          'Token cache retries for auth refresh reliability. Ensure consistent behavior across repos.',
        file: '/repo-b/src/auth/token-cache.ts',
      },
      {
        root: '/repo-c',
        prompt:
          'Docs: update auth reliability notes for refresh + token cache.',
        response:
          'Document auth refresh reliability, token cache retries, and recovery steps.',
        file: '/repo-c/docs/auth-reliability.md',
      },
    ];
    const conversationIds: string[] = [];
    for (const scenarioItem of scenarios) {
      const conversationId = `sim-${scenario}-${Date.now()}-${Math.floor(
        Math.random() * 1000,
      )}`;
      conversationIds.push(conversationId);
      await appendSimulatedEvents(
        globalStoragePath,
        conversationId,
        scenarioItem.root,
        scenarioItem.prompt,
        scenarioItem.response,
        scenarioItem.file,
      );
    }
    return conversationIds;
  }

  const conversationId = `sim-${Date.now()}`;
  const workspaceRoot =
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '/repo-demo';
  await appendSimulatedEvents(
    globalStoragePath,
    conversationId,
    workspaceRoot,
    'Simulated prompt: draft a hook installer design.',
    'Simulated response: outline chaining strategy and JSONL storage.',
    `${workspaceRoot}/apps/extension/src/extension.ts`,
  );
  return [conversationId];
}

export async function activate(context: vscode.ExtensionContext) {
  console.log('Cursor Thread Atlas extension is now active.');

  await ensureStorageFolders(context);

  const stateManager = await AtlasStateManager.create(
    context.globalStorageUri.fsPath,
  );
  let learnedModel = await loadGpModel(context.globalStorageUri.fsPath);
  if (learnedModel?.metrics.accepted) {
    stateManager.setLearnedScorer(buildLearnedScorer(learnedModel));
  }
  const config = vscode.workspace.getConfiguration('threadAtlas');
  const initialMode = config.get<ThreadingMode>('threading.mode', 'baseline');
  stateManager.setThreadingMode(initialMode);
  await stateManager.refreshFromEvents();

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
    stateManager,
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

  const configListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('threadAtlas.threading.mode')) {
      const mode = vscode.workspace
        .getConfiguration('threadAtlas')
        .get<ThreadingMode>('threading.mode', 'baseline');
      stateManager.setThreadingMode(mode);
      refreshState().catch(() => undefined);
    }
  });

  async function refreshState() {
    await stateManager.refreshFromEvents();
    treeProvider.refresh();
  }

  async function pickThread(options?: {
    includeCreate?: boolean;
    placeholder?: string;
  }): Promise<Thread | null> {
    const threads = stateManager
      .getThreads()
      .slice()
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    const items: (vscode.QuickPickItem & {
      thread?: Thread;
      createNew?: boolean;
    })[] = threads.map((thread) => ({
      label: thread.title,
      description: thread.summary || thread.status,
      detail: new Date(thread.lastActivityAt).toLocaleString(),
      thread,
    }));

    if (options?.includeCreate) {
      items.unshift({
        label: '$(plus) New Thread',
        description: 'Create a new thread',
        createNew: true,
      });
    }

    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: options?.placeholder ?? 'Select a thread',
    });
    if (!pick) {
      return null;
    }
    if (pick.createNew) {
      const title = await vscode.window.showInputBox({
        prompt: 'New thread title',
      });
      if (!title) {
        return null;
      }
      return stateManager.createThread({ title });
    }
    return pick.thread ?? null;
  }

  async function pickSession(options?: {
    placeholder?: string;
  }): Promise<Session | null> {
    const threadsById = new Map(
      stateManager.getThreads().map((thread) => [thread.threadId, thread]),
    );
    const sessions = stateManager
      .getSessions()
      .slice()
      .sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt));
    const items: (vscode.QuickPickItem & { session?: Session })[] = sessions.map(
      (session) => ({
        label: session.titleCandidate,
        description:
          threadsById.get(session.threadId ?? '')?.title ?? 'Unassigned',
        detail: new Date(session.lastEventAt).toLocaleString(),
        session,
      }),
    );
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: options?.placeholder ?? 'Select a session',
    });
    return pick?.session ?? null;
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
    async () => {
      await refreshState();
    },
  );

  const simulateCommand = vscode.commands.registerCommand(
    'threadAtlas.simulateHooks',
    async (scenarioArg?: SimScenario | { scenario?: SimScenario }) => {
      if (context.extensionMode !== vscode.ExtensionMode.Development) {
        vscode.window.showInformationMessage(
          'Thread Atlas: Simulate Hook Payloads is available only in development mode.',
        );
        return;
      }
      let scenario: SimScenario | undefined;
      if (typeof scenarioArg === 'string') {
        scenario = scenarioArg;
      } else if (scenarioArg && typeof scenarioArg === 'object') {
        scenario = scenarioArg.scenario;
      }
      if (!scenario) {
        const scenarioPick = await vscode.window.showQuickPick(
          [
            {
              label: 'Default',
              description: 'Single session in current workspace',
              scenario: 'default',
            },
            {
              label: 'Cross-repo auth',
              description: 'Three repos, one auth reliability topic',
              scenario: 'cross-repo-auth',
            },
          ],
          { placeHolder: 'Select a simulation scenario' },
        );
        if (!scenarioPick) {
          return;
        }
        scenario = scenarioPick.scenario as SimScenario;
      }
      const conversationIds = await writeSimulatedEvents(
        context.globalStorageUri.fsPath,
        scenario,
      );
      await refreshState();
      vscode.window.showInformationMessage(
        `Simulated hook events written for ${conversationIds.join(', ')}.`,
      );
    },
  );

  const improveThreadingCommand = vscode.commands.registerCommand(
    'threadAtlas.improveThreading',
    async () => {
      const model = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Thread Atlas: Learning threading model',
          cancellable: false,
        },
        async () =>
          trainGpModel(context.globalStorageUri.fsPath, {
            populationSize: 200,
            generations: 200,
            maxDepth: 6,
            maxNodes: 60,
            seed: 42,
            minExamples: 25,
            holdoutFraction: 0.2,
            acceptanceMargin: 0.02,
          }),
      );

      if (!model) {
        vscode.window.showWarningMessage(
          'Thread Atlas: Not enough training examples yet (need at least 25).',
        );
        return;
      }

      learnedModel = model;
      if (model.metrics.accepted) {
        stateManager.setLearnedScorer(buildLearnedScorer(model));
        const mode = vscode.workspace
          .getConfiguration('threadAtlas')
          .get<ThreadingMode>('threading.mode', 'baseline');
        if (mode === 'learned') {
          await refreshState();
        }
      }

      vscode.window.showInformationMessage(
        `Thread Atlas: Learned model ${
          model.metrics.accepted ? 'accepted' : 'saved (not better than baseline)'
        }. Holdout: ${model.metrics.holdoutAccuracy.toFixed(
          2,
        )}, baseline: ${model.metrics.baselineAccuracy.toFixed(2)}.`,
      );
    },
  );

  const openThreadDetailsCommand = vscode.commands.registerCommand(
    'threadAtlas.openThreadDetails',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      const sessions = stateManager.getSessionsForThread(thread.threadId);
      await openThreadDetailPanel(thread, sessions, async (text) => {
        await vscode.env.clipboard.writeText(text);
        vscode.window.showInformationMessage(
          'Thread resume copied to clipboard.',
        );
      }, async () => {
        await vscode.commands.executeCommand(
          'threadAtlas.explainThread',
          thread.threadId,
        );
      });
    },
  );

  const explainThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.explainThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      const sessions = stateManager
        .getSessionsForThread(thread.threadId)
        .slice()
        .sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt));
      const latest = sessions[0];
      if (!latest || !latest.scoreFeatures) {
        vscode.window.showInformationMessage(
          'Thread Atlas: No scoring data available for this thread yet.',
        );
        return;
      }

      const mode = vscode.workspace
        .getConfiguration('threadAtlas')
        .get<ThreadingMode>('threading.mode', 'baseline');
      const baselineConfig = await loadBaselineConfig(
        context.globalStorageUri.fsPath,
      );
      const acceptedModel = learnedModel?.metrics.accepted ? learnedModel : null;

      const scorer =
        mode === 'learned' && acceptedModel
          ? (features: FeatureVector) => evaluateProgram(acceptedModel.program, features)
          : (features: FeatureVector) => baselineScore(features, baselineConfig);

      const baseScore = scorer(latest.scoreFeatures as FeatureVector);
      const featureEntries = Object.entries(latest.scoreFeatures);
      const contributions = featureEntries.map(([key, value]) => {
        if (mode === 'learned' && acceptedModel) {
          const modified = { ...(latest.scoreFeatures as FeatureVector) };
          (modified as Record<string, number>)[key] = 0;
          const delta = baseScore - scorer(modified);
          return { key, contribution: delta };
        }
        const weight =
          (baselineConfig.weights as Record<string, number>)[key] ?? 0;
        return { key, contribution: weight * value };
      });

      contributions.sort(
        (a, b) => Math.abs(b.contribution) - Math.abs(a.contribution),
      );

      const debugEntry = await readScoreDebugEntry(
        context.globalStorageUri.fsPath,
        latest.sessionId,
      );
      const candidates = Array.isArray(debugEntry?.candidates)
        ? (debugEntry?.candidates as Array<{
            threadId?: string;
            title?: string;
            score?: number;
          }>)
        : [];

      outputChannel.clear();
      outputChannel.appendLine(`Thread: ${thread.title}`);
      outputChannel.appendLine(`Mode: ${mode}`);
      outputChannel.appendLine(`Session: ${latest.sessionId}`);
      outputChannel.appendLine(`Score: ${baseScore.toFixed(3)}`);
      outputChannel.appendLine('Top feature contributions:');
      for (const contribution of contributions.slice(0, 5)) {
        outputChannel.appendLine(
          `- ${contribution.key}: ${contribution.contribution.toFixed(3)}`,
        );
      }
      if (candidates.length > 0) {
        outputChannel.appendLine('Top alternatives:');
        for (const candidate of candidates.slice(0, 3)) {
          outputChannel.appendLine(
            `- ${candidate.title ?? candidate.threadId}: ${candidate.score?.toFixed?.(3) ?? 'n/a'}`,
          );
        }
      }
      outputChannel.show(true);
    },
  );

  const openSessionDetailsCommand = vscode.commands.registerCommand(
    'threadAtlas.openSessionDetails',
    async (sessionId?: string) => {
      const session =
        sessionId && typeof sessionId === 'string'
          ? stateManager.getSession(sessionId)
          : await pickSession();
      if (!session) {
        return;
      }
      treeProvider.showSessionDetails(session);
    },
  );

  const resumeThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.resumeThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      const sessions = stateManager.getSessionsForThread(thread.threadId);
      await vscode.env.clipboard.writeText(buildResumeText(thread, sessions));
      vscode.window.showInformationMessage('Thread resume copied to clipboard.');
    },
  );

  const moveSessionCommand = vscode.commands.registerCommand(
    'threadAtlas.moveSession',
    async (sessionId?: string) => {
      const session =
        sessionId && typeof sessionId === 'string'
          ? stateManager.getSession(sessionId)
          : await pickSession({ placeholder: 'Select a session to move' });
      if (!session) {
        return;
      }
      const targetThread = await pickThread({
        includeCreate: true,
        placeholder: 'Move session to thread',
      });
      if (!targetThread) {
        return;
      }
      await stateManager.moveSession(session.sessionId, targetThread.threadId);
      await refreshState();
      vscode.window.showInformationMessage('Session moved.');
    },
  );

  const mergeThreadsCommand = vscode.commands.registerCommand(
    'threadAtlas.mergeThreads',
    async (sourceThreadId?: string) => {
      const source =
        sourceThreadId && typeof sourceThreadId === 'string'
          ? stateManager.getThread(sourceThreadId)
          : await pickThread({ placeholder: 'Select source thread' });
      if (!source) {
        return;
      }
      const target = await pickThread({
        placeholder: 'Select target thread',
      });
      if (!target || target.threadId === source.threadId) {
        return;
      }
      await stateManager.mergeThreads(source.threadId, target.threadId);
      await refreshState();
      vscode.window.showInformationMessage('Threads merged.');
    },
  );

  const renameThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.renameThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      const title = await vscode.window.showInputBox({
        prompt: 'Rename thread',
        value: thread.title,
      });
      if (!title) {
        return;
      }
      await stateManager.renameThread(thread.threadId, title);
      await refreshState();
    },
  );

  const pinThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.pinThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      await stateManager.setThreadPinned(thread.threadId, true);
      await refreshState();
    },
  );

  const unpinThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.unpinThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      await stateManager.setThreadPinned(thread.threadId, false);
      await refreshState();
    },
  );

  const markThreadDoneCommand = vscode.commands.registerCommand(
    'threadAtlas.markThreadDone',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      await stateManager.setThreadStatus(thread.threadId, 'done');
      await refreshState();
    },
  );

  const pauseThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.pauseThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      await stateManager.setThreadStatus(thread.threadId, 'paused');
      await refreshState();
    },
  );

  const markThreadActiveCommand = vscode.commands.registerCommand(
    'threadAtlas.markThreadActive',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      await stateManager.setThreadStatus(thread.threadId, 'active');
      await refreshState();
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
    improveThreadingCommand,
    openThreadDetailsCommand,
    explainThreadCommand,
    openSessionDetailsCommand,
    resumeThreadCommand,
    moveSessionCommand,
    mergeThreadsCommand,
    renameThreadCommand,
    pinThreadCommand,
    unpinThreadCommand,
    markThreadDoneCommand,
    pauseThreadCommand,
    markThreadActiveCommand,
    showEventDetailsCommand,
    configListener,
    treeView,
    outputChannel,
    statusBarItem,
  );

  await refreshStatus();
}

export function deactivate() {}
