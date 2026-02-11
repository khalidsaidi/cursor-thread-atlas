import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { NormalizedHookEvent } from '../state/hookTypes';
import { summarizeHookEvent } from '../state/hookTypes';
import type { Session, Thread } from '../state/types';
import type { AtlasStateManager } from '../state/atlasState';

const MAX_AUDIT_EVENTS = 50;

export type SetupState =
  | 'NOT_ENABLED'
  | 'NEED_RESTART'
  | 'WAITING_FOR_FIRST_EVENT'
  | 'READY'
  | 'ERROR';

export type SetupInfo = {
  state: SetupState;
  message?: string;
  lastEventAt?: string | null;
  liveCapture?: boolean;
  lastEventAgeSec?: number | null;
  lastAgentEventAt?: string | null;
  lastAgentEventAgeSec?: number | null;
  agentCaptureSeen?: boolean;
  lastHookExecAt?: string | null;
  lastHookExecAgeSec?: number | null;
  hooksServiceActivity?: {
    hooksLogPath?: string | null;
    lastStep?: string | null;
    lastStepAt?: string | null;
    lastStepAgeSec?: number | null;
    recentStepCount5m?: number;
    totalStepCountTail?: number;
  };
};

type AtlasNodeKind = 'root' | 'thread' | 'session' | 'event' | 'setup';

type LoggedEvent = NormalizedHookEvent;

export class AtlasNode extends vscode.TreeItem {
  readonly kind: AtlasNodeKind;
  readonly threadId?: string;
  readonly sessionId?: string;
  readonly event?: LoggedEvent;

  constructor(
    label: string,
    kind: AtlasNodeKind,
    options?: {
      description?: string;
      icon?: vscode.ThemeIcon;
      threadId?: string;
      sessionId?: string;
      event?: LoggedEvent;
      collapsible?: vscode.TreeItemCollapsibleState;
      command?: vscode.Command;
      contextValue?: string;
      tooltip?: string;
    },
  ) {
    super(label, options?.collapsible ?? vscode.TreeItemCollapsibleState.None);
    this.kind = kind;
    this.description = options?.description;
    this.iconPath = options?.icon;
    this.threadId = options?.threadId;
    this.sessionId = options?.sessionId;
    this.event = options?.event;
    this.command = options?.command;
    this.contextValue = options?.contextValue;
    this.tooltip = options?.tooltip;
  }
}

async function readEvents(globalStoragePath: string): Promise<LoggedEvent[]> {
  const threadsDir = path.join(globalStoragePath, 'threads');
  try {
    const entries = await fs.readdir(threadsDir, { withFileTypes: true });
    const events: LoggedEvent[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const eventsPath = path.join(threadsDir, entry.name, 'events.jsonl');
      try {
        const raw = await fs.readFile(eventsPath, 'utf8');
        const lines = raw.split('\n').filter((line) => line.trim().length > 0);
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line) as NormalizedHookEvent;
            if (parsed.internal_event || parsed.hook_event_name === 'self_check') {
              continue;
            }
            events.push(parsed);
          } catch {
            continue;
          }
        }
      } catch {
        continue;
      }
    }
    return events;
  } catch {
    return [];
  }
}

function shorten(text: string, limit = 120): string {
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}…`;
}

function formatAge(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return 'n/a';
  }
  if (seconds < 60) {
    return `${Math.round(seconds)}s`;
  }
  const minutes = seconds / 60;
  if (minutes < 60) {
    return `${Math.round(minutes)}m`;
  }
  const hours = minutes / 60;
  return `${Math.round(hours)}h`;
}

function formatEventLabel(event: LoggedEvent) {
  const timeLabel = event.ts ? new Date(event.ts).toLocaleString() : 'unknown time';
  return `${event.hook_event_name} • ${timeLabel}`;
}

function formatEventDetails(event: LoggedEvent) {
  const lines = [
    `Event: ${event.hook_event_name}`,
    `Timestamp: ${event.ts}`,
    `Conversation: ${event.conversation_id}`,
  ];
  if (event.generation_id) {
    lines.push(`Generation: ${event.generation_id}`);
  }
  if (event.model) {
    lines.push(`Model: ${event.model}`);
  }
  if (event.cursor_version) {
    lines.push(`Cursor: ${event.cursor_version}`);
  }
  if (event.workspace_roots?.length) {
    lines.push(`Workspaces: ${event.workspace_roots.join(', ')}`);
  }
  if (event.prompt) {
    lines.push(`Prompt (${event.prompt.length} chars):`);
    lines.push(event.prompt.text);
  }
  if (event.response) {
    lines.push(`Response (${event.response.length} chars):`);
    lines.push(event.response.text);
  }
  if (event.file_edit) {
    lines.push(
      `File Edit: ${event.file_edit.file_path} (+${
        event.file_edit.chars_added ?? 0
      }/-${event.file_edit.chars_removed ?? 0})`,
    );
  }
  if (event.status) {
    lines.push(`Stop Status: ${event.status}`);
  }
  if (typeof event.loop_count === 'number') {
    lines.push(`Loop Count: ${event.loop_count}`);
  }
  return lines.join('\n');
}

function formatThreadDescription(thread: Thread) {
  const status =
    thread.status === 'done'
      ? 'Done'
      : thread.status === 'paused'
        ? 'Paused'
        : 'Active';
  return `${status} • ${new Date(thread.lastActivityAt).toLocaleDateString()}`;
}

function formatSessionDescription(session: Session) {
  const base = `${new Date(session.lastEventAt).toLocaleString()} • ${shorten(
    session.summary,
    80,
  )}`;
  if (session.confidenceLabel === 'low') {
    return `${base} • Multiple possible threads`;
  }
  return base;
}

export class ThreadAtlasTreeProvider
  implements vscode.TreeDataProvider<AtlasNode>
{
  private readonly emitter = new vscode.EventEmitter<AtlasNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private setupInfo: SetupInfo = { state: 'NOT_ENABLED' };

  constructor(
    private readonly globalStoragePath: string,
    private readonly outputChannel: vscode.OutputChannel,
    private readonly stateManager: AtlasStateManager,
  ) {}

  setSetupInfo(info: SetupInfo) {
    this.setupInfo = info;
    this.refresh();
  }

  refresh() {
    this.emitter.fire(undefined);
  }

  async getChildren(element?: AtlasNode): Promise<AtlasNode[]> {
    if (!element) {
      const nodes: AtlasNode[] = [];
      const hasData =
        this.stateManager.getSessions().length > 0 ||
        this.stateManager.getThreads().length > 0;
      const isReady = this.setupInfo.state === 'READY';
      const liveAgeLabel =
        typeof this.setupInfo.lastEventAgeSec === 'number'
          ? `${formatAge(this.setupInfo.lastEventAgeSec)} ago`
          : typeof this.setupInfo.lastHookExecAgeSec === 'number'
            ? `${formatAge(this.setupInfo.lastHookExecAgeSec)} ago`
            : null;
      const setupDescription = (() => {
        if (this.setupInfo.state === 'ERROR') {
          return this.setupInfo.message ?? 'Needs attention';
        }
        if (this.setupInfo.state === 'NOT_ENABLED') {
          return 'Enable tracking';
        }
        if (this.setupInfo.state === 'NEED_RESTART') {
          return 'Restart required';
        }
        if (this.setupInfo.state === 'WAITING_FOR_FIRST_EVENT') {
          if (this.setupInfo.liveCapture) {
            return liveAgeLabel ? `Live · ${liveAgeLabel}` : 'Live';
          }
          return 'Waiting for first capture';
        }
        if (this.setupInfo.state === 'READY') {
          if (this.setupInfo.liveCapture) {
            return liveAgeLabel ? `Live · ${liveAgeLabel}` : 'Live';
          }
          return this.setupInfo.message ?? (liveAgeLabel ? `Ready · ${liveAgeLabel}` : 'Ready');
        }
        return this.setupInfo.message ?? 'Setup';
      })();
      const label =
        this.setupInfo.state === 'ERROR'
          ? 'Setup'
          : this.setupInfo.state === 'NOT_ENABLED'
            ? 'Setup'
            : this.setupInfo.state === 'NEED_RESTART'
              ? 'Setup'
              : this.setupInfo.state === 'WAITING_FOR_FIRST_EVENT'
                ? 'Setup'
                : 'Setup';
      nodes.push(
        new AtlasNode(label, 'root', {
          icon: new vscode.ThemeIcon(
            this.setupInfo.state === 'READY'
              ? 'check'
              : this.setupInfo.state === 'ERROR'
                ? 'error'
                : 'warning',
          ),
          description: setupDescription,
          collapsible:
            isReady && hasData
              ? vscode.TreeItemCollapsibleState.Collapsed
              : vscode.TreeItemCollapsibleState.Expanded,
          contextValue: 'threadAtlas.setupRoot',
        }),
      );
      nodes.push(
        new AtlasNode('Threads', 'root', {
          icon: new vscode.ThemeIcon('list-unordered'),
          collapsible: vscode.TreeItemCollapsibleState.Collapsed,
          contextValue: 'threadAtlas.root',
        }),
        new AtlasNode('Audit Log', 'root', {
          icon: new vscode.ThemeIcon('book'),
          collapsible: vscode.TreeItemCollapsibleState.Collapsed,
          contextValue: 'threadAtlas.root',
        }),
      );
      return nodes;
    }

    const labelText =
      typeof element.label === 'string'
        ? element.label
        : element.label?.toString() ?? '';
    if (element.kind === 'root' && labelText.startsWith('Setup')) {
      const nodes: AtlasNode[] = [];
      const state = this.setupInfo.state;
      const liveCapture = Boolean(this.setupInfo.liveCapture);
      const captureDone = Boolean(this.setupInfo.lastEventAt);
      const agentCaptureSeen = Boolean(this.setupInfo.agentCaptureSeen);
      const hookExecAge =
        typeof this.setupInfo.lastHookExecAgeSec === 'number'
          ? `${formatAge(this.setupInfo.lastHookExecAgeSec)} ago`
          : null;
      const lastEventAge =
        typeof this.setupInfo.lastEventAgeSec === 'number'
          ? `${formatAge(this.setupInfo.lastEventAgeSec)} ago`
          : null;
      const lastAgentAge =
        typeof this.setupInfo.lastAgentEventAgeSec === 'number'
          ? `${formatAge(this.setupInfo.lastAgentEventAgeSec)} ago`
          : null;
      const step1Done = state !== 'NOT_ENABLED' && state !== 'ERROR';
      const step2Done = step1Done && state !== 'NEED_RESTART';
      const step3Done = captureDone;
      // NOTE: Hooks service internals are intentionally kept out of the main setup flow.
      // Use the "Advanced" section for deep debugging.

      if (state === 'ERROR' && this.setupInfo.message) {
        nodes.push(
          new AtlasNode(`Setup error: ${this.setupInfo.message}`, 'setup', {
            icon: new vscode.ThemeIcon('error'),
            tooltip: this.setupInfo.message,
          }),
        );
      }

      // Step 1: tracking
      nodes.push(
        new AtlasNode('Tracking', 'setup', {
          description: step1Done ? 'Enabled' : 'Install hooks',
          icon: new vscode.ThemeIcon(step1Done ? 'check' : 'plug'),
          command: step1Done
            ? undefined
            : {
                title: 'Enable tracking',
                command: 'threadAtlas.installHooks',
              },
        }),
      );

      // Step 2: restart (only required once after installing/repairing hooks).
      nodes.push(
        new AtlasNode('Restart', 'setup', {
          description: step2Done
            ? 'Done'
            : step1Done
              ? 'Required once'
              : 'Enable tracking first',
          icon: new vscode.ThemeIcon(
            step2Done ? 'check' : step1Done ? 'debug-restart' : 'circle-outline',
          ),
          command:
            state === 'NEED_RESTART'
              ? { title: 'Restart', command: 'threadAtlas.restartCursor' }
              : undefined,
        }),
      );

      // Step 3: first real session captured (Live capture indicator updates via poller/watchers).
      nodes.push(
        new AtlasNode('Capture', 'setup', {
          description: !step1Done
            ? 'Enable tracking first'
            : !step2Done
              ? 'Restart first'
              : liveCapture
                ? agentCaptureSeen
                  ? `Live · ${lastAgentAge ?? lastEventAge ?? hookExecAge ?? 'just now'}`
                  : 'Live · tool activity'
                : step3Done
                  ? agentCaptureSeen
                    ? `Last · ${lastAgentAge ?? lastEventAge ?? 'recently'}`
                    : 'Tool activity only'
                  : hookExecAge
                    ? `Hook activity · ${hookExecAge}`
                    : 'Waiting for prompt',
          icon: new vscode.ThemeIcon(
            !step1Done
              ? 'circle-outline'
              : !step2Done
                ? 'circle-outline'
                : liveCapture
                  ? 'pulse'
                  : step3Done
                    ? 'check'
                    : 'sync~spin',
          ),
        }),
      );

      nodes.push(
        new AtlasNode('Diagnostics', 'setup', {
          description: 'Copy report',
          icon: new vscode.ThemeIcon('beaker'),
          command: {
            title: 'Verify setup',
            command: 'threadAtlas.verifySetup',
          },
        }),
        new AtlasNode('Capture scope', 'setup', {
          description: 'What stays local',
          icon: new vscode.ThemeIcon('shield'),
          command: {
            title: 'Open privacy info',
            command: 'threadAtlas.openPrivacy',
          },
        }),
        new AtlasNode('Advanced', 'root', {
          icon: new vscode.ThemeIcon('tools'),
          collapsible: vscode.TreeItemCollapsibleState.Collapsed,
          contextValue: 'threadAtlas.advancedRoot',
        }),
      );

      return nodes;
    }

    if (element.kind === 'root' && element.label === 'Advanced') {
      return [
        new AtlasNode('Hook Runner Activity', 'setup', {
          description: 'Shows hook-exec.log + last captured event',
          icon: new vscode.ThemeIcon('sync'),
          command: {
            title: 'Hook Runner Activity',
            command: 'threadAtlas.showHooksServiceActivity',
          },
        }),
        new AtlasNode('Enable tracking', 'setup', {
          description: 'Reinstall hooks',
          icon: new vscode.ThemeIcon('plug'),
          command: {
            title: 'Enable tracking',
            command: 'threadAtlas.installHooks',
          },
        }),
        new AtlasNode('Run Diagnostic Report', 'setup', {
          description: 'Copy a full setup report',
          icon: new vscode.ThemeIcon('output'),
          command: {
            title: 'Diagnostic Report',
            command: 'threadAtlas.diagnosticReport',
          },
        }),
        new AtlasNode('Open Hooks Log', 'setup', {
          description: 'Opens Cursor hooks log (if present)',
          icon: new vscode.ThemeIcon('file-text'),
          command: {
            title: 'Open Hooks Log',
            command: 'threadAtlas.openHooksLog',
          },
        }),
        new AtlasNode('Self Check', 'setup', {
          description: 'Runs internal setup verification',
          icon: new vscode.ThemeIcon('beaker'),
          command: {
            title: 'Self Check',
            command: 'threadAtlas.selfCheck',
          },
        }),
        new AtlasNode('Force Hook Test', 'setup', {
          description: 'Injects synthetic hook events',
          icon: new vscode.ThemeIcon('beaker'),
          command: {
            title: 'Force Hook Test',
            command: 'threadAtlas.forceHookTest',
          },
        }),
        new AtlasNode('Install Debug Hooks (Echo)', 'setup', {
          description: 'Writes a Windows hook log on event',
          icon: new vscode.ThemeIcon('beaker'),
          command: {
            title: 'Install Debug Hooks',
            command: 'threadAtlas.installDebugHooks',
          },
        }),
        new AtlasNode('Command Palette: Thread Atlas', 'setup', {
          description: 'View all Thread Atlas commands',
          icon: new vscode.ThemeIcon('search'),
          command: {
            title: 'Show Command Palette',
            command: 'workbench.action.showCommands',
          },
        }),
        new AtlasNode('Uninstall Hooks', 'setup', {
          description: 'Remove hooks from Cursor',
          icon: new vscode.ThemeIcon('trash'),
          command: {
            title: 'Uninstall Hooks',
            command: 'threadAtlas.uninstallHooks',
          },
        }),
        new AtlasNode('Clean Uninstall (Remove Hooks + Data)', 'setup', {
          description: 'Deletes local Thread Atlas data',
          icon: new vscode.ThemeIcon('trash'),
          command: {
            title: 'Clean Uninstall',
            command: 'threadAtlas.cleanUninstall',
          },
        }),
      ];
    }

    if (element.kind === 'root' && element.label === 'Threads') {
      const threads = this.stateManager
        .getThreads()
        .slice()
        .sort((a, b) => {
          if (a.pinned !== b.pinned) {
            return a.pinned ? -1 : 1;
          }
          return b.lastActivityAt.localeCompare(a.lastActivityAt);
        });

      return threads.map((thread) => {
        const icon =
          thread.status === 'done'
            ? new vscode.ThemeIcon('check')
            : thread.status === 'paused'
              ? new vscode.ThemeIcon('circle-slash')
              : thread.pinned
                ? new vscode.ThemeIcon('pin')
                : new vscode.ThemeIcon('comment-discussion');
        return new AtlasNode(thread.title, 'thread', {
          description: formatThreadDescription(thread),
          icon,
          collapsible: vscode.TreeItemCollapsibleState.Collapsed,
          threadId: thread.threadId,
          contextValue: 'threadAtlas.thread',
          tooltip: thread.summary,
          command: {
            title: 'Open Thread',
            command: 'threadAtlas.openThreadDetails',
            arguments: [thread.threadId],
          },
        });
      });
    }

    if (element.kind === 'thread' && element.threadId) {
      const sessions = this.stateManager.getSessionsForThread(element.threadId);
      return sessions.map(
        (session) =>
          new AtlasNode(session.titleCandidate, 'session', {
            description: formatSessionDescription(session),
            icon: new vscode.ThemeIcon('comment'),
            sessionId: session.sessionId,
            contextValue: 'threadAtlas.session',
            command: {
              title: 'Show Session Details',
              command: 'threadAtlas.openSessionDetails',
              arguments: [session.sessionId],
            },
          }),
      );
    }

    if (element.kind === 'root' && element.label === 'Audit Log') {
      const events = await readEvents(this.globalStoragePath);
      const recent = events
        .sort((a, b) => (b.ts ?? '').localeCompare(a.ts ?? ''))
        .slice(0, MAX_AUDIT_EVENTS);
      return recent.map(
        (event) =>
          new AtlasNode(formatEventLabel(event), 'event', {
            description: summarizeHookEvent(event),
            icon: new vscode.ThemeIcon('history'),
            event,
            command: {
              title: 'Show Event Details',
              command: 'threadAtlas.showEventDetails',
              arguments: [event],
            },
            contextValue: 'threadAtlas.event',
          }),
      );
    }

    return [];
  }

  getTreeItem(element: AtlasNode): vscode.TreeItem {
    return element;
  }

  showEventDetails(event: LoggedEvent) {
    this.outputChannel.clear();
    this.outputChannel.appendLine(formatEventDetails(event));
    this.outputChannel.show(true);
  }

  showSessionDetails(session: Session) {
    const lines = [
      `Session: ${session.sessionId}`,
      `Conversation: ${session.conversationId}`,
      `Started: ${session.startedAt}`,
      `Last Event: ${session.lastEventAt}`,
      `Thread: ${session.threadId ?? 'unassigned'}`,
      `Assigned Thread: ${session.assignedThreadId ?? 'unknown'}`,
      `Best Score: ${session.bestScore ?? 'n/a'}`,
      `Second Best: ${session.secondBestScore ?? 'n/a'}`,
      `Assigned Score: ${session.assignedScore ?? 'n/a'}`,
      `Score Gap: ${session.scoreGap ?? 'n/a'}`,
      `Confidence: ${session.confidenceLabel ?? 'n/a'}`,
      `Summary: ${session.summary}`,
      `Touched Files: ${session.touchedFiles.join(', ') || 'none'}`,
    ];
    if (session.scoreFeatures) {
      lines.push(
        `Features: textSim=${session.scoreFeatures.textSim.toFixed(2)}, recency=${session.scoreFeatures.recency.toFixed(
          2,
        )}, fileOverlap=${session.scoreFeatures.fileOverlap.toFixed(
          2,
        )}, sameProject=${session.scoreFeatures.sameProject.toFixed(
          2,
        )}, pinned=${session.scoreFeatures.pinned.toFixed(
          2,
        )}, statusActive=${session.scoreFeatures.threadStatusActive.toFixed(
          2,
        )}, timeOfDay=${session.scoreFeatures.sessionTimeOfDay.toFixed(
          2,
        )}, threadSize=${session.scoreFeatures.threadSizeLog.toFixed(
          2,
        )}, continuation=${session.scoreFeatures.continuation.toFixed(2)}`,
      );
    }
    this.outputChannel.clear();
    this.outputChannel.appendLine(lines.join('\n'));
    this.outputChannel.show(true);
  }

  async showAuditLog() {
    const events = await readEvents(this.globalStoragePath);
    const recent = events
      .sort((a, b) => (b.ts ?? '').localeCompare(a.ts ?? ''))
      .slice(0, MAX_AUDIT_EVENTS);

    this.outputChannel.clear();
    for (const event of recent) {
      this.outputChannel.appendLine(formatEventDetails(event));
      this.outputChannel.appendLine('---');
    }
    this.outputChannel.show(true);
  }
}
