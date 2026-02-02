import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  evolve,
  evaluateFitness,
  evaluateProgram,
  programToString,
  countNodes,
  programDepth,
  type FeatureVector,
  type TrainingExample,
} from './engine';
import type { GpModel } from './types';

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

export type TrainOptions = {
  populationSize: number;
  generations: number;
  maxDepth: number;
  maxNodes: number;
  seed: number;
  minExamples: number;
  minMoveActions: number;
  minPairwise: number;
  holdoutFraction: number;
  acceptanceMargin: number;
  outputPath?: string;
};

export type TrainingStats = {
  moveActions: number;
  examples: number;
  pairwise: number;
  lastActionAt?: string;
  lastExampleAt?: string;
};

type TrainingExampleRecord = {
  ts: number;
  example: TrainingExample;
  pairwise: number;
};

export type TrainResult = {
  model?: GpModel;
  stats: TrainingStats;
  reason?: string;
};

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

function parseFeatureVector(value: unknown): FeatureVector | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const record = value as Record<string, number>;
  const required = [
    'textSim',
    'recency',
    'fileOverlap',
    'sameProject',
    'pinned',
    'threadStatusActive',
    'sessionTimeOfDay',
    'threadSizeLog',
    'continuation',
  ] as const;
  for (const key of required) {
    if (typeof record[key] !== 'number') {
      return null;
    }
  }
  return record as FeatureVector;
}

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
      threshold: typeof parsed.threshold === 'number' ? parsed.threshold : 0.3,
      weights: { ...DEFAULT_BASELINE_CONFIG.weights, ...parsed.weights },
    };
  } catch {
    return DEFAULT_BASELINE_CONFIG;
  }
}

function shuffle<T>(items: T[], seed: number): T[] {
  const rng = (() => {
    let t = seed >>> 0;
    return () => {
      t += 0x6d2b79f5;
      let r = Math.imul(t ^ (t >>> 15), t | 1);
      r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
    };
  })();
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export async function getTrainingStats(dataDir: string): Promise<TrainingStats> {
  const actionsPath = path.join(dataDir, 'training', 'actions.jsonl');
  const examplesPath = path.join(dataDir, 'training', 'examples.jsonl');

  let moveActions = 0;
  let lastActionAt: string | undefined;
  try {
    const raw = await fs.readFile(actionsPath, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.type === 'MOVE_SESSION') {
          moveActions += 1;
        }
        if (typeof parsed.ts === 'string') {
          lastActionAt = parsed.ts;
        }
      } catch {
        continue;
      }
    }
  } catch {
    // ignore
  }

  let examples = 0;
  let pairwise = 0;
  let lastExampleAt: string | undefined;
  try {
    const raw = await fs.readFile(examplesPath, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.type === 'move_session') {
          examples += 1;
          const negatives = Array.isArray(parsed.negatives) ? parsed.negatives.length : 0;
          pairwise += negatives;
        }
        if (typeof parsed.ts === 'string') {
          lastExampleAt = parsed.ts;
        }
      } catch {
        continue;
      }
    }
  } catch {
    // ignore
  }

  return {
    moveActions,
    examples,
    pairwise,
    lastActionAt,
    lastExampleAt,
  };
}

export async function loadTrainingExamples(
  dataDir: string,
): Promise<TrainingExampleRecord[]> {
  const examplesPath = path.join(dataDir, 'training', 'examples.jsonl');
  try {
    const raw = await fs.readFile(examplesPath, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    const examples: TrainingExampleRecord[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const tsValue =
          typeof parsed.ts === 'string' ? Date.parse(parsed.ts) : Date.now();
        if (parsed.type === 'move_session') {
          const chosenFeatures = parseFeatureVector(parsed.chosenFeatures);
          const negativesRaw = Array.isArray(parsed.negatives)
            ? parsed.negatives
            : [];
          const negatives = negativesRaw
            .map((neg) => parseFeatureVector((neg as Record<string, unknown>).features))
            .filter((neg): neg is FeatureVector => Boolean(neg))
            .map((features) => ({ features }));
          if (chosenFeatures && negatives.length > 0) {
            examples.push({
              ts: Number.isNaN(tsValue) ? 0 : tsValue,
              pairwise: negatives.length,
              example: {
                type: 'move_session',
                chosenFeatures,
                negatives,
              },
            });
          }
        } else if (parsed.type === 'merge_threads') {
          examples.push({
            ts: Number.isNaN(tsValue) ? 0 : tsValue,
            pairwise: 0,
            example: { type: 'merge_threads' },
          });
        }
      } catch {
        continue;
      }
    }
    return examples;
  } catch {
    return [];
  }
}

function splitExamples(
  records: TrainingExampleRecord[],
  holdoutFraction: number,
  seed: number,
): { train: TrainingExampleRecord[]; holdout: TrainingExampleRecord[] } {
  const sorted = records.slice().sort((a, b) => a.ts - b.ts);
  const holdoutSize = Math.max(1, Math.floor(sorted.length * holdoutFraction));
  const holdout = sorted.slice(-holdoutSize);
  const train = sorted.slice(0, Math.max(0, sorted.length - holdoutSize));
  if (train.length === 0) {
    const shuffled = shuffle(sorted, seed);
    const fallbackHoldout = shuffled.slice(0, holdoutSize);
    const fallbackTrain = shuffled.slice(holdoutSize);
    return { train: fallbackTrain, holdout: fallbackHoldout };
  }
  return { train, holdout };
}

function evaluateAccuracy(
  examples: TrainingExample[],
  scorer: (features: FeatureVector) => number,
): number {
  let correct = 0;
  let total = 0;
  for (const example of examples) {
    if (example.type !== 'move_session') {
      continue;
    }
    const chosenScore = scorer(example.chosenFeatures);
    for (const negative of example.negatives) {
      total += 1;
      if (chosenScore > scorer(negative.features)) {
        correct += 1;
      }
    }
  }
  return total > 0 ? correct / total : 0;
}

export async function trainGpModel(
  dataDir: string,
  options: TrainOptions,
): Promise<TrainResult> {
  const stats = await getTrainingStats(dataDir);
  if (stats.moveActions < options.minMoveActions) {
    return {
      stats,
      reason: `Need at least ${options.minMoveActions} move_session actions.`,
    };
  }
  if (stats.pairwise < options.minPairwise) {
    return {
      stats,
      reason: `Need at least ${options.minPairwise} pairwise examples.`,
    };
  }

  const records = await loadTrainingExamples(dataDir);
  if (stats.examples < options.minExamples) {
    return {
      stats,
      reason: `Need at least ${options.minExamples} training examples.`,
    };
  }

  const baselineConfig = await loadBaselineConfig(dataDir);
  const { train, holdout } = splitExamples(
    records,
    options.holdoutFraction,
    options.seed,
  );
  const trainExamples = train.map((record) => record.example);
  const holdoutExamples = holdout.map((record) => record.example);
  const pairwiseTrain = train.reduce((sum, record) => sum + record.pairwise, 0);
  const pairwiseHoldout = holdout.reduce(
    (sum, record) => sum + record.pairwise,
    0,
  );

  const start = Date.now();
  const parsimonyPenalty = 0.002;
  const evolution = evolve(trainExamples, {
    populationSize: options.populationSize,
    generations: options.generations,
    maxDepth: options.maxDepth,
    maxNodes: options.maxNodes,
    seed: options.seed,
    tournamentSize: 5,
    eliteFraction: 0.1,
    mutationRate: 0.3,
    crossoverRate: 0.7,
    parsimonyPenalty,
  });
  const runtimeMs = Date.now() - start;

  const trainFitness = evaluateFitness(
    evolution.bestProgram,
    trainExamples,
    parsimonyPenalty,
  );

  const holdoutAccuracy = evaluateAccuracy(holdoutExamples, (features) =>
    evaluateProgram(evolution.bestProgram, features),
  );
  const baselineAccuracy = evaluateAccuracy(holdoutExamples, (features) =>
    baselineScore(features, baselineConfig),
  );

  const accepted =
    holdoutAccuracy >= baselineAccuracy + options.acceptanceMargin;

  const nodeCount = countNodes(evolution.bestProgram);
  const depth = programDepth(evolution.bestProgram);
  if (nodeCount > options.maxNodes || depth > options.maxDepth) {
    return {
      stats,
      reason: 'Learned model violated node/depth constraints.',
    };
  }

  const randomSampleSafe = (() => {
    for (let i = 0; i < 50; i += 1) {
      const features: FeatureVector = {
        textSim: Math.random(),
        recency: Math.random(),
        fileOverlap: Math.random(),
        sameProject: Math.random(),
        pinned: Math.random(),
        threadStatusActive: Math.random(),
        sessionTimeOfDay: Math.random(),
        threadSizeLog: Math.random(),
        continuation: Math.random(),
      };
      const value = evaluateProgram(evolution.bestProgram, features);
      if (!Number.isFinite(value)) {
        return false;
      }
    }
    return true;
  })();

  if (!randomSampleSafe) {
    return {
      stats,
      reason: 'Learned model produced invalid scores.',
    };
  }

  const model: GpModel = {
    version: 1,
    trainedAt: new Date().toISOString(),
    seed: options.seed,
    program: evolution.bestProgram,
    expression: programToString(evolution.bestProgram),
    nodeCount: trainFitness.nodeCount,
    metrics: {
      trainAccuracy: trainFitness.accuracy,
      holdoutAccuracy,
      baselineAccuracy,
      accepted,
      margin: options.acceptanceMargin,
      trainingExamplesCount: trainExamples.length,
      holdoutExamplesCount: holdoutExamples.length,
      pairwiseAccuracyTrain: trainFitness.accuracy,
      pairwiseAccuracyHoldout: holdoutAccuracy,
      pairwiseCountTrain: pairwiseTrain,
      pairwiseCountHoldout: pairwiseHoldout,
      parsimonyPenalty,
      runtimeMs,
      seed: options.seed,
    },
  };

  const modelPath =
    options.outputPath ?? path.join(dataDir, 'model', 'gp-model.json');
  await fs.mkdir(path.dirname(modelPath), { recursive: true });
  await fs.writeFile(modelPath, JSON.stringify(model, null, 2), 'utf8');
  return { model, stats };
}
