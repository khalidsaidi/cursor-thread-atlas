import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { NormalizedHookEvent } from '../state/hookTypes';
import { summarizeHookEvent } from '../state/hookTypes';
import type { Session, Thread } from '../state/types';
import type { AtlasStateManager } from '../state/atlasState';

const MAX_AUDIT_EVENTS = 50;

type AtlasNodeKind = 'root' | 'thread' | 'session' | 'event';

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

  constructor(
    private readonly globalStoragePath: string,
    private readonly outputChannel: vscode.OutputChannel,
    private readonly stateManager: AtlasStateManager,
  ) {}

  refresh() {
    this.emitter.fire(undefined);
  }

  async getChildren(element?: AtlasNode): Promise<AtlasNode[]> {
    if (!element) {
      return [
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
