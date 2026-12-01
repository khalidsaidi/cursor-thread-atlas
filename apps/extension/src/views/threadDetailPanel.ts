import { randomBytes } from 'node:crypto';
import type * as vscode from 'vscode';
import { isAmbientConversation } from '../state/atlasState';
import { savedProgressExcerpt } from '../state/progressExcerpt';
import {
  claudeSessionLink,
  getOriginalChat,
  sourceLabel,
  type AtlasState,
  type OriginalChat,
  type Project,
  type Session,
  type Thread,
} from '../state/types';

type ThreadDetails = {
  thread: Thread;
  projects: Project[];
  files: string[];
  sessions: Session[];
};

const NO_NEXT_ACTION = 'No next action was saved in Thread Atlas.';

function originalSessionReference(original?: OriginalChat): string[] {
  if (!original) {
    return ['Atlas archive. No original chat is linked.'];
  }
  const lines = [`${sourceLabel(original.source)} · ${original.title}`];
  const link = claudeSessionLink(original);
  lines.push(link ?? `Session ID: ${original.id}`);
  if (original.cliSessionId) {
    lines.push(`Claude Code session ID: ${original.cliSessionId}`);
  }
  if (original.source === 'cursor' && original.root) {
    lines.push(`Cursor workspace: ${original.root}`);
  }
  return lines;
}

export function buildThreadDetails(state: AtlasState, threadId: string): ThreadDetails | undefined {
  const thread = state.threads.find((item) => item.threadId === threadId);
  if (!thread) {
    return undefined;
  }

  const sessions = state.sessions
    .filter((session) => session.threadId === threadId)
    .sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt));
  const chats = sessions.filter((session) => session.confirmedChat);
  const relevantSessions =
    chats.length > 0
      ? chats
      : sessions.filter((session) => !isAmbientConversation(session.conversationId));
  const projectIds = new Set(
    relevantSessions.length
      ? relevantSessions.flatMap((session) => session.projectIds)
      : thread.relatedProjects,
  );
  const projects = state.projects.filter((project) => projectIds.has(project.projectId));
  const roots = projects
    .flatMap((project) =>
      project.roots.map((root) => ({
        project: project.name,
        root: root.replace(/\\/g, '/').replace(/\/$/, ''),
      })),
    )
    .sort((a, b) => b.root.length - a.root.length);
  const files = new Set<string>();
  for (const session of relevantSessions) {
    for (const file of session.touchedFiles) {
      const normalized = file.replace(/\\/g, '/');
      const repo = roots.find(({ root }) => normalized.startsWith(`${root}/`));
      files.add(repo ? `${repo.project} / ${normalized.slice(repo.root.length + 1)}` : normalized);
    }
  }
  return { thread, projects, files: [...files].slice(0, 12), sessions };
}

function escapeHtml(text: string) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function buildResumeText({
  thread,
  projects,
  files,
  sessions,
}: ThreadDetails): string {
  const { goal, established, decisions, references, constraints, currentPlan, nextActions } = thread.plan;
  const lines = ['Continue the Thread Atlas work below.', '', 'Thread', thread.title];
  lines.push('', 'Goal', goal || 'No goal was saved in Thread Atlas.');
  if (established) {
    lines.push('', 'Established findings (saved)', established);
  }
  if (decisions?.length) {
    lines.push('', 'Saved decisions', ...decisions.map((item) => `- ${item}`));
  }
  if (constraints.length) {
    lines.push('', 'Constraints', ...constraints.map((item) => `- ${item}`));
  }
  if (currentPlan.length) {
    lines.push('', 'Plan', ...currentPlan.map((item) => `- ${item}`));
  }
  lines.push(
    '',
    'Saved next actions',
    ...(nextActions.length ? nextActions.map((item) => `- ${item}`) : [NO_NEXT_ACTION]),
  );
  if (projects.length) {
    lines.push('', 'Projects', ...projects.map((project) => `- ${project.name}`));
  }
  if (references?.length) {
    lines.push('', 'Saved files and branches', ...references.map((item) => `- ${item}`));
  }
  if (files.length) {
    lines.push('', 'Files recorded in sessions', ...files.map((file) => `- ${file}`));
  }
  if (thread.externalLinks.length) {
    lines.push('', 'Saved links', ...thread.externalLinks.map((link) => `- ${link}`));
  }
  const originals = sessions.flatMap((session) => {
    const original = getOriginalChat(session);
    return original ? [originalSessionReference(original)] : [];
  });
  lines.push('', 'Original sessions');
  if (originals.length) {
    lines.push(...originals.flatMap((reference, index) => index ? ['', ...reference] : reference));
  } else {
    lines.push(...originalSessionReference());
  }
  const excerpts = sessions.flatMap((session) => {
    const response = session.confirmedChat?.latestResponse;
    const text = response ? savedProgressExcerpt(response.text) : '';
    if (!response || !text) {
      return [];
    }
    const original = getOriginalChat(session);
    return [{ text, at: response.at, title: original?.title ?? session.titleCandidate, source: sourceLabel(original?.source) }];
  }).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 4);
  if (excerpts.length) {
    lines.push('', 'Transcript excerpts (recorded replies)');
    for (const excerpt of excerpts) {
      lines.push(
        '',
        `${excerpt.source} · ${excerpt.title} (${formatDate(excerpt.at)})`,
        ...excerpt.text.split('\n').map((line) => `> ${line}`),
      );
    }
  }
  return lines.join('\n');
}

function renderList(items: string[]) {
  return `<ul>${items.map((text) => `<li>${escapeHtml(text)}</li>`).join('')}</ul>`;
}

function noteField(name: string, label: string, value: string, rows: number) {
  return `<label>${label}<textarea name="${name}" rows="${rows}">${escapeHtml(value)}</textarea></label>`;
}

export function renderThreadDetails(panel: vscode.WebviewPanel, details: ThreadDetails) {
  const { thread, projects, files, sessions } = details;
  const { plan } = thread;
  const nonce = randomBytes(16).toString('hex');
  const status = { active: 'Active', paused: 'Paused', done: 'Done' }[thread.status];
  panel.title = thread.title;
  const sessionItems = sessions
    .map((session) => {
      const original = getOriginalChat(session);
      const title = original?.title ?? session.titleCandidate;
      const source = original || session.confirmedChat
        ? sourceLabel(original?.source)
        : isAmbientConversation(session.conversationId)
          ? 'Ambient'
          : 'Unverified';
      const response = session.confirmedChat?.latestResponse;
      const excerpt = response && savedProgressExcerpt(response.text);
      const button = original
        ? `<button type="button" data-session="${escapeHtml(session.sessionId)}" aria-label="Open ${escapeHtml(title)} in ${source}">Open in ${source}</button>`
        : '';
      return `<li><div class="session"><div><strong>${escapeHtml(title)}</strong>
      <div class="meta">${escapeHtml(formatDate(session.lastEventAt))} · ${source}</div>
      </div>${button}</div>
      ${excerpt ? `<blockquote>${escapeHtml(excerpt)}</blockquote>` : ''}</li>`;
    })
    .join('');

  panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
  <title>${escapeHtml(thread.title)}</title>
  <style nonce="${nonce}">
    body { max-width: 48rem; margin: 0 auto; padding: 24px; font-family: var(--vscode-font-family); }
    header { display: flex; align-items: flex-start; gap: 12px 24px; flex-wrap: wrap; justify-content: space-between; }
    h1 { margin: 0; font-size: 1.6em; overflow-wrap: anywhere; }
    h2 { margin: 0 0 6px; font-size: 1.05em; }
    section { margin-top: 20px; overflow-wrap: anywhere; }
    p, ul { margin: 0; }
    li + li { margin-top: 6px; }
    .actions, .session { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
    .session { justify-content: space-between; }
    blockquote { margin: 6px 0 12px; padding-left: 12px; border-left: 2px solid var(--vscode-panel-border); white-space: pre-wrap; }
    .meta { color: var(--vscode-descriptionForeground); margin-top: 4px; }
    .recorded { white-space: pre-wrap; }
    label { display: block; margin: 0 0 12px; }
    textarea { display: block; box-sizing: border-box; width: 100%; margin-top: 4px; padding: 6px; resize: vertical;
      font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); }
    button { padding: 6px 12px; border: 1px solid transparent; font: inherit; cursor: pointer;
      color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 2px; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${escapeHtml(thread.title)}</h1>
      <p class="meta">${escapeHtml([status, ...projects.map((project) => project.name)].join(' · '))}</p>
    </div>
    <div class="actions">
      <button type="button" id="edit">Edit Work</button>
      <button type="button" id="copy">Copy Recap</button>
    </div>
  </header>
  <section id="notes">
    <h2>Goal</h2><p class="recorded">${escapeHtml(plan.goal || 'No saved goal.')}</p>
    ${plan.established ? `<section><h2>Established findings</h2><p class="recorded">${escapeHtml(plan.established)}</p></section>` : ''}
    ${plan.decisions?.length ? `<section><h2>Saved decisions</h2>${renderList(plan.decisions)}</section>` : ''}
    <section><h2>Saved next actions</h2>${plan.nextActions.length ? renderList(plan.nextActions) : `<p>${NO_NEXT_ACTION}</p>`}</section>
    ${plan.references?.length ? `<section><h2>Saved files and branches</h2>${renderList(plan.references)}</section>` : ''}
  </section>
  <section>
    <form id="work" data-version="${escapeHtml(plan.updatedAt)}" hidden>
      ${noteField('goal', 'Goal', plan.goal, 2)}
      ${noteField('established', 'Established findings', plan.established ?? '', 3)}
      ${noteField('decisions', 'Decisions, one per line', plan.decisions?.join('\n') ?? '', 3)}
      ${noteField('references', 'Files and branches, one per line', plan.references?.join('\n') ?? '', 3)}
      ${noteField('nextActions', 'Next actions, one per line', plan.nextActions.join('\n'), 3)}
      <div class="actions">
        <button type="submit" id="save">Save Work</button>
        <button type="button" id="cancel">Cancel Edit</button>
      </div>
    </form>
  </section>
  ${files.length ? `<section><h2>Files recorded in sessions</h2>${renderList(files)}</section>` : ''}
  <section>
    <div class="actions"><h2>Sessions</h2><button type="button" id="link">Link Conversation</button></div>
    ${sessionItems ? `<ul>${sessionItems}</ul>` : '<p>No sessions recorded.</p>'}
  </section>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const form = document.getElementById('work');
    const notes = document.getElementById('notes');
    const edit = document.getElementById('edit');
    const save = document.getElementById('save');
    const values = () => Object.fromEntries(new FormData(form));
    const saved = values();
    let version = form.dataset.version;
    function showEdit(open) {
      form.hidden = !open;
      edit.hidden = open;
      notes.hidden = open;
    }
    const draft = vscode.getState();
    if (draft && JSON.stringify(draft.values) !== JSON.stringify(saved)) {
      for (const [name, value] of Object.entries(draft.values)) {
        form.elements.namedItem(name).value = value;
      }
      version = draft.version;
      showEdit(true);
    } else {
      vscode.setState(undefined);
    }
    edit.addEventListener('click', () => {
      showEdit(true);
      form.elements.namedItem('goal').focus();
    });
    form.addEventListener('input', () => vscode.setState({ values: values(), version }));
    document.getElementById('cancel').addEventListener('click', () => {
      form.reset();
      version = form.dataset.version;
      vscode.setState(undefined);
      showEdit(false);
      edit.focus();
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const fields = Object.fromEntries(Object.entries(values()).map(([name, value]) => [
        name, name === 'goal' || name === 'established'
          ? value.trim()
          : value.split(/\\r?\\n/).map((line) => line.trim()).filter(Boolean).join('\\n')
      ]));
      vscode.setState({ values: fields, version });
      save.disabled = true;
      vscode.postMessage({ command: 'saveWork', fields, version });
    });
    window.addEventListener('message', (event) => {
      if (event.data.command === 'saveFailed') save.disabled = false;
    });
    document.getElementById('copy').addEventListener('click', () => vscode.postMessage({ command: 'copyRecap' }));
    document.getElementById('link').addEventListener('click', () => vscode.postMessage({ command: 'linkConversation' }));
    for (const button of document.querySelectorAll('[data-session]')) {
      button.addEventListener('click', () => vscode.postMessage({ command: 'openSession', sessionId: button.dataset.session }));
    }
  </script>
</body>
</html>`;
}
