import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import * as vscode from 'vscode';
import {
  HOOK_EVENTS,
  getDefaultHooksPath,
  installHooks,
  uninstallHooks,
  resolveHooksTargets,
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

async function copyRunnerToGlobalStorage(context: vscode.ExtensionContext) {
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
  return destination.fsPath;
}

function buildRunnerCommand(nodePath: string, runnerPath: string, dataDir: string) {
  if (process.platform === 'win32') {
    return `cmd /c "${nodePath}" "${runnerPath}" --data-dir "${dataDir}"`;
  }
  return `"${nodePath}" "${runnerPath}" --data-dir "${dataDir}"`;
}

function buildWslRunnerCommand(
  linuxNodePath: string,
  linuxRunnerPath: string,
  dataDir: string,
) {
  return `cmd /c "echo ThreadAtlasHook>> %TEMP%\\\\thread-atlas-hook.log & wsl.exe -e \"${linuxNodePath}\" \"${linuxRunnerPath}\" --data-dir \"${dataDir}\""`;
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

function extractWindowsPath(output: string): string | null {
  const match = /[A-Za-z]:\\[^\r\n]+/.exec(output);
  return match ? match[0] : null;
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
        appDataWin = extractWindowsPath(`${result.stdout}\n${result.stderr}`) ?? '';
      } else {
        const result = await runCommand(cmdPath, [
          '-NoProfile',
          '-Command',
          '$env:APPDATA',
        ]);
        appDataWin = extractWindowsPath(`${result.stdout}\n${result.stderr}`) ?? '';
      }
    } catch {
      appDataWin = '';
    }

    if (!appDataWin) {
      let userProfileWin = '';
      try {
        if (cmdPath.endsWith('cmd.exe')) {
          const result = await runCommand(cmdPath, ['/c', 'echo', '%USERPROFILE%']);
          userProfileWin = extractWindowsPath(`${result.stdout}\n${result.stderr}`) ?? '';
        } else {
          const result = await runCommand(cmdPath, [
            '-NoProfile',
            '-Command',
            '$env:USERPROFILE',
          ]);
          userProfileWin = extractWindowsPath(`${result.stdout}\n${result.stderr}`) ?? '';
        }
      } catch {
        userProfileWin = '';
      }
      if (userProfileWin) {
        appDataWin = `${userProfileWin}\\AppData\\Roaming`;
      }
    }
  }

  const targets: string[] = [];
  const appDataWsl = winToWslPath(appDataWin);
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
    const rawBytes = await vscode.workspace.fs.readFile(vscode.Uri.file(hooksPath));
    const raw = Buffer.from(rawBytes).toString('utf8');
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
    if ((error as NodeJS.ErrnoException).code === 'FileNotFound') {
      return { parsed: {}, hooksRoot: {}, raw: '' };
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { parsed: {}, hooksRoot: {}, raw: '' };
    }
    throw error;
  }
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
): Promise<{ version?: string; commit?: string; builtAt?: string }> {
  const buildInfoPath = path.join(context.extensionPath, 'build-info.json');
  try {
    const raw = await fs.readFile(buildInfoPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      version: typeof parsed.version === 'string' ? parsed.version : undefined,
      commit: typeof parsed.commit === 'string' ? parsed.commit : undefined,
      builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : undefined,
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

async function areHooksInstalled(hooksPath: string, runnerCommand: string) {
  const { hooksRoot } = await readHooksConfig(hooksPath);
  return HOOK_EVENTS.every((eventName) =>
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
  try {
    runnerPath = await copyRunnerToGlobalStorage(context);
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

  const outputChannel = vscode.window.createOutputChannel('Thread Atlas Audit');
  const treeProvider = new ThreadAtlasTreeProvider(
    context.globalStorageUri.fsPath,
    outputChannel,
    stateManager,
  );
  const treeView = vscode.window.createTreeView('threadAtlasView', {
    treeDataProvider: treeProvider,
  });

  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100,
  );
  statusBarItem.tooltip = 'Thread Atlas Hook Status';
  statusBarItem.show();

  async function computeSetupInfo(): Promise<SetupInfo> {
    const runnerExists = await fs
      .stat(runnerPath)
      .then(() => true)
      .catch(() => false);
    if (!runnerExists) {
      return {
        state: 'ERROR',
        message: 'Runner missing in global storage',
      };
    }
    if (setupRecord.lastError) {
      return {
        state: 'ERROR',
        message: setupRecord.lastError,
      };
    }

    const workspaceTargets = getWorkspaceHooksPaths();
    const allTargets = Array.from(
      new Set([...hooksTargets.targets, ...extraHooksTargets, ...workspaceTargets]),
    );
    const hookConfigs = await Promise.all(
      allTargets.map(async (target) => ({
        target,
        config: await readHooksConfig(target),
      })),
    );
    const invalidConfig = hookConfigs.find(
      ({ config }) => config.error === 'invalid_json',
    );
    if (invalidConfig) {
      return {
        state: 'ERROR',
        message: `hooks.json invalid at ${invalidConfig.target}`,
      };
    }

    const anyInstalled = hookConfigs.some(({ config, target }) => {
      if (!config.raw) {
        return false;
      }
      const hooksRoot = config.hooksRoot as Record<string, unknown>;
      const expectedCommand = extraHooksTargets.includes(target)
        ? wslRunnerCommand
        : runnerCommand;
      return HOOK_EVENTS.every((eventName) =>
        extractCommands(hooksRoot[eventName]).includes(expectedCommand),
      );
    });

    if (extraHooksTargets.length > 0) {
      const windowsInstalled = hookConfigs.some(({ config, target }) => {
        if (!extraHooksTargets.includes(target) || !config.raw) {
          return false;
        }
        const hooksRoot = config.hooksRoot as Record<string, unknown>;
        return HOOK_EVENTS.every((eventName) =>
          extractCommands(hooksRoot[eventName]).includes(wslRunnerCommand),
        );
      });
      if (!windowsInstalled) {
        return { state: 'NOT_ENABLED', message: 'Windows hooks not installed yet' };
      }
    }

    if (!anyInstalled) {
      return { state: 'NOT_ENABLED', message: 'Hooks not configured for Thread Atlas' };
    }

    if (setupRecord.restartRequired) {
      return { state: 'NEED_RESTART', message: 'Restart required to finish setup' };
    }

    const events = await readAllEvents(context.globalStorageUri.fsPath);
    if (events.length === 0) {
      return {
        state: 'WAITING_FOR_FIRST_EVENT',
        message: 'Waiting for first session',
      };
    }

    return { state: 'READY', message: 'Ready' };
  }

  async function refreshStatus() {
    const info = await computeSetupInfo();
    treeProvider.setSetupInfo(info);
    switch (info.state) {
      case 'NOT_ENABLED':
        statusBarItem.text = 'Thread Atlas: Setup required';
        statusBarItem.command = 'threadAtlas.openThreads';
        break;
      case 'NEED_RESTART':
        statusBarItem.text = 'Thread Atlas: Restart to finish setup';
        statusBarItem.command = 'threadAtlas.restartCursor';
        break;
      case 'WAITING_FOR_FIRST_EVENT':
        statusBarItem.text = 'Thread Atlas: Waiting for first session';
        statusBarItem.command = 'threadAtlas.openThreads';
        break;
      case 'ERROR':
        statusBarItem.text = 'Thread Atlas: Setup error';
        statusBarItem.command = 'threadAtlas.openThreads';
        break;
      case 'READY':
      default:
        statusBarItem.text = '🧵 Thread Atlas: Ready';
        statusBarItem.command = 'threadAtlas.openThreads';
        break;
    }
  }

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
        try {
          extraHooksTargets = await getWindowsHooksTargetsFromWsl();
        } catch {
          extraHooksTargets = [];
        }
        const workspaceTargets = getWorkspaceHooksPaths();
        const targets = Array.from(
          new Set([...hooksTargets.targets, ...extraHooksTargets, ...workspaceTargets]),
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

          const expectedCommand = extraHooksTargets.includes(target)
            ? wslRunnerCommand
            : runnerCommand;
          await installHooks({
            hooksPath: target,
            dataDir: context.globalStorageUri.fsPath,
            runnerCommand: expectedCommand,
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
          'Thread Atlas hooks installed. Restart Cursor to activate.',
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
        const workspaceTargets = getWorkspaceHooksPaths();
        const targets = setupRecord.hookPaths ?? Array.from(
          new Set([...hooksTargets.targets, ...extraHooksTargets, ...workspaceTargets]),
        );
        for (const target of targets) {
          const expectedCommand = extraHooksTargets.includes(target)
            ? wslRunnerCommand
            : runnerCommand;
          await uninstallHooks({
            hooksPath: target,
            dataDir: context.globalStorageUri.fsPath,
            runnerCommand: expectedCommand,
          });
        }
        setupRecord.restartRequired = false;
        setupRecord.installActivationId = undefined;
        setupRecord.lastError = undefined;
        setupRecord.hookPaths = [];
        await writeSetupRecord(context.globalStorageUri.fsPath, setupRecord);
        await refreshStatus();
        treeProvider.refresh();
        vscode.window.showInformationMessage('Thread Atlas hooks removed.');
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
        const workspaceTargets = getWorkspaceHooksPaths();
        const targets = Array.from(
          new Set([...hooksTargets.targets, ...extraHooksTargets, ...workspaceTargets]),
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
          const expectedCommand = extraHooksTargets.includes(target)
            ? debugCommandWin
            : runnerCommand;
          await installHooks({
            hooksPath: target,
            dataDir: context.globalStorageUri.fsPath,
            runnerCommand: expectedCommand,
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
        const workspaceTargets = getWorkspaceHooksPaths();
        const targets = setupRecord.hookPaths ?? Array.from(
          new Set([...hooksTargets.targets, ...workspaceTargets]),
        );
        for (const target of targets) {
          await uninstallHooks({
            hooksPath: target,
            dataDir: context.globalStorageUri.fsPath,
            runnerCommand,
          });
        }
        await deleteStorageContents(context.globalStorageUri);
        setupRecord.restartRequired = false;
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
      const hooksConfig = await readHooksConfig(hooksPath);
      const expectedCommand = extraHooksTargets.includes(hooksPath)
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
      const hooksTargetsReport = Array.from(
        new Set([...hooksTargets.targets, ...extraHooksTargets, ...workspaceTargets]),
      )
        .map((target) => `- ${target} (${getHooksLocationLabel(target)})`)
        .join('\n');
      const windowsLogPath = extraHooksTargets.length
        ? extraHooksTargets[0].replace(
            '/AppData/Roaming/Cursor/User/hooks.json',
            '/AppData/Local/Temp/thread-atlas-hook.log',
          )
        : '';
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

      const lines = [
        'Thread Atlas Diagnostic Report',
        `Timestamp: ${new Date().toISOString()}`,
        '',
        `Extension version: ${extensionVersion}`,
        `Build commit: ${buildInfo.commit ?? 'n/a'}`,
        `Build time: ${buildInfo.builtAt ?? 'n/a'}`,
        '',
        `Platform: ${process.platform} ${process.arch}`,
        `Hooks path: ${hooksPath}`,
        `Hooks location: ${hooksLocation}`,
        'Hooks targets:',
        hooksTargetsReport || 'n/a',
        `Hooks file present: ${hooksRaw ? 'yes' : 'no'}`,
        `Hook chains path: ${hookChainsPath}`,
        `Runner command: ${runnerCommand}`,
        `WSL runner command: ${wslRunnerCommand}`,
        `Node path: ${process.execPath}`,
        `Runner path: ${runnerPath || 'n/a'}`,
        `Windows hook log: ${windowsLogPath || 'n/a'}`,
        `Windows hook log present: ${windowsLogExists ? 'yes' : 'no'}`,
        `THREAD_ATLAS_DATA_DIR: ${process.env.THREAD_ATLAS_DATA_DIR ?? 'unset'}`,
        `Global storage dir: ${context.globalStorageUri.fsPath}`,
        `Hooks installed: ${Object.values(hookStatus).every(Boolean)}`,
        ...Object.entries(hookStatus).map(
          ([eventName, installed]) => `  - ${eventName}: ${installed ? 'OK' : 'missing'}`,
        ),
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
