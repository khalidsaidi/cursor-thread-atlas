import * as vscode from 'vscode';
import type { Session, Thread } from '../state/types';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return date.toLocaleString();
}

function formatStatus(status: string) {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

export function buildResumeText(thread: Thread, sessions: Session[] = []): string {
  const goal = thread.plan.goal || thread.summary || thread.title;
  const currentPlan =
    thread.plan.currentPlan.length > 0
      ? thread.plan.currentPlan
      : ['(add plan items)'];
  const nextActions =
    thread.plan.nextActions.length > 0
      ? thread.plan.nextActions
      : ['(add next actions)'];
  const touchedFiles = Array.from(
    new Set(sessions.flatMap((session) => session.touchedFiles)),
  ).slice(0, 12);

  const lines = [
    `Goal: ${goal}`,
    '',
    'Plan:',
    ...currentPlan.map((item) => `- ${item}`),
    '',
    'Next steps:',
    ...nextActions.map((item) => `- ${item}`),
  ];

  if (touchedFiles.length > 0) {
    lines.push('', 'Touched files:');
    lines.push(...touchedFiles.map((file) => `- ${file}`));
  }

  return lines.join('\n');
}

export type ModelStatus = {
  mode: 'baseline' | 'learned';
  lockEnabled?: boolean;
  learned?: {
    accepted: boolean;
    trainedAt?: string;
    holdoutAccuracy?: number;
    baselineAccuracy?: number;
    trainingExamplesCount?: number;
    pairwiseExamplesCount?: number;
    nodeCount?: number;
    runtimeMs?: number;
  };
  candidate?: {
    accepted: boolean;
    trainedAt?: string;
    holdoutAccuracy?: number;
    baselineAccuracy?: number;
    nodeCount?: number;
    runtimeMs?: number;
  };
};

export async function openThreadDetailPanel(
  thread: Thread,
  sessions: Session[],
  onResume: (text: string) => Promise<void>,
  onExplain?: () => Promise<void>,
  onImprove?: () => Promise<void>,
  onRevert?: () => Promise<void>,
  onViewFormula?: () => Promise<void>,
  onToggleLock?: () => Promise<void>,
  onResetModel?: () => Promise<void>,
  onViewCandidate?: () => Promise<void>,
  onActivateCandidate?: () => Promise<void>,
  onDiscardCandidate?: () => Promise<void>,
  modelStatus?: ModelStatus,
) {
  const panel = vscode.window.createWebviewPanel(
    'threadAtlas.threadDetail',
    `Thread: ${thread.title}`,
    vscode.ViewColumn.One,
    {
      enableScripts: true,
    },
  );

  const uniqueFiles = Array.from(
    new Set(sessions.flatMap((session) => session.touchedFiles)),
  ).slice(0, 20);

  const sessionItems = sessions
    .slice()
    .sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt))
    .map(
      (session) => `
        <li class="session">
          <div class="session-title">${escapeHtml(session.titleCandidate)}</div>
          <div class="session-meta">${escapeHtml(
            formatDate(session.lastEventAt),
          )}</div>
          <div class="session-summary">${escapeHtml(session.summary)}</div>
        </li>
      `,
    )
    .join('');

  const fileItems = uniqueFiles
    .map((file) => `<li>${escapeHtml(file)}</li>`)
    .join('');

  const learnedStatus = modelStatus?.learned;
  const candidateStatus = modelStatus?.candidate;
  const lockLine = `Model locked: ${modelStatus?.lockEnabled ? 'Yes' : 'No'}`;
  const lockLabel = modelStatus?.lockEnabled ? 'Unlock Model' : 'Lock Model';

  panel.webview.html = `
    <!DOCTYPE html>
    <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <style>
          body {
            font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
            margin: 0;
            padding: 24px;
            color: var(--vscode-foreground);
            background: var(--vscode-editor-background);
          }
          h1 {
            margin: 0 0 4px 0;
            font-size: 20px;
          }
          .meta {
            color: var(--vscode-descriptionForeground);
            margin-bottom: 16px;
            font-size: 12px;
          }
          .badge {
            display: inline-block;
            padding: 2px 8px;
            border-radius: 999px;
            font-size: 11px;
            background: var(--vscode-badge-background);
            color: var(--vscode-badge-foreground);
            margin-right: 8px;
          }
          .section {
            margin-top: 20px;
          }
          .section h2 {
            font-size: 13px;
            letter-spacing: 0.08em;
            text-transform: uppercase;
            margin: 0 0 8px 0;
            color: var(--vscode-descriptionForeground);
          }
          .summary {
            font-size: 14px;
            line-height: 1.5;
          }
          .sessions {
            list-style: none;
            padding: 0;
            margin: 0;
          }
          .session {
            padding: 12px;
            border: 1px solid var(--vscode-editorWidget-border);
            border-radius: 8px;
            margin-bottom: 12px;
          }
          .session-title {
            font-weight: 600;
            margin-bottom: 4px;
          }
          .session-meta {
            font-size: 11px;
            color: var(--vscode-descriptionForeground);
            margin-bottom: 6px;
          }
          .session-summary {
            font-size: 13px;
          }
          .files {
            columns: 2;
            gap: 12px;
            list-style: disc;
            padding-left: 18px;
          }
          .actions {
            margin-top: 16px;
            display: flex;
            gap: 12px;
          }
          .model-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
            gap: 12px;
            margin-top: 12px;
          }
          .model-card {
            border: 1px solid var(--vscode-editorWidget-border);
            border-radius: 8px;
            padding: 12px;
          }
          .model-title {
            font-weight: 600;
            margin-bottom: 6px;
          }
          .model-line {
            font-size: 12px;
            color: var(--vscode-descriptionForeground);
            margin-bottom: 4px;
          }
          .model-actions {
            margin-top: 12px;
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
          }
          button {
            background: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border: none;
            padding: 8px 14px;
            border-radius: 6px;
            cursor: pointer;
            font-weight: 600;
          }
          button.secondary {
            background: var(--vscode-button-secondaryBackground);
            color: var(--vscode-button-secondaryForeground);
          }
        </style>
      </head>
      <body>
        <h1>${escapeHtml(thread.title)}</h1>
        <div class="meta">
          <span class="badge">${escapeHtml(formatStatus(thread.status))}</span>
          <span class="badge">${thread.pinned ? 'Pinned' : 'Unpinned'}</span>
          Last activity: ${escapeHtml(formatDate(thread.lastActivityAt))}
        </div>
        <div class="summary">${escapeHtml(thread.summary)}</div>
        <div class="actions">
          <button id="resume">Copy Resume</button>
          <button id="explain" class="secondary">Why this thread?</button>
          <button id="improve" class="secondary">Improve Threading</button>
          <button id="revert" class="secondary">Revert to Baseline</button>
          <button id="formula" class="secondary">View Learned Formula</button>
          <button id="refresh" class="secondary">Refresh</button>
        </div>
        <div class="section">
          <h2>Threading Model</h2>
          <div class="summary">
            Mode: ${escapeHtml(modelStatus?.mode ?? 'baseline')}
          </div>
          <div class="summary">
            ${lockLine}
          </div>
          <div class="model-grid">
            <div class="model-card">
              <div class="model-title">Learned</div>
              <div class="model-line">Status: ${
                learnedStatus
                  ? learnedStatus.accepted
                    ? 'Accepted'
                    : 'Not accepted'
                  : 'Not trained'
              }</div>
              <div class="model-line">Holdout: ${
                learnedStatus?.holdoutAccuracy?.toFixed?.(2) ?? 'n/a'
              }</div>
              <div class="model-line">Nodes: ${
                learnedStatus?.nodeCount ?? 'n/a'
              }</div>
              <div class="model-line">Runtime (ms): ${
                learnedStatus?.runtimeMs ?? 'n/a'
              }</div>
            </div>
            <div class="model-card">
              <div class="model-title">Candidate</div>
              <div class="model-line">Status: ${
                candidateStatus
                  ? candidateStatus.accepted
                    ? 'Accepted'
                    : 'Not accepted'
                  : 'None'
              }</div>
              <div class="model-line">Holdout: ${
                candidateStatus?.holdoutAccuracy?.toFixed?.(2) ?? 'n/a'
              }</div>
              <div class="model-line">Nodes: ${
                candidateStatus?.nodeCount ?? 'n/a'
              }</div>
              <div class="model-line">Runtime (ms): ${
                candidateStatus?.runtimeMs ?? 'n/a'
              }</div>
            </div>
          </div>
          ${
            learnedStatus
              ? `<div class="summary">Training data: ${
                  learnedStatus.trainingExamplesCount ?? 'n/a'
                } examples, ${
                  learnedStatus.pairwiseExamplesCount ?? 'n/a'
                } pairwise</div>`
              : ''
          }
          <div class="model-actions">
            <button id="lock" class="secondary">${lockLabel}</button>
            <button id="reset" class="secondary">Reset Learned Model</button>
            <button id="candidate-view" class="secondary">View Candidate</button>
            <button id="candidate-activate" class="secondary">Activate Candidate</button>
            <button id="candidate-discard" class="secondary">Discard Candidate</button>
          </div>
        </div>
        <div class="section">
          <h2>Sessions</h2>
          <ul class="sessions">${sessionItems || '<li>No sessions yet.</li>'}</ul>
        </div>
        <div class="section">
          <h2>Touched Files</h2>
          <ul class="files">${fileItems || '<li>No file edits captured.</li>'}</ul>
        </div>
        <script>
          const vscode = acquireVsCodeApi();
          document.getElementById('resume').addEventListener('click', () => {
            vscode.postMessage({ command: 'resume' });
          });
          document.getElementById('explain').addEventListener('click', () => {
            vscode.postMessage({ command: 'explain' });
          });
          document.getElementById('improve').addEventListener('click', () => {
            vscode.postMessage({ command: 'improve' });
          });
          document.getElementById('revert').addEventListener('click', () => {
            vscode.postMessage({ command: 'revert' });
          });
          document.getElementById('formula').addEventListener('click', () => {
            vscode.postMessage({ command: 'formula' });
          });
          document.getElementById('lock').addEventListener('click', () => {
            vscode.postMessage({ command: 'lock' });
          });
          document.getElementById('reset').addEventListener('click', () => {
            vscode.postMessage({ command: 'reset' });
          });
          document.getElementById('candidate-view').addEventListener('click', () => {
            vscode.postMessage({ command: 'candidateView' });
          });
          document.getElementById('candidate-activate').addEventListener('click', () => {
            vscode.postMessage({ command: 'candidateActivate' });
          });
          document.getElementById('candidate-discard').addEventListener('click', () => {
            vscode.postMessage({ command: 'candidateDiscard' });
          });
          document.getElementById('refresh').addEventListener('click', () => {
            vscode.postMessage({ command: 'refresh' });
          });
        </script>
      </body>
    </html>
  `;

  panel.webview.onDidReceiveMessage(async (message) => {
    if (message?.command === 'resume') {
      await onResume(buildResumeText(thread, sessions));
    }
    if (message?.command === 'refresh') {
      panel.dispose();
      await openThreadDetailPanel(
        thread,
        sessions,
        onResume,
        onExplain,
        onImprove,
        onRevert,
        onViewFormula,
        onToggleLock,
        onResetModel,
        onViewCandidate,
        onActivateCandidate,
        onDiscardCandidate,
        modelStatus,
      );
    }
    if (message?.command === 'explain' && onExplain) {
      await onExplain();
    }
    if (message?.command === 'improve' && onImprove) {
      await onImprove();
    }
    if (message?.command === 'revert' && onRevert) {
      await onRevert();
    }
    if (message?.command === 'formula' && onViewFormula) {
      await onViewFormula();
    }
    if (message?.command === 'lock' && onToggleLock) {
      await onToggleLock();
    }
    if (message?.command === 'reset' && onResetModel) {
      await onResetModel();
    }
    if (message?.command === 'candidateView' && onViewCandidate) {
      await onViewCandidate();
    }
    if (message?.command === 'candidateActivate' && onActivateCandidate) {
      await onActivateCandidate();
    }
    if (message?.command === 'candidateDiscard' && onDiscardCandidate) {
      await onDiscardCandidate();
    }
  });
}
