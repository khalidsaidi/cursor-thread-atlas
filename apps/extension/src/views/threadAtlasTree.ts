import * as vscode from 'vscode';
import { projectRootKey } from '../state/atlasState';
import type { SourcePresentation } from '../sources/registry';
import { getOriginalChat, isManuallyEmptyThread } from '../state/types';
import type { AtlasState, OriginalChat, Session, Thread } from '../state/types';

type ThreadEntry = {
  thread: Thread;
  activityAt: string;
  originals: (OriginalChat & { sessionId: string })[];
};

type ProjectGroup = {
  projectId: string;
  name: string;
  root?: string;
  current: boolean;
  entries: ThreadEntry[];
};

type AtlasNode = {
  projectId: string;
  thread?: Thread;
};

const statusOrder = { active: 0, paused: 1, done: 2 };

function buildProjectGroups(state: AtlasState, currentRoots: string[]): ProjectGroup[] {
  const activeRoots = new Set(currentRoots.map(projectRootKey));
  const projects = new Map(state.projects.map((project) => [project.projectId, project]));
  const sessionsByThread = new Map<string, Session[]>();
  for (const session of state.sessions) {
    if (session.threadId) {
      const sessions = sessionsByThread.get(session.threadId) ?? [];
      sessions.push(session);
      sessionsByThread.set(session.threadId, sessions);
    }
  }

  const groups = new Map<string, ProjectGroup>();
  for (const thread of state.threads) {
    const sessions = sessionsByThread.get(thread.threadId) ?? [];
    const chats = sessions.filter((session) => session.confirmedChat);
    const isEmptyThread = isManuallyEmptyThread(thread, sessions.length > 0);
    if (chats.length === 0 && !isEmptyThread) {
      continue;
    }

    const projectIds = isEmptyThread
      ? thread.relatedProjects
      : chats.flatMap((session) => session.projectIds);
    const knownIds = [...new Set(projectIds.filter((id) => projects.has(id)))];
    const activityAt = isEmptyThread
      ? thread.lastActivityAt
      : chats
          .map((session) => session.lastEventAt)
          .reduce((latest, timestamp) => (timestamp > latest ? timestamp : latest));
    const originals = chats
      .slice()
      .sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt))
      .flatMap((session) => {
        const original = getOriginalChat(session);
        return original ? [{ ...original, sessionId: session.sessionId }] : [];
      });
    for (const projectId of knownIds.length > 0 ? knownIds : ['none']) {
      const project = projects.get(projectId);
      const group = groups.get(projectId) ?? {
        projectId,
        name: project?.name ?? 'No project',
        root: project?.roots[0],
        current: project?.roots.some((root) => activeRoots.has(projectRootKey(root))) ?? false,
        entries: [],
      };
      group.entries.push({ thread, activityAt, originals });
      groups.set(projectId, group);
    }
  }

  const namedGroups = [...groups.values()]
    .filter((group) => group.projectId !== 'none')
    .sort(
      (a, b) =>
        Number(b.current) - Number(a.current) ||
        a.name.localeCompare(b.name) ||
        a.projectId.localeCompare(b.projectId),
    );
  const unscoped = groups.get('none');
  if (unscoped) {
    namedGroups.push(unscoped);
  }
  for (const group of namedGroups) {
    group.entries.sort(
      (a, b) =>
        Number(b.thread.threadId === state.activeThreadId) - Number(a.thread.threadId === state.activeThreadId) ||
        Number(b.thread.pinned) - Number(a.thread.pinned) ||
        statusOrder[a.thread.status] - statusOrder[b.thread.status] ||
        b.activityAt.localeCompare(a.activityAt) ||
        a.thread.threadId.localeCompare(b.thread.threadId),
    );
  }
  return namedGroups;
}

export class ThreadAtlasTreeProvider
  implements vscode.TreeDataProvider<AtlasNode>, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<AtlasNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private groups: ProjectGroup[] = [];
  private activeThreadId?: string;

  constructor(
    state: AtlasState,
    private readonly currentRoots: () => string[],
    private hidden: Set<string>,
    private readonly sources: SourcePresentation,
  ) {
    this.refresh(state);
  }

  refresh(state: AtlasState) {
    this.activeThreadId = state.activeThreadId;
    this.groups = buildProjectGroups(state, this.currentRoots());
    this.emitter.fire(undefined);
  }

  setHidden(hidden: Set<string>) {
    this.hidden = hidden;
    this.emitter.fire(undefined);
  }

  async pickHiddenProjects() {
    const items = this.groups.map((group) => ({
      label: group.name,
      description: group.root,
      picked: this.hidden.has(group.projectId),
      id: group.projectId,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      matchOnDescription: true,
      placeHolder: 'Select projects to hide. Clear a selection to restore it.',
    });
    if (picked) {
      const available = new Set(items.map(({ id }) => id));
      return new Set(
        [...this.hidden].filter((id) => !available.has(id)).concat(picked.map(({ id }) => id)),
      );
    }
    return undefined;
  }

  dispose() {
    this.emitter.dispose();
  }

  getChildren(node?: AtlasNode): AtlasNode[] {
    if (!node) {
      return this.groups
        .filter(({ projectId }) => !this.hidden.has(projectId))
        .map(({ projectId }) => ({ projectId }));
    }
    if (node.thread) {
      return [];
    }
    return (
      this.groups
        .find((group) => group.projectId === node.projectId)
        ?.entries.map(({ thread }) => ({ projectId: node.projectId, thread })) ?? []
    );
  }

  getParent(node: AtlasNode): AtlasNode | undefined {
    return node.thread ? { projectId: node.projectId } : undefined;
  }

  getTreeItem(node: AtlasNode): vscode.TreeItem {
    const group = this.groups.find((item) => item.projectId === node.projectId);
    const thread = node.thread;
    if (!thread) {
      const item = new vscode.TreeItem(
        group?.name ?? node.projectId,
        group?.current
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `project:${node.projectId}`;
      item.contextValue = 'threadAtlas.project';
      item.tooltip = group?.root;
      if (group?.current) {
        item.description = 'Current workspace';
      } else if (group && this.groups.some((other) => other !== group && other.name === group.name)) {
        item.description = group.root;
      }
      item.accessibilityInformation = {
        label: [group?.name ?? node.projectId, item.description].filter(Boolean).join(', '),
      };
      return item;
    }

    const item = new vscode.TreeItem(thread.title, vscode.TreeItemCollapsibleState.None);
    const originals = group?.entries.find((entry) => entry.thread.threadId === thread.threadId)?.originals ?? [];
    const working = thread.status === 'active' && thread.threadId === this.activeThreadId;
    item.id = `project:${node.projectId}:thread:${thread.threadId}`;
    const stateIcon = { active: 'comment-discussion', paused: 'circle-slash', done: 'check' };
    item.iconPath = new vscode.ThemeIcon(thread.pinned ? 'pin' : stateIcon[thread.status]);
    item.description = [
      working ? 'Working now' : thread.status === 'paused' ? 'Paused' : thread.status === 'done' ? 'Done' : '',
      originals.length > 1 ? `${originals.length} conversations` : '',
    ].filter(Boolean).join(' · ') || undefined;
    item.accessibilityInformation = {
      label: [thread.title, thread.pinned ? 'Pinned' : '', thread.status, originals.length > 1 ? item.description : '']
        .filter(Boolean)
        .join(', '),
    };
    item.tooltip = thread.summary ? `${thread.title}\n\n${thread.summary}` : thread.title;
    item.contextValue = 'threadAtlas.thread';
    item.command = originals.length > 1
      ? { title: 'Open Work', command: 'threadAtlas.openThreadDetails', arguments: [thread.threadId] }
      : { title: 'Open Conversation', command: 'threadAtlas.openOriginal', arguments: [thread.threadId, originals[0]?.sessionId] };
    return item;
  }

  async search(treeView: vscode.TreeView<AtlasNode>) {
    const items: (vscode.QuickPickItem & AtlasNode & { sessionId?: string; openWork?: boolean })[] = [];
    const threads = new Map<string, { entry: ThreadEntry; groups: string[] }>();
    for (const group of this.groups) {
      if (this.hidden.has(group.projectId)) {
        continue;
      }
      items.push({
        label: group.name,
        description: 'Project',
        detail: group.root,
        projectId: group.projectId,
      });
      for (const entry of group.entries) {
        const result = threads.get(entry.thread.threadId) ?? { entry, groups: [] };
        if (!result.groups.includes(group.name)) {
          result.groups.push(group.name);
        }
        threads.set(entry.thread.threadId, result);
      }
    }
    for (const {
      entry: { thread, originals },
      groups,
    } of threads.values()) {
      const [latest] = originals;
      const openWork = originals.length > 1;
      items.push({
        label: thread.title,
        description: `${groups.join(', ')} · ${openWork ? 'Work' : this.sources.label(latest?.source)}`,
        sessionId: openWork ? undefined : latest?.sessionId,
        openWork,
        thread,
        projectId: '',
      });
      for (const original of originals) {
        if (!openWork && original.title === thread.title) {
          continue;
        }
        items.push({
          label: original.title,
          description: `${groups.join(', ')} · ${this.sources.label(original.source)}`,
          detail: `${thread.title} · ${original.id.slice(-8)}`,
          sessionId: original.sessionId,
          thread,
          projectId: '',
        });
      }
    }

    const selected = await vscode.window.showQuickPick(items, {
      placeHolder: 'Find a project or thread',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (selected?.thread && selected.openWork) {
      await vscode.commands.executeCommand('threadAtlas.openThreadDetails', selected.thread.threadId);
    } else if (selected?.thread) {
      await vscode.commands.executeCommand(
        'threadAtlas.openOriginal',
        selected.thread.threadId,
        selected.sessionId,
      );
    } else if (selected) {
      await treeView.reveal(
        { projectId: selected.projectId },
        { expand: true, focus: true, select: true },
      );
    }
  }
}
