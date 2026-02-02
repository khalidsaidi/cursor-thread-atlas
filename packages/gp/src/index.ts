export type FeatureVector = {
  textSim: number;
  recency: number;
  fileOverlap: number;
  sameProject: number;
  pinned: number;
  threadStatusActive: number;
  sessionTimeOfDay: number;
  threadSizeLog: number;
  continuation: number;
};

export type ProgramNode =
  | { type: 'const'; value: number }
  | { type: 'feature'; name: keyof FeatureVector }
  | { type: 'add' | 'sub' | 'mul' | 'div' | 'min' | 'max'; left: ProgramNode; right: ProgramNode }
  | { type: 'clamp01' | 'sigmoid'; value: ProgramNode }
  | { type: 'if'; condition: ConditionNode; then: ProgramNode; else: ProgramNode };

export type ConditionNode =
  | { type: 'gt' | 'lt'; left: ProgramNode; right: ProgramNode }
  | { type: 'and' | 'or'; left: ConditionNode; right: ConditionNode }
  | { type: 'not'; value: ConditionNode };

export type MoveExample = {
  type: 'move_session';
  chosenFeatures: FeatureVector;
  negatives: { features: FeatureVector }[];
};

export type MergeExample = {
  type: 'merge_threads';
  threadAFeatures?: FeatureVector;
  threadBFeatures?: FeatureVector;
};

export type TrainingExample = MoveExample | MergeExample;

export type ProgramFitness = {
  fitness: number;
  accuracy: number;
  pairCount: number;
  nodeCount: number;
  stddev: number;
};

export type EvolutionOptions = {
  populationSize: number;
  generations: number;
  maxDepth: number;
  maxNodes: number;
  seed: number;
  tournamentSize: number;
  eliteFraction: number;
  mutationRate: number;
  crossoverRate: number;
  parsimonyPenalty: number;
};

export type EvolutionResult = {
  bestProgram: ProgramNode;
  bestFitness: ProgramFitness;
  history: { generation: number; bestFitness: number; bestAccuracy: number }[];
};

export function createRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), t | 1);
    r ^= r + Math.imul(r ^ (r >>> 7), r | 61);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function randomChoice<T>(rng: () => number, items: T[]): T {
  return items[Math.floor(rng() * items.length)];
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function sigmoid(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

function protectedDiv(a: number, b: number): number {
  if (Math.abs(b) < 1e-6) {
    return a;
  }
  return a / b;
}

export function evaluateProgram(node: ProgramNode, features: FeatureVector): number {
  switch (node.type) {
    case 'const':
      return node.value;
    case 'feature':
      return features[node.name] ?? 0;
    case 'add':
      return evaluateProgram(node.left, features) + evaluateProgram(node.right, features);
    case 'sub':
      return evaluateProgram(node.left, features) - evaluateProgram(node.right, features);
    case 'mul':
      return evaluateProgram(node.left, features) * evaluateProgram(node.right, features);
    case 'div':
      return protectedDiv(
        evaluateProgram(node.left, features),
        evaluateProgram(node.right, features),
      );
    case 'min':
      return Math.min(
        evaluateProgram(node.left, features),
        evaluateProgram(node.right, features),
      );
    case 'max':
      return Math.max(
        evaluateProgram(node.left, features),
        evaluateProgram(node.right, features),
      );
    case 'clamp01':
      return clamp01(evaluateProgram(node.value, features));
    case 'sigmoid':
      return sigmoid(evaluateProgram(node.value, features));
    case 'if':
      return evaluateCondition(node.condition, features)
        ? evaluateProgram(node.then, features)
        : evaluateProgram(node.else, features);
    default:
      return 0;
  }
}

export function evaluateCondition(node: ConditionNode, features: FeatureVector): boolean {
  switch (node.type) {
    case 'gt':
      return evaluateProgram(node.left, features) > evaluateProgram(node.right, features);
    case 'lt':
      return evaluateProgram(node.left, features) < evaluateProgram(node.right, features);
    case 'and':
      return evaluateCondition(node.left, features) && evaluateCondition(node.right, features);
    case 'or':
      return evaluateCondition(node.left, features) || evaluateCondition(node.right, features);
    case 'not':
      return !evaluateCondition(node.value, features);
    default:
      return false;
  }
}

export function countNodes(node: ProgramNode): number {
  switch (node.type) {
    case 'const':
    case 'feature':
      return 1;
    case 'add':
    case 'sub':
    case 'mul':
    case 'div':
    case 'min':
    case 'max':
      return 1 + countNodes(node.left) + countNodes(node.right);
    case 'clamp01':
    case 'sigmoid':
      return 1 + countNodes(node.value);
    case 'if':
      return (
        1 +
        countNodes(node.then) +
        countNodes(node.else) +
        countConditionNodes(node.condition)
      );
    default:
      return 1;
  }
}

export function programDepth(node: ProgramNode): number {
  switch (node.type) {
    case 'const':
    case 'feature':
      return 1;
    case 'add':
    case 'sub':
    case 'mul':
    case 'div':
    case 'min':
    case 'max':
      return 1 + Math.max(programDepth(node.left), programDepth(node.right));
    case 'clamp01':
    case 'sigmoid':
      return 1 + programDepth(node.value);
    case 'if':
      return (
        1 +
        Math.max(
          programDepth(node.then),
          programDepth(node.else),
          conditionDepth(node.condition),
        )
      );
    default:
      return 1;
  }
}

function conditionDepth(node: ConditionNode): number {
  switch (node.type) {
    case 'gt':
    case 'lt':
      return 1 + Math.max(programDepth(node.left), programDepth(node.right));
    case 'and':
    case 'or':
      return 1 + Math.max(conditionDepth(node.left), conditionDepth(node.right));
    case 'not':
      return 1 + conditionDepth(node.value);
    default:
      return 1;
  }
}

function countConditionNodes(node: ConditionNode): number {
  switch (node.type) {
    case 'gt':
    case 'lt':
      return 1 + countNodes(node.left) + countNodes(node.right);
    case 'and':
    case 'or':
      return 1 + countConditionNodes(node.left) + countConditionNodes(node.right);
    case 'not':
      return 1 + countConditionNodes(node.value);
    default:
      return 1;
  }
}

export function programToString(node: ProgramNode): string {
  switch (node.type) {
    case 'const':
      return node.value.toFixed(3);
    case 'feature':
      return node.name;
    case 'add':
      return `(${programToString(node.left)} + ${programToString(node.right)})`;
    case 'sub':
      return `(${programToString(node.left)} - ${programToString(node.right)})`;
    case 'mul':
      return `(${programToString(node.left)} * ${programToString(node.right)})`;
    case 'div':
      return `protectedDiv(${programToString(node.left)}, ${programToString(node.right)})`;
    case 'min':
      return `Math.min(${programToString(node.left)}, ${programToString(node.right)})`;
    case 'max':
      return `Math.max(${programToString(node.left)}, ${programToString(node.right)})`;
    case 'clamp01':
      return `clamp01(${programToString(node.value)})`;
    case 'sigmoid':
      return `sigmoid(${programToString(node.value)})`;
    case 'if':
      return `(${conditionToString(node.condition)} ? ${programToString(
        node.then,
      )} : ${programToString(node.else)})`;
    default:
      return '0';
  }
}

function conditionToString(node: ConditionNode): string {
  switch (node.type) {
    case 'gt':
      return `(${programToString(node.left)} > ${programToString(node.right)})`;
    case 'lt':
      return `(${programToString(node.left)} < ${programToString(node.right)})`;
    case 'and':
      return `(${conditionToString(node.left)} && ${conditionToString(node.right)})`;
    case 'or':
      return `(${conditionToString(node.left)} || ${conditionToString(node.right)})`;
    case 'not':
      return `(!${conditionToString(node.value)})`;
    default:
      return 'false';
  }
}

function randomConst(rng: () => number): ProgramNode {
  return { type: 'const', value: (rng() * 2 - 1) * 2 };
}

function randomFeature(rng: () => number): ProgramNode {
  const keys: (keyof FeatureVector)[] = [
    'textSim',
    'recency',
    'fileOverlap',
    'sameProject',
    'pinned',
    'threadStatusActive',
    'sessionTimeOfDay',
    'threadSizeLog',
    'continuation',
  ];
  return { type: 'feature', name: randomChoice(rng, keys) };
}

function randomTerminal(rng: () => number): ProgramNode {
  return rng() < 0.5 ? randomFeature(rng) : randomConst(rng);
}

function randomCondition(rng: () => number, depth: number, maxDepth: number): ConditionNode {
  if (depth >= maxDepth || rng() < 0.4) {
    const op = rng() < 0.5 ? 'gt' : 'lt';
    return {
      type: op,
      left: randomNode(rng, depth + 1, maxDepth),
      right: randomNode(rng, depth + 1, maxDepth),
    };
  }
  const roll = rng();
  if (roll < 0.4) {
    return {
      type: 'and',
      left: randomCondition(rng, depth + 1, maxDepth),
      right: randomCondition(rng, depth + 1, maxDepth),
    };
  }
  if (roll < 0.8) {
    return {
      type: 'or',
      left: randomCondition(rng, depth + 1, maxDepth),
      right: randomCondition(rng, depth + 1, maxDepth),
    };
  }
  return { type: 'not', value: randomCondition(rng, depth + 1, maxDepth) };
}

function randomNode(rng: () => number, depth: number, maxDepth: number): ProgramNode {
  if (depth >= maxDepth || rng() < 0.25) {
    return randomTerminal(rng);
  }

  const roll = rng();
  if (roll < 0.5) {
    const op = randomChoice(rng, ['add', 'sub', 'mul', 'div', 'min', 'max'] as const);
    return {
      type: op,
      left: randomNode(rng, depth + 1, maxDepth),
      right: randomNode(rng, depth + 1, maxDepth),
    };
  }
  if (roll < 0.75) {
    const op = randomChoice(rng, ['clamp01', 'sigmoid'] as const);
    return {
      type: op,
      value: randomNode(rng, depth + 1, maxDepth),
    };
  }
  return {
    type: 'if',
    condition: randomCondition(rng, depth + 1, maxDepth),
    then: randomNode(rng, depth + 1, maxDepth),
    else: randomNode(rng, depth + 1, maxDepth),
  };
}

export function randomProgram(
  rng: () => number,
  options: { maxDepth: number; maxNodes: number },
): ProgramNode {
  let node: ProgramNode;
  for (let attempts = 0; attempts < 10; attempts += 1) {
    node = randomNode(rng, 0, options.maxDepth);
    if (countNodes(node) <= options.maxNodes) {
      return node;
    }
  }
  return randomTerminal(rng);
}

function cloneNode<T>(node: T): T {
  return JSON.parse(JSON.stringify(node)) as T;
}

function collectNodes(
  node: ProgramNode,
  path: number[] = [],
  results: { node: ProgramNode; path: number[] }[] = [],
): { node: ProgramNode; path: number[] }[] {
  results.push({ node, path });
  switch (node.type) {
    case 'add':
    case 'sub':
    case 'mul':
    case 'div':
    case 'min':
    case 'max':
      collectNodes(node.left, [...path, 0], results);
      collectNodes(node.right, [...path, 1], results);
      break;
    case 'clamp01':
    case 'sigmoid':
      collectNodes(node.value, [...path, 0], results);
      break;
    case 'if':
      collectNodes(node.then, [...path, 0], results);
      collectNodes(node.else, [...path, 1], results);
      break;
    default:
      break;
  }
  return results;
}

function replaceNode(root: ProgramNode, path: number[], replacement: ProgramNode): ProgramNode {
  if (path.length === 0) {
    return replacement;
  }
  const [head, ...rest] = path;
  const cloned = cloneNode(root);
  switch (cloned.type) {
    case 'add':
    case 'sub':
    case 'mul':
    case 'div':
    case 'min':
    case 'max':
      if (head === 0) {
        cloned.left = replaceNode(cloned.left, rest, replacement);
      } else {
        cloned.right = replaceNode(cloned.right, rest, replacement);
      }
      return cloned;
    case 'clamp01':
    case 'sigmoid':
      cloned.value = replaceNode(cloned.value, rest, replacement);
      return cloned;
    case 'if':
      if (head === 0) {
        cloned.then = replaceNode(cloned.then, rest, replacement);
      } else {
        cloned.else = replaceNode(cloned.else, rest, replacement);
      }
      return cloned;
    default:
      return cloned;
  }
}

export function mutateProgram(
  program: ProgramNode,
  rng: () => number,
  options: { maxDepth: number; maxNodes: number },
): ProgramNode {
  const nodes = collectNodes(program);
  const target = randomChoice(rng, nodes);
  let mutated = replaceNode(
    program,
    target.path,
    randomNode(rng, 0, options.maxDepth),
  );
  if (countNodes(mutated) > options.maxNodes) {
    mutated = randomTerminal(rng);
  }
  return mutated;
}

export function crossover(
  parentA: ProgramNode,
  parentB: ProgramNode,
  rng: () => number,
  options: { maxNodes: number },
): ProgramNode {
  const nodesA = collectNodes(parentA);
  const nodesB = collectNodes(parentB);
  const pickA = randomChoice(rng, nodesA);
  const pickB = randomChoice(rng, nodesB);
  const child = replaceNode(parentA, pickA.path, pickB.node);
  if (countNodes(child) > options.maxNodes) {
    return cloneNode(parentA);
  }
  return child;
}

function featureKey(features: FeatureVector): string {
  return [
    features.textSim,
    features.recency,
    features.fileOverlap,
    features.sameProject,
    features.pinned,
    features.threadStatusActive,
    features.sessionTimeOfDay,
    features.threadSizeLog,
    features.continuation,
  ].join('|');
}

export function evaluateFitness(
  program: ProgramNode,
  examples: TrainingExample[],
  parsimonyPenalty: number,
): ProgramFitness {
  const cache = new Map<string, number>();
  const evalFeatures = (features: FeatureVector) => {
    const key = featureKey(features);
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const value = evaluateProgram(program, features);
    cache.set(key, value);
    return value;
  };

  let correct = 0;
  let total = 0;
  const outputs: number[] = [];

  for (const example of examples) {
    if (example.type === 'move_session') {
      const chosenScore = evalFeatures(example.chosenFeatures);
      outputs.push(chosenScore);
      for (const negative of example.negatives) {
        const negScore = evalFeatures(negative.features);
        outputs.push(negScore);
        total += 1;
        if (chosenScore > negScore) {
          correct += 1;
        }
      }
    }
  }

  const accuracy = total > 0 ? correct / total : 0;
  const nodeCount = countNodes(program);
  const mean =
    outputs.length > 0
      ? outputs.reduce((sum, value) => sum + value, 0) / outputs.length
      : 0;
  const variance =
    outputs.length > 0
      ? outputs.reduce((sum, value) => sum + (value - mean) ** 2, 0) / outputs.length
      : 0;
  const stddev = Math.sqrt(variance);
  const stabilityPenalty = stddev > 3 ? 0.01 * (stddev - 3) : 0;

  const fitness = accuracy - parsimonyPenalty * nodeCount - stabilityPenalty;
  return {
    fitness,
    accuracy,
    pairCount: total,
    nodeCount,
    stddev,
  };
}

function tournamentSelect(
  population: { program: ProgramNode; fitness: ProgramFitness }[],
  rng: () => number,
  size: number,
): ProgramNode {
  let best = randomChoice(rng, population);
  for (let i = 1; i < size; i += 1) {
    const contender = randomChoice(rng, population);
    if (contender.fitness.fitness > best.fitness.fitness) {
      best = contender;
    }
  }
  return best.program;
}

export function evolve(
  examples: TrainingExample[],
  options: EvolutionOptions,
): EvolutionResult {
  const rng = createRng(options.seed);
  const history: { generation: number; bestFitness: number; bestAccuracy: number }[] = [];

  let population: { program: ProgramNode; fitness: ProgramFitness }[] = [];
  for (let i = 0; i < options.populationSize; i += 1) {
    const program = randomProgram(rng, {
      maxDepth: options.maxDepth,
      maxNodes: options.maxNodes,
    });
    const fitness = evaluateFitness(program, examples, options.parsimonyPenalty);
    population.push({ program, fitness });
  }

  let best = population[0];
  for (const member of population) {
    if (member.fitness.fitness > best.fitness.fitness) {
      best = member;
    }
  }

  for (let gen = 0; gen < options.generations; gen += 1) {
    population.sort((a, b) => b.fitness.fitness - a.fitness.fitness);
    const elites = population.slice(
      0,
      Math.max(1, Math.floor(options.populationSize * options.eliteFraction)),
    );

    const nextPopulation: { program: ProgramNode; fitness: ProgramFitness }[] = [...elites];

    while (nextPopulation.length < options.populationSize) {
      const useCrossover = rng() < options.crossoverRate;
      let child: ProgramNode;
      if (useCrossover) {
        const parentA = tournamentSelect(population, rng, options.tournamentSize);
        const parentB = tournamentSelect(population, rng, options.tournamentSize);
        child = crossover(parentA, parentB, rng, { maxNodes: options.maxNodes });
      } else {
        const parent = tournamentSelect(population, rng, options.tournamentSize);
        child = cloneNode(parent);
      }
      if (rng() < options.mutationRate) {
        child = mutateProgram(child, rng, {
          maxDepth: options.maxDepth,
          maxNodes: options.maxNodes,
        });
      }
      const fitness = evaluateFitness(child, examples, options.parsimonyPenalty);
      nextPopulation.push({ program: child, fitness });
    }

    population = nextPopulation;
    for (const member of population) {
      if (member.fitness.fitness > best.fitness.fitness) {
        best = member;
      }
    }

    history.push({
      generation: gen + 1,
      bestFitness: best.fitness.fitness,
      bestAccuracy: best.fitness.accuracy,
    });
  }

  return {
    bestProgram: best.program,
    bestFitness: best.fitness,
    history,
  };
}
