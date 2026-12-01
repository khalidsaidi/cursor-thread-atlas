import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { AtlasStateManager } from '../state/atlasState';
import type { Thread } from '../state/types';
import { evaluateProgram } from './engine';
import { trainGpModel } from './learnThreading';
import type { GpModel, ThreadingMode } from './types';

function settings() {
  return vscode.workspace.getConfiguration('threadAtlas');
}

async function readModel(file: string): Promise<GpModel | undefined> {
  try {
    const model = JSON.parse(await fs.readFile(file, 'utf8')) as GpModel | null;
    return model?.program && model.metrics ? model : undefined;
  } catch {
    return undefined;
  }
}

export async function configureScorer(stateManager: AtlasStateManager, dataDir: string) {
  const mode = settings().get<ThreadingMode>('threading.mode', 'baseline');
  const model =
    mode === 'learned' ? await readModel(path.join(dataDir, 'model', 'gp-model.json')) : undefined;
  stateManager.setThreadingMode(mode);
  stateManager.setLearnedScorer(
    model?.metrics.accepted
      ? (features) => Math.max(0, Math.min(1, evaluateProgram(model.program, features)))
      : undefined,
  );
}

export function registerModelCommands(
  context: vscode.ExtensionContext,
  dataDir: string,
  stateManager: AtlasStateManager,
  output: vscode.OutputChannel,
  resolveThread: (argument?: string | { thread?: Thread }) => Promise<Thread | undefined>,
) {
  const modelPath = path.join(dataDir, 'model', 'gp-model.json');
  const candidatePath = path.join(dataDir, 'model', 'gp-candidate.json');
  const setMode = (mode: ThreadingMode) =>
    settings().update('threading.mode', mode, vscode.ConfigurationTarget.Global);

  async function displayModel(file: string, label: string) {
    const model = await readModel(file);
    if (!model) {
      void vscode.window.showInformationMessage(`Thread Atlas: No ${label.toLowerCase()} found.`);
      return;
    }
    output.clear();
    output.appendLine(
      [
        label,
        `Trained: ${model.trainedAt}`,
        `Accepted: ${model.metrics.accepted}`,
        `Holdout: ${model.metrics.holdoutAccuracy.toFixed(2)}`,
        `Baseline: ${model.metrics.baselineAccuracy.toFixed(2)}`,
        `Expression: ${model.expression}`,
      ].join('\n'),
    );
    output.show(true);
    await vscode.env.clipboard.writeText(model.expression);
  }

  function register<Args extends unknown[]>(name: string, handler: (...args: Args) => unknown) {
    context.subscriptions.push(vscode.commands.registerCommand(`threadAtlas.${name}`, handler));
  }

  register('improveThreading', async () => {
    const locked = settings().get('threading.lockLearnedModel', false);
    const useCandidate = locked && Boolean(await readModel(modelPath));
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'Thread Atlas: Learning threading model',
      },
      () =>
        trainGpModel(dataDir, {
          populationSize: 200,
          generations: 200,
          maxDepth: 6,
          maxNodes: 60,
          seed: 42,
          minExamples: 25,
          minMoveActions: 25,
          minPairwise: 200,
          holdoutFraction: 0.2,
          acceptanceMargin: 0.02,
          outputPath: useCandidate ? candidatePath : undefined,
        }),
    );
    if (!result.model) {
      void vscode.window.showWarningMessage(
        `Thread Atlas: ${result.reason ?? 'Training not ready yet.'}`,
      );
    } else if (useCandidate) {
      void vscode.window.showInformationMessage('Thread Atlas: Candidate model saved.');
    } else {
      void vscode.window.showInformationMessage(
        `Thread Atlas: Learned model ${result.model.metrics.accepted ? 'accepted' : 'saved without beating baseline'}.`,
      );
    }
  });

  register('viewLearnedFormula', () => displayModel(modelPath, 'Learned Threading Formula'));
  register('viewCandidateModel', () => displayModel(candidatePath, 'Candidate Threading Model'));
  register('revertToBaseline', () => setMode('baseline'));
  register('resetLearnedModel', async () => {
    await fs.rm(modelPath, { force: true });
    await setMode('baseline');
  });
  register('toggleModelLock', async () => {
    const locked = settings().get('threading.lockLearnedModel', false);
    await settings().update(
      'threading.lockLearnedModel',
      !locked,
      vscode.ConfigurationTarget.Global,
    );
    void vscode.window.showInformationMessage(
      `Thread Atlas: Learned model ${locked ? 'unlocked' : 'locked'}.`,
    );
  });
  register('activateCandidateModel', async () => {
    if (settings().get('threading.lockLearnedModel', false)) {
      void vscode.window.showWarningMessage(
        'Thread Atlas: Unlock the learned model before activating a candidate.',
      );
      return;
    }
    if (!(await readModel(candidatePath))) {
      void vscode.window.showInformationMessage('Thread Atlas: No candidate model found.');
      return;
    }
    await fs.rename(candidatePath, modelPath);
    await setMode('learned');
    void vscode.window.showInformationMessage('Thread Atlas: Candidate model activated.');
  });
  register('discardCandidateModel', async () => {
    await fs.rm(candidatePath, { force: true });
  });
  register('explainThread', async (argument?: string | { thread?: Thread }) => {
    const thread = await resolveThread(argument);
    if (!thread) {
      return;
    }
    const session = stateManager
      .getSessionsForThread(thread.threadId)
      .reverse()
      .find((item) => item.scoreFeatures);
    if (!session?.scoreFeatures) {
      void vscode.window.showInformationMessage(
        'Thread Atlas: No scoring data available for this thread.',
      );
      return;
    }
    output.clear();
    output.appendLine(
      [
        `Thread: ${thread.title}`,
        `Session: ${session.sessionId}`,
        `Saved assignment score: ${session.assignedScore?.toFixed(3) ?? 'Unknown'}`,
        ...Object.entries(session.scoreFeatures).map(
          ([feature, value]) => `- ${feature}: ${value.toFixed(3)}`,
        ),
      ].join('\n'),
    );
    output.show(true);
  });
}
