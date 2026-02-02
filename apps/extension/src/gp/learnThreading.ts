import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  evolve,
  evaluateFitness,
  evaluateProgram,
  programToString,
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
  holdoutFraction: number;
  acceptanceMargin: number;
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

export async function loadTrainingExamples(dataDir: string): Promise<TrainingExample[]> {
  const examplesPath = path.join(dataDir, 'training', 'examples.jsonl');
  try {
    const raw = await fs.readFile(examplesPath, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    const examples: TrainingExample[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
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
              type: 'move_session',
              chosenFeatures,
              negatives,
            });
          }
        } else if (parsed.type === 'merge_threads') {
          examples.push({ type: 'merge_threads' });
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
  examples: TrainingExample[],
  holdoutFraction: number,
  seed: number,
): { train: TrainingExample[]; holdout: TrainingExample[] } {
  const shuffled = shuffle(examples, seed);
  const holdoutSize = Math.max(1, Math.floor(shuffled.length * holdoutFraction));
  const holdout = shuffled.slice(0, holdoutSize);
  const train = shuffled.slice(holdoutSize);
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
): Promise<GpModel | null> {
  const examples = await loadTrainingExamples(dataDir);
  if (examples.length < options.minExamples) {
    return null;
  }

  const baselineConfig = await loadBaselineConfig(dataDir);
  const { train, holdout } = splitExamples(
    examples,
    options.holdoutFraction,
    options.seed,
  );
  const evolution = evolve(train, {
    populationSize: options.populationSize,
    generations: options.generations,
    maxDepth: options.maxDepth,
    maxNodes: options.maxNodes,
    seed: options.seed,
    tournamentSize: 5,
    eliteFraction: 0.1,
    mutationRate: 0.3,
    crossoverRate: 0.7,
    parsimonyPenalty: 0.002,
  });

  const trainFitness = evaluateFitness(
    evolution.bestProgram,
    train,
    0.002,
  );
  const holdoutAccuracy = evaluateAccuracy(holdout, (features) =>
    evaluateProgram(evolution.bestProgram, features),
  );
  const baselineAccuracy = evaluateAccuracy(holdout, (features) =>
    baselineScore(features, baselineConfig),
  );
  const accepted =
    holdoutAccuracy >= baselineAccuracy + options.acceptanceMargin;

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
    },
  };

  const modelPath = path.join(dataDir, 'model', 'gp-model.json');
  await fs.mkdir(path.dirname(modelPath), { recursive: true });
  await fs.writeFile(modelPath, JSON.stringify(model, null, 2), 'utf8');
  return model;
}
