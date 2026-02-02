import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';

const MAX_AUDIT_EVENTS = 50;

type AtlasNodeKind = 'root' | 'group' | 'thread' | 'event';

type TextPreview = {
  text: string;
  length: number;
  truncated: boolean;
};

type FileEditSummary = {
  file_path: string;
  edits_count?: number;
  chars_added?: number;
  chars_removed?: number;
};

type NormalizedHookEvent = {
  id?: string;
  ts?: string;
  hook_event_name: string;
  conversation_id: string;
  generation_id?: string;
  model?: string;
  cursor_version?: string;
  workspace_roots?: string[];
  status?: string;
  loop_count?: number;
  prompt?: TextPreview;
  response?: TextPreview;
  file_edit?: FileEditSummary;
};

type LoggedEvent = NormalizedHookEvent & {
  __conversationId: string;
};

export class AtlasNode extends vscode.TreeItem {
  readonly kind: AtlasNodeKind;
  readonly conversationId?: string;
  readonly event?: LoggedEvent;

  constructor(
    label: string,
    kind: AtlasNodeKind,
    options?: {
      description?: string;
      icon?: vscode.ThemeIcon;
      conversationId?: string;
      event?: LoggedEvent;
      collapsible?: vscode.TreeItemCollapsibleState;
      command?: vscode.Command;
    },
  ) {
    super(label, options?.collapsible ?? vscode.TreeItemCollapsibleState.None);
    this.kind = kind;
    this.description = options?.description;
    this.iconPath = options?.icon;
    this.conversationId = options?.conversationId;
    this.event = options?.event;
    this.command = options?.command;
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
      const conversationId = entry.name;
      const eventsPath = path.join(threadsDir, conversationId, 'events.jsonl');
      try {
        const raw = await fs.readFile(eventsPath, 'utf8');
        const lines = raw.split('\n').filter((line) => line.trim().length > 0);
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line) as NormalizedHookEvent;
            events.push({ ...parsed, __conversationId: conversationId });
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

function summarizeHookEvent(event: NormalizedHookEvent): string {
  if (event.prompt) {
    return `Prompt (${event.prompt.length} chars): ${shorten(event.prompt.text)}`;
  }
  if (event.response) {
    return `Response (${event.response.length} chars): ${shorten(
      event.response.text,
    )}`;
  }
  if (event.file_edit) {
    const editsCount = event.file_edit.edits_count ?? 0;
    const added = event.file_edit.chars_added ?? 0;
    const removed = event.file_edit.chars_removed ?? 0;
    return `Edit: ${event.file_edit.file_path} (+${added}/-${removed}, ${editsCount} edits)`;
  }
  if (event.status) {
    const loops = event.loop_count ?? 0;
    return `Stop: ${event.status} (loops ${loops})`;
  }
  return event.hook_event_name;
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

export class ThreadAtlasTreeProvider
  implements vscode.TreeDataProvider<AtlasNode>
{
  private readonly emitter = new vscode.EventEmitter<AtlasNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;

  constructor(
    private readonly globalStoragePath: string,
    private readonly outputChannel: vscode.OutputChannel,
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
        }),
        new AtlasNode('Audit Log', 'root', {
          icon: new vscode.ThemeIcon('book'),
          collapsible: vscode.TreeItemCollapsibleState.Collapsed,
        }),
      ];
    }

    if (element.kind === 'root' && element.label === 'Threads') {
      const events = await readEvents(this.globalStoragePath);
      const latestByConversation = new Map<string, LoggedEvent>();
      for (const event of events) {
        const existing = latestByConversation.get(event.__conversationId);
        if (!existing || (event.ts ?? '') > (existing.ts ?? '')) {
          latestByConversation.set(event.__conversationId, event);
        }
      }
      const grouped = new Map<string, LoggedEvent[]>();
      for (const latest of latestByConversation.values()) {
        const root = latest.workspace_roots?.[0] ?? 'Unknown Workspace';
        if (!grouped.has(root)) {
          grouped.set(root, []);
        }
        grouped.get(root)?.push(latest);
      }

      return Array.from(grouped.entries()).map(([workspace, items]) =>
        new AtlasNode(workspace, 'group', {
          collapsible: vscode.TreeItemCollapsibleState.Collapsed,
          description: `${items.length} threads`,
        }),
      );
    }

    if (element.kind === 'group') {
      const events = await readEvents(this.globalStoragePath);
      const root = String(element.label);
      const latestByConversation = new Map<string, LoggedEvent>();
      for (const event of events) {
        const workspaceRoot = event.workspace_roots?.[0] ?? 'Unknown Workspace';
        if (workspaceRoot !== root) {
          continue;
        }
        const existing = latestByConversation.get(event.__conversationId);
        if (!existing || (event.ts ?? '') > (existing.ts ?? '')) {
          latestByConversation.set(event.__conversationId, event);
        }
      }

      return Array.from(latestByConversation.values()).map((event) => {
        const summary = summarizeHookEvent(event);
        return new AtlasNode(`Conversation ${event.__conversationId}`, 'thread', {
          description: summary,
          icon: new vscode.ThemeIcon('comment-discussion'),
          collapsible: vscode.TreeItemCollapsibleState.Collapsed,
          conversationId: event.__conversationId,
        });
      });
    }

    if (element.kind === 'thread' && element.conversationId) {
      const events = await readEvents(this.globalStoragePath);
      const filtered = events
        .filter((event) => event.__conversationId === element.conversationId)
        .sort((a, b) => (b.ts ?? '').localeCompare(a.ts ?? ''))
        .slice(0, MAX_AUDIT_EVENTS);

      return filtered.map(
        (event) =>
          new AtlasNode(formatEventLabel(event), 'event', {
            description: summarizeHookEvent(event),
            icon: new vscode.ThemeIcon('circle-small-filled'),
            event,
            command: {
              title: 'Show Event Details',
              command: 'threadAtlas.showEventDetails',
              arguments: [event],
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
