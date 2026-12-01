import * as vscode from 'vscode';
import { configureScorer, registerModelCommands } from './gp/modelCommands';
import { AtlasStateManager, projectRootKey, readRecordedEvents } from './state/atlasState';
import { probeClaudeHistory, readClaudeHistory } from './state/claudeHistory';
import { probeCursorHistory, readCursorHistory, workspaceRoot, type LocalHistory } from './state/cursorHistory';
import { summarizeHookEvent } from './state/hookTypes';
import {
  CHAT_UUID,
  claudeSessionLink,
  getOriginalChat,
  legacyHistorySuccess,
  sourceLabel,
  type ChatSource,
  type HistoryStatus,
  type Thread,
  type ThreadStatus,
  type WorkNotes,
} from './state/types';
import { ThreadAtlasTreeProvider } from './views/threadAtlasTree';
import {
  buildResumeText,
  buildThreadDetails,
  renderThreadDetails,
} from './views/threadDetailPanel';

type ThreadArgument = string | { thread?: Thread };

const sources = ['cursor', 'claude'] as const;
const availabilityLabel: Record<HistoryStatus['availability'], string> = {
  available: 'Found',
  missing: 'Missing',
  unsupported: 'Unsupported',
  error: 'Needs attention',
};

function workNotes(fields: unknown): WorkNotes {
  const values = fields as Partial<Record<keyof WorkNotes, unknown>> | undefined;
  function field(key: keyof WorkNotes) {
    const value = values?.[key];
    if (typeof value !== 'string') {
      throw new Error('Invalid work notes.');
    }
    return value.trim();
  }
  const lines = (key: keyof WorkNotes) => field(key).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return {
    goal: field('goal'),
    established: field('established'),
    decisions: lines('decisions'),
    references: lines('references'),
    nextActions: lines('nextActions'),
  };
}

function currentWorkspaceRoots(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).flatMap(({ uri }) => {
    const root = workspaceRoot(uri);
    return root ? [root] : [];
  });
}

export async function activate(context: vscode.ExtensionContext) {
  const dataDir = context.globalStorageUri.fsPath;
  const stateManager = new AtlasStateManager(dataDir);
  try {
    await stateManager.load();
  } catch (error) {
    void vscode.window.showErrorMessage(`Thread Atlas: ${String(error)}`);
    throw error;
  }
  const output = vscode.window.createOutputChannel('Thread Atlas Audit');
  const hiddenProjectsKey = 'hiddenProjects';
  let hiddenProjects = new Set(context.globalState.get<string[]>(hiddenProjectsKey, []));
  const treeProvider = new ThreadAtlasTreeProvider(
    stateManager.getState(),
    currentWorkspaceRoots,
    hiddenProjects,
  );
  async function setHiddenProjects(hidden: Set<string>) {
    await context.globalState.update(hiddenProjectsKey, [...hidden]);
    hiddenProjects = hidden;
    treeProvider.setHidden(hidden);
  }
  const treeView = vscode.window.createTreeView('threadAtlasView', {
    treeDataProvider: treeProvider,
  });
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  statusBar.name = 'Thread Atlas';
  statusBar.text = 'Thread Atlas';
  statusBar.command = 'threadAtlas.historySources';
  context.subscriptions.push(output, treeProvider, treeView, statusBar);

  const panels = new Map<string, vscode.WebviewPanel>();
  const sourceProbes = { cursor: () => probeCursorHistory(dataDir), claude: probeClaudeHistory };
  let observedSources = await checkSources();
  async function checkSources() {
    const [cursor, claude] = await Promise.all([sourceProbes.cursor(), sourceProbes.claude()]);
    return { cursor, claude };
  }

  function sourceStatus(source: ChatSource) {
    const state = stateManager.getState();
    const observed = observedSources[source];
    const saved = state.historySources?.[source];
    const legacy = source === 'cursor' ? state.cursorHistoryStatus : state.claudeHistoryStatus;
    const lastSuccessAt = saved ? saved.lastSuccessAt : legacyHistorySuccess(legacy, state.lastIngestedAt);
    return {
      ...(observed.availability === 'available' && saved ? saved : observed),
      lastSuccessAt,
    };
  }

  function sourceRows() {
    return sources.map((source) => {
      const status = sourceStatus(source);
      const last = status.lastSuccessAt
        ? `Last successful refresh ${new Date(status.lastSuccessAt).toLocaleString()}`
        : 'No successful refresh recorded';
      return {
        label: sourceLabel(source),
        description: availabilityLabel[status.availability],
        detail: `${status.detail} ${last}`,
        status,
      };
    });
  }

  function updateStatus() {
    const latestChat = stateManager
      .getSessions()
      .reduce(
        (latest, session) =>
          session.confirmedChat && session.lastEventAt > latest ? session.lastEventAt : latest,
        '',
      );
    statusBar.tooltip = latestChat
      ? `Last recorded chat: ${new Date(latestChat).toLocaleString()}`
      : 'No confirmed chats in the saved archive';
    statusBar.show();
    const rows = sourceRows();
    const needsImport = !rows.some(({ status }) => status.lastSuccessAt);
    const issues = rows.filter(({ status }) => status.availability !== 'available');
    const summary = (needsImport ? rows : issues)
      .map(({ label, description }) => `${label} · ${description}`).join('  |  ');
    treeView.message = needsImport
      ? `${summary}\nSelect Refresh to import completed chats. Open History Sources for details.`
      : issues.length ? `${summary}\nOpen History Sources for refresh details.` : undefined;
  }

  let pendingChange: Promise<unknown> = Promise.resolve();
  function changeState<T>(edit: () => Promise<T>): Promise<T> {
    const change = pendingChange.then(async () => {
      // Another Cursor window can have saved the archive since this view opened.
      await stateManager.load();
      let result: T;
      try {
        result = await edit();
      } catch (error) {
        await stateManager.load();
        throw error;
      }
      const state = stateManager.getState();
      treeProvider.refresh(state);
      updateStatus();
      for (const [threadId, panel] of panels) {
        const details = buildThreadDetails(state, threadId);
        if (details) {
          renderThreadDetails(panel, details);
        } else {
          panel.dispose();
        }
      }
      return result;
    });
    pendingChange = change.catch((error: unknown) => {
      void vscode.window.showErrorMessage(`Thread Atlas: ${String(error)}`);
    });
    return change;
  }

  async function pickThread(
    placeholder = 'Select a thread',
    excludeId?: string,
    canCreate = false,
  ) {
    const items = stateManager
      .getThreads()
      .filter((thread) => thread.threadId !== excludeId)
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
      .map((thread) => ({ label: thread.title, description: thread.status, thread }));
    const selected = await vscode.window.showQuickPick(
      canCreate ? [...items, { label: '$(add) New Thread', thread: undefined }] : items,
      { placeHolder: placeholder },
    );
    if (selected?.thread || !selected) {
      return selected?.thread;
    }
    const title = (await vscode.window.showInputBox({ prompt: 'New thread title' }))?.trim();
    return title ? changeState(() => stateManager.createThread({ title })) : undefined;
  }

  async function resolveThread(argument?: ThreadArgument, placeholder?: string) {
    const id = typeof argument === 'string' ? argument : argument?.thread?.threadId;
    return id ? stateManager.getThread(id) : pickThread(placeholder);
  }

  async function pickSession(sessionId?: string, placeHolder = 'Select a session') {
    if (sessionId) {
      return stateManager.getSession(sessionId);
    }
    const threads = new Map(
      stateManager.getThreads().map((thread) => [thread.threadId, thread.title]),
    );
    const pick = await vscode.window.showQuickPick(
      stateManager
        .getSessions()
        .sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt))
        .map((session) => ({
          label: session.titleCandidate,
          description: threads.get(session.threadId ?? '') ?? 'Unassigned',
          detail: new Date(session.lastEventAt).toLocaleString(),
          session,
        })),
      { placeHolder },
    );
    return pick?.session;
  }

  async function copyRecap(threadId: string) {
    const details = buildThreadDetails(stateManager.getState(), threadId);
    if (details) {
      await vscode.env.clipboard.writeText(buildResumeText(details));
      void vscode.window.showInformationMessage('Thread recap copied.');
    }
  }

  function openDetails(threadId: string) {
    const details = buildThreadDetails(stateManager.getState(), threadId);
    if (!details) {
      return;
    }
    const existing = panels.get(threadId);
    if (existing) {
      existing.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'threadAtlas.threadDetail',
      details.thread.title,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        localResourceRoots: [],
      },
    );
    panels.set(threadId, panel);
    panel.onDidDispose(() => panels.delete(threadId));
    panel.webview.onDidReceiveMessage((message) => {
      if (message?.command === 'copyRecap') {
        return copyRecap(threadId);
      }
      if (message?.command === 'linkConversation') {
        return linkConversation(threadId);
      }
      if (message?.command === 'openSession' && typeof message.sessionId === 'string') {
        return openOriginal(threadId, message.sessionId);
      }
      if (message?.command === 'saveWork' && typeof message.version === 'string') {
        return changeState(() => stateManager.saveWorkNotes(threadId, workNotes(message.fields), message.version))
          .catch(() => panel.webview.postMessage({ command: 'saveFailed' }));
      }
    });
    renderThreadDetails(panel, details);
  }

  function showOutput(lines: string[]) {
    output.clear();
    output.appendLine(lines.join('\n'));
    output.show(true);
  }

  async function diagnosticReport() {
    observedSources = await checkSources();
    updateStatus();
    const state = stateManager.getState();
    const events = await readRecordedEvents(dataDir);
    const last = events.reduce(
      (latest, event) => (event.ts && event.ts > latest ? event.ts : latest),
      '',
    );
    showOutput([
      'Thread Atlas Diagnostic Report',
      `Saved projects: ${state.projects.length}`,
      `Saved threads: ${state.threads.length}`,
      `Saved sessions: ${state.sessions.length}`,
      `Confirmed chat sessions: ${state.sessions.filter((session) => session.confirmedChat).length}`,
      `Recorded events: ${events.length}`,
      `Last recorded event: ${last || 'None'}`,
      `Last Refresh: ${state.lastIngestedAt ?? 'None'}`,
      ...sourceRows().map(({ label, description, detail }) => `${label} · ${description}. ${detail}`),
    ]);
  }

  function register<Args extends unknown[]>(name: string, handler: (...args: Args) => unknown) {
    context.subscriptions.push(vscode.commands.registerCommand(`threadAtlas.${name}`, handler));
  }

  async function refresh() {
    const { skipped, imported } = await changeState(async () => {
      await configureScorer(stateManager, dataDir);
      observedSources = await checkSources();
      async function read(source: ChatSource, load: () => LocalHistory | Promise<LocalHistory>): Promise<LocalHistory> {
        const observed = observedSources[source];
        if (observed.availability !== 'available') {
          return { chats: [], availability: observed.availability, status: observed.detail };
        }
        try {
          return await load();
        } catch {
          return { chats: [], availability: 'error', status: `Could not read ${sourceLabel(source)} history.` };
        }
      }
      const [cursor, claude] = await Promise.all([
        read('cursor', () => readCursorHistory(dataDir)),
        read('claude', readClaudeHistory),
      ]);
      return stateManager.refreshFromEvents(cursor, claude);
    });
    const skippedMessage = skipped
      ? ` ${skipped} unreconciled chat draft${skipped === 1 ? '' : 's'} skipped.`
      : '';
    const count = imported === 1 ? '1 chat added.' : `${imported} chats added.`;
    const problems = sourceRows().filter(({ status }) => status.availability !== 'available');
    if (problems.length) {
      const names = problems.map(({ label, description }) => `${label} · ${description}`).join(', ');
      void vscode.window.showWarningMessage(
        `${count}${skippedMessage} ${names}. Saved history was kept.`,
        'History Sources',
      ).then((selected) => selected && vscode.commands.executeCommand('threadAtlas.historySources'));
    } else {
      void vscode.window.showInformationMessage(`Thread Atlas refreshed. ${count}${skippedMessage}`);
    }
  }
  register('refresh', () => vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'Refreshing Thread Atlas' },
    refresh,
  ));
  register('historySources', async () => {
    observedSources = await checkSources();
    updateStatus();
    const selected = await vscode.window.showQuickPick(
      [{ label: '$(refresh) Refresh Local History', refresh: true }, ...sourceRows().map((row) => ({ ...row, refresh: false }))],
      { placeHolder: 'Thread Atlas history sources' },
    );
    if (selected?.refresh) {
      await vscode.commands.executeCommand('threadAtlas.refresh');
    }
  });

  register('search', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.threadAtlas');
    await treeProvider.search(treeView);
  });
  register('openThreads', () =>
    vscode.commands.executeCommand('workbench.view.extension.threadAtlas'),
  );
  register('manageHiddenProjects', async () => {
    const hidden = await treeProvider.pickHiddenProjects();
    if (hidden) {
      await setHiddenProjects(hidden);
    }
  });
  register('hideProject', async (node?: { projectId?: string }) => {
    if (node?.projectId) {
      await setHiddenProjects(new Set([...hiddenProjects, node.projectId]));
    }
  });
  async function openOriginal(argument?: ThreadArgument, sessionId?: string) {
    const thread = await resolveThread(argument);
    if (!thread) {
      return;
    }
    const sessions = stateManager.getSessionsForThread(thread.threadId);
    const originals = sessions.filter(getOriginalChat);
    if (!sessionId && originals.length > 1) {
      const selected = await vscode.window.showQuickPick(
        originals.map((session) => {
          const original = getOriginalChat(session);
          return { label: original?.title ?? session.titleCandidate, description: sourceLabel(original?.source), detail: session.lastEventAt, sessionId: session.sessionId };
        }),
        { placeHolder: 'Choose an original conversation', matchOnDescription: true },
      );
      if (!selected) {
        return;
      }
      sessionId = selected.sessionId;
    }
    const sourceSession = sessionId
      ? sessions.find((session) => session.sessionId === sessionId)
      : originals[0];
    const original = sourceSession && getOriginalChat(sourceSession);
    try {
      const link = claudeSessionLink(original);
      if (link && (await vscode.env.openExternal(vscode.Uri.parse(link)))) {
        return;
      }
      if (original?.source === 'cursor' && CHAT_UUID.test(original.id)) {
        const roots = original.root
          ? [original.root]
          : stateManager
              .getState()
              .projects.filter((project) => sourceSession?.projectIds.includes(project.projectId))
              .flatMap((project) => project.roots);
        const openRoots = new Set(currentWorkspaceRoots().map(projectRootKey));
        const inSourceWorkspace = roots.length
          ? roots.some((root) => openRoots.has(projectRootKey(root)))
          : openRoots.size === 0;
        if (!inSourceWorkspace) {
          openDetails(thread.threadId);
          void vscode.window.showInformationMessage(
            'Open the original from its Cursor workspace. Atlas details and Copy Recap are available here.',
          );
          return;
        }
        if ((await vscode.commands.getCommands(true)).includes('composer.openComposer')) {
          await vscode.commands.executeCommand('composer.openComposer', original.id, {
            openInNewTab: true,
          });
          return;
        }
      }
    } catch {
      // The source app or its open command may be unavailable.
    }
    openDetails(thread.threadId);
    void vscode.window.showInformationMessage(
      original
        ? `${sourceLabel(original.source)} could not open the original here. Atlas details and Copy Recap are available.`
        : 'This thread has an Atlas archive record. Atlas details and Copy Recap are available.',
    );
  }
  register('openOriginal', openOriginal);
  register('openThreadDetails', async (argument?: ThreadArgument) => {
    const thread = await resolveThread(argument);
    if (thread) {
      openDetails(thread.threadId);
    }
  });
  register('resumeThread', async (argument?: ThreadArgument) => {
    const thread = await resolveThread(argument);
    if (thread) {
      await copyRecap(thread.threadId);
    }
  });
  register('openSessionDetails', async (sessionId?: string) => {
    const session = await pickSession(sessionId);
    if (session) {
      showOutput([
        `Session: ${session.titleCandidate}`,
        `Conversation: ${session.conversationId}`,
        `Started: ${session.startedAt}`,
        `Last event: ${session.lastEventAt}`,
        `Thread: ${stateManager.getThread(session.threadId ?? '')?.title ?? 'Unassigned'}`,
        session.summary,
        ...session.touchedFiles,
      ]);
    }
  });
  register('moveSession', async (sessionId?: string) => {
    const session = await pickSession(sessionId, 'Select a session to move');
    const target = session && (await pickThread('Move session to thread', session.threadId, true));
    if (session && target) {
      await changeState(async () => {
        await configureScorer(stateManager, dataDir);
        await stateManager.moveSession(session.sessionId, target.threadId);
      });
    }
  });
  async function linkConversation(threadId: string) {
    const threads = new Map(stateManager.getThreads().map((thread) => [thread.threadId, thread.title]));
    const items = stateManager.getSessions()
      .filter((session) => session.confirmedChat && session.threadId !== threadId)
      .sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt))
      .map((session) => {
        const original = getOriginalChat(session);
        return {
          label: original?.title ?? session.titleCandidate,
          description: sourceLabel(original?.source),
          detail: [threads.get(session.threadId ?? ''), new Date(session.lastEventAt).toLocaleString()].filter(Boolean).join(' · '),
          sessionId: session.sessionId,
        };
      });
    const selected = await vscode.window.showQuickPick(items, {
      placeHolder: 'Choose a conversation to link to this work',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (selected) {
      await changeState(() => stateManager.moveSession(selected.sessionId, threadId, true));
    }
  }
  register('linkConversation', async (argument?: ThreadArgument) => {
    const thread = await resolveThread(argument);
    if (thread) {
      await linkConversation(thread.threadId);
    }
  });
  register('mergeThreads', async (argument?: ThreadArgument) => {
    const source = await resolveThread(argument, 'Select a thread to merge');
    const target = source && (await pickThread('Merge into thread', source.threadId));
    if (source && target) {
      await changeState(() => stateManager.mergeThreads(source.threadId, target.threadId));
    }
  });
  register('renameThread', async (argument?: ThreadArgument) => {
    const thread = await resolveThread(argument);
    const title =
      thread &&
      (await vscode.window.showInputBox({ prompt: 'Thread title', value: thread.title }))?.trim();
    if (thread && title) {
      await changeState(() => stateManager.renameThread(thread.threadId, title));
    }
  });

  for (const [command, pinned] of [
    ['pinThread', true],
    ['unpinThread', false],
  ] as const) {
    register(command, async (argument?: ThreadArgument) => {
      const thread = await resolveThread(argument);
      if (thread) {
        await changeState(() => stateManager.setThreadPinned(thread.threadId, pinned));
      }
    });
  }
  const statuses: Record<string, ThreadStatus> = {
    markThreadDone: 'done',
    pauseThread: 'paused',
    markThreadActive: 'active',
  };
  for (const [command, status] of Object.entries(statuses)) {
    register(command, async (argument?: ThreadArgument) => {
      const thread = await resolveThread(argument);
      if (thread) {
        await changeState(() => stateManager.setThreadStatus(thread.threadId, status));
      }
    });
  }

  register('diagnosticReport', diagnosticReport);
  register('verifySetup', diagnosticReport);
  register('openAuditLog', async () => {
    const events = (await readRecordedEvents(dataDir))
      .sort((a, b) => (b.ts ?? '').localeCompare(a.ts ?? ''))
      .slice(0, 50);
    showOutput([
      'Thread Atlas Audit Log',
      ...events.map(
        (event) => `${event.ts ?? ''}  ${event.hook_event_name}  ${summarizeHookEvent(event)}`,
      ),
      ...(events.length ? [] : ['No recorded events.']),
    ]);
  });
  register('openPrivacy', async () => {
    const entries = await vscode.workspace.fs.readDirectory(context.extensionUri);
    const readme = entries.find(([name]) => name.toLowerCase() === 'readme.md')?.[0] ?? 'README.md';
    const guide = await vscode.workspace.openTextDocument(
      vscode.Uri.joinPath(context.extensionUri, readme),
    );
    await vscode.window.showTextDocument(guide);
  });
  register('restartCursor', () => vscode.commands.executeCommand('workbench.action.reloadWindow'));

  registerModelCommands(context, dataDir, stateManager, output, resolveThread);
  updateStatus();
  context.subscriptions.push({
    dispose: () => {
      for (const panel of panels.values()) {
        panel.dispose();
      }
    },
  });
}
