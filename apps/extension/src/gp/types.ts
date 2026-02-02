import type { ProgramNode } from './engine';

export type ThreadingMode = 'baseline' | 'learned';

export type GpModel = {
  version: number;
  trainedAt: string;
  seed: number;
  program: ProgramNode;
  expression: string;
  nodeCount: number;
  metrics: {
    trainAccuracy: number;
    holdoutAccuracy: number;
    baselineAccuracy: number;
    accepted: boolean;
    margin: number;
    trainingExamplesCount?: number;
    holdoutExamplesCount?: number;
    pairwiseAccuracyTrain?: number;
    pairwiseAccuracyHoldout?: number;
    pairwiseCountTrain?: number;
    pairwiseCountHoldout?: number;
    parsimonyPenalty?: number;
    runtimeMs?: number;
    seed?: number;
  };
};
