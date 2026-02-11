import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REQUIRED_HOOK_EVENTS = [
  'beforeSubmitPrompt',
  'afterAgentResponse',
  'afterFileEdit',
  'stop',
] as const;

// Additional hook steps supported by Cursor's hooks service (observe-only).
// These improve capture for Agent + CLI workflows without changing enforcement.
export const HOOK_EVENTS = [
  ...REQUIRED_HOOK_EVENTS,
  'beforeShellExecution',
  'beforeMCPExecution',
  'beforeReadFile',
  'beforeTabFileRead',
  'afterAgentThought',
  'afterTabFileEdit',
] as const;

export type HookItem = {
  command: string;
  [key: string]: unknown;
};

export type HookChainEntry = {
  item: HookItem | string;
  baseDir?: string;
  command?: string;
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
  ignoreCommands?: string[];
};

export type HookUninstallOptions = {
  hooksPath?: string;
  dataDir: string;
  runnerCommand: string;
};

export type HooksConfigFile = {
  version: number;
  hooks: Record<string, HookItem[] | (HookItem | string)[]>;
};

function getCandidateHooksPaths(): string[] {
  const home = os.homedir();
  const candidates: string[] = [];

  // Cursor server (Linux) user data dir
  candidates.push(path.join(home, '.cursor-server', 'data', 'User', 'hooks.json'));

  // Cursor desktop (Linux) user data dir
  if (process.platform === 'linux') {
    candidates.push(path.join(home, '.config', 'Cursor', 'User', 'hooks.json'));
  }

  // macOS
  if (process.platform === 'darwin') {
    candidates.push(
      path.join(
        home,
        'Library',
        'Application Support',
        'Cursor',
        'User',
        'hooks.json',
      ),
    );
  }

  // Windows
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'Cursor', 'User', 'hooks.json'));
  }

  // Legacy global path
  candidates.push(path.join(home, '.cursor', 'hooks.json'));

  return candidates;
}

export type HooksTargets = {
  primary: string;
  targets: string[];
};

export async function resolveHooksTargets(): Promise<HooksTargets> {
  const preferred = getCandidateHooksPaths();
  let primary: string | undefined;

  for (const candidate of preferred) {
    try {
      await fs.stat(candidate);
      primary = candidate;
      break;
    } catch {
      // ignore
    }
    try {
      await fs.stat(path.dirname(candidate));
      primary = candidate;
      break;
    } catch {
      // ignore
    }
  }

  if (!primary) {
    primary = preferred[preferred.length - 1];
  }

  return { primary, targets: Array.from(new Set(preferred)) };
}

export async function getDefaultHooksPath() {
  const targets = await resolveHooksTargets();
  return targets.primary;
}

function normalizeHookItem(value: unknown): HookItem | string | null {
  if (typeof value === 'string') {
    return value;
  }
  if (value && typeof value === 'object' && 'command' in value) {
    const command = (value as { command?: unknown }).command;
    if (typeof command === 'string') {
      return value as HookItem;
    }
  }
  return null;
}

function normalizeHookItems(value: unknown): (HookItem | string)[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeHookItem(item))
      .filter((item): item is HookItem | string => Boolean(item));
  }
  const single = normalizeHookItem(value);
  return single ? [single] : [];
}

function getHookCommand(item: HookItem | string | undefined): string | undefined {
  if (!item) {
    return undefined;
  }
  if (typeof item === 'string') {
    return item;
  }
  return typeof item.command === 'string' ? item.command : undefined;
}

async function loadHooksFile(hooksPath: string) {
  try {
    const raw = await fs.readFile(hooksPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && 'hooks' in parsed) {
      const hooks = (parsed as { hooks?: unknown }).hooks;
      if (!hooks || typeof hooks !== 'object') {
        throw new Error('Invalid hooks.json: hooks must be an object');
      }
      return {
        config: {
          version:
            typeof (parsed as { version?: unknown }).version === 'number'
              ? ((parsed as { version?: unknown }).version as number)
              : 1,
          hooks: hooks as HooksConfigFile['hooks'],
        },
      };
    }

    return {
      config: {
        version: 1,
        hooks: parsed as HooksConfigFile['hooks'],
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { config: { version: 1, hooks: {} } };
    }
    throw error;
  }
}

async function writeHooksFile(hooksPath: string, config: HooksConfigFile) {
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

export async function pruneHookChains(
  dataDir: string,
  removeCommands: string[],
): Promise<void> {
  const chains = await loadHookChains(dataDir);
  const removeSet = new Set(removeCommands.filter(Boolean));
  const shouldRemove = (command: string | undefined) => {
    if (!command) {
      return false;
    }
    if (removeSet.has(command)) {
      return true;
    }
    const lower = command.toLowerCase();
    return lower.includes('thread-atlas-hook') || lower.includes('threadatlashook');
  };

  for (const [eventName, entries] of Object.entries(chains.chains)) {
    const filtered = entries.filter((entry) => {
      const command =
        entry.command ??
        (entry.item && typeof entry.item === 'object'
          ? getHookCommand(entry.item as HookItem)
          : typeof entry.item === 'string'
            ? entry.item
            : undefined);
      return !shouldRemove(command);
    });
    chains.chains[eventName] = filtered;
  }

  await writeHookChains(dataDir, chains);
}

function addChainEntries(
  chains: HookChainsFile,
  eventName: string,
  items: (HookItem | string)[],
  baseDir: string,
) {
  if (!chains.chains[eventName]) {
    chains.chains[eventName] = [];
  }
  for (const item of items) {
    const command = getHookCommand(item);
    const exists = chains.chains[eventName].some((entry) => {
      if (entry.item && typeof entry.item === 'object') {
        const existingCommand = getHookCommand(entry.item);
        return existingCommand && existingCommand === command;
      }
      if (entry.command) {
        return entry.command === command;
      }
      return false;
    });
    if (!exists) {
      chains.chains[eventName].push({ item, baseDir, command });
    }
  }
}

export async function installHooks(options: HookInstallOptions) {
  const hooksPath = options.hooksPath ?? (await getDefaultHooksPath());
  await pruneHookChains(options.dataDir, [
    options.runnerCommand,
    ...(options.ignoreCommands ?? []),
  ]);
  const { config } = await loadHooksFile(hooksPath);
  const chains = await loadHookChains(options.dataDir);
  chains.enabled = true;
  const ignoreCommands = new Set(options.ignoreCommands ?? []);
  ignoreCommands.add(options.runnerCommand);

  for (const eventName of HOOK_EVENTS) {
    const existingItems = normalizeHookItems(config.hooks[eventName]);
    const filteredItems = existingItems.filter((item) => {
      const cmd = getHookCommand(item);
      if (!cmd) {
        return true;
      }
      const lower = cmd.toLowerCase();
      if (lower.includes('thread-atlas-hook') || lower.includes('threadatlashook')) {
        return false;
      }
      return !ignoreCommands.has(cmd);
    });

    if (filteredItems.length > 0) {
      addChainEntries(chains, eventName, filteredItems, path.dirname(hooksPath));
    }

    config.hooks[eventName] = [{ command: options.runnerCommand }];
  }

  config.version = 1;
  await writeHooksFile(hooksPath, config);
  await writeHookChains(options.dataDir, chains);
}

export async function uninstallHooks(options: HookUninstallOptions) {
  const hooksPath = options.hooksPath ?? (await getDefaultHooksPath());
  const { config } = await loadHooksFile(hooksPath);
  const chains = await loadHookChains(options.dataDir);

  for (const eventName of HOOK_EVENTS) {
    const chainEntries = chains.chains[eventName] ?? [];
    if (chainEntries.length > 0) {
      config.hooks[eventName] = chainEntries.map((entry) => entry.item);
      continue;
    }

    const currentItems = normalizeHookItems(config.hooks[eventName]);
    const remaining = currentItems.filter((item) => {
      const cmd = getHookCommand(item);
      if (!cmd) {
        return true;
      }
      const lower = cmd.toLowerCase();
      if (lower.includes('thread-atlas-hook') || lower.includes('threadatlashook')) {
        return false;
      }
      return cmd !== options.runnerCommand;
    });
    if (remaining.length > 0) {
      config.hooks[eventName] = remaining;
    } else {
      delete config.hooks[eventName];
    }
  }

  chains.enabled = false;
  config.version = 1;

  await writeHooksFile(hooksPath, config);
  await writeHookChains(options.dataDir, chains);
}
