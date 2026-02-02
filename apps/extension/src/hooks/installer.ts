import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOOK_EVENTS = [
  'beforeSubmitPrompt',
  'afterAgentResponse',
  'afterFileEdit',
  'stop',
] as const;

export type HookChainEntry = {
  command: string;
  baseDir?: string;
};

export type HookChainsFile = {
  version: 1;
  enabled?: boolean;
  chains: Record<string, HookChainEntry[]>;
};

export type HookInstallOptions = {
  hooksPath?: string;
  dataDir: string;
  runnerCommand: string;
};

export type HookUninstallOptions = {
  hooksPath?: string;
  dataDir: string;
  runnerCommand: string;
};

export function getDefaultHooksPath() {
  return path.join(os.homedir(), '.cursor', 'hooks.json');
}

function extractCommands(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (typeof item === 'string') {
          return item;
        }
        if (item && typeof item === 'object' && 'command' in item) {
          const command = (item as { command?: unknown }).command;
          return typeof command === 'string' ? command : undefined;
        }
        return undefined;
      })
      .filter((item): item is string => Boolean(item));
  }
  if (value && typeof value === 'object' && 'command' in value) {
    const command = (value as { command?: unknown }).command;
    return typeof command === 'string' ? [command] : [];
  }
  return [];
}

async function loadHooksFile(hooksPath: string) {
  try {
    const raw = await fs.readFile(hooksPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const hooksRoot =
      parsed && typeof parsed.hooks === 'object' && parsed.hooks
        ? (parsed.hooks as Record<string, unknown>)
        : parsed;
    return { config: parsed, hooksRoot, usesNestedHooks: hooksRoot !== parsed };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const config: Record<string, unknown> = {};
      return { config, hooksRoot: config, usesNestedHooks: false };
    }
    throw error;
  }
}

async function writeHooksFile(
  hooksPath: string,
  config: Record<string, unknown>,
) {
  await fs.mkdir(path.dirname(hooksPath), { recursive: true });
  await fs.writeFile(hooksPath, JSON.stringify(config, null, 2), 'utf8');
}

async function loadHookChains(dataDir: string): Promise<HookChainsFile> {
  const chainsPath = path.join(dataDir, 'hook-chains.json');
  try {
    const raw = await fs.readFile(chainsPath, 'utf8');
    const parsed = JSON.parse(raw) as HookChainsFile;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('invalid hook-chains.json');
    }
    if (!parsed.chains) {
      parsed.chains = {};
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // invalid JSON should bubble up to prevent overwriting.
      throw error;
    }
    return { version: 1, enabled: true, chains: {} };
  }
}

async function writeHookChains(dataDir: string, chains: HookChainsFile) {
  await fs.mkdir(dataDir, { recursive: true });
  const chainsPath = path.join(dataDir, 'hook-chains.json');
  await fs.writeFile(chainsPath, JSON.stringify(chains, null, 2), 'utf8');
}

function addChainEntries(
  chains: HookChainsFile,
  eventName: string,
  commands: string[],
  baseDir: string,
) {
  if (!chains.chains[eventName]) {
    chains.chains[eventName] = [];
  }
  for (const command of commands) {
    const exists = chains.chains[eventName].some(
      (entry) => entry.command === command,
    );
    if (!exists) {
      chains.chains[eventName].push({ command, baseDir });
    }
  }
}

export async function installHooks(options: HookInstallOptions) {
  const hooksPath = options.hooksPath ?? getDefaultHooksPath();
  const { config, hooksRoot } = await loadHooksFile(hooksPath);
  const chains = await loadHookChains(options.dataDir);
  chains.enabled = true;

  for (const eventName of HOOK_EVENTS) {
    const existingCommands = extractCommands(hooksRoot[eventName]);
    const filteredCommands = existingCommands.filter(
      (command) => command !== options.runnerCommand,
    );
    if (filteredCommands.length > 0) {
      addChainEntries(chains, eventName, filteredCommands, path.dirname(hooksPath));
    }
    hooksRoot[eventName] = options.runnerCommand;
  }

  if (
    config &&
    typeof config === 'object' &&
    'hooks' in config &&
    typeof (config as { hooks?: unknown }).hooks === 'object'
  ) {
    (config as { hooks?: Record<string, unknown> }).hooks = hooksRoot;
  }

  await writeHooksFile(hooksPath, config);
  await writeHookChains(options.dataDir, chains);
}

export async function uninstallHooks(options: HookUninstallOptions) {
  const hooksPath = options.hooksPath ?? getDefaultHooksPath();
  const { config, hooksRoot } = await loadHooksFile(hooksPath);
  const chains = await loadHookChains(options.dataDir);

  for (const eventName of HOOK_EVENTS) {
    const chainEntries = chains.chains[eventName] ?? [];
    if (chainEntries.length > 0) {
      const originalCommands = chainEntries.map((entry) => entry.command);
      hooksRoot[eventName] =
        originalCommands.length === 1 ? originalCommands[0] : originalCommands;
    } else {
      const currentCommands = extractCommands(hooksRoot[eventName]);
      if (currentCommands.includes(options.runnerCommand)) {
        delete hooksRoot[eventName];
      }
    }
  }

  chains.enabled = false;

  if (
    config &&
    typeof config === 'object' &&
    'hooks' in config &&
    typeof (config as { hooks?: unknown }).hooks === 'object'
  ) {
    (config as { hooks?: Record<string, unknown> }).hooks = hooksRoot;
  }

  await writeHooksFile(hooksPath, config);
  await writeHookChains(options.dataDir, chains);
}
