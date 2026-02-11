import {
  promises as fs,
  watch as fsWatch,
  watchFile as fsWatchFile,
  unwatchFile as fsUnwatchFile,
  type FSWatcher,
} from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import * as vscode from 'vscode';
import initSqlJs from 'sql.js';
import {
  HOOK_EVENTS,
  REQUIRED_HOOK_EVENTS,
  getDefaultHooksPath,
  installHooks,
  uninstallHooks,
  resolveHooksTargets,
  pruneHookChains,
} from './hooks/installer';
import type { Session, Thread } from './state/types';
import type { NormalizedHookEvent } from './state/hookTypes';
import { AtlasStateManager } from './state/atlasState';
import {
  ThreadAtlasTreeProvider,
  type SetupInfo,
  type SetupState,
} from './views/threadAtlasTree';
import { buildResumeText, openThreadDetailPanel } from './views/threadDetailPanel';
import { getTrainingStats, trainGpModel } from './gp/learnThreading';
import type { GpModel, ThreadingMode } from './gp/types';
import { evaluateProgram, type FeatureVector } from './gp/engine';

async function ensureStorageFolders(context: vscode.ExtensionContext) {
  await vscode.workspace.fs.createDirectory(context.globalStorageUri);
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'threads'),
  );
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'bin'),
  );
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'state'),
  );
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'model'),
  );
  await vscode.workspace.fs.createDirectory(
    vscode.Uri.joinPath(context.globalStorageUri, 'training'),
  );
}

async function copyRunnerToGlobalStorage(
  context: vscode.ExtensionContext,
  nodePath: string,
  dataDir: string,
): Promise<{ runnerPath: string; wrapperPath: string }> {
  const source = vscode.Uri.joinPath(
    context.extensionUri,
    'out',
    'bin',
    'thread-atlas-hook.mjs',
  );
  const destination = vscode.Uri.joinPath(
    context.globalStorageUri,
    'bin',
    'thread-atlas-hook.mjs',
  );
  await vscode.workspace.fs.copy(source, destination, { overwrite: true });
  const wrapperPath = path.join(
    context.globalStorageUri.fsPath,
    'bin',
    'thread-atlas-hook.sh',
  );
  const wrapperContent = `#!/usr/bin/env bash
set -e
LOG="${dataDir}/hook-exec.log"
echo "$(date -Is) hook exec: $0" >> "$LOG"
"${nodePath}" "${destination.fsPath}" --data-dir "${dataDir}"
`;
  await fs.writeFile(wrapperPath, wrapperContent, 'utf8');
  try {
    await fs.chmod(wrapperPath, 0o755);
  } catch {
    // ignore chmod failures
  }
  return { runnerPath: destination.fsPath, wrapperPath };
}

function buildRunnerCommand(
  nodePath: string,
  runnerPath: string,
  dataDir: string,
  wrapperPath?: string,
) {
  if (process.platform === 'win32') {
    return `cmd /c "${nodePath}" "${runnerPath}" --data-dir "${dataDir}"`;
  }
  if (wrapperPath) {
    // Avoid wrapping the whole command in quotes; some hook runners treat the command
    // as an argv[0] executable path (no shell), and a quoted path can fail to resolve.
    return wrapperPath;
  }
  return `"${nodePath}" "${runnerPath}" --data-dir "${dataDir}"`;
}

function buildWslRunnerCommand(
  linuxNodePath: string,
  linuxRunnerPath: string,
  dataDir: string,
  wrapperPath?: string,
) {
  const runner = wrapperPath
    ? `bash ${wrapperPath}`
    : `\"${linuxNodePath}\" \"${linuxRunnerPath}\" --data-dir \"${dataDir}\"`;
  // Use cmd.exe explicitly so this also works when invoked from inside WSL (Windows interop).
  // Also `cd` to a Windows path to avoid noisy UNC path warnings when invoked from WSL.
  return `cmd.exe /c "cd /d \"%TEMP%\" & echo ThreadAtlasHook>> \"%TEMP%\\\\thread-atlas-hook.log\" & wsl.exe -e ${runner}"`;
}

function buildLegacyWslRunnerCommand(
  linuxNodePath: string,
  linuxRunnerPath: string,
  dataDir: string,
  wrapperPath?: string,
) {
  const runner = wrapperPath
    ? `bash ${wrapperPath}`
    : `\"${linuxNodePath}\" \"${linuxRunnerPath}\" --data-dir \"${dataDir}\"`;
  // Older installs used cmd /c without cd /d. Keep as a legacy alias for upgrades.
  return `cmd.exe /c "echo ThreadAtlasHook>> \"%TEMP%\\\\thread-atlas-hook.log\" & wsl.exe -e ${runner}"`;
}

function buildLegacyWslRunnerCommandCmd(
  linuxNodePath: string,
  linuxRunnerPath: string,
  dataDir: string,
  wrapperPath?: string,
) {
  const runner = wrapperPath
    ? `bash ${wrapperPath}`
    : `\"${linuxNodePath}\" \"${linuxRunnerPath}\" --data-dir \"${dataDir}\"`;
  return `cmd /c "echo ThreadAtlasHook>> %TEMP%\\\\thread-atlas-hook.log & wsl.exe -e ${runner}"`;
}

async function purgeOldExtensionVersions(
  context: vscode.ExtensionContext,
  setupRecord: SetupRecord,
): Promise<void> {
  const autoPurgeEnabled = vscode.workspace
    .getConfiguration('threadAtlas')
    .get<boolean>('install.autoPurgeOldVersions', true);
  if (!autoPurgeEnabled) {
    return;
  }
  const extensionPath = context.extension.extensionPath;
  const parentDir = path.dirname(extensionPath);
  const currentDir = path.basename(extensionPath);
  const prefix = `${context.extension.id}-`;
  const purged: string[] = [];
  const errors: string[] = [];
  try {
    const entries = await fs.readdir(parentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (!entry.name.startsWith(prefix)) {
        continue;
      }
      if (entry.name === currentDir) {
        continue;
      }
      const targetPath = path.join(parentDir, entry.name);
      try {
        await fs.rm(targetPath, { recursive: true, force: true });
        purged.push(entry.name);
      } catch (error) {
        errors.push(
          `${entry.name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    errors.push(
      `scan: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (purged.length || errors.length) {
    setupRecord.lastPurgeAt = new Date().toISOString();
    setupRecord.purgedExtensions = purged;
    setupRecord.purgeErrors = errors.length ? errors : undefined;
    await writeSetupRecord(context.globalStorageUri.fsPath, setupRecord);
  }
}

async function autoUpgradeHooksIfNeeded(options: {
  targets: string[];
  dataDir: string;
  runnerCommand: string;
  wslRunnerCommand: string;
  legacyRunnerCommand: string;
  legacyWslRunnerCommand: string;
  legacyWslRunnerCommandNoCd: string;
  legacyWslRunnerCommandCmd: string;
  legacyWrapperCommand?: string;
  setupRecord: SetupRecord;
  hooksServicePaths: string[];
  isWsl: boolean;
  forceWindowsService?: boolean;
}): Promise<void> {
  const {
    targets,
    dataDir,
    runnerCommand,
    wslRunnerCommand,
    legacyRunnerCommand,
    legacyWslRunnerCommand,
    legacyWslRunnerCommandNoCd,
    legacyWslRunnerCommandCmd,
    legacyWrapperCommand,
    setupRecord,
    hooksServicePaths,
  } = options;
  const allTargets = Array.from(new Set([...targets, ...hooksServicePaths]));
  const upgraded: string[] = [];
  const isWindowsTarget = (target: string) => {
    const lower = target.toLowerCase();
    return (
      lower.includes('/mnt/c/users') ||
      /^[a-z]:\\users\\/.test(lower.replace(/\//g, '\\'))
    );
  };
  const isServiceTarget = (target: string) => hooksServicePaths.includes(target);
  for (const target of allTargets) {
    const { hooksRoot, error } = await readHooksConfig(target);
    if (error === 'invalid_json') {
      continue;
    }

    // In WSL-remote setups, the hooks service can be Windows-hosted even though the extension runs in Linux.
    // Choose commands per target so Linux hooks aren't overwritten with Windows-only commands.
    const expectedCommand =
      (options.forceWindowsService && isServiceTarget(target)) || isWindowsTarget(target)
        ? wslRunnerCommand
        : runnerCommand;
    const legacyAliases = Array.from(
      new Set(
        [
          // When we expect the WSL wrapper, treat the direct runner command as a legacy alias too.
          expectedCommand === wslRunnerCommand ? runnerCommand : null,
          legacyRunnerCommand,
          legacyWslRunnerCommand,
          legacyWslRunnerCommandNoCd,
          legacyWslRunnerCommandCmd,
          wslRunnerCommand,
          legacyWrapperCommand,
        ].filter((v): v is string => Boolean(v)),
      ),
    );

    const hasExpected = HOOK_EVENTS.every((eventName) =>
      extractCommands(hooksRoot[eventName]).includes(expectedCommand),
    );
    if (hasExpected) {
      continue;
    }
    const hasLegacy = HOOK_EVENTS.some((eventName) => {
      const commands = extractCommands(hooksRoot[eventName]);
      return legacyAliases.some((cmd) => commands.includes(cmd));
    });
    const hasThreadAtlas = HOOK_EVENTS.some((eventName) =>
      extractCommands(hooksRoot[eventName]).some((cmd) => isThreadAtlasCommand(cmd)),
    );
    if (!hasLegacy && !hasThreadAtlas) {
      continue;
    }
    try {
      await installHooks({
        hooksPath: target,
        dataDir,
        runnerCommand: expectedCommand,
        ignoreCommands: legacyAliases,
      });
      upgraded.push(target);
    } catch {
      // ignore upgrade errors here; user can reinstall manually
    }
  }
  if (upgraded.length > 0) {
    setupRecord.restartRequired = true;
    setupRecord.lastInstallAt = new Date().toISOString();
    setupRecord.hookPaths = Array.from(
      new Set([...(setupRecord.hookPaths ?? []), ...upgraded]),
    );
    await writeSetupRecord(dataDir, setupRecord);
  }
}

type BaselineConfig = {
  version: number;
  threshold: number;
  weights: FeatureVector;
  linkGate: {
    minTextSim: number;
    minFileOverlap: number;
  };
};

type SetupRecord = {
  version: number;
  restartRequired?: boolean;
  lastInstallAt?: string;
  installActivationId?: string;
  hookPaths?: string[];
  lastError?: string;
  lastPurgeAt?: string;
  purgedExtensions?: string[];
  purgeErrors?: string[];
};

function getWorkspaceHooksPaths(): string[] {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const paths: string[] = [];
  for (const folder of folders) {
    const root = folder.uri.fsPath;
    if (!root) {
      continue;
    }
    paths.push(path.join(root, '.cursor', 'hooks.json'));
  }
  return paths;
}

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
  linkGate: {
    minTextSim: 0.35,
    minFileOverlap: 0.1,
  },
};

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
      threshold:
        typeof parsed.threshold === 'number'
          ? parsed.threshold
          : DEFAULT_BASELINE_CONFIG.threshold,
      weights: { ...DEFAULT_BASELINE_CONFIG.weights, ...parsed.weights },
      linkGate: { ...DEFAULT_BASELINE_CONFIG.linkGate, ...(parsed.linkGate ?? {}) },
    };
  } catch {
    return DEFAULT_BASELINE_CONFIG;
  }
}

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

async function loadGpModel(dataDir: string): Promise<GpModel | null> {
  const modelPath = path.join(dataDir, 'model', 'gp-model.json');
  try {
    const raw = await fs.readFile(modelPath, 'utf8');
    const parsed = JSON.parse(raw) as GpModel;
    if (!parsed || typeof parsed !== 'object' || !parsed.program) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function loadCandidateModel(dataDir: string): Promise<GpModel | null> {
  const modelPath = path.join(dataDir, 'model', 'gp-candidate.json');
  try {
    const raw = await fs.readFile(modelPath, 'utf8');
    const parsed = JSON.parse(raw) as GpModel;
    if (!parsed || typeof parsed !== 'object' || !parsed.program) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function writeModelFile(modelPath: string, model: GpModel) {
  await fs.mkdir(path.dirname(modelPath), { recursive: true });
  await fs.writeFile(modelPath, JSON.stringify(model, null, 2), 'utf8');
}

async function readSetupRecord(dataDir: string): Promise<SetupRecord> {
  const setupPath = path.join(dataDir, 'state', 'setup.json');
  try {
    const raw = await fs.readFile(setupPath, 'utf8');
    const parsed = JSON.parse(raw) as SetupRecord;
    return {
      version: 1,
      restartRequired: parsed.restartRequired,
      lastInstallAt: parsed.lastInstallAt,
      installActivationId: parsed.installActivationId,
      hookPaths: Array.isArray(parsed.hookPaths)
        ? parsed.hookPaths.filter((item): item is string => typeof item === 'string')
        : undefined,
      lastError: parsed.lastError,
      lastPurgeAt: parsed.lastPurgeAt,
      purgedExtensions: Array.isArray(parsed.purgedExtensions)
        ? parsed.purgedExtensions.filter(
            (item): item is string => typeof item === 'string',
          )
        : undefined,
      purgeErrors: Array.isArray(parsed.purgeErrors)
        ? parsed.purgeErrors.filter((item): item is string => typeof item === 'string')
        : undefined,
    };
  } catch {
    return { version: 1 };
  }
}

async function writeSetupRecord(
  dataDir: string,
  record: SetupRecord,
): Promise<void> {
  const setupPath = path.join(dataDir, 'state', 'setup.json');
  await fs.mkdir(path.dirname(setupPath), { recursive: true });
  await fs.writeFile(setupPath, JSON.stringify(record, null, 2), 'utf8');
}

async function backupHooksFile(hooksPath: string): Promise<string | null> {
  try {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = `${hooksPath}.bak-${timestamp}`;
    await fs.copyFile(hooksPath, backupPath);
    return backupPath;
  } catch {
    return null;
  }
}

async function deleteStorageContents(storageUri: vscode.Uri): Promise<void> {
  const targets = ['threads', 'state', 'model', 'training', 'bin'];
  for (const dir of targets) {
    const uri = vscode.Uri.joinPath(storageUri, dir);
    try {
      await vscode.workspace.fs.delete(uri, { recursive: true, useTrash: false });
    } catch {
      // ignore missing directories
    }
  }
  const files = ['hook-chains.json'];
  for (const file of files) {
    const uri = vscode.Uri.joinPath(storageUri, file);
    try {
      await vscode.workspace.fs.delete(uri, { recursive: false, useTrash: false });
    } catch {
      // ignore missing files
    }
  }
}

async function runCommand(
  command: string,
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      resolve({ stdout, stderr, code });
    });
  });
}

function winToWslPath(winPath: string): string | null {
  const trimmed = winPath.trim();
  const match = /^([A-Za-z]):\\\\(.*)$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const drive = match[1].toLowerCase();
  const rest = match[2].replace(/\\\\/g, '/');
  return `/mnt/${drive}/${rest}`;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readFileTail(filePath: string, maxBytes = 16_384): Promise<string> {
  try {
    const handle = await fs.open(filePath, 'r');
    const stat = await handle.stat();
    const length = Math.min(maxBytes, stat.size);
    const start = Math.max(0, stat.size - length);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    await handle.close();
    return buffer.toString('utf8');
  } catch {
    return '';
  }
}

async function readHookExecActivity(
  dataDir: string,
): Promise<{ lastHookExecAt: string | null; lastHookExecAgeSec: number | null }> {
  const logPath = path.join(dataDir, 'hook-exec.log');
  let lastHookExecAt: string | null = null;
  try {
    const tail = await readFileTail(logPath, 4096);
    const lastLine = tail.trim().split('\n').filter(Boolean).pop();
    if (lastLine) {
      const match = lastLine.match(/^(\d{4}-\d{2}-\d{2}T[^\s]+)\s+hook exec:/);
      if (match?.[1]) {
        const parsed = Date.parse(match[1]);
        if (Number.isFinite(parsed)) {
          lastHookExecAt = new Date(parsed).toISOString();
        }
      }
    }
  } catch {
    lastHookExecAt = null;
  }
  if (!lastHookExecAt) {
    try {
      const stat = await fs.stat(logPath);
      if (Number.isFinite(stat.mtimeMs)) {
        lastHookExecAt = new Date(stat.mtimeMs).toISOString();
      }
    } catch {
      lastHookExecAt = null;
    }
  }
  const lastHookExecMs = lastHookExecAt ? Date.parse(lastHookExecAt) : Number.NaN;
  const lastHookExecAgeSec = Number.isFinite(lastHookExecMs)
    ? (Date.now() - lastHookExecMs) / 1000
    : null;
  return { lastHookExecAt, lastHookExecAgeSec };
}

function deriveCursorLogsRootFromHooksPath(hooksPath: string): string | null {
  const normalized = hooksPath.replace(/\\/g, '/');
  const marker = '/Cursor/User/hooks.json';
  if (!normalized.endsWith(marker)) {
    return null;
  }
  const cursorRoot = path.resolve(hooksPath, '..', '..');
  return path.join(cursorRoot, 'logs');
}

async function getHooksLogRoots(extraHooksTargets: string[]): Promise<string[]> {
  const roots: string[] = [];
  const home = os.homedir();
  roots.push(path.join(home, '.cursor-server', 'data', 'User', 'logs'));
  roots.push(path.join(home, '.config', 'Cursor', 'logs'));
  roots.push(path.join(home, '.cursor', 'logs'));
  for (const target of extraHooksTargets) {
    const derived = deriveCursorLogsRootFromHooksPath(target);
    if (derived) {
      roots.push(derived);
    }
  }
  if (process.platform === 'linux') {
    const isWslEnv =
      Boolean(process.env.WSL_DISTRO_NAME) ||
      os.release().toLowerCase().includes('microsoft');
    if (isWslEnv) {
      try {
        const usersDir = '/mnt/c/Users';
        const entries = await fs.readdir(usersDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory()) {
            continue;
          }
          roots.push(
            path.join(
              usersDir,
              entry.name,
              'AppData',
              'Roaming',
              'Cursor',
              'logs',
            ),
          );
        }
      } catch {
        // ignore
      }
    }
  }
  return Array.from(new Set(roots));
}

async function findLatestHooksLogPath(
  roots: string[],
): Promise<string | null> {
  let latestPath: string | null = null;
  let latestMtime = 0;
  for (const root of roots) {
    try {
      const dates = await fs.readdir(root, { withFileTypes: true });
      for (const dateDir of dates) {
        if (!dateDir.isDirectory()) {
          continue;
        }
        const datePath = path.join(root, dateDir.name);
        const outputs = await fs.readdir(datePath, { withFileTypes: true });
        for (const outputDir of outputs) {
          if (!outputDir.isDirectory()) {
            continue;
          }
          if (outputDir.name.startsWith('output_')) {
            const candidate = path.join(
              datePath,
              outputDir.name,
              'cursor.hooks.log',
            );
            if (!(await fileExists(candidate))) {
              continue;
            }
            const stat = await fs.stat(candidate);
            if (stat.mtimeMs > latestMtime) {
              latestMtime = stat.mtimeMs;
              latestPath = candidate;
            }
            continue;
          }
          if (outputDir.name.startsWith('window')) {
            const windowPath = path.join(datePath, outputDir.name);
            const windowOutputs = await fs.readdir(windowPath, {
              withFileTypes: true,
            });
            for (const windowOutput of windowOutputs) {
              if (!windowOutput.isDirectory()) {
                continue;
              }
              if (!windowOutput.name.startsWith('output_')) {
                continue;
              }
              const candidate = path.join(
                windowPath,
                windowOutput.name,
                'cursor.hooks.log',
              );
              if (!(await fileExists(candidate))) {
                continue;
              }
              const stat = await fs.stat(candidate);
              if (stat.mtimeMs > latestMtime) {
                latestMtime = stat.mtimeMs;
                latestPath = candidate;
              }
            }
          }
        }
      }
    } catch {
      continue;
    }
  }
  return latestPath;
}

function detectHooksGateDisabled(logTail: string): string | null {
  const lower = logTail.toLowerCase();
  if (lower.includes('hooks disabled')) {
    return 'Hooks disabled';
  }
  if (lower.includes('thirdpartyextensibilityenabled')) {
    return 'Hooks feature gate disabled';
  }
  if (lower.includes('experiment flag not enabled')) {
    return 'Hooks experiment flag disabled';
  }
  return null;
}

function parseHooksLogHookStepRequests(logTail: string): {
  total: number;
  lastStep: string | null;
  lastStepAt: string | null;
  recent5m: number;
  lastStepAgeSec: number | null;
} {
  // Cursor Hooks Service emits lines like:
  // [2026-02-02T23:37:58.194Z] Hook step requested: beforeSubmitPrompt
  const now = Date.now();
  const lines = logTail.split(/\r?\n/);
  let total = 0;
  let lastStep: string | null = null;
  let lastStepAt: string | null = null;
  let lastStepMs: number | null = null;
  let recent5m = 0;
  for (const line of lines) {
    const match =
      /^\s*\[([^\]]+)\]\s*Hook step requested:\s*([A-Za-z0-9_]+)\s*$/i.exec(
        line,
      );
    if (!match) {
      continue;
    }
    total += 1;
    const ts = match[1].trim();
    const step = match[2].trim();
    const ms = Date.parse(ts);
    if (Number.isFinite(ms)) {
      if (now - ms <= 5 * 60 * 1000) {
        recent5m += 1;
      }
      if (lastStepMs === null || ms >= lastStepMs) {
        lastStepMs = ms;
        lastStepAt = ts;
        lastStep = step;
      }
    } else {
      // If timestamp parsing fails, still track the last seen step.
      lastStepAt = ts;
      lastStep = step;
    }
  }
  const lastStepAgeSec =
    lastStepMs !== null ? Math.max(0, (now - lastStepMs) / 1000) : null;
  return { total, lastStep, lastStepAt, recent5m, lastStepAgeSec };
}

function parseHookExecLogStats(logTail: string): {
  total: number;
  recent5m: number;
  lastExecAt: string | null;
  lastExecAgeSec: number | null;
} {
  const now = Date.now();
  const lines = logTail.split(/\r?\n/).filter((line) => line.trim().length > 0);
  let total = 0;
  let recent5m = 0;
  let lastExecAt: string | null = null;
  let lastExecMs: number | null = null;

  for (const line of lines) {
    const match = /^\s*([0-9]{4}-[0-9]{2}-[0-9]{2}T[^ ]+)\s+hook exec:/i.exec(
      line,
    );
    if (!match) {
      continue;
    }
    total += 1;
    const ts = match[1].trim();
    const ms = Date.parse(ts);
    if (Number.isFinite(ms)) {
      if (now - ms <= 5 * 60 * 1000) {
        recent5m += 1;
      }
      if (lastExecMs === null || ms >= lastExecMs) {
        lastExecMs = ms;
        lastExecAt = ts;
      }
    } else {
      lastExecAt = ts;
    }
  }

  const lastExecAgeSec =
    lastExecMs !== null ? Math.max(0, (now - lastExecMs) / 1000) : null;

  return { total, recent5m, lastExecAt, lastExecAgeSec };
}

function isWindowsHooksService(hooksLogPath: string | null): boolean {
  if (!hooksLogPath) {
    return false;
  }
  return hooksLogPath.startsWith('/mnt/c/Users/');
}

function parseHooksLogUserConfigPath(logTail: string): string | null {
  const match =
    /(?:^|\r?\n)\s*\[[^\]]+\]\s*User config path:\s*([^\r\n]+)/i.exec(
      logTail,
    );
  if (!match) {
    return null;
  }
  const raw = match[1].trim();
  if (!raw) {
    return null;
  }
  const normalized = raw.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(normalized)) {
    return winToWslPath(normalized) ?? null;
  }
  if (normalized.startsWith('/')) {
    return normalized;
  }
  if (normalized.startsWith('home/')) {
    return `/${normalized}`;
  }
  return normalized;
}

function parseHooksLogProjectConfigPaths(logTail: string): string[] {
  const matches =
    logTail.match(
      /(?:^|\r?\n)\s*\[[^\]]+\]\s*Project config path:\s*([^\r\n]+)/gi,
    ) ?? [];
  const paths: string[] = [];
  for (const entry of matches) {
    const match = /Project config path:\s*([^\r\n]+)/i.exec(entry);
    if (!match) {
      continue;
    }
    const raw = match[1].trim();
    if (!raw) {
      continue;
    }
    const normalized = raw.replace(/\\/g, '/');
    let resolved = normalized;
    if (/^[A-Za-z]:\//.test(normalized)) {
      resolved = winToWslPath(normalized) ?? normalized;
    } else if (normalized.startsWith('home/')) {
      resolved = `/${normalized}`;
    }
    if (!resolved.endsWith('hooks.json')) {
      continue;
    }
    if (!paths.includes(resolved)) {
      paths.push(resolved);
    }
  }
  return paths;
}

function extractWindowsPath(output: string): string | null {
  const match = /[A-Za-z]:\\[^\r\n]+/.exec(output);
  return match ? match[0] : null;
}

async function getWindowsAppDataWsl(): Promise<string | null> {
  if (process.platform !== 'linux') {
    return null;
  }
  const remoteName = vscode.env.remoteName ?? '';
  const isWslEnv =
    remoteName.startsWith('wsl') ||
    Boolean(process.env.WSL_DISTRO_NAME) ||
    os.release().toLowerCase().includes('microsoft');
  if (!isWslEnv) {
    return null;
  }

  const candidates = [
    '/mnt/c/Windows/System32/cmd.exe',
    '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
  ];
  let cmdPath: string | null = null;
  for (const candidate of candidates) {
    try {
      await fs.stat(candidate);
      cmdPath = candidate;
      break;
    } catch {
      // ignore
    }
  }
  let appDataWin = '';
  if (cmdPath) {
    try {
      if (cmdPath.endsWith('cmd.exe')) {
        const result = await runCommand(cmdPath, ['/c', 'echo', '%APPDATA%']);
        appDataWin =
          extractWindowsPath(`${result.stdout}\n${result.stderr}`) ?? '';
      } else {
        const result = await runCommand(cmdPath, [
          '-NoProfile',
          '-Command',
          '$env:APPDATA',
        ]);
        appDataWin =
          extractWindowsPath(`${result.stdout}\n${result.stderr}`) ?? '';
      }
    } catch {
      appDataWin = '';
    }

    if (!appDataWin) {
      let userProfileWin = '';
      try {
        if (cmdPath.endsWith('cmd.exe')) {
          const result = await runCommand(cmdPath, ['/c', 'echo', '%USERPROFILE%']);
          userProfileWin =
            extractWindowsPath(`${result.stdout}\n${result.stderr}`) ?? '';
        } else {
          const result = await runCommand(cmdPath, [
            '-NoProfile',
            '-Command',
            '$env:USERPROFILE',
          ]);
          userProfileWin =
            extractWindowsPath(`${result.stdout}\n${result.stderr}`) ?? '';
        }
      } catch {
        userProfileWin = '';
      }
      if (userProfileWin) {
        appDataWin = `${userProfileWin}\\AppData\\Roaming`;
      }
    }
  }

  return appDataWin ? winToWslPath(appDataWin) : null;
}

async function getWindowsLocalAppDataWsl(): Promise<string | null> {
  if (process.platform !== 'linux') {
    return null;
  }
  const roaming = await getWindowsAppDataWsl();
  if (!roaming) {
    return null;
  }
  if (roaming.includes('/AppData/Roaming')) {
    return roaming.replace('/AppData/Roaming', '/AppData/Local');
  }
  if (roaming.includes('/AppData/Local')) {
    return roaming;
  }
  return null;
}

async function getWindowsHooksTargetsFromWsl(): Promise<string[]> {
  if (process.platform !== 'linux') {
    return [];
  }
  const remoteName = vscode.env.remoteName ?? '';
  const isWslEnv =
    remoteName.startsWith('wsl') ||
    Boolean(process.env.WSL_DISTRO_NAME) ||
    os.release().toLowerCase().includes('microsoft');
  if (!isWslEnv) {
    return [];
  }

  const targets: string[] = [];
  const appDataWsl = await getWindowsAppDataWsl();
  if (appDataWsl) {
    targets.push(path.join(appDataWsl, 'Cursor', 'User', 'hooks.json'));
  }

  const programDataWsl = winToWslPath('C:\\\\ProgramData');
  if (programDataWsl) {
    const programDataHooks = path.join(programDataWsl, 'Cursor', 'hooks.json');
    try {
      await fs.stat(path.dirname(programDataHooks));
      targets.push(programDataHooks);
    } catch {
      // ignore
    }
  }

  if (targets.length === 0) {
    try {
      const usersDir = '/mnt/c/Users';
      const entries = await fs.readdir(usersDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const candidate = path.join(
          usersDir,
          entry.name,
          'AppData',
          'Roaming',
          'Cursor',
          'User',
          'hooks.json',
        );
        try {
          await fs.stat(path.dirname(candidate));
          targets.push(candidate);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  return Array.from(new Set(targets));
}

async function runHookRunner(
  runnerCommand: string,
  payload: Record<string, unknown>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(runnerCommand, {
      shell: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    proc.stdin.write(JSON.stringify(payload));
    proc.stdin.end();
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', (err) => {
      reject(err);
    });
    proc.on('close', (code) => {
      if (code && code !== 0) {
        reject(new Error(`Hook runner exited with ${code}: ${stderr.trim()}`));
        return;
      }
      if (stderr.trim().length > 0) {
        console.warn('Hook runner stderr:', stderr);
      }
      resolve();
    });
  });
}

async function runPromptCaptureProbe(
  dataDir: string,
  label: 'beforeSubmitPrompt' | 'afterAgentResponse',
  timeoutMs = 10000,
): Promise<{ fired: boolean; logPath: string; seenEvent?: string }> {
  const probeLogPath = path.join(dataDir, 'state', 'probe.log');
  await fs.mkdir(path.dirname(probeLogPath), { recursive: true });
  await fs.writeFile(
    probeLogPath,
    `Probe start: ${new Date().toISOString()} (${label})\n`,
    'utf8',
  );

  const initial = await readLastEventRecord(dataDir);
  let lastTs = initial?.ts ?? '';
  let seenEvent: string | undefined;
  const start = Date.now();
  const maxTime = start + timeoutMs;
  let fired = false;

  while (Date.now() < maxTime) {
    const next = await readLastEventRecord(dataDir);
    if (next?.ts && next.ts !== lastTs) {
      lastTs = next.ts;
      seenEvent = next.hook_event_name ?? 'unknown';
      if (next.hook_event_name === label) {
        fired = true;
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  await fs.appendFile(
    probeLogPath,
    `Probe ${label}: ${fired ? 'fired' : 'no fire'} (${Math.round(
      (Date.now() - start) / 1000,
    )}s)${seenEvent ? `, last seen: ${seenEvent}` : ''}\n`,
    'utf8',
  );

  return { fired, logPath: probeLogPath, seenEvent };
}

type AiServicePrompt = {
  text?: string;
  commandType?: number;
};

type AiServiceGeneration = {
  unixMs?: number;
  generationUUID?: string;
  type?: string;
  textDescription?: string;
};

type AiServiceData = {
  prompts: AiServicePrompt[];
  generations: AiServiceGeneration[];
};

type AiServiceState = {
  promptCount: number;
  generationCount: number;
  workspaceId?: string;
  lastCaptureAt?: string;
  preferredWorkspaceId?: string;
  preferredSource?: string;
};

let sqlJsPromise: Promise<any> | null = null;
let aiServiceStorageCache:
  | { dbPath: string; workspaceId: string; source: string }
  | null = null;
let aiServiceStorageCheckedAt = 0;

async function getSqlJs(extensionPath: string) {
  if (!sqlJsPromise) {
    sqlJsPromise = initSqlJs({
      locateFile: (file: string) => path.join(extensionPath, 'dist', file),
    });
  }
  return sqlJsPromise;
}

async function readAiServiceData(
  dbPath: string,
  extensionPath: string,
): Promise<AiServiceData> {
  try {
    const raw = await fs.readFile(dbPath);
    const SQL = await getSqlJs(extensionPath);
    const db = new SQL.Database(new Uint8Array(raw));
    const result = db.exec(
      "select key, value from ItemTable where key in ('aiService.prompts','aiService.generations')",
    );
    db.close();
    const data: AiServiceData = { prompts: [], generations: [] };
    for (const table of result) {
      const keyIdx = table.columns.indexOf('key');
      const valueIdx = table.columns.indexOf('value');
      if (keyIdx < 0 || valueIdx < 0) {
        continue;
      }
      for (const row of table.values) {
        const key = row[keyIdx] as string;
        const value = row[valueIdx] as string;
        if (!value) {
          continue;
        }
        try {
          const parsed = JSON.parse(value) as unknown;
          if (key === 'aiService.prompts' && Array.isArray(parsed)) {
            data.prompts = parsed as AiServicePrompt[];
          }
          if (key === 'aiService.generations' && Array.isArray(parsed)) {
            data.generations = parsed as AiServiceGeneration[];
          }
        } catch {
          continue;
        }
      }
    }
    return data;
  } catch {
    return { prompts: [], generations: [] };
  }
}

async function readAiServiceSizes(
  dbPath: string,
  extensionPath: string,
): Promise<{ promptsSize: number | null; generationsSize: number | null }> {
  try {
    const raw = await fs.readFile(dbPath);
    const SQL = await getSqlJs(extensionPath);
    const db = new SQL.Database(new Uint8Array(raw));
    const result = db.exec(
      "select key, length(value) as len from ItemTable where key in ('aiService.prompts','aiService.generations')",
    );
    db.close();
    let promptsSize: number | null = null;
    let generationsSize: number | null = null;
    for (const table of result) {
      const keyIdx = table.columns.indexOf('key');
      const lenIdx = table.columns.indexOf('len');
      if (keyIdx < 0 || lenIdx < 0) {
        continue;
      }
      for (const row of table.values) {
        const key = row[keyIdx] as string;
        const len = row[lenIdx] as number;
        if (key === 'aiService.prompts') {
          promptsSize = len;
        } else if (key === 'aiService.generations') {
          generationsSize = len;
        }
      }
    }
    return { promptsSize, generationsSize };
  } catch {
    return { promptsSize: null, generationsSize: null };
  }
}

async function readKeyLengths(
  dbPath: string,
  extensionPath: string,
  patterns: RegExp[] | null,
): Promise<Map<string, number>> {
  const results = new Map<string, number>();
  try {
    const raw = await fs.readFile(dbPath);
    const SQL = await getSqlJs(extensionPath);
    const db = new SQL.Database(new Uint8Array(raw));
    const query = db.exec(
      'select key, length(value) as len from ItemTable',
    );
    db.close();
    for (const table of query) {
      const keyIdx = table.columns.indexOf('key');
      const lenIdx = table.columns.indexOf('len');
      if (keyIdx < 0 || lenIdx < 0) {
        continue;
      }
      for (const row of table.values) {
        const key = row[keyIdx] as string;
        const len = row[lenIdx] as number;
        if (!key) {
          continue;
        }
        if (!patterns || patterns.some((pattern) => pattern.test(key))) {
          results.set(key, len);
        }
      }
    }
  } catch {
    // ignore
  }
  return results;
}

async function readKeysLike(
  dbPath: string,
  extensionPath: string,
  patterns: string[],
): Promise<Array<{ key: string; len: number }>> {
  const hits: Array<{ key: string; len: number }> = [];
  if (patterns.length === 0) {
    return hits;
  }
  try {
    const raw = await fs.readFile(dbPath);
    const SQL = await getSqlJs(extensionPath);
    const db = new SQL.Database(new Uint8Array(raw));
    const where = patterns.map(() => 'key LIKE ?').join(' OR ');
    const stmt = db.prepare(
      `select key, length(value) as len from ItemTable where ${where}`,
    );
    stmt.bind(patterns);
    while (stmt.step()) {
      const row = stmt.getAsObject() as { key?: string; len?: number };
      if (row.key && typeof row.len === 'number') {
        hits.push({ key: row.key, len: row.len });
      }
    }
    stmt.free();
    db.close();
  } catch {
    // ignore
  }
  return hits;
}

async function readAiServiceState(dataDir: string): Promise<AiServiceState | null> {
  const statePath = path.join(dataDir, 'state', 'ai-service.json');
  try {
    const raw = await fs.readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw) as AiServiceState;
    if (!parsed || typeof parsed.promptCount !== 'number') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function writeAiServiceState(
  dataDir: string,
  state: AiServiceState,
): Promise<void> {
  const statePath = path.join(dataDir, 'state', 'ai-service.json');
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(statePath, JSON.stringify(state, null, 2), 'utf8');
}

function normalizeWorkspaceRef(value: string): string {
  try {
    const uri = vscode.Uri.parse(value);
    if (uri.scheme === 'file' || uri.scheme === 'vscode-remote') {
      return uri.path.replace(/\\/g, '/').toLowerCase();
    }
  } catch {
    // fall through to raw normalization
  }
  return value.replace(/\\/g, '/').toLowerCase();
}

async function findBackgroundComposerDb(): Promise<{
  dbPath: string;
  workspaceId: string;
  source: string;
} | null> {
  const roots = await getWorkspaceStorageRoots();
  let latest: { dbPath: string; workspaceId: string; mtime: number } | null = null;
  for (const root of roots) {
    let entries: Array<string | { name: string }> = [];
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries as Array<{ name: string; isDirectory?: () => boolean }>) {
      if (entry.isDirectory && !entry.isDirectory()) {
        continue;
      }
      const dirName = entry.name ?? entry;
      const workspaceJson = path.join(root, dirName, 'workspace.json');
      try {
        const raw = await fs.readFile(workspaceJson, 'utf8');
        const parsed = JSON.parse(raw) as { folder?: string };
        const ref = parsed.folder ?? '';
        if (!ref.startsWith('vscode-remote://background-composer')) {
          continue;
        }
        const dbPath = path.join(root, dirName, 'state.vscdb');
        const stat = await fs.stat(dbPath);
        if (!latest || stat.mtimeMs > latest.mtime) {
          latest = { dbPath, workspaceId: dirName, mtime: stat.mtimeMs };
        }
      } catch {
        // ignore
      }
    }
  }

  if (latest) {
    return {
      dbPath: latest.dbPath,
      workspaceId: latest.workspaceId,
      source: 'background-composer',
    };
  }
  return null;
}

async function getWorkspaceStorageRoots(): Promise<string[]> {
  const roots = new Set<string>();
  const home = os.homedir();
  roots.add(path.join(home, '.cursor-server', 'data', 'User', 'workspaceStorage'));
  roots.add(path.join(home, '.config', 'Cursor', 'User', 'workspaceStorage'));
  roots.add(path.join(home, '.cursor', 'workspaceStorage'));

  if (process.platform === 'win32') {
    const wslInfo = getWslInfoFromWorkspace();
    if (wslInfo) {
      const wslParts = wslInfo.homePath.replace(/^\/+/, '').split('/');
      const uncRoot = path.win32.join(
        '\\\\wsl$\\',
        wslInfo.distro,
        ...wslParts,
        '.cursor-server',
        'data',
        'User',
        'workspaceStorage',
      );
      roots.add(uncRoot);
      const uncLocalhostRoot = path.win32.join(
        '\\\\wsl.localhost\\',
        wslInfo.distro,
        ...wslParts,
        '.cursor-server',
        'data',
        'User',
        'workspaceStorage',
      );
      roots.add(uncLocalhostRoot);
    }
  }

  const appDataWsl = await getWindowsAppDataWsl();
  if (appDataWsl) {
    roots.add(path.join(appDataWsl, 'Cursor', 'User', 'workspaceStorage'));
  }

  if (process.platform === 'linux') {
    try {
      const usersDir = '/mnt/c/Users';
      const entries = await fs.readdir(usersDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const candidate = path.join(
          usersDir,
          entry.name,
          'AppData',
          'Roaming',
          'Cursor',
          'User',
          'workspaceStorage',
        );
        try {
          const stat = await fs.stat(candidate);
          if (stat.isDirectory()) {
            roots.add(candidate);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  const existing: string[] = [];
  for (const root of roots) {
    try {
      const stat = await fs.stat(root);
      if (stat.isDirectory()) {
        existing.push(root);
      }
    } catch {
      // ignore
    }
  }

  return existing;
}

async function getWorkspaceStorageRootsQuick(): Promise<string[]> {
  const roots = new Set<string>();
  const home = os.homedir();
  roots.add(path.join(home, '.cursor-server', 'data', 'User', 'workspaceStorage'));
  roots.add(path.join(home, '.config', 'Cursor', 'User', 'workspaceStorage'));
  roots.add(path.join(home, '.cursor', 'workspaceStorage'));

  const existing: string[] = [];
  for (const root of roots) {
    try {
      const stat = await fs.stat(root);
      if (stat.isDirectory()) {
        existing.push(root);
      }
    } catch {
      // ignore
    }
  }
  return existing;
}

async function getGlobalStorageRoots(): Promise<string[]> {
  const roots = new Set<string>();
  const home = os.homedir();
  roots.add(path.join(home, '.cursor-server', 'data', 'User', 'globalStorage'));
  roots.add(path.join(home, '.config', 'Cursor', 'User', 'globalStorage'));
  roots.add(path.join(home, '.cursor', 'globalStorage'));

  if (process.platform === 'win32') {
    const wslInfo = getWslInfoFromWorkspace();
    if (wslInfo) {
      const wslParts = wslInfo.homePath.replace(/^\/+/, '').split('/');
      const uncRoot = path.win32.join(
        '\\\\wsl$\\',
        wslInfo.distro,
        ...wslParts,
        '.cursor-server',
        'data',
        'User',
        'globalStorage',
      );
      roots.add(uncRoot);
      const uncLocalhostRoot = path.win32.join(
        '\\\\wsl.localhost\\',
        wslInfo.distro,
        ...wslParts,
        '.cursor-server',
        'data',
        'User',
        'globalStorage',
      );
      roots.add(uncLocalhostRoot);
    }
  }

  const appDataWsl = await getWindowsAppDataWsl();
  if (appDataWsl) {
    roots.add(path.join(appDataWsl, 'Cursor', 'User', 'globalStorage'));
  }

  if (process.platform === 'linux') {
    try {
      const usersDir = '/mnt/c/Users';
      const entries = await fs.readdir(usersDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const candidate = path.join(
          usersDir,
          entry.name,
          'AppData',
          'Roaming',
          'Cursor',
          'User',
          'globalStorage',
        );
        try {
          const stat = await fs.stat(candidate);
          if (stat.isDirectory()) {
            roots.add(candidate);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  const existing: string[] = [];
  for (const root of roots) {
    try {
      const stat = await fs.stat(root);
      if (stat.isDirectory()) {
        existing.push(root);
      }
    } catch {
      // ignore
    }
  }

  return existing;
}

function getWslInfoFromWorkspace():
  | { distro: string; homePath: string }
  | null {
  const workspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri;
  if (!workspaceUri) {
    return null;
  }
  const raw = decodeURIComponent(workspaceUri.toString(true));
  const match = raw.match(/^vscode-remote:\/\/wsl\+([^/]+)(\/.*)$/);
  if (!match) {
    return null;
  }
  const distro = match[1];
  const remotePath = match[2];
  const homeMatch = remotePath.match(/^\/home\/[^/]+/);
  if (!homeMatch) {
    return { distro, homePath: '/home' };
  }
  return { distro, homePath: homeMatch[0] };
}

type WorkspaceStorageEntry = {
  dbPath: string;
  workspaceId: string;
  ref?: string | null;
  source: string;
  mtimeMs?: number;
};

async function listWorkspaceStorageEntries(
  rootsOverride?: string[],
): Promise<WorkspaceStorageEntry[]> {
  const roots = rootsOverride ?? (await getWorkspaceStorageRoots());
  const entries: WorkspaceStorageEntry[] = [];
  for (const root of roots) {
    let dirs: Array<string | { name: string }> = [];
    try {
      dirs = await fs.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dir of dirs as Array<{ name: string; isDirectory?: () => boolean }>) {
      if (dir.isDirectory && !dir.isDirectory()) {
        continue;
      }
      const workspaceId = dir.name ?? dir;
      const dbPath = path.join(root, workspaceId, 'state.vscdb');
      try {
        const stat = await fs.stat(dbPath);
        let ref: string | null = null;
        const workspaceJson = path.join(root, workspaceId, 'workspace.json');
        try {
          const raw = await fs.readFile(workspaceJson, 'utf8');
          const parsed = JSON.parse(raw) as { folder?: string; workspace?: string };
          ref = parsed.folder ?? parsed.workspace ?? null;
        } catch {
          ref = null;
        }
        const source =
          ref && ref.startsWith('vscode-remote://background-composer')
            ? 'background-composer'
            : 'workspace';
        entries.push({
          dbPath,
          workspaceId,
          ref,
          source,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // ignore missing db
      }
    }
  }
  return entries;
}

async function findWorkspaceStorageDbById(
  workspaceId: string,
): Promise<{ dbPath: string; workspaceId: string; source: string } | null> {
  const roots = await getWorkspaceStorageRoots();
  for (const root of roots) {
    const dbPath = path.join(root, workspaceId, 'state.vscdb');
    try {
      await fs.stat(dbPath);
      return { dbPath, workspaceId, source: 'preferred' };
    } catch {
      // ignore
    }
  }
  return null;
}

async function resolveWorkspaceStorageDb(
  rootsOverride?: string[],
): Promise<{
  dbPath: string;
  workspaceId: string;
  source: string;
} | null> {
  const workspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri;
  const target = workspaceUri ? normalizeWorkspaceRef(workspaceUri.toString(true)) : '';
  const roots = rootsOverride ?? (await getWorkspaceStorageRoots());

  for (const root of roots) {
    let entries: Array<string | { name: string }> = [];
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries as Array<{ name: string; isDirectory?: () => boolean }>) {
      if (entry.isDirectory && !entry.isDirectory()) {
        continue;
      }
      const dirName = entry.name ?? entry;
      const workspaceJson = path.join(root, dirName, 'workspace.json');
      try {
        const raw = await fs.readFile(workspaceJson, 'utf8');
        const parsed = JSON.parse(raw) as { folder?: string; workspace?: string };
        const ref = parsed.folder ?? parsed.workspace;
        if (!ref) {
          continue;
        }
        if (target && normalizeWorkspaceRef(ref) === target) {
          const dbPath = path.join(root, dirName, 'state.vscdb');
          return { dbPath, workspaceId: dirName, source: 'workspace' };
        }
      } catch {
        // ignore
      }
    }
  }

  return await findBackgroundComposerDb();
}

async function getAiServiceStorage(
  extensionPath: string,
  dataDir?: string,
  force = false,
): Promise<{ dbPath: string; workspaceId: string; source: string } | null> {
  const now = Date.now();
  if (!force && aiServiceStorageCache && now - aiServiceStorageCheckedAt < 30000) {
    return aiServiceStorageCache;
  }
  aiServiceStorageCheckedAt = now;
  const persisted = dataDir ? await readAiServiceState(dataDir) : null;
  if (persisted?.preferredWorkspaceId) {
    const preferred = await findWorkspaceStorageDbById(
      persisted.preferredWorkspaceId,
    );
    if (preferred) {
      aiServiceStorageCache = {
        ...preferred,
        source: persisted.preferredSource ?? preferred.source,
      };
      return aiServiceStorageCache;
    }
  }
  const primary = await resolveWorkspaceStorageDb();
  if (!primary) {
    aiServiceStorageCache = null;
    return null;
  }
  if (primary.source === 'workspace') {
    const primaryData = await readAiServiceData(primary.dbPath, extensionPath);
    if (primaryData.prompts.length > 0 || primaryData.generations.length > 0) {
      aiServiceStorageCache = primary;
      return primary;
    }
    const background = await findBackgroundComposerDb();
    if (background) {
      const backgroundData = await readAiServiceData(background.dbPath, extensionPath);
      if (backgroundData.prompts.length > 0 || backgroundData.generations.length > 0) {
        aiServiceStorageCache = background;
        return background;
      }
    }
  }
  aiServiceStorageCache = primary;
  return aiServiceStorageCache;
}

function buildTextPreview(
  text: string,
  settings: RedactionSettings,
): { text: string; length: number; truncated: boolean } {
  const redacted = redactString(text, [], settings);
  return {
    text: redacted,
    length: redacted.length,
    truncated: redacted.length !== text.length,
  };
}

const PASSIVE_CONVERSATION_BUCKET_MS = 10 * 60 * 1000;
const PASSIVE_READ_THROTTLE_MS = 15 * 1000;

function toEventPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

function buildAmbientConversationId(
  workspaceRoot: string | undefined,
  timestampMs: number,
): string {
  const rootToken = workspaceRoot
    ? workspaceRoot
        .replace(/[:.]/g, '')
        .replace(/[^a-zA-Z0-9_-]/g, '-')
        .slice(-24) || 'workspace'
    : 'global';
  const bucket = Math.floor(timestampMs / PASSIVE_CONVERSATION_BUCKET_MS);
  return `ambient-${rootToken}-${bucket}`;
}

function shouldTrackDocument(doc: vscode.TextDocument): boolean {
  if (doc.isUntitled || doc.uri.scheme !== 'file' || !doc.uri.fsPath) {
    return false;
  }
  const normalized = doc.uri.fsPath.replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('/.git/')) {
    return false;
  }
  return true;
}

function toWorkspaceRelativePath(
  workspaceRoot: string | undefined,
  absolutePath: string,
): string {
  if (!workspaceRoot) {
    return toEventPath(absolutePath);
  }
  const relative = path.relative(workspaceRoot, absolutePath);
  if (!relative || relative.startsWith('..')) {
    return toEventPath(absolutePath);
  }
  return toEventPath(relative);
}

async function appendSyntheticEvent(
  dataDir: string,
  event: NormalizedHookEvent,
): Promise<void> {
  const conversationId = event.conversation_id || 'aiService';
  const threadDir = path.join(dataDir, 'threads', conversationId);
  await fs.mkdir(threadDir, { recursive: true });
  const eventsPath = path.join(threadDir, 'events.jsonl');
  await fs.appendFile(eventsPath, `${JSON.stringify(event)}\n`, 'utf8');
  const lastEventPath = path.join(dataDir, 'state', 'last-event.json');
  await fs.mkdir(path.dirname(lastEventPath), { recursive: true });
  await fs.writeFile(
    lastEventPath,
    JSON.stringify(
      {
        ts: event.ts,
        hook_event_name: event.hook_event_name,
        conversation_id: event.conversation_id,
      },
      null,
      2,
    ),
    'utf8',
  );
  if (event.hook_event_name === 'afterAgentResponse') {
    const lastAgentPath = path.join(dataDir, 'state', 'last-agent-event.json');
    await fs.mkdir(path.dirname(lastAgentPath), { recursive: true });
    await fs.writeFile(
      lastAgentPath,
      JSON.stringify(
        {
          ts: event.ts,
          hook_event_name: event.hook_event_name,
          conversation_id: event.conversation_id,
        },
        null,
        2,
      ),
      'utf8',
    );
  }
}

function startPassiveSignalCapture(
  context: vscode.ExtensionContext,
  dataDir: string,
  onEvent: () => void,
): vscode.Disposable {
  const redactionSettings = getRedactionSettings();
  const pendingDocDeltas = new Map<
    string,
    { editsCount: number; charsAdded: number; charsRemoved: number }
  >();
  const recentReads = new Map<string, number>();
  const terminalConversations = new WeakMap<vscode.Terminal, string>();
  const disposables: vscode.Disposable[] = [];

  const appendEvent = async (event: NormalizedHookEvent) => {
    try {
      await appendSyntheticEvent(dataDir, event);
      onEvent();
    } catch {
      // ignore passive capture failures
    }
  };

  const appendDocumentEvent = async (
    doc: vscode.TextDocument,
    eventBuilder: (
      workspaceRoot: string | undefined,
      relativePath: string,
      timestamp: Date,
    ) => NormalizedHookEvent,
  ) => {
    const timestamp = new Date();
    const workspaceRoot = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath;
    const relativePath = toWorkspaceRelativePath(workspaceRoot, doc.uri.fsPath);
    const base = eventBuilder(workspaceRoot, relativePath, timestamp);
    const conversationId = buildAmbientConversationId(
      workspaceRoot,
      timestamp.getTime(),
    );
    await appendEvent({
      ...base,
      conversation_id: conversationId,
      ts: timestamp.toISOString(),
      workspace_roots: workspaceRoot ? [workspaceRoot] : [],
    });
  };

  disposables.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      const doc = event.document;
      if (!shouldTrackDocument(doc) || event.contentChanges.length === 0) {
        return;
      }
      const key = doc.uri.toString(true);
      const current = pendingDocDeltas.get(key) ?? {
        editsCount: 0,
        charsAdded: 0,
        charsRemoved: 0,
      };
      for (const change of event.contentChanges) {
        current.editsCount += 1;
        current.charsAdded += change.text.length;
        current.charsRemoved += Math.max(change.rangeLength, 0);
      }
      pendingDocDeltas.set(key, current);
    }),
  );

  disposables.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (!shouldTrackDocument(doc)) {
        return;
      }
      void appendDocumentEvent(doc, (workspaceRoot, relativePath) => {
        const key = doc.uri.toString(true);
        const delta = pendingDocDeltas.get(key);
        pendingDocDeltas.delete(key);
        const editsCount = delta?.editsCount ?? 1;
        const charsAdded = delta?.charsAdded ?? 0;
        const charsRemoved = delta?.charsRemoved ?? 0;
        const inferred = `Edited ${relativePath}`;
        return {
          hook_event_name: 'afterFileEdit',
          file_edit: {
            file_path: toEventPath(doc.uri.fsPath),
            edits_count: editsCount,
            chars_added: charsAdded,
            chars_removed: charsRemoved,
          },
          prompt: buildTextPreview(inferred, redactionSettings),
          conversation_id: '',
        };
      });
    }),
  );

  disposables.push(
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (!shouldTrackDocument(doc)) {
        return;
      }
      const now = Date.now();
      const key = doc.uri.toString(true);
      const previous = recentReads.get(key) ?? 0;
      if (now - previous < PASSIVE_READ_THROTTLE_MS) {
        return;
      }
      recentReads.set(key, now);
      void appendDocumentEvent(doc, (_workspaceRoot, relativePath) => {
        const inferred = `Opened ${relativePath}`;
        return {
          hook_event_name: 'beforeReadFile',
          file_read: { file_path: toEventPath(doc.uri.fsPath) },
          prompt: buildTextPreview(inferred, redactionSettings),
          conversation_id: '',
        };
      });
    }),
  );

  disposables.push(
    vscode.window.onDidStartTerminalShellExecution((shellEvent: unknown) => {
      const eventRecord = shellEvent as {
        execution?: {
          commandLine?: { value?: string } | string;
          terminal?: vscode.Terminal;
        };
      };
      const commandLine = eventRecord.execution?.commandLine;
      const command =
        typeof commandLine === 'string'
          ? commandLine
          : typeof commandLine?.value === 'string'
            ? commandLine.value
            : '';
      if (!command.trim()) {
        return;
      }
      const timestamp = new Date();
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const conversationId = buildAmbientConversationId(
        workspaceRoot,
        timestamp.getTime(),
      );
      const terminal = eventRecord.execution?.terminal;
      if (terminal) {
        terminalConversations.set(terminal, conversationId);
      }
      void appendEvent({
        hook_event_name: 'beforeShellExecution',
        conversation_id: conversationId,
        ts: timestamp.toISOString(),
        workspace_roots: workspaceRoot ? [workspaceRoot] : [],
        command: buildTextPreview(command, redactionSettings),
        prompt: buildTextPreview(`Shell: ${command}`, redactionSettings),
      });
    }),
  );

  disposables.push(
    vscode.window.onDidEndTerminalShellExecution((shellEvent: unknown) => {
      const eventRecord = shellEvent as {
        execution?: { terminal?: vscode.Terminal };
        exitCode?: number;
      };
      const terminal = eventRecord.execution?.terminal;
      const conversationId = terminal
        ? terminalConversations.get(terminal)
        : undefined;
      if (!conversationId) {
        return;
      }
      const timestamp = new Date();
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      const status =
        typeof eventRecord.exitCode === 'number' && eventRecord.exitCode !== 0
          ? `shell_exit_${eventRecord.exitCode}`
          : 'shell_exit_ok';
      void appendEvent({
        hook_event_name: 'stop',
        conversation_id: conversationId,
        ts: timestamp.toISOString(),
        workspace_roots: workspaceRoot ? [workspaceRoot] : [],
        status,
        loop_count: 1,
      });
    }),
  );

  return new vscode.Disposable(() => {
    for (const disposable of disposables) {
      disposable.dispose();
    }
    pendingDocDeltas.clear();
    recentReads.clear();
  });
}

function startHooksWatchdog(
  context: vscode.ExtensionContext,
  options: {
    dataDir: string;
    getHooksTargets: () => Promise<{ primary: string; targets: string[] }>;
    getExtraTargets: () => string[];
    getServiceTargets: () => string[];
    getExpectedCommand: () => string;
    legacyCommands: string[];
    refreshHooksServiceInfo: () => Promise<void>;
    outputChannel: vscode.OutputChannel;
    onRepaired: () => Promise<void>;
  },
): vscode.Disposable {
  let active = false;

  const tick = async () => {
    if (active) {
      return;
    }
    active = true;
    try {
      await options.refreshHooksServiceInfo();
      const setup = await readSetupRecord(options.dataDir);
      if (!setup.lastInstallAt || setup.restartRequired) {
        return;
      }

      const hooksTargets = await options.getHooksTargets();
      const workspaceTargets = getWorkspaceHooksPaths();
      const candidates = Array.from(
        new Set([
          ...(setup.hookPaths ?? []),
          hooksTargets.primary,
          ...workspaceTargets,
          ...options.getServiceTargets(),
          ...options.getExtraTargets(),
        ]),
      );
      if (candidates.length === 0) {
        return;
      }

      const expectedCommand = options.getExpectedCommand();
      let repaired = 0;
      for (const target of candidates) {
        const config = await readHooksConfig(target);
        if (!config.raw || config.error === 'invalid_json') {
          continue;
        }
        const installed = await areHooksInstalled(target, expectedCommand);
        if (installed) {
          continue;
        }
        await installHooks({
          hooksPath: target,
          dataDir: options.dataDir,
          runnerCommand: expectedCommand,
          ignoreCommands: options.legacyCommands,
        });
        repaired += 1;
      }

      if (repaired > 0) {
        setup.lastInstallAt = new Date().toISOString();
        setup.lastError = undefined;
        setup.hookPaths = candidates;
        await writeSetupRecord(options.dataDir, setup);
        options.outputChannel.appendLine(
          `Hooks watchdog repaired ${repaired} hook target(s).`,
        );
        await options.onRepaired();
      }
    } catch {
      // keep watchdog best-effort
    } finally {
      active = false;
    }
  };

  const interval = setInterval(() => {
    void tick();
  }, 30000);
  void tick();

  return new vscode.Disposable(() => {
    clearInterval(interval);
  });
}

async function runAiServiceProbe(
  context: vscode.ExtensionContext,
  dataDir: string,
  timeoutMs = 45000,
  options?: { quick?: boolean },
): Promise<{ fired: boolean; logPath: string }> {
  const probeLogPath = path.join(dataDir, 'state', 'probe.log');
  await fs.mkdir(path.dirname(probeLogPath), { recursive: true });
  await fs.writeFile(
    probeLogPath,
    `Probe start: ${new Date().toISOString()} (aiService)\n`,
    'utf8',
  );

  const roots = await getWorkspaceStorageRoots();
  const scanRoots = options?.quick
    ? roots.filter((root) => !root.startsWith('/mnt/'))
    : roots;
  await fs.appendFile(
    probeLogPath,
    `Probe aiService: workspaceStorageRoots=${scanRoots.length}\n`,
    'utf8',
  );
  if (options?.quick && scanRoots.length !== roots.length) {
    await fs.appendFile(
      probeLogPath,
      `Probe aiService: quick mode filtered roots=${roots.length - scanRoots.length}\n`,
      'utf8',
    );
  }
  for (const root of scanRoots) {
    await fs.appendFile(
      probeLogPath,
      `Probe aiService: root=${root}\n`,
      'utf8',
    );
  }

  const entries = await listWorkspaceStorageEntries(scanRoots);
  if (!entries.length) {
    await fs.appendFile(
      probeLogPath,
      'Probe aiService: no workspaceStorage entries found\n',
      'utf8',
    );
    return { fired: false, logPath: probeLogPath };
  }

  const workspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri;
  const target = workspaceUri ? normalizeWorkspaceRef(workspaceUri.toString(true)) : '';
  const candidates = new Map<string, WorkspaceStorageEntry>();
  let workspaceMatch: WorkspaceStorageEntry | null = null;
  const keyPatterns = [
    /ai/i,
    /chat/i,
    /conversation/i,
    /composer/i,
    /assistant/i,
    /cursor/i,
    /aichat/i,
    /copilot/i,
    /prompt/i,
    /generation/i,
  ];
  const preferred = await readAiServiceState(dataDir);
  if (preferred?.preferredWorkspaceId) {
    const preferredEntry = entries.find(
      (entry) => entry.workspaceId === preferred.preferredWorkspaceId,
    );
    if (preferredEntry) {
      candidates.set(preferredEntry.workspaceId, preferredEntry);
    }
  }

  if (target) {
    const match = entries.find(
      (entry) => entry.ref && normalizeWorkspaceRef(entry.ref) === target,
    );
    if (match) {
      workspaceMatch = match;
      candidates.set(match.workspaceId, match);
    }
  }

  const background = entries
    .filter((entry) => entry.source === 'background-composer')
    .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))[0];
  if (background) {
    candidates.set(background.workspaceId, background);
  }

  if (!options?.quick) {
    const entriesWithAiService: WorkspaceStorageEntry[] = [];
    for (const entry of entries) {
      const sizes = await readAiServiceSizes(entry.dbPath, context.extensionPath);
      if (sizes.promptsSize !== null || sizes.generationsSize !== null) {
        entriesWithAiService.push(entry);
      }
    }
    for (const entry of entriesWithAiService) {
      candidates.set(entry.workspaceId, entry);
    }
  }

  const recentLimit = options?.quick ? 5 : 12;
  const recent = entries
    .slice()
    .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))
    .slice(0, recentLimit);
  for (const entry of recent) {
    candidates.set(entry.workspaceId, entry);
  }

  const candidateList = Array.from(candidates.values());
  if (!candidateList.length) {
    await fs.appendFile(
      probeLogPath,
      'Probe aiService: no candidates resolved\n',
      'utf8',
    );
    return { fired: false, logPath: probeLogPath };
  }

  await fs.appendFile(
    probeLogPath,
    `Probe aiService: candidates=${candidateList.length}\n`,
    'utf8',
  );

  const baseline = new Map<
    string,
    {
      promptsSize: number | null;
      generationsSize: number | null;
      entry: WorkspaceStorageEntry;
      mtimeMs: number | null;
    }
  >();
  for (const entry of candidateList) {
    const sizes = await readAiServiceSizes(entry.dbPath, context.extensionPath);
    let mtimeMs: number | null = null;
    try {
      mtimeMs = (await fs.stat(entry.dbPath)).mtimeMs;
    } catch {
      mtimeMs = null;
    }
    baseline.set(entry.workspaceId, {
      promptsSize: sizes.promptsSize,
      generationsSize: sizes.generationsSize,
      entry,
      mtimeMs,
    });
  }

  const start = Date.now();
  let fired = false;
  let firedEntry: WorkspaceStorageEntry | null = null;
  let mtimeLeader: WorkspaceStorageEntry | null = null;
  const deepProbeTargets: WorkspaceStorageEntry[] = [];
  const deepProbeBaseline = new Map<string, Map<string, number>>();
  const deepProbeBaselineAll = new Map<string, Map<string, number>>();

  if (!options?.quick) {
    if (workspaceMatch) {
      deepProbeTargets.push(workspaceMatch);
    }
    for (const entry of recent.slice(0, 3)) {
      if (
        !deepProbeTargets.find((existing) => existing.workspaceId === entry.workspaceId)
      ) {
        deepProbeTargets.push(entry);
      }
    }
    for (const entry of deepProbeTargets) {
      const snapshot = await readKeyLengths(
        entry.dbPath,
        context.extensionPath,
        keyPatterns,
      );
      deepProbeBaseline.set(entry.workspaceId, snapshot);
      if (entry.workspaceId === workspaceMatch?.workspaceId) {
        const allSnapshot = await readKeyLengths(
          entry.dbPath,
          context.extensionPath,
          null,
        );
        deepProbeBaselineAll.set(entry.workspaceId, allSnapshot);
      }
    }
  }

  while (Date.now() - start < timeoutMs) {
    for (const record of baseline.values()) {
      let nextMtimeMs: number | null = null;
      try {
        nextMtimeMs = (await fs.stat(record.entry.dbPath)).mtimeMs;
      } catch {
        nextMtimeMs = null;
      }
      if (
        record.mtimeMs !== null &&
        nextMtimeMs !== null &&
        nextMtimeMs <= record.mtimeMs
      ) {
        continue;
      }
      const next = await readAiServiceSizes(
        record.entry.dbPath,
        context.extensionPath,
      );
      if (
        next.promptsSize !== record.promptsSize ||
        next.generationsSize !== record.generationsSize
      ) {
        fired = true;
        firedEntry = record.entry;
        break;
      }
      record.promptsSize = next.promptsSize;
      record.generationsSize = next.generationsSize;
      record.mtimeMs = nextMtimeMs;
      if (!mtimeLeader || (nextMtimeMs ?? 0) > (mtimeLeader.mtimeMs ?? 0)) {
        mtimeLeader = record.entry;
      }
    }
    if (fired) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  await fs.appendFile(
    probeLogPath,
    `Probe aiService: ${fired ? 'fired' : 'no fire'} (${Math.round(
      (Date.now() - start) / 1000,
    )}s)\n`,
    'utf8',
  );

  if (fired && firedEntry) {
    await fs.appendFile(
      probeLogPath,
      `Probe aiService: matched ${firedEntry.workspaceId} (${firedEntry.source})\n`,
      'utf8',
    );
    aiServiceStorageCache = {
      dbPath: firedEntry.dbPath,
      workspaceId: firedEntry.workspaceId,
      source: firedEntry.source,
    };
    const nextState = preferred ?? {
      promptCount: 0,
      generationCount: 0,
    };
    if (nextState.preferredWorkspaceId !== firedEntry.workspaceId) {
      nextState.promptCount = 0;
      nextState.generationCount = 0;
    }
    nextState.workspaceId = firedEntry.workspaceId;
    nextState.preferredWorkspaceId = firedEntry.workspaceId;
    nextState.preferredSource = firedEntry.source;
    nextState.lastCaptureAt = new Date().toISOString();
    await writeAiServiceState(dataDir, nextState);
  } else if (workspaceMatch) {
    const sizes = await readAiServiceSizes(
      workspaceMatch.dbPath,
      context.extensionPath,
    );
    await fs.appendFile(
      probeLogPath,
      `Probe aiService: workspaceMatch=${workspaceMatch.workspaceId} promptsSize=${sizes.promptsSize} generationsSize=${sizes.generationsSize}\n`,
      'utf8',
    );
  }

  const recentEntries = candidateList
    .slice()
    .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))
    .slice(0, 5);
  if (recentEntries.length) {
    await fs.appendFile(
      probeLogPath,
      `Probe aiService: recentDbMtimeTop5\n`,
      'utf8',
    );
    for (const entry of recentEntries) {
      await fs.appendFile(
        probeLogPath,
        `- ${entry.workspaceId} mtime=${entry.mtimeMs ?? 'n/a'} ref=${entry.ref ?? 'n/a'}\n`,
        'utf8',
      );
    }
  }

  if (!fired && !options?.quick) {
    for (const entry of deepProbeTargets) {
      const before = deepProbeBaseline.get(entry.workspaceId) ?? new Map();
      const after = await readKeyLengths(
        entry.dbPath,
        context.extensionPath,
        keyPatterns,
      );
      const changes: Array<{ key: string; delta: number }> = [];
      for (const [key, afterLen] of after.entries()) {
        const beforeLen = before.get(key) ?? 0;
        if (afterLen !== beforeLen) {
          changes.push({ key, delta: afterLen - beforeLen });
        }
      }
      if (changes.length) {
        changes.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
        await fs.appendFile(
          probeLogPath,
          `Probe aiService: keyDiff ${entry.workspaceId} (${entry.ref ?? 'n/a'})\n`,
          'utf8',
        );
        for (const change of changes.slice(0, 20)) {
          await fs.appendFile(
            probeLogPath,
            `  ${change.key}: delta=${change.delta}\n`,
            'utf8',
          );
        }
      }
    }
  }

  if (!fired && workspaceMatch && !options?.quick) {
    const before = deepProbeBaselineAll.get(workspaceMatch.workspaceId) ?? new Map();
    const afterAll = await readKeyLengths(
      workspaceMatch.dbPath,
      context.extensionPath,
      null,
    );
    const changes: Array<{ key: string; delta: number }> = [];
    for (const [key, afterLen] of afterAll.entries()) {
      const beforeLen = before.get(key) ?? 0;
      if (afterLen !== beforeLen) {
        changes.push({ key, delta: afterLen - beforeLen });
      }
    }
    if (changes.length) {
      changes.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
      await fs.appendFile(
        probeLogPath,
        `Probe aiService: rawKeyDiff ${workspaceMatch.workspaceId} (${workspaceMatch.ref ?? 'n/a'})\n`,
        'utf8',
      );
      for (const change of changes.slice(0, 100)) {
        await fs.appendFile(
          probeLogPath,
          `  ${change.key}: delta=${change.delta}\n`,
          'utf8',
        );
      }
    } else {
      await fs.appendFile(
        probeLogPath,
        `Probe aiService: rawKeyDiff none for ${workspaceMatch.workspaceId}\n`,
        'utf8',
      );
    }
  }

  return { fired, logPath: probeLogPath };
}

async function runGlobalStorageProbe(
  context: vscode.ExtensionContext,
  dataDir: string,
  timeoutMs = 10000,
): Promise<string> {
  const probeLogPath = path.join(dataDir, 'state', 'global-probe.log');
  await fs.mkdir(path.dirname(probeLogPath), { recursive: true });
  await fs.writeFile(
    probeLogPath,
    `Global storage probe start: ${new Date().toISOString()}\n`,
    'utf8',
  );

  const roots = await getGlobalStorageRoots();
  await fs.appendFile(
    probeLogPath,
    `Global storage probe roots=${roots.length}\n`,
    'utf8',
  );
  for (const root of roots) {
    await fs.appendFile(probeLogPath, `Global storage root=${root}\n`, 'utf8');
  }

  const dbEntries: Array<{ dbPath: string; owner: string; root: string }> = [];
  for (const root of roots) {
    const rootDb = path.join(root, 'state.vscdb');
    try {
      const stat = await fs.stat(rootDb);
      if (stat.isFile()) {
        dbEntries.push({ dbPath: rootDb, owner: '(root)', root });
      }
    } catch {
      // ignore
    }
    let entries: Array<{ name: string; isDirectory?: () => boolean }> = [];
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory || !entry.isDirectory()) {
        continue;
      }
      const candidate = path.join(root, entry.name, 'state.vscdb');
      try {
        const stat = await fs.stat(candidate);
        if (stat.isFile()) {
          dbEntries.push({ dbPath: candidate, owner: entry.name, root });
        }
      } catch {
        // ignore
      }
    }
  }

  await fs.appendFile(
    probeLogPath,
    `Global storage probe dbs=${dbEntries.length}\n`,
    'utf8',
  );

  const patterns = [/aiService/i, /prompt/i, /generation/i, /chat/i];
  const baseline = new Map<
    string,
    { size: number; mtimeMs: number; keys: Map<string, number> }
  >();

  for (const entry of dbEntries) {
    try {
      const stat = await fs.stat(entry.dbPath);
      const keys = await readKeyLengths(
        entry.dbPath,
        context.extensionPath,
        patterns,
      );
      baseline.set(entry.dbPath, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        keys,
      });
      if (keys.size > 0) {
        await fs.appendFile(
          probeLogPath,
          `Global storage probe hit: ${entry.owner} (${entry.dbPath}) keys=${keys.size}\n`,
          'utf8',
        );
        for (const key of Array.from(keys.keys()).slice(0, 20)) {
          await fs.appendFile(probeLogPath, `  ${key}\n`, 'utf8');
        }
      }
    } catch {
      // ignore
    }
  }

  const start = Date.now();
  const changed = new Map<
    string,
    { size: number; mtimeMs: number; delta: number; keys: Map<string, number> }
  >();

  while (Date.now() - start < timeoutMs) {
    for (const entry of dbEntries) {
      const before = baseline.get(entry.dbPath);
      if (!before) {
        continue;
      }
      try {
        const stat = await fs.stat(entry.dbPath);
        if (stat.size !== before.size || stat.mtimeMs !== before.mtimeMs) {
          const keys = await readKeyLengths(
            entry.dbPath,
            context.extensionPath,
            patterns,
          );
          changed.set(entry.dbPath, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            delta: stat.size - before.size,
            keys,
          });
          baseline.set(entry.dbPath, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            keys,
          });
        }
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  await fs.appendFile(
    probeLogPath,
    `Global storage probe changed=${changed.size}\n`,
    'utf8',
  );
  const topChanged = Array.from(changed.entries()).sort(
    (a, b) => Math.abs(b[1].delta) - Math.abs(a[1].delta),
  );
  for (const [dbPath, info] of topChanged.slice(0, 10)) {
    await fs.appendFile(
      probeLogPath,
      `- ${dbPath} delta=${info.delta} size=${info.size} mtime=${info.mtimeMs} keys=${info.keys.size}\n`,
      'utf8',
    );
    for (const key of Array.from(info.keys.keys()).slice(0, 20)) {
      await fs.appendFile(probeLogPath, `  ${key}\n`, 'utf8');
    }
  }

  return probeLogPath;
}

async function runWorkspaceStorageProbe(
  context: vscode.ExtensionContext,
  dataDir: string,
  timeoutMs = 10000,
  options?: { quick?: boolean },
): Promise<string> {
  const probeLogPath = path.join(dataDir, 'state', 'workspace-probe.log');
  await fs.mkdir(path.dirname(probeLogPath), { recursive: true });
  await fs.writeFile(
    probeLogPath,
    `Workspace storage probe start: ${new Date().toISOString()}\n`,
    'utf8',
  );

  let workspaceMatch:
    | { dbPath: string; workspaceId: string; source: string }
    | null = null;
  let entries: WorkspaceStorageEntry[] = [];

  if (options?.quick) {
    const roots = await getWorkspaceStorageRootsQuick();
    const preferred = await readAiServiceState(dataDir);
    if (preferred?.preferredWorkspaceId) {
      for (const root of roots) {
        const dbPath = path.join(
          root,
          preferred.preferredWorkspaceId,
          'state.vscdb',
        );
        try {
          await fs.stat(dbPath);
          workspaceMatch = {
            dbPath,
            workspaceId: preferred.preferredWorkspaceId,
            source: 'preferred',
          };
          break;
        } catch {
          // ignore
        }
      }
    }
    entries = workspaceMatch
      ? [
          {
            dbPath: workspaceMatch.dbPath,
            workspaceId: workspaceMatch.workspaceId,
            source: workspaceMatch.source,
          },
        ]
      : await listWorkspaceStorageEntries(roots);
  } else {
    workspaceMatch = await resolveWorkspaceStorageDb();
    entries = await listWorkspaceStorageEntries();
  }

  await fs.appendFile(
    probeLogPath,
    `Workspace storage probe entries=${entries.length}\n`,
    'utf8',
  );

  if (options?.quick) {
    await fs.appendFile(probeLogPath, 'Workspace storage probe quick=true\n', 'utf8');
  }
  if (workspaceMatch) {
    await fs.appendFile(
      probeLogPath,
      `Workspace storage probe match=${workspaceMatch.workspaceId} source=${workspaceMatch.source} db=${workspaceMatch.dbPath}\n`,
      'utf8',
    );
  } else {
    await fs.appendFile(
      probeLogPath,
      'Workspace storage probe match=n/a\n',
      'utf8',
    );
  }

  const baselineStats = new Map<
    string,
    { size: number; mtimeMs: number; workspaceId: string; ref?: string | null }
  >();
  for (const entry of entries) {
    try {
      const stat = await fs.stat(entry.dbPath);
      baselineStats.set(entry.dbPath, {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        workspaceId: entry.workspaceId,
        ref: entry.ref ?? null,
      });
    } catch {
      // ignore
    }
  }

  const workspaceBaseline =
    workspaceMatch && !options?.quick
      ? await readKeyLengths(
          workspaceMatch.dbPath,
          context.extensionPath,
          null,
        )
      : null;

  const start = Date.now();
  const changed = new Map<
    string,
    { size: number; mtimeMs: number; delta: number; entry?: WorkspaceStorageEntry }
  >();

  while (Date.now() - start < timeoutMs) {
    for (const [dbPath, before] of baselineStats.entries()) {
      try {
        const stat = await fs.stat(dbPath);
        if (stat.size !== before.size || stat.mtimeMs !== before.mtimeMs) {
          const entry = entries.find((e) => e.dbPath === dbPath);
          changed.set(dbPath, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            delta: stat.size - before.size,
            entry,
          });
          baselineStats.set(dbPath, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            workspaceId: before.workspaceId,
            ref: before.ref,
          });
        }
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  await fs.appendFile(
    probeLogPath,
    `Workspace storage probe changed=${changed.size}\n`,
    'utf8',
  );

  const topChanged = Array.from(changed.entries()).sort(
    (a, b) => Math.abs(b[1].delta) - Math.abs(a[1].delta),
  );
  for (const [dbPath, info] of topChanged.slice(0, 10)) {
    await fs.appendFile(
      probeLogPath,
      `- ${dbPath} delta=${info.delta} size=${info.size} mtime=${info.mtimeMs} workspaceId=${info.entry?.workspaceId ?? 'n/a'} ref=${info.entry?.ref ?? 'n/a'}\n`,
      'utf8',
    );
  }

  if (workspaceMatch && !options?.quick) {
    const after = await readKeyLengths(
      workspaceMatch.dbPath,
      context.extensionPath,
      null,
    );
    const chatKeys = await readKeysLike(
      workspaceMatch.dbPath,
      context.extensionPath,
      ['%aichat%', '%chatdata%', '%aiService%', '%composer%', '%chat%'],
    );
    if (chatKeys.length > 0) {
      await fs.appendFile(
        probeLogPath,
        `Workspace storage probe chatKeys=${chatKeys.length}\n`,
        'utf8',
      );
      for (const hit of chatKeys.slice(0, 50)) {
        await fs.appendFile(
          probeLogPath,
          `  ${hit.key}: len=${hit.len}\n`,
          'utf8',
        );
      }
    } else {
      await fs.appendFile(
        probeLogPath,
        'Workspace storage probe chatKeys=0\n',
        'utf8',
      );
    }
    const before = workspaceBaseline ?? new Map();
    const changes: Array<{ key: string; delta: number }> = [];
    for (const [key, afterLen] of after.entries()) {
      const beforeLen = before.get(key) ?? 0;
      if (afterLen !== beforeLen) {
        changes.push({ key, delta: afterLen - beforeLen });
      }
    }
    if (changes.length) {
      changes.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
      await fs.appendFile(
        probeLogPath,
        `Workspace storage probe keyDiff ${workspaceMatch.workspaceId}\n`,
        'utf8',
      );
      for (const change of changes.slice(0, 200)) {
        await fs.appendFile(
          probeLogPath,
          `  ${change.key}: delta=${change.delta}\n`,
          'utf8',
        );
      }
    } else {
      await fs.appendFile(
        probeLogPath,
        `Workspace storage probe keyDiff none for ${workspaceMatch.workspaceId}\n`,
        'utf8',
      );
    }
  } else if (workspaceMatch && options?.quick) {
    await fs.appendFile(
      probeLogPath,
      'Workspace storage probe quick: skipped key diff.\n',
      'utf8',
    );
  }

  return probeLogPath;
}

async function runExtensionHostProbe(
  dataDir: string,
  timeoutMs = 15000,
): Promise<string> {
  const probeLogPath = path.join(dataDir, 'state', 'exthost-probe.log');
  await fs.mkdir(path.dirname(probeLogPath), { recursive: true });
  await fs.writeFile(
    probeLogPath,
    `Extension host probe start: ${new Date().toISOString()}\n`,
    'utf8',
  );

  const roots = [
    path.join(os.homedir(), '.cursor-server', 'data', 'User', 'logs'),
    path.join(os.homedir(), '.config', 'Cursor', 'logs'),
    path.join(os.homedir(), '.cursor', 'logs'),
    '/mnt/c/Users/khali/AppData/Roaming/Cursor/logs',
  ];
  const existingRoots: string[] = [];
  for (const root of roots) {
    try {
      const stat = await fs.stat(root);
      if (stat.isDirectory()) {
        existingRoots.push(root);
      }
    } catch {
      // ignore
    }
  }

  await fs.appendFile(
    probeLogPath,
    `Extension host probe roots=${existingRoots.length}\n`,
    'utf8',
  );
  for (const root of existingRoots) {
    await fs.appendFile(probeLogPath, `Extension host root=${root}\n`, 'utf8');
  }

  const baseline = new Map<string, { size: number; mtimeMs: number }>();
  const collectFiles = async () => {
    const files: string[] = [];
    const exts = ['.log', '.jsonl', '.txt'];
    const walk = async (dir: string, depth: number) => {
      if (depth < 0) {
        return;
      }
      let entries: Array<{ name: string; isDirectory?: () => boolean; isFile?: () => boolean }> =
        [];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory && entry.isDirectory()) {
          await walk(full, depth - 1);
          continue;
        }
        if (entry.isFile && entry.isFile()) {
          if (exts.some((ext) => full.endsWith(ext))) {
            if (full.includes(`${path.sep}output_`) || /exthost/i.test(full)) {
              files.push(full);
            }
          }
        }
      }
    };

    for (const root of existingRoots) {
      await walk(root, 6);
    }
    return files;
  };

  const files = await collectFiles();
  await fs.appendFile(
    probeLogPath,
    `Extension host probe files=${files.length}\n`,
    'utf8',
  );
  for (const file of files.slice(0, 20)) {
    await fs.appendFile(probeLogPath, `  ${file}\n`, 'utf8');
  }

  for (const file of files) {
    try {
      const stat = await fs.stat(file);
      baseline.set(file, { size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // ignore
    }
  }

  const start = Date.now();
  const changed = new Map<string, { size: number; mtimeMs: number; delta: number }>();
  while (Date.now() - start < timeoutMs) {
    for (const [file, before] of baseline.entries()) {
      try {
        const stat = await fs.stat(file);
        if (stat.size !== before.size || stat.mtimeMs !== before.mtimeMs) {
          changed.set(file, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            delta: stat.size - before.size,
          });
          baseline.set(file, { size: stat.size, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  await fs.appendFile(
    probeLogPath,
    `Extension host probe changed=${changed.size}\n`,
    'utf8',
  );
  const topChanged = Array.from(changed.entries()).sort(
    (a, b) => Math.abs(b[1].delta) - Math.abs(a[1].delta),
  );
  for (const [file, info] of topChanged.slice(0, 10)) {
    await fs.appendFile(
      probeLogPath,
      `- ${file} delta=${info.delta} size=${info.size} mtime=${info.mtimeMs}\n`,
      'utf8',
    );
  }

  for (const [file] of topChanged.slice(0, 3)) {
    try {
      const stat = await fs.stat(file);
      const readSize = Math.min(4096, stat.size);
      const fd = await fs.open(file, 'r');
      const buffer = Buffer.alloc(readSize);
      await fd.read(buffer, 0, readSize, stat.size - readSize);
      await fd.close();
      const tail = buffer.toString('utf8');
      await fs.appendFile(
        probeLogPath,
        `\n--- tail ${file} ---\n${tail}\n`,
        'utf8',
      );
    } catch {
      // ignore
    }
  }

  return probeLogPath;
}

async function runAppDataActivityProbe(
  dataDir: string,
  timeoutMs = 15000,
): Promise<string> {
  const probeLogPath = path.join(dataDir, 'state', 'appdata-probe.log');
  await fs.mkdir(path.dirname(probeLogPath), { recursive: true });
  await fs.writeFile(
    probeLogPath,
    `AppData probe start: ${new Date().toISOString()}\n`,
    'utf8',
  );
  await fs.appendFile(
    probeLogPath,
    `AppData probe platform=${process.platform} home=${os.homedir()}\n`,
    'utf8',
  );

  const roots: string[] = [];
  const appDataWsl = await getWindowsAppDataWsl();
  const localAppDataWsl = await getWindowsLocalAppDataWsl();
  if (process.platform === 'win32') {
    const appDataWin = process.env.APPDATA;
    const localAppDataWin = process.env.LOCALAPPDATA;
    if (appDataWin) {
      roots.push(path.join(appDataWin, 'Cursor'));
    }
    if (localAppDataWin) {
      roots.push(path.join(localAppDataWin, 'Cursor'));
    }
  }
  if (appDataWsl) {
    roots.push(path.join(appDataWsl, 'Cursor'));
  }
  if (localAppDataWsl) {
    roots.push(path.join(localAppDataWsl, 'Cursor'));
  }
  const explicitRoaming = '/mnt/c/Users/khali/AppData/Roaming/Cursor';
  const explicitLocal = '/mnt/c/Users/khali/AppData/Local/Cursor';
  if (!roots.includes(explicitRoaming)) {
    roots.push(explicitRoaming);
  }
  if (!roots.includes(explicitLocal)) {
    roots.push(explicitLocal);
  }

  const existingRoots: string[] = [];
  for (const root of roots) {
    try {
      const stat = await fs.stat(root);
      if (stat.isDirectory()) {
        existingRoots.push(root);
      }
    } catch {
      // ignore
    }
  }

  await fs.appendFile(
    probeLogPath,
    `AppData probe roots=${existingRoots.length}\n`,
    'utf8',
  );
  await fs.appendFile(
    probeLogPath,
    `AppData probe appDataWsl=${appDataWsl ?? 'n/a'} localAppDataWsl=${localAppDataWsl ?? 'n/a'}\n`,
    'utf8',
  );
  for (const root of existingRoots) {
    await fs.appendFile(probeLogPath, `AppData root=${root}\n`, 'utf8');
  }
  if (existingRoots.length === 0) {
    await fs.appendFile(
      probeLogPath,
      'AppData probe: no existing roots\n',
      'utf8',
    );
  }

  await fs.appendFile(probeLogPath, 'AppData probe stage=baseline\n', 'utf8');
  const baseline = new Map<string, { size: number; mtimeMs: number }>();
  const collectFiles = async () => {
    const files: string[] = [];
    const exts = ['.log', '.json', '.jsonl', '.txt', '.db', '.sqlite', '.sqlite3', '.ldb'];
    const start = Date.now();
    let truncated = false;
    const walk = async (dir: string, depth: number) => {
      if (depth < 0) {
        return;
      }
      if (Date.now() - start > 6000) {
        truncated = true;
        return;
      }
      let entries: Array<{ name: string; isDirectory?: () => boolean; isFile?: () => boolean }> =
        [];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory && entry.isDirectory()) {
          if (
            entry.name === 'Cache' ||
            entry.name === 'GPUCache' ||
            entry.name === 'logs'
          ) {
            continue;
          }
          await walk(full, depth - 1);
          continue;
        }
        if (entry.isFile && entry.isFile()) {
          if (exts.some((ext) => full.endsWith(ext))) {
            files.push(full);
            if (files.length >= 5000) {
              truncated = true;
              return;
            }
          }
        }
      }
    };
    for (const root of existingRoots) {
      await walk(root, 3);
    }
    return { files, truncated, elapsedMs: Date.now() - start };
  };

  let files: string[] = [];
  let truncated = false;
  let collectElapsedMs = 0;
  try {
    await fs.appendFile(probeLogPath, 'AppData probe stage=collect\n', 'utf8');
    const result = await collectFiles();
    files = result.files;
    truncated = result.truncated;
    collectElapsedMs = result.elapsedMs;
  } catch (error) {
    await fs.appendFile(
      probeLogPath,
      `AppData probe error: ${error instanceof Error ? error.message : String(error)}\n`,
      'utf8',
    );
  }
  await fs.appendFile(
    probeLogPath,
    `AppData probe files=${files.length} truncated=${truncated} collectMs=${collectElapsedMs}\n`,
    'utf8',
  );
  for (const file of files.slice(0, 20)) {
    await fs.appendFile(probeLogPath, `  ${file}\n`, 'utf8');
  }

  await fs.appendFile(probeLogPath, 'AppData probe stage=stat\n', 'utf8');
  for (const file of files) {
    try {
      const stat = await fs.stat(file);
      baseline.set(file, { size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // ignore
    }
  }

  const start = Date.now();
  const changed = new Map<string, { size: number; mtimeMs: number; delta: number }>();
  await fs.appendFile(probeLogPath, 'AppData probe stage=watch\n', 'utf8');
  while (Date.now() - start < timeoutMs) {
    for (const [file, before] of baseline.entries()) {
      try {
        const stat = await fs.stat(file);
        if (stat.size !== before.size || stat.mtimeMs !== before.mtimeMs) {
          changed.set(file, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            delta: stat.size - before.size,
          });
          baseline.set(file, { size: stat.size, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  await fs.appendFile(probeLogPath, 'AppData probe stage=report\n', 'utf8');
  await fs.appendFile(
    probeLogPath,
    `AppData probe changed=${changed.size}\n`,
    'utf8',
  );
  const topChanged = Array.from(changed.entries()).sort(
    (a, b) => Math.abs(b[1].delta) - Math.abs(a[1].delta),
  );
  for (const [file, info] of topChanged.slice(0, 10)) {
    await fs.appendFile(
      probeLogPath,
      `- ${file} delta=${info.delta} size=${info.size} mtime=${info.mtimeMs}\n`,
      'utf8',
    );
  }

  for (const [file] of topChanged.slice(0, 3)) {
    try {
      const stat = await fs.stat(file);
      const readSize = Math.min(4096, stat.size);
      const fd = await fs.open(file, 'r');
      const buffer = Buffer.alloc(readSize);
      await fd.read(buffer, 0, readSize, stat.size - readSize);
      await fd.close();
      const tail = buffer.toString('utf8');
      await fs.appendFile(
        probeLogPath,
        `\n--- tail ${file} ---\n${tail}\n`,
        'utf8',
      );
    } catch {
      // ignore
    }
  }

  return probeLogPath;
}

async function runLogProbe(
  dataDir: string,
  timeoutMs = 45000,
): Promise<string> {
  const probeLogPath = path.join(dataDir, 'state', 'log-probe.log');
  await fs.mkdir(path.dirname(probeLogPath), { recursive: true });
  await fs.writeFile(
    probeLogPath,
    `Log probe start: ${new Date().toISOString()}\n`,
    'utf8',
  );

  const roots = [
    path.join(os.homedir(), '.cursor-server', 'data', 'User', 'logs'),
    path.join(os.homedir(), '.config', 'Cursor', 'logs'),
    path.join(os.homedir(), '.cursor', 'logs'),
    '/mnt/c/Users/khali/AppData/Roaming/Cursor/logs',
  ];
  const existingRoots: string[] = [];
  for (const root of roots) {
    try {
      const stat = await fs.stat(root);
      if (stat.isDirectory()) {
        existingRoots.push(root);
      }
    } catch {
      // ignore
    }
  }

  await fs.appendFile(
    probeLogPath,
    `Log probe roots=${existingRoots.length}\n`,
    'utf8',
  );
  for (const root of existingRoots) {
    await fs.appendFile(probeLogPath, `Log probe root=${root}\n`, 'utf8');
  }

  const baseline = new Map<string, { size: number; mtimeMs: number }>();
  const collectFiles = async () => {
    const files: string[] = [];
    const exts = ['.log', '.jsonl', '.txt'];
    const maxFiles = 2000;
    const deadline = Date.now() + Math.min(timeoutMs, 12000);
    let truncated = false;
    const walk = async (dir: string, depth: number) => {
      if (depth < 0 || truncated) {
        return;
      }
      if (Date.now() > deadline || files.length >= maxFiles) {
        truncated = true;
        return;
      }
      let entries: Array<{ name: string; isDirectory?: () => boolean; isFile?: () => boolean }> =
        [];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (truncated) {
          break;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory && entry.isDirectory()) {
          await walk(full, depth - 1);
          continue;
        }
        if (entry.isFile && entry.isFile()) {
          if (exts.some((ext) => full.endsWith(ext))) {
            files.push(full);
            if (files.length >= maxFiles) {
              truncated = true;
              break;
            }
          }
        }
      }
    };

    for (const root of existingRoots) {
      await walk(root, 3);
    }
    return { files, truncated };
  };

  await fs.appendFile(probeLogPath, 'Log probe stage=collect\n', 'utf8');
  const collectStart = Date.now();
  const { files, truncated } = await collectFiles();
  const collectMs = Date.now() - collectStart;
  await fs.appendFile(
    probeLogPath,
    `Log probe files=${files.length} truncated=${truncated} collectMs=${collectMs}\n`,
    'utf8',
  );

  for (const file of files) {
    try {
      const stat = await fs.stat(file);
      baseline.set(file, { size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // ignore
    }
  }

  const start = Date.now();
  const changed = new Map<
    string,
    { size: number; mtimeMs: number; delta: number }
  >();

  while (Date.now() - start < timeoutMs) {
    for (const [file, before] of baseline.entries()) {
      try {
        const stat = await fs.stat(file);
        if (stat.size !== before.size || stat.mtimeMs !== before.mtimeMs) {
          changed.set(file, {
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            delta: stat.size - before.size,
          });
          baseline.set(file, { size: stat.size, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // ignore
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  await fs.appendFile(
    probeLogPath,
    `Log probe changed=${changed.size}\n`,
    'utf8',
  );

  const topChanged = Array.from(changed.entries()).sort(
    (a, b) => Math.abs(b[1].delta) - Math.abs(a[1].delta),
  );
  for (const [file, info] of topChanged.slice(0, 10)) {
    await fs.appendFile(
      probeLogPath,
      `- ${file} delta=${info.delta} size=${info.size} mtime=${info.mtimeMs}\n`,
      'utf8',
    );
  }

  for (const [file] of topChanged.slice(0, 3)) {
    try {
      const stat = await fs.stat(file);
      const readSize = Math.min(4096, stat.size);
      const fd = await fs.open(file, 'r');
      const buffer = Buffer.alloc(readSize);
      await fd.read(buffer, 0, readSize, stat.size - readSize);
      await fd.close();
      const tail = buffer.toString('utf8');
      await fs.appendFile(
        probeLogPath,
        `\n--- tail ${file} ---\n${tail}\n`,
        'utf8',
      );
    } catch {
      // ignore
    }
  }

  return probeLogPath;
}

async function runHookExecProbe(
  dataDir: string,
  timeoutMs = 10000,
): Promise<{ fired: boolean; logPath: string }> {
  const probeLogPath = path.join(dataDir, 'state', 'hook-exec-probe.log');
  await fs.mkdir(path.dirname(probeLogPath), { recursive: true });
  await fs.writeFile(
    probeLogPath,
    `Hook exec probe start: ${new Date().toISOString()}\n`,
    'utf8',
  );

  const hookExecPath = path.join(dataDir, 'hook-exec.log');
  try {
    await fs.stat(hookExecPath);
  } catch {
    await fs.appendFile(
      probeLogPath,
      `Hook exec probe: missing hook-exec.log at ${hookExecPath}\n`,
      'utf8',
    );
    return { fired: false, logPath: probeLogPath };
  }

  const beforeTail = await readFileTail(hookExecPath, 8000).catch(() => '');
  const beforeStats = parseHookExecLogStats(beforeTail);
  await fs.appendFile(
    probeLogPath,
    `Hook exec probe before: total=${beforeStats.total} recent5m=${beforeStats.recent5m} last=${beforeStats.lastExecAt ?? 'n/a'}\n`,
    'utf8',
  );

  let fired = false;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const afterTail = await readFileTail(hookExecPath, 8000).catch(() => '');
    const afterStats = parseHookExecLogStats(afterTail);
    if (afterStats.total > beforeStats.total) {
      fired = true;
      await fs.appendFile(
        probeLogPath,
        `Hook exec probe after: total=${afterStats.total} recent5m=${afterStats.recent5m} last=${afterStats.lastExecAt ?? 'n/a'}\n`,
        'utf8',
      );
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  await fs.appendFile(
    probeLogPath,
    `Hook exec probe: ${fired ? 'fired' : 'no fire'} (${Math.round(
      (Date.now() - start) / 1000,
    )}s)\n`,
    'utf8',
  );

  return { fired, logPath: probeLogPath };
}

async function runFullCaptureProbe(
  context: vscode.ExtensionContext,
  dataDir: string,
  timeoutMs = 12000,
): Promise<string> {
  const probeLogPath = path.join(dataDir, 'state', 'full-probe.log');
  await fs.mkdir(path.dirname(probeLogPath), { recursive: true });
  await fs.writeFile(
    probeLogPath,
    `Full capture probe start: ${new Date().toISOString()} (timeout ${timeoutMs}ms)\n`,
    'utf8',
  );

  const results: Array<{
    label: string;
    fired?: boolean;
    logPath: string;
  }> = [];

  const steps: Array<{
    label: string;
    run: () => Promise<{ fired?: boolean; logPath: string }>;
  }> = [
    {
      label: 'hook-exec',
      run: async () => runHookExecProbe(dataDir, timeoutMs),
    },
    {
      label: 'aiService',
      run: async () =>
        runAiServiceProbe(context, dataDir, timeoutMs, { quick: true }),
    },
    {
      label: 'workspaceStorage',
      run: async () => ({
        logPath: await runWorkspaceStorageProbe(context, dataDir, timeoutMs, {
          quick: true,
        }),
      }),
    },
    {
      label: 'globalStorage',
      run: async () => ({
        logPath: await runGlobalStorageProbe(context, dataDir, timeoutMs),
      }),
    },
    {
      label: 'appdata',
      run: async () => ({
        logPath: await runAppDataActivityProbe(dataDir, timeoutMs),
      }),
    },
    {
      label: 'logs',
      run: async () => ({
        logPath: await runLogProbe(dataDir, timeoutMs),
      }),
    },
  ];

  for (const step of steps) {
    await fs.appendFile(
      probeLogPath,
      `Full capture probe step start: ${step.label}\n`,
      'utf8',
    );
    try {
      const result = await step.run();
      results.push({ label: step.label, ...result });
      await fs.appendFile(
        probeLogPath,
        `Full capture probe step done: ${step.label}\n`,
        'utf8',
      );
    } catch (error) {
      await fs.appendFile(
        probeLogPath,
        `- ${step.label} error: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
        'utf8',
      );
    }
  }

  await fs.appendFile(probeLogPath, 'Full capture probe results:\n', 'utf8');
  for (const result of results) {
    const fired =
      typeof result.fired === 'boolean'
        ? result.fired
          ? 'fired'
          : 'no fire'
        : 'n/a';
    await fs.appendFile(
      probeLogPath,
      `- ${result.label}: ${fired} (${result.logPath})\n`,
      'utf8',
    );
  }

  return probeLogPath;
}

function buildLearnedScorer(model: GpModel) {
  return (features: FeatureVector) => {
    const score = evaluateProgram(model.program, features);
    return Math.max(0, Math.min(1, score));
  };
}

type HooksConfigResult = {
  parsed: Record<string, unknown>;
  hooksRoot: Record<string, unknown>;
  raw: string;
  error?: 'invalid_json';
};

async function readHooksConfig(hooksPath: string): Promise<HooksConfigResult> {
  try {
    const raw = await fs.readFile(hooksPath, 'utf8');
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const hooksRoot =
        parsed && typeof parsed.hooks === 'object' && parsed.hooks
          ? (parsed.hooks as Record<string, unknown>)
          : parsed;
      return { parsed, hooksRoot, raw };
    } catch {
      return {
        parsed: {},
        hooksRoot: {},
        raw,
        error: 'invalid_json',
      };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { parsed: {}, hooksRoot: {}, raw: '' };
    }
    throw error;
  }
}

async function writeHooksConfigFile(
  hooksPath: string,
  parsed: Record<string, unknown>,
): Promise<void> {
  const content = JSON.stringify(parsed, null, 2);
  await fs.mkdir(path.dirname(hooksPath), { recursive: true });
  await fs.writeFile(hooksPath, content, 'utf8');
}

async function readFileIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    return null;
  }
}

async function readLastEventRecord(
  dataDir: string,
): Promise<{ ts?: string; hook_event_name?: string; conversation_id?: string } | null> {
  const filePath = path.join(dataDir, 'state', 'last-event.json');
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as {
      ts?: string;
      hook_event_name?: string;
      conversation_id?: string;
    };
    return parsed;
  } catch {
    return null;
  }
}

async function readLastAgentEventRecord(
  dataDir: string,
): Promise<{ ts?: string; hook_event_name?: string; conversation_id?: string } | null> {
  const filePath = path.join(dataDir, 'state', 'last-agent-event.json');
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as {
      ts?: string;
      hook_event_name?: string;
      conversation_id?: string;
    };
    return parsed;
  } catch {
    return null;
  }
}

async function readLastSelfCheckRecord(
  dataDir: string,
): Promise<{ ts?: string; hook_event_name?: string; conversation_id?: string } | null> {
  const filePath = path.join(dataDir, 'state', 'last-self-check.json');
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as {
      ts?: string;
      hook_event_name?: string;
      conversation_id?: string;
    };
    return parsed;
  } catch {
    return null;
  }
}

type RedactionSettings = {
  extraPatterns: string[];
  truncationLength: number;
};

const DEFAULT_REDACTION_TRUNCATION = 4000;
const DEFAULT_REDACTION_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z\-_]{10,}/g,
  /ya29\.[0-9A-Za-z\-_]+/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
  /xox[baprs]-[0-9A-Za-z-]{10,}/g,
];

function getRedactionSettings(): RedactionSettings {
  const config = vscode.workspace.getConfiguration('threadAtlas');
  const extraPatterns =
    config.get<string[]>('redaction.extraPatterns') ?? [];
  const truncationLength = config.get<number>(
    'redaction.truncationLength',
    DEFAULT_REDACTION_TRUNCATION,
  );
  return {
    extraPatterns,
    truncationLength:
      typeof truncationLength === 'number' && truncationLength > 0
        ? truncationLength
        : DEFAULT_REDACTION_TRUNCATION,
  };
}

async function writeRedactionConfig(
  context: vscode.ExtensionContext,
  settings?: RedactionSettings,
) {
  const payload = settings ?? getRedactionSettings();
  const configPath = vscode.Uri.joinPath(
    context.globalStorageUri,
    'state',
    'redaction.json',
  );
  const content = JSON.stringify(
    {
      version: 1,
      truncationLength: payload.truncationLength,
      extraPatterns: payload.extraPatterns,
    },
    null,
    2,
  );
  await vscode.workspace.fs.writeFile(configPath, Buffer.from(content, 'utf8'));
}

async function readBuildInfo(
  context: vscode.ExtensionContext,
): Promise<{ version?: string; commit?: string; builtAt?: string; buildId?: string }> {
  const buildInfoPath = path.join(context.extensionPath, 'build-info.json');
  try {
    const raw = await fs.readFile(buildInfoPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      version: typeof parsed.version === 'string' ? parsed.version : undefined,
      commit: typeof parsed.commit === 'string' ? parsed.commit : undefined,
      builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : undefined,
      buildId: typeof parsed.buildId === 'string' ? parsed.buildId : undefined,
    };
  } catch {
    return {};
  }
}

function compileExtraPatterns(patterns: string[]): RegExp[] {
  const compiled: RegExp[] = [];
  for (const pattern of patterns) {
    if (!pattern || typeof pattern !== 'string') {
      continue;
    }
    try {
      compiled.push(new RegExp(pattern, 'g'));
    } catch {
      continue;
    }
  }
  return compiled;
}

function redactString(
  value: string,
  replacements: Array<[string, string]>,
  settings: RedactionSettings,
): string {
  let result = value;
  for (const [from, to] of replacements) {
    if (!from) {
      continue;
    }
    result = result.split(from).join(to);
  }
  for (const pattern of DEFAULT_REDACTION_PATTERNS) {
    result = result.replace(pattern, '[REDACTED_TOKEN]');
  }
  const extra = compileExtraPatterns(settings.extraPatterns);
  for (const pattern of extra) {
    result = result.replace(pattern, '[REDACTED_TOKEN]');
  }
  const maxLength = settings.truncationLength;
  if (result.length > maxLength) {
    const originalLength = result.length;
    result = `${result.slice(0, maxLength)}…[truncated ${
      originalLength - maxLength
    } chars]`;
  }
  return result;
}

function sanitizeForReport(
  value: unknown,
  replacements: Array<[string, string]>,
  settings: RedactionSettings,
): unknown {
  if (typeof value === 'string') {
    return redactString(value, replacements, settings);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForReport(item, replacements, settings));
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      next[key] = sanitizeForReport(item, replacements, settings);
    }
    return next;
  }
  return value;
}

function formatJsonForReport(
  raw: string | null,
  replacements: Array<[string, string]>,
  settings: RedactionSettings,
): string {
  if (!raw) {
    return 'not found';
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const sanitized = sanitizeForReport(parsed, replacements, settings);
    return JSON.stringify(sanitized, null, 2);
  } catch {
    return redactString(raw, replacements, settings);
  }
}

function extractChainCommand(entry: unknown): string | undefined {
  if (!entry) {
    return undefined;
  }
  if (typeof entry === 'string') {
    return entry;
  }
  if (typeof entry === 'object') {
    const record = entry as Record<string, unknown>;
    if (typeof record.command === 'string') {
      return record.command;
    }
    const item = record.item;
    if (typeof item === 'string') {
      return item;
    }
    if (item && typeof item === 'object') {
      const command = (item as { command?: unknown }).command;
      return typeof command === 'string' ? command : undefined;
    }
  }
  return undefined;
}

function summarizeHookChains(
  chainFile: Record<string, unknown> | null,
  replacements: Array<[string, string]>,
  settings: RedactionSettings,
): string[] {
  if (!chainFile) {
    return ['Hook chains: not found'];
  }
  const chains =
    chainFile && typeof chainFile === 'object'
      ? (chainFile as Record<string, unknown>)
      : {};
  const enabled =
    typeof chains.enabled === 'boolean' ? (chains.enabled as boolean) : true;
  const version =
    typeof chains.version === 'number' ? (chains.version as number) : 'n/a';
  const chainMap =
    chains.chains && typeof chains.chains === 'object'
      ? (chains.chains as Record<string, unknown>)
      : {};

  const lines = [`Hook chains: ${enabled ? 'enabled' : 'disabled'} (v${version})`];
  const eventNames = new Set<string>(HOOK_EVENTS);
  for (const key of Object.keys(chainMap)) {
    eventNames.add(key);
  }
  let hasEntries = false;
  for (const eventName of eventNames) {
    const entries = Array.isArray(chainMap[eventName])
      ? (chainMap[eventName] as unknown[])
      : [];
    if (!entries.length) {
      continue;
    }
    hasEntries = true;
    lines.push(`- ${eventName}: ${entries.length} chained`);
    entries.forEach((entry, index) => {
      const command = extractChainCommand(entry);
      const redacted = command
        ? redactString(command, replacements, settings)
        : 'unknown';
      const snippet =
        redacted.length > 120 ? `${redacted.slice(0, 120)}…` : redacted;
      lines.push(`  ${index + 1}. ${snippet}`);
    });
  }
  if (!hasEntries) {
    lines.push('Hook chains: none');
  }
  return lines;
}

function getHooksLocationLabel(hooksPath: string): string {
  const normalized = hooksPath.replace(/\\/g, '/');
  if (normalized.includes('/.cursor-server/data/User/')) {
    return 'global (cursor-server)';
  }
  if (normalized.includes('/.config/Cursor/User/')) {
    return 'global (cursor user)';
  }
  if (normalized.includes('/Library/Application Support/Cursor/User/')) {
    return 'global (cursor user)';
  }
  if (normalized.includes('/AppData/Roaming/Cursor/User/')) {
    return 'global (cursor user)';
  }
  if (normalized.includes('/.cursor/')) {
    return 'legacy (~/.cursor)';
  }
  return 'custom';
}

async function readScoreDebugEntry(
  dataDir: string,
  sessionId: string,
): Promise<Record<string, unknown> | null> {
  const debugPath = path.join(dataDir, 'state', 'score-debug.jsonl');
  try {
    const raw = await fs.readFile(debugPath, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]) as Record<string, unknown>;
        if (parsed.sessionId === sessionId) {
          return parsed;
        }
      } catch {
        continue;
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function readAllEvents(dataDir: string): Promise<NormalizedHookEvent[]> {
  const threadsDir = path.join(dataDir, 'threads');
  try {
    const entries = await fs.readdir(threadsDir, { withFileTypes: true });
    const events: NormalizedHookEvent[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const eventsPath = path.join(threadsDir, entry.name, 'events.jsonl');
      try {
        const raw = await fs.readFile(eventsPath, 'utf8');
        const lines = raw.split('\n').filter((line) => line.trim().length > 0);
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line) as NormalizedHookEvent;
            if (parsed.internal_event || parsed.hook_event_name === 'self_check') {
              continue;
            }
            events.push(parsed);
          } catch {
            continue;
          }
        }
      } catch {
        continue;
      }
    }
    return events;
  } catch {
    return [];
  }
}

function summarizeHookStatus(
  hooksRoot: Record<string, unknown>,
  runnerCommand: string,
) {
  const status: Record<string, boolean> = {};
  for (const eventName of HOOK_EVENTS) {
    const commands = extractCommands(hooksRoot[eventName]);
    status[eventName] = commands.includes(runnerCommand);
  }
  return status;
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

function isThreadAtlasCommand(command: string | undefined): boolean {
  if (!command) {
    return false;
  }
  const lower = command.toLowerCase();
  return lower.includes('thread-atlas-hook') || lower.includes('threadatlashook');
}

function stripSurroundingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isSyntheticConversationId(conversationId: string | undefined): boolean {
  if (!conversationId) {
    return false;
  }
  return (
    conversationId.startsWith('force-') ||
    conversationId.startsWith('verify-') ||
    conversationId.startsWith('sim-') ||
    conversationId.startsWith('cli-test-') ||
    conversationId.startsWith('manual-') ||
    conversationId.startsWith('win-test-')
  );
}

async function cleanupRedundantThreadAtlasInstalls(options: {
  activeHooksPaths: string[];
  candidateHooksPaths: string[];
}): Promise<string[]> {
  const cleaned: string[] = [];
  const activeSet = new Set(
    options.activeHooksPaths.filter((item) => typeof item === 'string'),
  );
  for (const hooksPath of options.candidateHooksPaths) {
    if (activeSet.has(hooksPath)) {
      continue;
    }

    let config: HooksConfigResult;
    try {
      config = await readHooksConfig(hooksPath);
    } catch {
      continue;
    }
    if (!config.raw || config.error === 'invalid_json') {
      continue;
    }

    const hooksRoot =
      config.parsed && typeof config.parsed.hooks === 'object' && config.parsed.hooks
        ? (config.parsed.hooks as Record<string, unknown>)
        : config.parsed;

    // Only clean up if this file looks like it was installed solely for Thread Atlas.
    const matchesAll = HOOK_EVENTS.every((eventName) => {
      const value = hooksRoot[eventName];
      if (value === undefined) {
        return false;
      }
      const commands = extractCommands(value);
      return commands.length === 1 && isThreadAtlasCommand(commands[0]);
    });
    if (!matchesAll) {
      continue;
    }

    for (const eventName of HOOK_EVENTS) {
      delete hooksRoot[eventName];
    }

    try {
      await writeHooksConfigFile(hooksPath, config.parsed);
      cleaned.push(hooksPath);
    } catch {
      // ignore write failures
    }
  }
  return cleaned;
}

async function areHooksInstalled(hooksPath: string, runnerCommand: string) {
  const { hooksRoot } = await readHooksConfig(hooksPath);
  return REQUIRED_HOOK_EVENTS.every((eventName) =>
    extractCommands(hooksRoot[eventName]).includes(runnerCommand),
  );
}

type SimScenario =
  | 'default'
  | 'cross-repo-auth'
  | 'cross-repo-unrelated'
  | 'same-repo-two-topics';

async function appendSimulatedEvents(
  globalStoragePath: string,
  conversationId: string,
  workspaceRoot: string,
  promptText: string,
  responseText: string,
  filePath: string,
) {
  const threadDir = path.join(globalStoragePath, 'threads', conversationId);
  await fs.mkdir(threadDir, { recursive: true });
  const eventsPath = path.join(threadDir, 'events.jsonl');
  const now = new Date();
  const events = [
    {
      id: `sim-${Date.now()}-1`,
      ts: new Date(now.getTime()).toISOString(),
      hook_event_name: 'beforeSubmitPrompt',
      conversation_id: conversationId,
      workspace_roots: [workspaceRoot],
      prompt: {
        text: promptText,
        length: promptText.length,
        truncated: false,
      },
    },
    {
      id: `sim-${Date.now()}-2`,
      ts: new Date(now.getTime() + 1000).toISOString(),
      hook_event_name: 'afterAgentResponse',
      conversation_id: conversationId,
      workspace_roots: [workspaceRoot],
      response: {
        text: responseText,
        length: responseText.length,
        truncated: false,
      },
    },
    {
      id: `sim-${Date.now()}-3`,
      ts: new Date(now.getTime() + 2000).toISOString(),
      hook_event_name: 'afterFileEdit',
      conversation_id: conversationId,
      workspace_roots: [workspaceRoot],
      file_edit: {
        file_path: filePath,
        edits_count: 1,
        chars_added: 120,
        chars_removed: 20,
      },
    },
    {
      id: `sim-${Date.now()}-4`,
      ts: new Date(now.getTime() + 3000).toISOString(),
      hook_event_name: 'stop',
      conversation_id: conversationId,
      workspace_roots: [workspaceRoot],
      status: 'completed',
      loop_count: 2,
    },
  ];
  const lines = events.map((event) => `${JSON.stringify(event)}\n`).join('');
  await fs.appendFile(eventsPath, lines, 'utf8');
}

async function writeSimulatedEvents(
  globalStoragePath: string,
  scenario: SimScenario = 'default',
): Promise<string[]> {
  if (scenario === 'cross-repo-auth') {
    const scenarios = [
      {
        root: '/repo-a',
        prompt: 'Auth refresh bug: investigate token cache retries and reliability.',
        response:
          'Auth refresh bug across repos. Focus on token cache, retries, and auth reliability fixes.',
        file: '/repo-a/src/auth/refresh.ts',
      },
      {
        root: '/repo-b',
        prompt:
          'Token cache + retries: align auth refresh behavior for reliability.',
        response:
          'Token cache retries for auth refresh reliability. Ensure consistent behavior across repos.',
        file: '/repo-b/src/auth/token-cache.ts',
      },
      {
        root: '/repo-c',
        prompt:
          'Docs: update auth reliability notes for refresh + token cache.',
        response:
          'Document auth refresh reliability, token cache retries, and recovery steps.',
        file: '/repo-c/docs/auth-reliability.md',
      },
    ];
    const conversationIds: string[] = [];
    for (const scenarioItem of scenarios) {
      const conversationId = `sim-${scenario}-${Date.now()}-${Math.floor(
        Math.random() * 1000,
      )}`;
      conversationIds.push(conversationId);
      await appendSimulatedEvents(
        globalStoragePath,
        conversationId,
        scenarioItem.root,
        scenarioItem.prompt,
        scenarioItem.response,
        scenarioItem.file,
      );
    }
    return conversationIds;
  }

  if (scenario === 'cross-repo-unrelated') {
    const scenarios = [
      {
        root: '/repo-auth',
        prompt: 'Auth: refresh token bug investigation.',
        response: 'Investigate auth refresh token bug in login flow.',
        file: '/repo-auth/src/auth/refresh.ts',
      },
      {
        root: '/repo-ui',
        prompt: 'UI: update landing page typography and layout.',
        response: 'Adjust hero typography and spacing for the landing page.',
        file: '/repo-ui/src/components/Hero.tsx',
      },
      {
        root: '/repo-infra',
        prompt: 'Infra: tighten CI pipeline caching for build artifacts.',
        response: 'Tune CI caching and artifact retention policies.',
        file: '/repo-infra/ci/cache.yaml',
      },
    ];
    const conversationIds: string[] = [];
    for (const scenarioItem of scenarios) {
      const conversationId = `sim-${scenario}-${Date.now()}-${Math.floor(
        Math.random() * 1000,
      )}`;
      conversationIds.push(conversationId);
      await appendSimulatedEvents(
        globalStoragePath,
        conversationId,
        scenarioItem.root,
        scenarioItem.prompt,
        scenarioItem.response,
        scenarioItem.file,
      );
    }
    return conversationIds;
  }

  if (scenario === 'same-repo-two-topics') {
    const root = '/repo-shared';
    const scenarios = [
      {
        prompt: 'Topic A: authentication refresh edge cases.',
        response: 'Review auth refresh edge cases and retry logic.',
        file: '/repo-shared/src/auth/refresh.ts',
      },
      {
        prompt: 'Topic B: UI redesign for settings panel.',
        response: 'Draft redesign for settings panel layout and spacing.',
        file: '/repo-shared/src/ui/SettingsPanel.tsx',
      },
    ];
    const conversationIds: string[] = [];
    for (const scenarioItem of scenarios) {
      const conversationId = `sim-${scenario}-${Date.now()}-${Math.floor(
        Math.random() * 1000,
      )}`;
      conversationIds.push(conversationId);
      await appendSimulatedEvents(
        globalStoragePath,
        conversationId,
        root,
        scenarioItem.prompt,
        scenarioItem.response,
        scenarioItem.file,
      );
    }
    return conversationIds;
  }

  const conversationId = `sim-${Date.now()}`;
  const workspaceRoot =
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '/repo-demo';
  await appendSimulatedEvents(
    globalStoragePath,
    conversationId,
    workspaceRoot,
    'Simulated prompt: draft a hook installer design.',
    'Simulated response: outline chaining strategy and JSONL storage.',
    `${workspaceRoot}/apps/extension/src/extension.ts`,
  );
  return [conversationId];
}

export async function activate(context: vscode.ExtensionContext) {
  console.log('Cursor Thread Atlas extension is now active.');
  // Used to hide dev-only commands from the command palette in production.
  await vscode.commands.executeCommand(
    'setContext',
    'threadAtlas.devMode',
    context.extensionMode === vscode.ExtensionMode.Development,
  );

  await ensureStorageFolders(context);
  try {
    await writeRedactionConfig(context);
  } catch (error) {
    vscode.window.showErrorMessage(
      `Thread Atlas: Failed to write redaction config. ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const activationId = randomUUID();
  const setupRecord = await readSetupRecord(context.globalStorageUri.fsPath);
  await purgeOldExtensionVersions(context, setupRecord);
  if (
    setupRecord.restartRequired &&
    setupRecord.installActivationId &&
    setupRecord.installActivationId !== activationId
  ) {
    setupRecord.restartRequired = false;
    setupRecord.installActivationId = undefined;
    await writeSetupRecord(context.globalStorageUri.fsPath, setupRecord);
  }

  const stateManager = await AtlasStateManager.create(
    context.globalStorageUri.fsPath,
  );
  let learnedModel = await loadGpModel(context.globalStorageUri.fsPath);
  let candidateModel = await loadCandidateModel(context.globalStorageUri.fsPath);
  if (learnedModel?.metrics.accepted) {
    stateManager.setLearnedScorer(buildLearnedScorer(learnedModel));
  }
  const config = vscode.workspace.getConfiguration('threadAtlas');
  const initialMode = config.get<ThreadingMode>('threading.mode', 'baseline');
  stateManager.setThreadingMode(initialMode);
  await stateManager.refreshFromEvents();

  let runnerPath = '';
  let runnerWrapperPath = '';
  try {
    const runnerInfo = await copyRunnerToGlobalStorage(
      context,
      process.execPath,
      context.globalStorageUri.fsPath,
    );
    runnerPath = runnerInfo.runnerPath;
    runnerWrapperPath = runnerInfo.wrapperPath;
  } catch (error) {
    vscode.window.showErrorMessage(
      `Thread Atlas: Failed to copy hook runner. ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const runnerCommand = buildRunnerCommand(
    process.execPath,
    runnerPath,
    context.globalStorageUri.fsPath,
    runnerWrapperPath,
  );
  const legacyWrapperCommand = runnerWrapperPath
    ? `"${runnerWrapperPath}"`
    : undefined;
  const legacyRunnerCommand = buildRunnerCommand(
    process.execPath,
    runnerPath,
    context.globalStorageUri.fsPath,
  );
  const isWslRemote =
    (vscode.env.remoteName ?? '').startsWith('wsl') ||
    Boolean(process.env.WSL_DISTRO_NAME) ||
    os.release().toLowerCase().includes('microsoft');
  const wslRunnerCommand = isWslRemote
    ? buildWslRunnerCommand(
        process.execPath,
        runnerPath,
        context.globalStorageUri.fsPath,
        runnerWrapperPath,
      )
    : runnerCommand;
  const legacyWslRunnerCommand = isWslRemote
    ? buildWslRunnerCommand(
        process.execPath,
        runnerPath,
        context.globalStorageUri.fsPath,
      )
    : runnerCommand;
  const legacyWslRunnerCommandNoCd = isWslRemote
    ? buildLegacyWslRunnerCommand(
        process.execPath,
        runnerPath,
        context.globalStorageUri.fsPath,
        runnerWrapperPath,
      )
    : runnerCommand;
  const legacyWslRunnerCommandCmd = isWslRemote
    ? buildLegacyWslRunnerCommandCmd(
        process.execPath,
        runnerPath,
        context.globalStorageUri.fsPath,
        runnerWrapperPath,
      )
    : runnerCommand;
  let hooksTargets = await resolveHooksTargets();
  let hooksPath = hooksTargets.primary;
  let extraHooksTargets: string[] = [];
  try {
    extraHooksTargets = await getWindowsHooksTargetsFromWsl();
  } catch {
    extraHooksTargets = [];
  }
  let hooksLogRoots: string[] = [];
  let hooksLogPath: string | null = null;
  let hooksLogTail = '';
  let windowsHookService = false;
  let hooksServiceUserPath: string | null = null;
  let hooksServiceProjectPaths: string[] = [];
  const refreshHooksServiceInfo = async () => {
    hooksLogRoots = await getHooksLogRoots(extraHooksTargets);
    hooksLogPath = await findLatestHooksLogPath(hooksLogRoots);
    hooksLogTail = hooksLogPath ? await readFileTail(hooksLogPath, 256_000) : '';
    windowsHookService = isWindowsHooksService(hooksLogPath);
    hooksServiceUserPath = hooksLogTail
      ? parseHooksLogUserConfigPath(hooksLogTail)
      : null;
    hooksServiceProjectPaths = hooksLogTail
      ? parseHooksLogProjectConfigPaths(hooksLogTail)
      : [];
    if (hooksServiceUserPath && hooksServiceUserPath.endsWith('hooks.json')) {
      hooksPath = hooksServiceUserPath;
    } else {
      hooksPath = hooksTargets.primary;
    }
  };
  await refreshHooksServiceInfo();
  await autoUpgradeHooksIfNeeded({
    targets: Array.from(new Set([...hooksTargets.targets, ...extraHooksTargets])),
    dataDir: context.globalStorageUri.fsPath,
    runnerCommand,
    wslRunnerCommand,
    legacyRunnerCommand,
    legacyWslRunnerCommand,
    legacyWslRunnerCommandNoCd,
    legacyWslRunnerCommandCmd,
    legacyWrapperCommand,
    setupRecord,
    hooksServicePaths: [
      ...(hooksServiceUserPath ? [hooksServiceUserPath] : []),
      ...hooksServiceProjectPaths,
    ],
    isWsl: isWslRemote,
    forceWindowsService: windowsHookService,
  });
  try {
    await pruneHookChains(context.globalStorageUri.fsPath, [
      runnerCommand,
      wslRunnerCommand,
      legacyRunnerCommand,
      legacyWslRunnerCommand,
      legacyWslRunnerCommandNoCd,
      legacyWslRunnerCommandCmd,
      legacyWrapperCommand ?? '',
    ]);
  } catch {
    // ignore prune failures
  }
  await pruneHookChains(context.globalStorageUri.fsPath, [
    legacyRunnerCommand,
    legacyWslRunnerCommand,
    legacyWslRunnerCommandNoCd,
    legacyWslRunnerCommandCmd,
    legacyWrapperCommand ?? '',
  ].filter(Boolean));

  // Safety: avoid leaving Thread Atlas installed into multiple hooks.json locations.
  // We only clean up locations that appear to contain *only* Thread Atlas commands.
  try {
    const activeHooksPaths = [
      hooksServiceUserPath ?? hooksTargets.primary,
      ...(setupRecord.hookPaths ?? []),
    ].filter(Boolean) as string[];
    await cleanupRedundantThreadAtlasInstalls({
      activeHooksPaths,
      candidateHooksPaths: Array.from(
        new Set([...hooksTargets.targets, ...extraHooksTargets]),
      ),
    });
  } catch {
    // ignore cleanup failures
  }

  const outputChannel = vscode.window.createOutputChannel('Thread Atlas Audit');
  const treeProvider = new ThreadAtlasTreeProvider(
    context.globalStorageUri.fsPath,
    outputChannel,
    stateManager,
  );
  const treeView = vscode.window.createTreeView('threadAtlasView', {
    treeDataProvider: treeProvider,
  });

  // Match Goal Guardian: keep a single, always-visible status indicator on the left.
  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    10,
  );
  statusBarItem.name = 'Thread Atlas';
  statusBarItem.text = 'Thread Atlas';
  statusBarItem.show();

  function formatAge(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) {
      return 'n/a';
    }
    if (seconds < 60) {
      return `${Math.round(seconds)}s`;
    }
    const minutes = seconds / 60;
    if (minutes < 60) {
      return `${Math.round(minutes)}m`;
    }
    const hours = minutes / 60;
    return `${Math.round(hours)}h`;
  }

  function getLatestEventTimestamp(): string | null {
    const sessions = stateManager
      .getSessions()
      .filter((session) => !isSyntheticConversationId(session.conversationId));
    if (sessions.length > 0) {
      const latest = sessions
        .map((session) => session.lastEventAt)
        .sort()
        .pop();
      return latest ?? null;
    }
    return null;
  }

	  async function computeSetupInfo(): Promise<SetupInfo> {
	    // Always refresh Hooks Service context so Setup can explain when Cursor isn't emitting hook steps.
	    await refreshHooksServiceInfo();
	    const stepStats = hooksLogTail
	      ? parseHooksLogHookStepRequests(hooksLogTail)
	      : null;
	    const hooksServiceActivity: SetupInfo['hooksServiceActivity'] = hooksLogPath
	      ? {
	          hooksLogPath,
	          lastStep: stepStats?.lastStep ?? null,
	          lastStepAt: stepStats?.lastStepAt ?? null,
	          lastStepAgeSec: stepStats?.lastStepAgeSec ?? null,
	          recentStepCount5m: stepStats?.recent5m ?? 0,
	          totalStepCountTail: stepStats?.total ?? 0,
	        }
	      : { hooksLogPath: hooksLogPath ?? null };

	    const runnerExists = await fs
	      .stat(runnerPath)
	      .then(() => true)
	      .catch(() => false);
	    if (!runnerExists) {
	      return {
	        state: 'ERROR',
	        message: 'Runner missing in global storage',
	        hooksServiceActivity,
	      };
	    }
	    const lastError = setupRecord.lastError;

    // Determine the active hooks.json paths Cursor is actually using (prefer Hooks Service info).
    const activeHooksPaths = [
      ...(hooksServiceUserPath ? [hooksServiceUserPath] : []),
      ...hooksServiceProjectPaths,
    ];
    if (activeHooksPaths.length === 0) {
      activeHooksPaths.push(hooksTargets.primary);
    }
    const activeConfigs = await Promise.all(
      activeHooksPaths.map(async (hooksPath) => ({
        path: hooksPath,
        config: await readHooksConfig(hooksPath),
      })),
    );
    const invalidConfig = activeConfigs.find(
      (entry) => entry.config.error === 'invalid_json',
    );
    if (invalidConfig) {
      return {
        state: 'ERROR',
        message: `hooks.json invalid at ${invalidConfig.path}`,
        hooksServiceActivity,
      };
    }

    // Cursor may execute only the first hook in an array in some builds.
    // Treat tracking as enabled only when Thread Atlas is the first hook for each event.
    const expectedCommand = windowsHookService ? wslRunnerCommand : runnerCommand;
    const installed = activeConfigs.some(({ config }) => {
      if (!config.raw) {
        return false;
      }
      return REQUIRED_HOOK_EVENTS.every((eventName) => {
        const commands = extractCommands(config.hooksRoot[eventName]);
        if (commands.length === 0) {
          return false;
        }
        const first = commands[0];

        // Prefer exact match against the expected command for this environment.
        if (first === expectedCommand) {
          return true;
        }

        // Some installs may have legacy quoting. Cursor may run hooks without a shell,
        // so we avoid writing quoted commands, but we accept them here and offer repair.
        const normalizedFirst = stripSurroundingQuotes(first);
        const normalizedExpected = stripSurroundingQuotes(expectedCommand);
        if (normalizedFirst === normalizedExpected) {
          return true;
        }

        // In WSL + Windows-hosted hooks service, a direct Linux path can't execute on Windows.
        // Require a wsl.exe wrapper so we don't show a false "Ready".
        if (expectedCommand === wslRunnerCommand) {
          const lower = normalizedFirst.toLowerCase();
          return lower.includes('thread-atlas-hook') && lower.includes('wsl.exe');
        }

        // Non-WSL: any Thread Atlas runner as the first hook is acceptable.
        return isThreadAtlasCommand(normalizedFirst);
      });
    });
    if (!installed) {
      return {
        state: 'NOT_ENABLED',
        message: 'Setup required',
        hooksServiceActivity,
      };
    }

    const sessionLast = getLatestEventTimestamp();
    const lastEventRecord = await readLastEventRecord(
      context.globalStorageUri.fsPath,
    );
    const lastAgentEventRecord = await readLastAgentEventRecord(
      context.globalStorageUri.fsPath,
    );
    const lastEventRecordIsUsable =
      Boolean(lastEventRecord?.ts) &&
      lastEventRecord?.hook_event_name !== 'self_check' &&
      !isSyntheticConversationId(lastEventRecord?.conversation_id);
    const lastAgentEventAt = lastAgentEventRecord?.ts ?? null;
    let lastEventAt = sessionLast;
    if (lastEventRecordIsUsable && lastEventRecord?.ts) {
      if (!lastEventAt) {
        lastEventAt = lastEventRecord.ts;
      } else {
        const sessionMs = Date.parse(lastEventAt);
        const recordMs = Date.parse(lastEventRecord.ts);
        if (Number.isFinite(recordMs) && recordMs > sessionMs) {
          lastEventAt = lastEventRecord.ts;
        }
      }
    }
    if (!lastEventAt) {
      const events = await readAllEvents(context.globalStorageUri.fsPath);
      lastEventAt = events
        .filter((event) => !isSyntheticConversationId(event.conversation_id))
        .map((event) => event.ts)
        .filter((ts): ts is string => Boolean(ts))
        .sort()
        .pop() ?? null;
    }
    const lastEventMs = lastEventAt ? Date.parse(lastEventAt) : Number.NaN;
    const lastEventAgeSec = Number.isFinite(lastEventMs)
      ? (Date.now() - lastEventMs) / 1000
      : null;
    const lastAgentEventMs = lastAgentEventAt ? Date.parse(lastAgentEventAt) : Number.NaN;
    const lastAgentEventAgeSec = Number.isFinite(lastAgentEventMs)
      ? (Date.now() - lastAgentEventMs) / 1000
      : null;
    const agentCaptureSeen = Boolean(lastAgentEventAt);
    const { lastHookExecAt, lastHookExecAgeSec } = await readHookExecActivity(
      context.globalStorageUri.fsPath,
    );
    // Mark "Live" for a short window so users see immediate feedback after an event.
    // The UI refresh runs every 5s, so this aligns with the "updates within 5s" goal.
    const liveCapture =
      (lastEventAgeSec !== null && lastEventAgeSec <= 5) ||
      (lastHookExecAgeSec !== null && lastHookExecAgeSec <= 5);
    if (setupRecord.restartRequired) {
      if (lastEventAt) {
        setupRecord.restartRequired = false;
        await writeSetupRecord(context.globalStorageUri.fsPath, setupRecord);
      } else {
        return {
          state: 'NEED_RESTART',
          message: 'Restart required to finish setup',
          lastEventAt,
          lastEventAgeSec,
          lastAgentEventAt,
          lastAgentEventAgeSec,
          agentCaptureSeen,
          lastHookExecAt,
          lastHookExecAgeSec,
          liveCapture,
          hooksServiceActivity,
        };
	      }
	    }

	    if (hooksLogPath) {
	      const gateMessage = detectHooksGateDisabled(hooksLogTail);
	      if (gateMessage) {
	        return {
	          state: 'ERROR',
	          message: `${gateMessage} (see Hooks log)`,
	          hooksServiceActivity,
	        };
	      }
	    }

    if (!lastEventAt) {
      if (lastError) {
        return { state: 'ERROR', message: lastError };
      }
      return {
        state: 'WAITING_FOR_FIRST_EVENT',
        message: 'Waiting for first session',
        lastEventAt,
        lastEventAgeSec,
        lastAgentEventAt,
        lastAgentEventAgeSec,
        agentCaptureSeen,
        lastHookExecAt,
        lastHookExecAgeSec,
        liveCapture,
        hooksServiceActivity,
      };
	    }

    if (lastError) {
      setupRecord.lastError = undefined;
      await writeSetupRecord(context.globalStorageUri.fsPath, setupRecord);
    }

    const readyAge =
      typeof lastEventAgeSec === 'number' ? formatAge(lastEventAgeSec) : null;
    return {
      state: 'READY',
      message: liveCapture
        ? `Live${readyAge ? ` (${readyAge} ago)` : ''}`
        : `Ready${readyAge ? ` (${readyAge} ago)` : ''}`,
      lastEventAt,
      lastEventAgeSec,
      lastAgentEventAt,
      lastAgentEventAgeSec,
      agentCaptureSeen,
      lastHookExecAt,
      lastHookExecAgeSec,
      liveCapture,
      hooksServiceActivity,
    };
	  }

  function applyStatusBarStyle(info: SetupInfo) {
    statusBarItem.backgroundColor = undefined;
    statusBarItem.color = undefined;

    const buildStatusText = (icon: string, label: string) =>
      `${icon} Thread Atlas: ${label}`;
    const liveAgeCandidate =
      info.liveCapture &&
      typeof info.lastEventAgeSec === 'number' &&
      info.lastEventAgeSec <= 5
        ? info.lastEventAgeSec
        : info.liveCapture
          ? info.lastHookExecAgeSec
          : info.lastEventAgeSec;
    const ageLabel =
      typeof liveAgeCandidate === 'number' ? formatAge(liveAgeCandidate) : null;
    const ageSuffix = ageLabel ? ` (${ageLabel} ago)` : '';

    if (
      info.liveCapture &&
      (info.state === 'READY' || info.state === 'WAITING_FOR_FIRST_EVENT')
    ) {
      statusBarItem.text = buildStatusText('$(record)', 'Live');
      statusBarItem.color = new vscode.ThemeColor(
        'statusBarItem.prominentForeground',
      );
      statusBarItem.backgroundColor = new vscode.ThemeColor(
        'statusBarItem.prominentBackground',
      );
      statusBarItem.tooltip = info.lastEventAt
        ? `Live capture${ageSuffix}.\nLast event: ${info.lastEventAt}`
        : 'Live capture.';
      return;
    }

    switch (info.state) {
      case 'NOT_ENABLED': {
        statusBarItem.text = buildStatusText('$(warning)', 'Setup');
        statusBarItem.color = new vscode.ThemeColor(
          'statusBarItem.warningForeground',
        );
        statusBarItem.tooltip =
          'Thread Atlas is not enabled. Click to finish setup.';
        break;
      }
      case 'NEED_RESTART': {
        statusBarItem.text = buildStatusText('$(debug-restart)', 'Restart');
        statusBarItem.color = new vscode.ThemeColor(
          'statusBarItem.warningForeground',
        );
        statusBarItem.tooltip =
          'Hooks installed. Restart Cursor once to activate hooks.';
        break;
      }
      case 'WAITING_FOR_FIRST_EVENT': {
        statusBarItem.text = buildStatusText('$(sync~spin)', 'Waiting');
        statusBarItem.color = new vscode.ThemeColor('statusBarItem.prominentForeground');
        statusBarItem.backgroundColor = new vscode.ThemeColor(
          'statusBarItem.prominentBackground',
        );
        statusBarItem.tooltip =
          'Hooks enabled. Send a prompt, run a terminal command, or save a file to capture the first session.';
        break;
      }
      case 'ERROR': {
        statusBarItem.text = buildStatusText('$(error)', 'Error');
        statusBarItem.color = new vscode.ThemeColor('statusBarItem.errorForeground');
        statusBarItem.backgroundColor = new vscode.ThemeColor(
          'statusBarItem.errorBackground',
        );
        statusBarItem.tooltip = info.message
          ? `Thread Atlas error: ${info.message}`
          : 'Thread Atlas error. Click to open setup.';
        break;
      }
      case 'READY':
      default: {
        statusBarItem.text = buildStatusText('$(check)', 'Ready');
        statusBarItem.tooltip = info.lastEventAt
          ? `Capturing${ageSuffix}.\nLast event: ${info.lastEventAt}`
          : 'Thread Atlas is ready.';
        break;
      }
    }
  }

  async function refreshStatus() {
    const info = await computeSetupInfo();
    treeProvider.setSetupInfo(info);
    applyStatusBarStyle(info);
    statusBarItem.command =
      info.state === 'NEED_RESTART' ? 'threadAtlas.restartCursor' : 'threadAtlas.openThreads';
    statusBarItem.show();
  }

  // Ensure the status bar is populated immediately on activation.
  refreshStatus().catch(() => undefined);

  const configListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('threadAtlas.threading.mode')) {
      const mode = vscode.workspace
        .getConfiguration('threadAtlas')
        .get<ThreadingMode>('threading.mode', 'baseline');
      stateManager.setThreadingMode(mode);
      refreshState().catch(() => undefined);
    }
    if (
      event.affectsConfiguration('threadAtlas.redaction.extraPatterns') ||
      event.affectsConfiguration('threadAtlas.redaction.truncationLength')
    ) {
      writeRedactionConfig(context).catch(() => undefined);
    }
  });

  async function refreshState() {
    await stateManager.refreshFromEvents();
    await refreshStatus();
    treeProvider.refresh();
  }

  const liveTimer = setInterval(() => {
    refreshState().catch(() => undefined);
  }, 5000);
  context.subscriptions.push({ dispose: () => clearInterval(liveTimer) });

  // Best-effort: refresh status quickly when the hook runner writes last-event.json.
  // Polling stays as a fallback for environments where fs.watch is unreliable.
  let lastEventWatcher: FSWatcher | undefined;
  try {
    const stateDir = path.join(context.globalStorageUri.fsPath, 'state');
    lastEventWatcher = fsWatch(stateDir, { persistent: false }, (_event, filename) => {
      const name = Buffer.isBuffer(filename) ? filename.toString('utf8') : filename;
      if (name === 'last-event.json') {
        refreshState().catch(() => undefined);
      }
    });
    context.subscriptions.push({ dispose: () => lastEventWatcher?.close() });
  } catch {
    // ignore watcher failures
  }

  // Hook runner activity log can signal live capture even when event parsing is delayed.
  try {
    const hookExecLogPath = path.join(
      context.globalStorageUri.fsPath,
      'hook-exec.log',
    );
    fsWatchFile(hookExecLogPath, { interval: 2000 }, () => {
      refreshStatus().catch(() => undefined);
    });
    context.subscriptions.push({
      dispose: () => fsUnwatchFile(hookExecLogPath),
    });
  } catch {
    // ignore watcher failures
  }

  // Extra safety: fs.watch can be flaky across some Cursor/WSL setups.
  // fs.watchFile uses polling and is reliable for "did the file change?" signals.
  try {
    const lastEventPath = path.join(
      context.globalStorageUri.fsPath,
      'state',
      'last-event.json',
    );
    fsWatchFile(
      lastEventPath,
      { interval: 1000 },
      (_curr: any, _prev: any) => {
        refreshState().catch(() => undefined);
      },
    );
    context.subscriptions.push({
      dispose: () => {
        try {
          fsUnwatchFile(lastEventPath);
        } catch {
          // ignore
        }
      },
    });
  } catch {
    // ignore watcher failures
  }

  const passiveCapture = startPassiveSignalCapture(
    context,
    context.globalStorageUri.fsPath,
    () => {
      refreshState().catch(() => undefined);
    },
  );
  context.subscriptions.push(passiveCapture);

  const hooksWatchdog = startHooksWatchdog(context, {
    dataDir: context.globalStorageUri.fsPath,
    getHooksTargets: async () => resolveHooksTargets(),
    getExtraTargets: () => extraHooksTargets,
    getServiceTargets: () => [
      ...(hooksServiceUserPath ? [hooksServiceUserPath] : []),
      ...hooksServiceProjectPaths,
    ],
    getExpectedCommand: () =>
      windowsHookService ? wslRunnerCommand : runnerCommand,
    legacyCommands: [
      legacyRunnerCommand,
      legacyWslRunnerCommand,
      legacyWslRunnerCommandNoCd,
      legacyWslRunnerCommandCmd,
      legacyWrapperCommand ?? '',
    ].filter(Boolean),
    refreshHooksServiceInfo,
    outputChannel,
    onRepaired: async () => {
      await refreshStatus();
      treeProvider.refresh();
    },
  });
  context.subscriptions.push(hooksWatchdog);

  async function pickThread(options?: {
    includeCreate?: boolean;
    placeholder?: string;
  }): Promise<Thread | null> {
    const threads = stateManager
      .getThreads()
      .slice()
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    const items: (vscode.QuickPickItem & {
      thread?: Thread;
      createNew?: boolean;
    })[] = threads.map((thread) => ({
      label: thread.title,
      description: thread.summary || thread.status,
      detail: new Date(thread.lastActivityAt).toLocaleString(),
      thread,
    }));

    if (options?.includeCreate) {
      items.unshift({
        label: '$(plus) New Thread',
        description: 'Create a new thread',
        createNew: true,
      });
    }

    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: options?.placeholder ?? 'Select a thread',
    });
    if (!pick) {
      return null;
    }
    if (pick.createNew) {
      const title = await vscode.window.showInputBox({
        prompt: 'New thread title',
      });
      if (!title) {
        return null;
      }
      return stateManager.createThread({ title });
    }
    return pick.thread ?? null;
  }

  async function pickSession(options?: {
    placeholder?: string;
  }): Promise<Session | null> {
    const threadsById = new Map(
      stateManager.getThreads().map((thread) => [thread.threadId, thread]),
    );
    const sessions = stateManager
      .getSessions()
      .slice()
      .sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt));
    const items: (vscode.QuickPickItem & { session?: Session })[] = sessions.map(
      (session) => ({
        label: session.titleCandidate,
        description:
          threadsById.get(session.threadId ?? '')?.title ?? 'Unassigned',
        detail: new Date(session.lastEventAt).toLocaleString(),
        session,
      }),
    );
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: options?.placeholder ?? 'Select a session',
    });
    return pick?.session ?? null;
  }

  const helloCommand = vscode.commands.registerCommand(
    'threadAtlas.hello',
    () => {
      vscode.window.showInformationMessage('Hello from Cursor Thread Atlas!');
    },
  );

  const installCommand = vscode.commands.registerCommand(
    'threadAtlas.installHooks',
    async () => {
      try {
        hooksTargets = await resolveHooksTargets();
        hooksPath = hooksTargets.primary;
        await refreshHooksServiceInfo();
        const workspaceTargets = getWorkspaceHooksPaths();
        const serviceTargets = [
          ...(hooksServiceUserPath ? [hooksServiceUserPath] : []),
          ...hooksServiceProjectPaths,
        ];
        const installTargets = Array.from(
          new Set([
            hooksTargets.primary,
            ...workspaceTargets,
            ...serviceTargets,
            ...extraHooksTargets,
          ]),
        );
        const installedPaths: string[] = [];
        const invalidPaths: string[] = [];
        const legacyCommands = [
          legacyRunnerCommand,
          legacyWslRunnerCommand,
          legacyWslRunnerCommandNoCd,
          legacyWslRunnerCommandCmd,
          legacyWrapperCommand ?? '',
        ].filter(Boolean);

        const isWindowsTarget = (target: string) =>
          extraHooksTargets.includes(target) ||
          target.toLowerCase().includes('/mnt/c/users');
        const isServiceTarget = (target: string) =>
          serviceTargets.includes(target);

        for (const target of installTargets) {
          const existingConfig = await readHooksConfig(target);
          if (existingConfig.error === 'invalid_json') {
            const choice = await vscode.window.showWarningMessage(
              `Thread Atlas: hooks.json invalid at ${target}. Backup & replace?`,
              'Backup & Replace',
              'Skip',
            );
            if (choice !== 'Backup & Replace') {
              invalidPaths.push(target);
              continue;
            }
            await backupHooksFile(target);
          }

          const expectedCommand = isServiceTarget(target)
            ? windowsHookService
              ? wslRunnerCommand
              : runnerCommand
            : isWindowsTarget(target)
              ? wslRunnerCommand
              : runnerCommand;

          await installHooks({
            hooksPath: target,
            dataDir: context.globalStorageUri.fsPath,
            runnerCommand: expectedCommand,
            ignoreCommands: legacyCommands,
          });
          installedPaths.push(target);
        }

        if (installedPaths.length === 0) {
          throw new Error('No hooks.json targets were updated.');
        }

        const cleaned = await cleanupRedundantThreadAtlasInstalls({
          activeHooksPaths: installedPaths,
          candidateHooksPaths: Array.from(
            new Set([...hooksTargets.targets, ...extraHooksTargets]),
          ),
        });

        setupRecord.restartRequired = true;
        setupRecord.lastInstallAt = new Date().toISOString();
        setupRecord.installActivationId = activationId;
        setupRecord.lastError = undefined;
        setupRecord.hookPaths = installedPaths;
        await writeSetupRecord(context.globalStorageUri.fsPath, setupRecord);
        await refreshStatus();
        treeProvider.refresh();
        const warningSuffix =
          invalidPaths.length > 0
            ? ` Skipped ${invalidPaths.length} invalid hooks.json file(s).`
            : '';
        vscode.window.showInformationMessage(
          cleaned.length > 0
            ? `Thread Atlas enabled. Cleaned up old installs in ${cleaned.length} location(s). Restart Cursor to activate.${warningSuffix}`
            : `Thread Atlas enabled. Restart Cursor to activate.${warningSuffix}`,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setupRecord.lastError = message;
        await writeSetupRecord(context.globalStorageUri.fsPath, setupRecord);
        vscode.window.showErrorMessage(`Failed to install hooks: ${message}`);
      }
    },
  );

  const uninstallCommand = vscode.commands.registerCommand(
    'threadAtlas.uninstallHooks',
    async () => {
      try {
        await refreshHooksServiceInfo();
        hooksTargets = await resolveHooksTargets();
        const workspaceTargets = getWorkspaceHooksPaths();
        const serviceTargets = [
          ...(hooksServiceUserPath ? [hooksServiceUserPath] : []),
          ...hooksServiceProjectPaths,
        ];
        const uninstallTargets = Array.from(
          new Set([
            ...(setupRecord.hookPaths ?? []),
            hooksTargets.primary,
            ...workspaceTargets,
            ...serviceTargets,
            ...extraHooksTargets,
          ]),
        );

        const isWindowsTarget = (target: string) =>
          extraHooksTargets.includes(target) ||
          target.toLowerCase().includes('/mnt/c/users');
        const isServiceTarget = (target: string) =>
          serviceTargets.includes(target);

        for (const target of uninstallTargets) {
          const expectedCommand = isServiceTarget(target)
            ? windowsHookService
              ? wslRunnerCommand
              : runnerCommand
            : isWindowsTarget(target)
              ? wslRunnerCommand
              : runnerCommand;
          await uninstallHooks({
            hooksPath: target,
            dataDir: context.globalStorageUri.fsPath,
            runnerCommand: expectedCommand,
          });
        }

        const cleaned = await cleanupRedundantThreadAtlasInstalls({
          activeHooksPaths: [],
          candidateHooksPaths: Array.from(
            new Set([...hooksTargets.targets, ...extraHooksTargets]),
          ),
        });
        setupRecord.restartRequired = false;
        setupRecord.lastInstallAt = undefined;
        setupRecord.installActivationId = undefined;
        setupRecord.lastError = undefined;
        setupRecord.hookPaths = [];
        await writeSetupRecord(context.globalStorageUri.fsPath, setupRecord);
        await refreshStatus();
        treeProvider.refresh();
        vscode.window.showInformationMessage(
          cleaned.length > 0
            ? `Thread Atlas disabled. Also cleaned ${cleaned.length} redundant install(s).`
            : 'Thread Atlas disabled.',
        );
      } catch (error) {
        vscode.window.showErrorMessage(
          `Failed to uninstall hooks: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  );

  const installDebugHooksCommand = vscode.commands.registerCommand(
    'threadAtlas.installDebugHooks',
    async () => {
      const debugCommandWin =
        'cmd /c "echo ThreadAtlasHook>> %TEMP%\\\\thread-atlas-hook.log"';
      try {
        hooksTargets = await resolveHooksTargets();
        hooksPath = hooksTargets.primary;
        try {
          extraHooksTargets = await getWindowsHooksTargetsFromWsl();
        } catch {
          extraHooksTargets = [];
        }
        await refreshHooksServiceInfo();
        const workspaceTargets = getWorkspaceHooksPaths();
        const serviceTargets = [
          ...(hooksServiceUserPath ? [hooksServiceUserPath] : []),
          ...hooksServiceProjectPaths,
        ];
        const targets = Array.from(
          new Set([
            ...hooksTargets.targets,
            ...extraHooksTargets,
            ...workspaceTargets,
            ...serviceTargets,
          ]),
        );
        const installedPaths: string[] = [];
        for (const target of targets) {
          const existingConfig = await readHooksConfig(target);
          if (existingConfig.error === 'invalid_json') {
            const choice = await vscode.window.showWarningMessage(
              `Thread Atlas: hooks.json invalid at ${target}. Backup & replace?`,
              'Backup & Replace',
              'Skip',
            );
            if (choice !== 'Backup & Replace') {
              continue;
            }
            await backupHooksFile(target);
          }
          const expectedCommand = windowsHookService
            ? debugCommandWin
            : extraHooksTargets.includes(target)
              ? debugCommandWin
              : runnerCommand;
          await installHooks({
            hooksPath: target,
            dataDir: context.globalStorageUri.fsPath,
            runnerCommand: expectedCommand,
            ignoreCommands: [
              legacyRunnerCommand,
              legacyWslRunnerCommand,
              legacyWslRunnerCommandNoCd,
              legacyWslRunnerCommandCmd,
              legacyWrapperCommand ?? '',
            ].filter(Boolean),
          });
          installedPaths.push(target);
        }

        if (installedPaths.length === 0) {
          throw new Error('No hooks.json targets were updated.');
        }

        setupRecord.restartRequired = true;
        setupRecord.lastInstallAt = new Date().toISOString();
        setupRecord.installActivationId = activationId;
        setupRecord.lastError = undefined;
        setupRecord.hookPaths = installedPaths;
        await writeSetupRecord(context.globalStorageUri.fsPath, setupRecord);
        await refreshStatus();
        treeProvider.refresh();
        vscode.window.showInformationMessage(
          'Thread Atlas debug hooks installed. Restart Cursor to test.',
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setupRecord.lastError = message;
        await writeSetupRecord(context.globalStorageUri.fsPath, setupRecord);
        vscode.window.showErrorMessage(`Failed to install debug hooks: ${message}`);
      }
    },
  );

  const cleanUninstallCommand = vscode.commands.registerCommand(
    'threadAtlas.cleanUninstall',
    async () => {
      const choice = await vscode.window.showWarningMessage(
        'This will remove Thread Atlas hooks and delete all local Thread Atlas data. Continue?',
        'Remove Everything',
        'Cancel',
      );
      if (choice !== 'Remove Everything') {
        return;
      }
      try {
        await refreshHooksServiceInfo();
        hooksTargets = await resolveHooksTargets();
        const workspaceTargets = getWorkspaceHooksPaths();
        const serviceTargets = [
          ...(hooksServiceUserPath ? [hooksServiceUserPath] : []),
          ...hooksServiceProjectPaths,
        ];
        const uninstallTargets = Array.from(
          new Set([
            ...(setupRecord.hookPaths ?? []),
            hooksTargets.primary,
            ...workspaceTargets,
            ...serviceTargets,
            ...extraHooksTargets,
          ]),
        );
        const isWindowsTarget = (target: string) =>
          extraHooksTargets.includes(target) ||
          target.toLowerCase().includes('/mnt/c/users');
        const isServiceTarget = (target: string) =>
          serviceTargets.includes(target);
        for (const target of uninstallTargets) {
          const expectedCommand = isServiceTarget(target)
            ? windowsHookService
              ? wslRunnerCommand
              : runnerCommand
            : isWindowsTarget(target)
              ? wslRunnerCommand
              : runnerCommand;
          await uninstallHooks({
            hooksPath: target,
            dataDir: context.globalStorageUri.fsPath,
            runnerCommand: expectedCommand,
          });
        }
        await cleanupRedundantThreadAtlasInstalls({
          activeHooksPaths: [],
          candidateHooksPaths: Array.from(
            new Set([...hooksTargets.targets, ...extraHooksTargets]),
          ),
        });
        await deleteStorageContents(context.globalStorageUri);
        setupRecord.restartRequired = false;
        setupRecord.lastInstallAt = undefined;
        setupRecord.installActivationId = undefined;
        setupRecord.lastError = undefined;
        setupRecord.hookPaths = [];
        await writeSetupRecord(context.globalStorageUri.fsPath, setupRecord);
        statusBarItem.hide();
        treeProvider.refresh();
        vscode.window.showInformationMessage(
          'Thread Atlas data removed. Please reload the window to complete uninstall.',
        );
      } catch (error) {
        vscode.window.showErrorMessage(
          `Failed to clean uninstall: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  );

  const openAuditLogCommand = vscode.commands.registerCommand(
    'threadAtlas.openAuditLog',
    async () => {
      await vscode.commands.executeCommand('workbench.view.extension.threadAtlas');
      await treeProvider.showAuditLog();
    },
  );

  const openThreadsCommand = vscode.commands.registerCommand(
    'threadAtlas.openThreads',
    async () => {
      await vscode.commands.executeCommand('workbench.view.extension.threadAtlas');
    },
  );

  const refreshCommand = vscode.commands.registerCommand(
    'threadAtlas.refresh',
    async () => {
      await refreshState();
    },
  );

  const restartCommand = vscode.commands.registerCommand(
    'threadAtlas.restartCursor',
    async () => {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    },
  );

  const openPrivacyCommand = vscode.commands.registerCommand(
    'threadAtlas.openPrivacy',
    async () => {
      const readmePath = vscode.Uri.joinPath(context.extensionUri, 'README.md');
      try {
        const doc = await vscode.workspace.openTextDocument(readmePath);
        await vscode.commands.executeCommand('markdown.showPreview', doc.uri);
      } catch {
        vscode.window.showInformationMessage(
          'Thread Atlas captures prompts (truncated), responses (truncated), and file edit summaries. No file contents or shell history are stored.',
        );
      }
    },
  );

  const simulateCommand = vscode.commands.registerCommand(
    'threadAtlas.simulateHooks',
    async (scenarioArg?: SimScenario | { scenario?: SimScenario }) => {
      if (context.extensionMode !== vscode.ExtensionMode.Development) {
        vscode.window.showInformationMessage(
          'Thread Atlas: Simulate Hook Payloads is available only in development mode.',
        );
        return;
      }
      let scenario: SimScenario | undefined;
      if (typeof scenarioArg === 'string') {
        scenario = scenarioArg;
      } else if (scenarioArg && typeof scenarioArg === 'object') {
        scenario = scenarioArg.scenario;
      }
      if (!scenario) {
        const scenarioPick = await vscode.window.showQuickPick(
          [
            {
              label: 'Default',
              description: 'Single session in current workspace',
              scenario: 'default',
            },
            {
              label: 'Cross-repo auth',
              description: 'Three repos, one auth reliability topic',
              scenario: 'cross-repo-auth',
            },
            {
              label: 'Cross-repo unrelated',
              description: 'Three repos, unrelated topics (should not merge)',
              scenario: 'cross-repo-unrelated',
            },
            {
              label: 'Same repo, two topics',
              description: 'Two unrelated topics in the same repo',
              scenario: 'same-repo-two-topics',
            },
          ],
          { placeHolder: 'Select a simulation scenario' },
        );
        if (!scenarioPick) {
          return;
        }
        scenario = scenarioPick.scenario as SimScenario;
      }
      const conversationIds = await writeSimulatedEvents(
        context.globalStorageUri.fsPath,
        scenario,
      );
      await refreshState();
      vscode.window.showInformationMessage(
        `Simulated hook events written for ${conversationIds.join(', ')}.`,
      );
    },
  );

  const improveThreadingCommand = vscode.commands.registerCommand(
    'threadAtlas.improveThreading',
    async () => {
      const lockEnabled = vscode.workspace
        .getConfiguration('threadAtlas')
        .get<boolean>('threading.lockLearnedModel', false);
      const useCandidate = lockEnabled && Boolean(learnedModel);
      const candidatePath = path.join(
        context.globalStorageUri.fsPath,
        'model',
        'gp-candidate.json',
      );
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Thread Atlas: Learning threading model',
          cancellable: false,
        },
        async () =>
          trainGpModel(context.globalStorageUri.fsPath, {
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
        vscode.window.showWarningMessage(
          `Thread Atlas: ${result.reason ?? 'Training not ready yet.'}`,
        );
        return;
      }

      if (useCandidate) {
        candidateModel = result.model;
        const choice = await vscode.window.showInformationMessage(
          'Thread Atlas: Candidate model saved.',
          'Compare',
          'Activate',
          'Discard',
        );
        if (choice === 'Compare') {
          await vscode.commands.executeCommand('threadAtlas.viewCandidateModel');
        } else if (choice === 'Activate') {
          await vscode.commands.executeCommand(
            'threadAtlas.activateCandidateModel',
          );
        } else if (choice === 'Discard') {
          await vscode.commands.executeCommand(
            'threadAtlas.discardCandidateModel',
          );
        }
        return;
      }

      learnedModel = result.model;
      if (result.model.metrics.accepted) {
        stateManager.setLearnedScorer(buildLearnedScorer(result.model));
        const mode = vscode.workspace
          .getConfiguration('threadAtlas')
          .get<ThreadingMode>('threading.mode', 'baseline');
        if (mode === 'learned') {
          await refreshState();
        }
      }

      vscode.window.showInformationMessage(
        `Thread Atlas: Learned model ${
          result.model.metrics.accepted
            ? 'accepted'
            : 'saved (not better than baseline)'
        }. Holdout: ${result.model.metrics.holdoutAccuracy.toFixed(
          2,
        )}, baseline: ${result.model.metrics.baselineAccuracy.toFixed(2)}.`,
      );
    },
  );

  const revertThreadingCommand = vscode.commands.registerCommand(
    'threadAtlas.revertToBaseline',
    async () => {
      await vscode.workspace
        .getConfiguration('threadAtlas')
        .update('threading.mode', 'baseline', vscode.ConfigurationTarget.Global);
      stateManager.setThreadingMode('baseline');
      vscode.window.showInformationMessage(
        'Thread Atlas: Reverted to baseline threading.',
      );
      await refreshState();
    },
  );

  const viewLearnedFormulaCommand = vscode.commands.registerCommand(
    'threadAtlas.viewLearnedFormula',
    async () => {
      if (!learnedModel) {
        vscode.window.showInformationMessage(
          'Thread Atlas: No learned model found.',
        );
        return;
      }
      outputChannel.clear();
      outputChannel.appendLine('Learned Threading Formula');
      outputChannel.appendLine(`Trained At: ${learnedModel.trainedAt}`);
      outputChannel.appendLine(`Accepted: ${learnedModel.metrics.accepted}`);
      outputChannel.appendLine(`Holdout: ${learnedModel.metrics.holdoutAccuracy.toFixed(2)}`);
      outputChannel.appendLine(`Baseline: ${learnedModel.metrics.baselineAccuracy.toFixed(2)}`);
      outputChannel.appendLine(`Expression: ${learnedModel.expression}`);
      outputChannel.show(true);
      await vscode.env.clipboard.writeText(learnedModel.expression);
      vscode.window.showInformationMessage(
        'Thread Atlas: Learned formula copied to clipboard.',
      );
    },
  );

  const viewCandidateModelCommand = vscode.commands.registerCommand(
    'threadAtlas.viewCandidateModel',
    async () => {
      if (!candidateModel) {
        vscode.window.showInformationMessage(
          'Thread Atlas: No candidate model found.',
        );
        return;
      }
      outputChannel.clear();
      outputChannel.appendLine('Candidate Threading Model');
      outputChannel.appendLine(`Trained At: ${candidateModel.trainedAt}`);
      outputChannel.appendLine(`Accepted: ${candidateModel.metrics.accepted}`);
      outputChannel.appendLine(
        `Holdout: ${candidateModel.metrics.holdoutAccuracy.toFixed(2)}`,
      );
      outputChannel.appendLine(
        `Baseline: ${candidateModel.metrics.baselineAccuracy.toFixed(2)}`,
      );
      outputChannel.appendLine(`Nodes: ${candidateModel.nodeCount}`);
      outputChannel.appendLine(
        `Runtime (ms): ${candidateModel.metrics.runtimeMs ?? 'n/a'}`,
      );
      outputChannel.appendLine(`Expression: ${candidateModel.expression}`);
      outputChannel.show(true);
      await vscode.env.clipboard.writeText(candidateModel.expression);
      vscode.window.showInformationMessage(
        'Thread Atlas: Candidate model formula copied to clipboard.',
      );
    },
  );

  const activateCandidateModelCommand = vscode.commands.registerCommand(
    'threadAtlas.activateCandidateModel',
    async () => {
      if (!candidateModel) {
        vscode.window.showInformationMessage(
          'Thread Atlas: No candidate model found.',
        );
        return;
      }
      const lockEnabled = vscode.workspace
        .getConfiguration('threadAtlas')
        .get<boolean>('threading.lockLearnedModel', false);
      if (lockEnabled) {
        vscode.window.showWarningMessage(
          'Thread Atlas: Unlock the learned model before activating a candidate.',
        );
        return;
      }
      const candidate = candidateModel;
      const modelPath = path.join(
        context.globalStorageUri.fsPath,
        'model',
        'gp-model.json',
      );
      await writeModelFile(modelPath, candidate);
      const candidatePath = path.join(
        context.globalStorageUri.fsPath,
        'model',
        'gp-candidate.json',
      );
      try {
        await fs.unlink(candidatePath);
      } catch {
        // ignore
      }
      learnedModel = candidate;
      candidateModel = null;
      stateManager.setLearnedScorer(buildLearnedScorer(candidate));
      await vscode.workspace
        .getConfiguration('threadAtlas')
        .update('threading.mode', 'learned', vscode.ConfigurationTarget.Global);
      await refreshState();
      if (!candidate.metrics.accepted) {
        vscode.window.showWarningMessage(
          'Thread Atlas: Candidate model activated, but it did not beat baseline.',
        );
        return;
      }
      vscode.window.showInformationMessage(
        'Thread Atlas: Candidate model activated.',
      );
    },
  );

  const discardCandidateModelCommand = vscode.commands.registerCommand(
    'threadAtlas.discardCandidateModel',
    async () => {
      const candidatePath = path.join(
        context.globalStorageUri.fsPath,
        'model',
        'gp-candidate.json',
      );
      try {
        await fs.unlink(candidatePath);
      } catch {
        // ignore
      }
      candidateModel = null;
      vscode.window.showInformationMessage(
        'Thread Atlas: Candidate model discarded.',
      );
    },
  );

  const toggleModelLockCommand = vscode.commands.registerCommand(
    'threadAtlas.toggleModelLock',
    async () => {
      const configuration = vscode.workspace.getConfiguration('threadAtlas');
      const current = configuration.get<boolean>('threading.lockLearnedModel', false);
      await configuration.update(
        'threading.lockLearnedModel',
        !current,
        vscode.ConfigurationTarget.Global,
      );
      vscode.window.showInformationMessage(
        `Thread Atlas: Learned model ${current ? 'unlocked' : 'locked'}.`,
      );
    },
  );

  const resetLearnedModelCommand = vscode.commands.registerCommand(
    'threadAtlas.resetLearnedModel',
    async () => {
      const modelPath = path.join(
        context.globalStorageUri.fsPath,
        'model',
        'gp-model.json',
      );
      try {
        await fs.unlink(modelPath);
      } catch {
        // ignore if missing
      }
      learnedModel = null;
      stateManager.setLearnedScorer(undefined);
      await vscode.workspace
        .getConfiguration('threadAtlas')
        .update('threading.mode', 'baseline', vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage(
        'Thread Atlas: Learned model reset. Baseline restored.',
      );
      await refreshState();
    },
  );

  const diagnosticReportCommand = vscode.commands.registerCommand(
    'threadAtlas.diagnosticReport',
    async () => {
      await refreshHooksServiceInfo();
      const hooksConfig = await readHooksConfig(hooksPath);
      const expectedCommand = windowsHookService
        ? wslRunnerCommand
        : extraHooksTargets.includes(hooksPath)
          ? wslRunnerCommand
          : runnerCommand;
      const hookStatus = summarizeHookStatus(hooksConfig.hooksRoot, expectedCommand);
      const hooksLocation = getHooksLocationLabel(hooksPath);
      const hookChainsPath = path.join(
        context.globalStorageUri.fsPath,
        'hook-chains.json',
      );
      const hooksRaw =
        hooksConfig.raw && hooksConfig.raw.trim().length > 0
          ? hooksConfig.raw
          : await readFileIfExists(hooksPath);
      const hookChainsRaw = await readFileIfExists(hookChainsPath);
      let hookChainsParsed: Record<string, unknown> | null = null;
      if (hookChainsRaw) {
        try {
          hookChainsParsed = JSON.parse(hookChainsRaw) as Record<string, unknown>;
        } catch {
          hookChainsParsed = null;
        }
      }

      const redactionSettings = getRedactionSettings();
      const replacements: Array<[string, string]> = [
        [context.globalStorageUri.fsPath, '<globalStorage>'],
        [runnerPath, '<runnerPath>'],
        [process.execPath, '<nodePath>'],
        [os.homedir(), '~'],
      ];
      const hooksJsonDisplay = formatJsonForReport(
        hooksRaw,
        replacements,
        redactionSettings,
      );
      const hookChainsDisplay = formatJsonForReport(
        hookChainsRaw,
        replacements,
        redactionSettings,
      );
      const hookChainsSummary = summarizeHookChains(
        hookChainsParsed,
        replacements,
        redactionSettings,
      );
      const workspaceTargets = getWorkspaceHooksPaths();
      const serviceTargets = [
        ...(hooksServiceUserPath ? [hooksServiceUserPath] : []),
        ...hooksServiceProjectPaths,
      ];
      const hooksTargetsReport = Array.from(
        new Set([
          ...hooksTargets.targets,
          ...extraHooksTargets,
          ...workspaceTargets,
          ...serviceTargets,
        ]),
      )
        .map((target) => `- ${target} (${getHooksLocationLabel(target)})`)
        .join('\n');
      const windowsLogPath = extraHooksTargets.length
        ? extraHooksTargets[0].replace(
            '/AppData/Roaming/Cursor/User/hooks.json',
            '/AppData/Local/Temp/thread-atlas-hook.log',
          )
        : '';
      const hookExecLogPath = path.join(
        context.globalStorageUri.fsPath,
        'hook-exec.log',
      );
      const hookExecLogTail = await readFileTail(hookExecLogPath, 8000);
      const windowsLogExists = windowsLogPath
        ? await fs
            .stat(windowsLogPath)
            .then(() => true)
            .catch(() => false)
        : false;
      const buildInfo = await readBuildInfo(context);
      const extensionVersion =
        context.extension.packageJSON?.version ?? buildInfo.version ?? 'unknown';
      const events = await readAllEvents(context.globalStorageUri.fsPath);
      const lastEventTs = events
        .map((event) => event.ts)
        .filter((ts): ts is string => Boolean(ts))
        .sort()
        .pop();

      const sessionsCount = stateManager.getSessions().length;
      const threadsCount = stateManager.getThreads().length;
      const baselineConfig = await loadBaselineConfig(
        context.globalStorageUri.fsPath,
      );
      const trainingStats = await getTrainingStats(
        context.globalStorageUri.fsPath,
      );
      const mode = vscode.workspace
        .getConfiguration('threadAtlas')
        .get<ThreadingMode>('threading.mode', 'baseline');
      const lockEnabled = vscode.workspace
        .getConfiguration('threadAtlas')
        .get<boolean>('threading.lockLearnedModel', false);
      const learnedEnabled =
        mode === 'learned' && Boolean(learnedModel?.metrics.accepted);
      const autoPurgeEnabled = vscode.workspace
        .getConfiguration('threadAtlas')
        .get<boolean>('install.autoPurgeOldVersions', true);
      const legacyRunner = legacyRunnerCommand;
      const legacyWslRunner = legacyWslRunnerCommand;
      const aiServiceStorage = await getAiServiceStorage(
        context.extensionPath,
        context.globalStorageUri.fsPath,
        true,
      );
      const aiServiceData = aiServiceStorage
        ? await readAiServiceData(aiServiceStorage.dbPath, context.extensionPath)
        : null;
      const aiServiceState = await readAiServiceState(
        context.globalStorageUri.fsPath,
      );

      const lines = [
        'Thread Atlas Diagnostic Report',
        `Timestamp: ${new Date().toISOString()}`,
        '',
        `Extension version: ${extensionVersion}`,
        `Build commit: ${buildInfo.commit ?? 'n/a'}`,
        `Build time: ${buildInfo.builtAt ?? 'n/a'}`,
        `Build id: ${buildInfo.buildId ?? 'n/a'}`,
        `Extension path: ${context.extension.extensionPath}`,
        `Auto purge enabled: ${autoPurgeEnabled ? 'yes' : 'no'}`,
        `Last purge: ${setupRecord.lastPurgeAt ?? 'n/a'}`,
        `Purged extensions: ${
          setupRecord.purgedExtensions?.length
            ? setupRecord.purgedExtensions.join(', ')
            : 'n/a'
        }`,
        `Purge errors: ${
          setupRecord.purgeErrors?.length
            ? setupRecord.purgeErrors.join(' | ')
            : 'n/a'
        }`,
        '',
        `Platform: ${process.platform} ${process.arch}`,
        `Hooks path: ${hooksPath}`,
        `Hooks service user path: ${hooksServiceUserPath ?? 'n/a'}`,
        `Hooks service project paths: ${
          hooksServiceProjectPaths.length
            ? hooksServiceProjectPaths.join(', ')
            : 'n/a'
        }`,
        `Hooks location: ${hooksLocation}`,
        'Hooks targets:',
        hooksTargetsReport || 'n/a',
        `Hooks file present: ${hooksRaw ? 'yes' : 'no'}`,
        `Hook chains path: ${hookChainsPath}`,
        `Runner command: ${runnerCommand}`,
        `WSL runner command: ${wslRunnerCommand}`,
        `Node path: ${process.execPath}`,
        `Runner path: ${runnerPath || 'n/a'}`,
        `Windows hooks service: ${windowsHookService ? 'yes' : 'no'}`,
        `Windows hook log: ${windowsLogPath || 'n/a'}`,
        `Windows hook log present: ${windowsLogExists ? 'yes' : 'no'}`,
        `Hook exec log: ${hookExecLogPath}`,
        `Hook exec log tail: ${
          hookExecLogTail
            ? redactString(hookExecLogTail, replacements, redactionSettings)
            : 'n/a'
        }`,
        `aiService storage: ${aiServiceStorage?.dbPath ?? 'n/a'}`,
        `aiService source: ${aiServiceStorage?.source ?? 'n/a'}`,
        `aiService workspaceId: ${aiServiceStorage?.workspaceId ?? 'n/a'}`,
        `aiService prompt count: ${
          aiServiceData ? aiServiceData.prompts.length : 'n/a'
        }`,
        `aiService generation count: ${
          aiServiceData ? aiServiceData.generations.length : 'n/a'
        }`,
        `aiService last capture: ${aiServiceState?.lastCaptureAt ?? 'n/a'}`,
        `Legacy runner command: ${legacyRunner}`,
        `Legacy WSL runner command: ${legacyWslRunner}`,
        `THREAD_ATLAS_DATA_DIR: ${process.env.THREAD_ATLAS_DATA_DIR ?? 'unset'}`,
        `Global storage dir: ${context.globalStorageUri.fsPath}`,
        `Hooks installed: ${Object.values(hookStatus).every(Boolean)}`,
        ...Object.entries(hookStatus).map(
          ([eventName, installed]) => `  - ${eventName}: ${installed ? 'OK' : 'missing'}`,
        ),
        `Hooks log path: ${hooksLogPath ?? 'n/a'}`,
        `Hooks log roots: ${hooksLogRoots.length ? hooksLogRoots.join(', ') : 'n/a'}`,
        `Hooks log tail: ${
          hooksLogTail
            ? redactString(hooksLogTail, replacements, redactionSettings)
            : 'n/a'
        }`,
        '',
        ...hookChainsSummary,
        '',
        'hooks.json (paths redacted):',
        hooksJsonDisplay,
        '',
        'hook-chains.json (paths redacted):',
        hookChainsDisplay,
        '',
        `Events captured: ${events.length}`,
        `Last event timestamp: ${lastEventTs ?? 'n/a'}`,
        `Sessions: ${sessionsCount}`,
        `Threads: ${threadsCount}`,
        '',
        `Baseline version: ${baselineConfig.version}`,
        `Baseline threshold: ${baselineConfig.threshold}`,
        `Baseline weights: ${JSON.stringify(baselineConfig.weights)}`,
        `Link gate: ${JSON.stringify(baselineConfig.linkGate)}`,
        '',
        `Threading mode: ${mode}`,
        `Model locked: ${lockEnabled}`,
        `Learned enabled: ${learnedEnabled}`,
        `Training actions (move_session): ${trainingStats.moveActions}`,
        `Training examples: ${trainingStats.examples}`,
        `Pairwise examples: ${trainingStats.pairwise}`,
        learnedModel
          ? `Learned trainedAt: ${learnedModel.trainedAt}`
          : 'Learned trainedAt: n/a',
        learnedModel
          ? `Holdout accuracy: ${learnedModel.metrics.holdoutAccuracy}`
          : 'Holdout accuracy: n/a',
        learnedModel
          ? `Baseline accuracy: ${learnedModel.metrics.baselineAccuracy}`
          : 'Baseline accuracy: n/a',
        learnedModel
          ? `Margin: ${learnedModel.metrics.margin}`
          : 'Margin: n/a',
        learnedModel
          ? `Training examples count: ${
              learnedModel.metrics.trainingExamplesCount ?? 'n/a'
            }`
          : 'Training examples count: n/a',
        learnedModel
          ? `Holdout examples count: ${
              learnedModel.metrics.holdoutExamplesCount ?? 'n/a'
            }`
          : 'Holdout examples count: n/a',
        learnedModel
          ? `Pairwise train/holdout: ${
              learnedModel.metrics.pairwiseCountTrain ?? 'n/a'
            }/${learnedModel.metrics.pairwiseCountHoldout ?? 'n/a'}`
          : 'Pairwise train/holdout: n/a',
        learnedModel
          ? `Runtime (ms): ${learnedModel.metrics.runtimeMs ?? 'n/a'}`
          : 'Runtime (ms): n/a',
      ];

      const report = lines.join('\n');
      outputChannel.clear();
      outputChannel.appendLine(report);
      outputChannel.show(true);
      await vscode.env.clipboard.writeText(report);
      vscode.window.showInformationMessage(
        'Thread Atlas diagnostic report copied to clipboard.',
      );
    },
  );

	  const openHooksLogCommand = vscode.commands.registerCommand(
	    'threadAtlas.openHooksLog',
	    async () => {
	      const hooksLogRoots = await getHooksLogRoots(extraHooksTargets);
	      const hooksLogPath = await findLatestHooksLogPath(hooksLogRoots);
	      if (!hooksLogPath) {
	        vscode.window.showWarningMessage('Thread Atlas: No hooks log found.');
	        return;
	      }
	      const doc = await vscode.workspace.openTextDocument(
	        vscode.Uri.file(hooksLogPath),
	      );
	      await vscode.window.showTextDocument(doc, { preview: false });
	    },
	  );

	  const showHooksServiceActivityCommand = vscode.commands.registerCommand(
	    'threadAtlas.showHooksServiceActivity',
	    async () => {
	      await refreshHooksServiceInfo();
	      const dataDir = context.globalStorageUri.fsPath;
	      const hookExecLogPath = path.join(dataDir, 'hook-exec.log');
	      const hookExecLogTail = await readFileTail(hookExecLogPath, 64_000).catch(
	        () => '',
	      );
	      const hookExecStats = hookExecLogTail
	        ? parseHookExecLogStats(hookExecLogTail)
	        : { total: 0, recent5m: 0, lastExecAt: null, lastExecAgeSec: null };
	      const lastEvent = await readLastEventRecord(dataDir);
	      const lastSelfCheck = await readLastSelfCheckRecord(dataDir);

	      const activeHooksPath = hooksServiceUserPath ?? hooksTargets.primary;
	      const activeConfig = await readHooksConfig(activeHooksPath);

	      outputChannel.clear();
	      outputChannel.appendLine('Thread Atlas: Hook Runner Activity');
	      outputChannel.appendLine(`Active hooks.json: ${activeHooksPath}`);
	      outputChannel.appendLine(`Hooks log: ${hooksLogPath ?? 'n/a'}`);
	      outputChannel.appendLine('');

	      outputChannel.appendLine(`Hook exec log: ${hookExecLogPath}`);
	      outputChannel.appendLine(
	        `Hook execs (tail): ${hookExecStats.total}, last 5m: ${hookExecStats.recent5m}`,
	      );
	      outputChannel.appendLine(
	        `Last hook exec: ${
	          hookExecStats.lastExecAt ?? 'n/a'
	        } (${hookExecStats.lastExecAgeSec ? formatAge(hookExecStats.lastExecAgeSec) : 'n/a'} ago)`,
	      );
	      outputChannel.appendLine('');

	      outputChannel.appendLine(
	        `Last captured event: ${
	          lastEvent?.ts ?? 'n/a'
	        } (${lastEvent?.hook_event_name ?? 'n/a'}, ${lastEvent?.conversation_id ?? 'n/a'})`,
	      );
	      outputChannel.appendLine(
	        `Last self-check: ${
	          lastSelfCheck?.ts ?? 'n/a'
	        } (${lastSelfCheck?.hook_event_name ?? 'n/a'}, ${lastSelfCheck?.conversation_id ?? 'n/a'})`,
	      );
	      outputChannel.appendLine('');

	      outputChannel.appendLine('First hook command per event (active hooks.json):');
	      for (const eventName of HOOK_EVENTS) {
	        const first = extractCommands(activeConfig.hooksRoot[eventName])[0];
	        outputChannel.appendLine(
	          `- ${eventName}: ${first ? first.slice(0, 200) : '(missing)'}`,
	        );
	      }
	      outputChannel.appendLine('');

	      outputChannel.appendLine('--- hook-exec.log tail ---');
	      outputChannel.appendLine(hookExecLogTail.trim().length ? hookExecLogTail.trim() : '(empty)');
	      outputChannel.appendLine('');

	      if (hooksLogPath) {
	        const lines = hooksLogTail
	          .split(/\r?\n/)
	          .filter((l) => l.trim().length > 0);
	        const tailLines = lines.slice(-80).join('\n');
	        outputChannel.appendLine('--- cursor.hooks.log tail ---');
	        outputChannel.appendLine(tailLines || '(empty)');
	      }

	      outputChannel.show(true);
	    },
	  );

  const promptCaptureProbeCommand = vscode.commands.registerCommand(
    'threadAtlas.promptCaptureProbe',
    async () => {
      try {
        await refreshHooksServiceInfo();
        const choice = await vscode.window.showQuickPick(
          [
            {
              label: 'Probe: full capture sweep (all)',
              description: 'Runs hook + storage probes together (single prompt)',
              event: 'full' as const,
            },
            {
              label: 'Probe: beforeSubmitPrompt',
              description: 'Tests prompt submit hooks',
              event: 'beforeSubmitPrompt' as const,
            },
            {
              label: 'Probe: afterAgentResponse',
              description: 'Tests agent response hooks',
              event: 'afterAgentResponse' as const,
            },
            {
              label: 'Probe: hook exec log',
              description: 'Detects any hook execution during prompt',
              event: 'hookExec' as const,
            },
            {
              label: 'Probe: aiService storage',
              description: 'Tests chat storage (aiService.prompts/generations)',
              event: 'aiService' as const,
            },
            {
              label: 'Probe: workspace storage (all keys)',
              description: 'Scans workspaceStorage key changes during prompt',
              event: 'workspaceStorage' as const,
            },
            {
              label: 'Probe: global storage',
              description: 'Scans globalStorage DBs for aiService/chat keys',
              event: 'globalStorage' as const,
            },
            {
              label: 'Probe: extension host logs',
              description: 'Scans extension host output logs for changes',
              event: 'exthost' as const,
            },
            {
              label: 'Probe: appdata activity',
              description: 'Scans AppData Cursor files for changes',
              event: 'appdata' as const,
            },
            {
              label: 'Probe: logs',
              description: 'Scans Cursor logs for changes during prompt',
              event: 'logs' as const,
            },
          ],
          { placeHolder: 'Select hook to probe (10s window)' },
        );
        if (!choice) {
          return;
        }
        const timeoutMs = choice.event === 'full' ? 12000 : 10000;
        vscode.window.showInformationMessage(
          `Probe started for ${choice.event}. Send a prompt within ${Math.round(
            timeoutMs / 1000,
          )} seconds.`,
        );
        if (choice.event === 'full') {
          const logPath = await runFullCaptureProbe(
            context,
            context.globalStorageUri.fsPath,
            timeoutMs,
          );
          const message = `Full capture probe complete.`;
          outputChannel.appendLine(message);
          outputChannel.appendLine(`Full capture probe: ${logPath}`);
          outputChannel.show(true);
          vscode.window.showInformationMessage(message);
          return;
        }
        if (choice.event === 'aiService') {
          const result = await runAiServiceProbe(
            context,
            context.globalStorageUri.fsPath,
            timeoutMs,
          );
          const message = result.fired
            ? 'Probe fired (aiService storage).'
            : 'No aiService storage update within 10s.';
          outputChannel.appendLine(message);
          outputChannel.appendLine(`Probe log: ${result.logPath}`);
          outputChannel.show(true);
          vscode.window.showInformationMessage(message);
          return;
        }
        if (choice.event === 'hookExec') {
          const result = await runHookExecProbe(
            context.globalStorageUri.fsPath,
            timeoutMs,
          );
          const message = result.fired
            ? 'Hook exec detected within window.'
            : 'No hook exec within window.';
          outputChannel.appendLine(message);
          outputChannel.appendLine(`Hook exec probe: ${result.logPath}`);
          outputChannel.show(true);
          vscode.window.showInformationMessage(message);
          return;
        }
        if (choice.event === 'logs') {
          const logPath = await runLogProbe(
            context.globalStorageUri.fsPath,
            timeoutMs,
          );
          const message = `Log probe complete.`;
          outputChannel.appendLine(message);
          outputChannel.appendLine(`Log probe: ${logPath}`);
          outputChannel.show(true);
          vscode.window.showInformationMessage(message);
          return;
        }
        if (choice.event === 'workspaceStorage') {
          const logPath = await runWorkspaceStorageProbe(
            context,
            context.globalStorageUri.fsPath,
            timeoutMs,
          );
          const message = `Workspace storage probe complete.`;
          outputChannel.appendLine(message);
          outputChannel.appendLine(`Workspace storage probe: ${logPath}`);
          outputChannel.show(true);
          vscode.window.showInformationMessage(message);
          return;
        }
        if (choice.event === 'globalStorage') {
          const logPath = await runGlobalStorageProbe(
            context,
            context.globalStorageUri.fsPath,
            timeoutMs,
          );
          const message = `Global storage probe complete.`;
          outputChannel.appendLine(message);
          outputChannel.appendLine(`Global storage probe: ${logPath}`);
          outputChannel.show(true);
          vscode.window.showInformationMessage(message);
          return;
        }
        if (choice.event === 'exthost') {
          const logPath = await runExtensionHostProbe(
            context.globalStorageUri.fsPath,
            timeoutMs,
          );
          const message = `Extension host probe complete.`;
          outputChannel.appendLine(message);
          outputChannel.appendLine(`Extension host probe: ${logPath}`);
          outputChannel.show(true);
          vscode.window.showInformationMessage(message);
          return;
        }
        if (choice.event === 'appdata') {
          const logPath = await runAppDataActivityProbe(
            context.globalStorageUri.fsPath,
            timeoutMs,
          );
          const message = `AppData probe complete.`;
          outputChannel.appendLine(message);
          outputChannel.appendLine(`AppData probe: ${logPath}`);
          outputChannel.show(true);
          vscode.window.showInformationMessage(message);
          return;
        }
        const result = await runPromptCaptureProbe(
          context.globalStorageUri.fsPath,
          choice.event,
        );
        const message = result.fired
          ? `Probe fired (${choice.event}).`
          : `No hook fired for ${choice.event} within 10s${
              result.seenEvent ? ` (saw ${result.seenEvent})` : ''
            }.`;
        outputChannel.appendLine(message);
        outputChannel.appendLine(`Probe log: ${result.logPath}`);
        outputChannel.show(true);
        vscode.window.showInformationMessage(message);
      } catch (error) {
        vscode.window.showErrorMessage(
          `Probe failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  );

  const forceHookTestCommand = vscode.commands.registerCommand(
    'threadAtlas.forceHookTest',
    async () => {
      const workspaceRoot =
        vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '/tmp';
      const conversationId = `force-${Date.now()}`;
      const basePayload = {
        conversation_id: conversationId,
        workspace_roots: [workspaceRoot],
        cursor_version: context.extension.packageJSON?.version ?? 'unknown',
      };
      try {
        await runHookRunner(runnerCommand, {
          ...basePayload,
          hook_event_name: 'beforeSubmitPrompt',
          prompt: 'Force hook test: verify ingestion pipeline.',
        });
        await runHookRunner(runnerCommand, {
          ...basePayload,
          hook_event_name: 'afterAgentResponse',
          text: 'Force hook test response: should appear in audit log.',
        });
        await runHookRunner(runnerCommand, {
          ...basePayload,
          hook_event_name: 'stop',
          status: 'completed',
          loop_count: 1,
        });
        await refreshState();
        vscode.window.showInformationMessage(
          `Thread Atlas: Force hook test wrote events for ${conversationId}.`,
        );
      } catch (error) {
        vscode.window.showErrorMessage(
          `Thread Atlas: Force hook test failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
  );

  const runSelfCheck = async () => {
    const lines: string[] = [];
    const runnerTarget = path.join(
      context.globalStorageUri.fsPath,
      'bin',
      'thread-atlas-hook.mjs',
    );
    let runnerOk = false;
    try {
      await fs.stat(runnerTarget);
      runnerOk = true;
      lines.push(`Runner exists: yes (${runnerTarget})`);
    } catch (error) {
      lines.push(
        `Runner exists: no (${error instanceof Error ? error.message : String(error)})`,
      );
    }

    const conversationId = `self-check-${Date.now()}`;
    const selfCheckPath = path.join(
      context.globalStorageUri.fsPath,
      'state',
      'self-check.jsonl',
    );
    const now = new Date();
    const promptText = 'Thread Atlas self-check event.';
    let appendOk = false;
    try {
      await fs.mkdir(path.dirname(selfCheckPath), { recursive: true });
      const events = [
        {
          id: `${conversationId}-1`,
          ts: now.toISOString(),
          hook_event_name: 'self_check',
          internal_event: true,
          conversation_id: conversationId,
          workspace_roots: [],
          prompt: {
            text: promptText,
            length: promptText.length,
            truncated: false,
          },
        },
        {
          id: `${conversationId}-2`,
          ts: new Date(now.getTime() + 1000).toISOString(),
          hook_event_name: 'self_check',
          internal_event: true,
          conversation_id: conversationId,
          workspace_roots: [],
          status: 'completed',
          loop_count: 0,
        },
      ];
      await fs.appendFile(
        selfCheckPath,
        events.map((event) => `${JSON.stringify(event)}\n`).join(''),
        'utf8',
      );
      appendOk = true;
      lines.push(`JSONL append: ok (${selfCheckPath})`);
    } catch (error) {
      lines.push(
        `JSONL append: failed (${error instanceof Error ? error.message : String(error)})`,
      );
    }

    try {
      await refreshState();
      lines.push('Tree refresh: ok');
    } catch (error) {
      lines.push(
        `Tree refresh: failed (${error instanceof Error ? error.message : String(error)})`,
      );
    }

    return { ok: runnerOk && appendOk, lines };
  };

  const selfCheckCommand = vscode.commands.registerCommand(
    'threadAtlas.selfCheck',
    async () => {
      const result = await runSelfCheck();
      outputChannel.clear();
      outputChannel.appendLine('Thread Atlas Self Check');
      outputChannel.appendLine(result.lines.join('\n'));
      outputChannel.show(true);
      vscode.window.showInformationMessage(
        `Thread Atlas self-check ${result.ok ? 'passed' : 'completed with issues'}.`,
      );
    },
  );

  const verifySetupCommand = vscode.commands.registerCommand(
    'threadAtlas.verifySetup',
    async () => {
      const result = await runSelfCheck();
      const info = await computeSetupInfo();
      const summary =
        info.state === 'READY'
          ? 'Setup is ready.'
          : info.state === 'WAITING_FOR_FIRST_EVENT'
            ? 'Setup is ready, waiting for first session.'
            : info.state === 'NEED_RESTART'
              ? 'Restart required to finish setup.'
              : info.state === 'NOT_ENABLED'
                ? 'Tracking not enabled.'
                : 'Setup error. Open diagnostics for details.';
      vscode.window.showInformationMessage(
        `Thread Atlas: ${summary} (Self check ${result.ok ? 'passed' : 'issues'})`,
      );
      outputChannel.clear();
      outputChannel.appendLine('Thread Atlas Verify Setup');
      outputChannel.appendLine(summary);
      outputChannel.appendLine('');
      outputChannel.appendLine(result.lines.join('\n'));
      outputChannel.show(true);
    },
  );

  const openThreadDetailsCommand = vscode.commands.registerCommand(
    'threadAtlas.openThreadDetails',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      const sessions = stateManager.getSessionsForThread(thread.threadId);
      const trainingStats = await getTrainingStats(
        context.globalStorageUri.fsPath,
      );
      const mode = vscode.workspace
        .getConfiguration('threadAtlas')
        .get<ThreadingMode>('threading.mode', 'baseline');
      const lockEnabled = vscode.workspace
        .getConfiguration('threadAtlas')
        .get<boolean>('threading.lockLearnedModel', false);
      const modelStatus = {
        mode,
        lockEnabled,
        learned: learnedModel
          ? {
              accepted: learnedModel.metrics.accepted,
              trainedAt: learnedModel.trainedAt,
              holdoutAccuracy: learnedModel.metrics.holdoutAccuracy,
              baselineAccuracy: learnedModel.metrics.baselineAccuracy,
              nodeCount: learnedModel.nodeCount,
              runtimeMs: learnedModel.metrics.runtimeMs,
              trainingExamplesCount:
                learnedModel.metrics.trainingExamplesCount ?? trainingStats.examples,
              pairwiseExamplesCount:
                learnedModel.metrics.pairwiseCountTrain ?? trainingStats.pairwise,
            }
          : undefined,
        candidate: candidateModel
          ? {
              accepted: candidateModel.metrics.accepted,
              trainedAt: candidateModel.trainedAt,
              holdoutAccuracy: candidateModel.metrics.holdoutAccuracy,
              baselineAccuracy: candidateModel.metrics.baselineAccuracy,
              nodeCount: candidateModel.nodeCount,
              runtimeMs: candidateModel.metrics.runtimeMs,
            }
          : undefined,
      };

      await openThreadDetailPanel(thread, sessions, async (text) => {
        await vscode.env.clipboard.writeText(text);
        vscode.window.showInformationMessage(
          'Thread resume copied to clipboard.',
        );
      }, async () => {
        await vscode.commands.executeCommand(
          'threadAtlas.explainThread',
          thread.threadId,
        );
      }, async () => {
        await vscode.commands.executeCommand('threadAtlas.improveThreading');
      }, async () => {
        await vscode.commands.executeCommand('threadAtlas.revertToBaseline');
      }, async () => {
        await vscode.commands.executeCommand('threadAtlas.viewLearnedFormula');
      }, async () => {
        await vscode.commands.executeCommand('threadAtlas.toggleModelLock');
      }, async () => {
        await vscode.commands.executeCommand('threadAtlas.resetLearnedModel');
      }, async () => {
        await vscode.commands.executeCommand('threadAtlas.viewCandidateModel');
      }, async () => {
        await vscode.commands.executeCommand('threadAtlas.activateCandidateModel');
      }, async () => {
        await vscode.commands.executeCommand('threadAtlas.discardCandidateModel');
      }, modelStatus);
    },
  );

  const explainThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.explainThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      const sessions = stateManager
        .getSessionsForThread(thread.threadId)
        .slice()
        .sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt));
      const latest = sessions[0];
      if (!latest || !latest.scoreFeatures) {
        vscode.window.showInformationMessage(
          'Thread Atlas: No scoring data available for this thread yet.',
        );
        return;
      }

      const mode = vscode.workspace
        .getConfiguration('threadAtlas')
        .get<ThreadingMode>('threading.mode', 'baseline');
      const baselineConfig = await loadBaselineConfig(
        context.globalStorageUri.fsPath,
      );
      const acceptedModel = learnedModel?.metrics.accepted ? learnedModel : null;

      const scorer =
        mode === 'learned' && acceptedModel
          ? (features: FeatureVector) => evaluateProgram(acceptedModel.program, features)
          : (features: FeatureVector) => baselineScore(features, baselineConfig);

      const baseScore = scorer(latest.scoreFeatures as FeatureVector);
      const featureEntries = Object.entries(latest.scoreFeatures);
      const contributions = featureEntries.map(([key, value]) => {
        if (mode === 'learned' && acceptedModel) {
          const modified = { ...(latest.scoreFeatures as FeatureVector) };
          (modified as Record<string, number>)[key] = 0;
          const delta = baseScore - scorer(modified);
          return { key, contribution: delta };
        }
        const weight =
          (baselineConfig.weights as Record<string, number>)[key] ?? 0;
        return { key, contribution: weight * value };
      });

      contributions.sort(
        (a, b) => Math.abs(b.contribution) - Math.abs(a.contribution),
      );

      const debugEntry = await readScoreDebugEntry(
        context.globalStorageUri.fsPath,
        latest.sessionId,
      );
      const candidates = Array.isArray(debugEntry?.candidates)
        ? (debugEntry?.candidates as Array<{
            threadId?: string;
            title?: string;
            score?: number;
          }>)
        : [];

      outputChannel.clear();
      outputChannel.appendLine(`Thread: ${thread.title}`);
      outputChannel.appendLine(`Mode: ${mode}`);
      outputChannel.appendLine(`Session: ${latest.sessionId}`);
      outputChannel.appendLine(`Score: ${baseScore.toFixed(3)}`);
      outputChannel.appendLine('Top feature contributions:');
      for (const contribution of contributions.slice(0, 5)) {
        outputChannel.appendLine(
          `- ${contribution.key}: ${contribution.contribution.toFixed(3)}`,
        );
      }
      if (candidates.length > 0) {
        outputChannel.appendLine('Top alternatives:');
        for (const candidate of candidates.slice(0, 3)) {
          outputChannel.appendLine(
            `- ${candidate.title ?? candidate.threadId}: ${candidate.score?.toFixed?.(3) ?? 'n/a'}`,
          );
        }
      }
      outputChannel.show(true);
    },
  );

  const openSessionDetailsCommand = vscode.commands.registerCommand(
    'threadAtlas.openSessionDetails',
    async (sessionId?: string) => {
      const session =
        sessionId && typeof sessionId === 'string'
          ? stateManager.getSession(sessionId)
          : await pickSession();
      if (!session) {
        return;
      }
      treeProvider.showSessionDetails(session);
    },
  );

  const resumeThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.resumeThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      const sessions = stateManager.getSessionsForThread(thread.threadId);
      await vscode.env.clipboard.writeText(buildResumeText(thread, sessions));
      vscode.window.showInformationMessage('Thread resume copied to clipboard.');
    },
  );

  const moveSessionCommand = vscode.commands.registerCommand(
    'threadAtlas.moveSession',
    async (sessionId?: string) => {
      const session =
        sessionId && typeof sessionId === 'string'
          ? stateManager.getSession(sessionId)
          : await pickSession({ placeholder: 'Select a session to move' });
      if (!session) {
        return;
      }
      const targetThread = await pickThread({
        includeCreate: true,
        placeholder: 'Move session to thread',
      });
      if (!targetThread) {
        return;
      }
      await stateManager.moveSession(session.sessionId, targetThread.threadId);
      await refreshState();
      vscode.window.showInformationMessage('Session moved.');
    },
  );

  const mergeThreadsCommand = vscode.commands.registerCommand(
    'threadAtlas.mergeThreads',
    async (sourceThreadId?: string) => {
      const source =
        sourceThreadId && typeof sourceThreadId === 'string'
          ? stateManager.getThread(sourceThreadId)
          : await pickThread({ placeholder: 'Select source thread' });
      if (!source) {
        return;
      }
      const target = await pickThread({
        placeholder: 'Select target thread',
      });
      if (!target || target.threadId === source.threadId) {
        return;
      }
      await stateManager.mergeThreads(source.threadId, target.threadId);
      await refreshState();
      vscode.window.showInformationMessage('Threads merged.');
    },
  );

  const renameThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.renameThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      const title = await vscode.window.showInputBox({
        prompt: 'Rename thread',
        value: thread.title,
      });
      if (!title) {
        return;
      }
      await stateManager.renameThread(thread.threadId, title);
      await refreshState();
    },
  );

  const pinThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.pinThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      await stateManager.setThreadPinned(thread.threadId, true);
      await refreshState();
    },
  );

  const unpinThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.unpinThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      await stateManager.setThreadPinned(thread.threadId, false);
      await refreshState();
    },
  );

  const markThreadDoneCommand = vscode.commands.registerCommand(
    'threadAtlas.markThreadDone',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      await stateManager.setThreadStatus(thread.threadId, 'done');
      await refreshState();
    },
  );

  const pauseThreadCommand = vscode.commands.registerCommand(
    'threadAtlas.pauseThread',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      await stateManager.setThreadStatus(thread.threadId, 'paused');
      await refreshState();
    },
  );

  const markThreadActiveCommand = vscode.commands.registerCommand(
    'threadAtlas.markThreadActive',
    async (threadId?: string) => {
      const thread =
        threadId && typeof threadId === 'string'
          ? stateManager.getThread(threadId)
          : await pickThread();
      if (!thread) {
        return;
      }
      await stateManager.setThreadStatus(thread.threadId, 'active');
      await refreshState();
    },
  );

  const showEventDetailsCommand = vscode.commands.registerCommand(
    'threadAtlas.showEventDetails',
    (event) => {
      treeProvider.showEventDetails(event);
    },
  );

  context.subscriptions.push(
    helloCommand,
    installCommand,
    uninstallCommand,
    installDebugHooksCommand,
    cleanUninstallCommand,
    openAuditLogCommand,
    openThreadsCommand,
    refreshCommand,
    restartCommand,
    openPrivacyCommand,
    simulateCommand,
    improveThreadingCommand,
    revertThreadingCommand,
    viewLearnedFormulaCommand,
    viewCandidateModelCommand,
    activateCandidateModelCommand,
    discardCandidateModelCommand,
    toggleModelLockCommand,
    resetLearnedModelCommand,
    diagnosticReportCommand,
	    openHooksLogCommand,
    showHooksServiceActivityCommand,
    promptCaptureProbeCommand,
	    forceHookTestCommand,
    verifySetupCommand,
    selfCheckCommand,
    openThreadDetailsCommand,
    explainThreadCommand,
    openSessionDetailsCommand,
    resumeThreadCommand,
    moveSessionCommand,
    mergeThreadsCommand,
    renameThreadCommand,
    pinThreadCommand,
    unpinThreadCommand,
    markThreadDoneCommand,
    pauseThreadCommand,
    markThreadActiveCommand,
    showEventDetailsCommand,
    configListener,
    treeView,
    outputChannel,
    statusBarItem,
  );

  await refreshStatus();
}

export function deactivate() {}
