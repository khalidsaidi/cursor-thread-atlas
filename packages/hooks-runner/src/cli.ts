import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { appendErrorLog, processHookPayload, type RedactionOptions } from './runner';

type HookItem = {
  command: string;
  [key: string]: unknown;
};

type HookChainEntry =
  | {
      command: string;
      baseDir?: string;
      item?: HookItem | string;
    }
  | {
      item: HookItem | string;
      baseDir?: string;
      command?: string;
    }
  | string;

type HookChainsFile = {
  version: 1;
  enabled?: boolean;
  chains: Record<string, HookChainEntry[]>;
};

function parseArgs(argv: string[]) {
  const result: { dataDir?: string; event?: string } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir') {
      result.dataDir = argv[i + 1];
      i += 1;
    } else if (arg === '--event') {
      result.event = argv[i + 1];
      i += 1;
    }
  }
  return result;
}

async function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', (err) => reject(err));
  });
}

async function readChainsFile(dataDir: string): Promise<HookChainsFile | null> {
  const chainsPath = path.join(dataDir, 'hook-chains.json');
  try {
    const raw = await fs.readFile(chainsPath, 'utf8');
    const parsed = JSON.parse(raw) as HookChainsFile;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function readRedactionConfig(
  dataDir: string,
): Promise<RedactionOptions | undefined> {
  const configPath = path.join(dataDir, 'state', 'redaction.json');
  try {
    const raw = await fs.readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const truncationLength =
      typeof parsed.truncationLength === 'number'
        ? parsed.truncationLength
        : undefined;
    const extraPatterns = Array.isArray(parsed.extraPatterns)
      ? parsed.extraPatterns.filter((item): item is string => typeof item === 'string')
      : undefined;
    return {
      truncationLength,
      extraPatterns,
    };
  } catch {
    return undefined;
  }
}

function extractCommand(entry: HookChainEntry): string | null {
  if (typeof entry === 'string') {
    return entry;
  }
  if ('command' in entry && typeof entry.command === 'string') {
    return entry.command;
  }
  if ('item' in entry) {
    const item = entry.item;
    if (typeof item === 'string') {
      return item;
    }
    if (item && typeof item === 'object' && 'command' in item) {
      const command = (item as { command?: unknown }).command;
      return typeof command === 'string' ? command : null;
    }
  }
  return null;
}

function extractBaseDir(entry: HookChainEntry): string | undefined {
  if (typeof entry === 'string') {
    return undefined;
  }
  return 'baseDir' in entry ? entry.baseDir : undefined;
}

function runHookCommand(
  command: string,
  payload: string,
  baseDir?: string,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const trimmed = command.trim();

    const isWindowsCmd = /^cmd(?:\.exe)?\s+\/c\b/i.test(trimmed);
    const isWin32 = process.platform === 'win32';
    const isWsl =
      !isWin32 && (Boolean(process.env.WSL_INTEROP) || Boolean(process.env.WSL_DISTRO_NAME));

    const stripCmdPrefix = (value: string) =>
      value.replace(/^cmd(?:\.exe)?\s+\/c\s+/i, '').trim();
    const wslToWindowsPath = (value: string): string | null => {
      const match = value.match(/^\/mnt\/([a-zA-Z])\/(.*)$/);
      if (!match) {
        return null;
      }
      const drive = match[1].toUpperCase();
      const rest = match[2].replace(/\//g, '\\');
      return `${drive}:\\${rest}`;
    };

    const runViaCmdExe = () => {
      const cmdExeCandidates = ['cmd.exe', '/mnt/c/Windows/System32/cmd.exe'];
      const cmdExe = cmdExeCandidates[0];
      const stripped = stripCmdPrefix(trimmed);
      const winBaseDir = baseDir ? wslToWindowsPath(baseDir) : null;
      const cmdLine = winBaseDir ? `cd /d "${winBaseDir}" & ${stripped}` : stripped;
      return spawn(cmdExe, ['/c', cmdLine], {
        shell: false,
        windowsHide: true,
        cwd: process.cwd(),
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    };

    if (isWindowsCmd && !isWin32 && !isWsl) {
      resolve({ stdout: '', stderr: '', code: 0 });
      return;
    }

    const child =
      isWindowsCmd && isWsl
        ? runViaCmdExe()
        : spawn(command, {
            shell: true,
            cwd: baseDir || process.cwd(),
            env: process.env,
            stdio: ['pipe', 'pipe', 'pipe'],
          });

    let stdout = '';
    let stderr = '';

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      resolve({
        stdout,
        stderr: `${stderr}${stderr ? '\n' : ''}${error instanceof Error ? error.message : String(error)}`,
        code: -1,
      });
    });
    child.on('close', (code) => {
      resolve({ stdout, stderr, code });
    });

    child.stdin.write(payload);
    child.stdin.end();
  });
}

async function runChainedHooks(
  dataDir: string,
  entries: HookChainEntry[],
  payload: string,
): Promise<string[]> {
  const outputs: string[] = [];
  for (const entry of entries) {
    const command = extractCommand(entry);
    if (!command) {
      continue;
    }
    try {
      const result = await runHookCommand(command, payload, extractBaseDir(entry));
      if (result.code !== 0) {
        await appendErrorLog(
          dataDir,
          `hook chain failed (${command}) exit=${result.code} stderr=${result.stderr.trim()}`,
        );
        continue;
      }
      if (result.stdout.trim().length > 0) {
        outputs.push(result.stdout.trim());
      }
    } catch (error) {
      await appendErrorLog(
        dataDir,
        `hook chain error (${command}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return outputs;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataDir = args.dataDir || process.env.THREAD_ATLAS_DATA_DIR;
  if (!dataDir) {
    process.stderr.write('Thread Atlas hook runner: missing data dir.\n');
    process.exit(0);
    return;
  }

  let payloadString = '';
  try {
    payloadString = await readStdin();
  } catch (error) {
    await appendErrorLog(
      dataDir,
      `failed to read stdin: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(0);
    return;
  }

  if (!payloadString.trim()) {
    await appendErrorLog(dataDir, 'empty hook payload');
    process.exit(0);
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(payloadString);
  } catch (error) {
    await appendErrorLog(
      dataDir,
      `invalid hook payload JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(0);
    return;
  }

  const redactionConfig = await readRedactionConfig(dataDir);
  const { normalized } = await processHookPayload(payload, dataDir, redactionConfig);
  const eventName = args.event || normalized.hook_event_name;
  const isInternal =
    normalized.internal_event === true || normalized.hook_event_name === 'self_check';
  const controlEvents = new Set([
    'beforeSubmitPrompt',
    'beforeShellExecution',
    'beforeMCPExecution',
    'beforeReadFile',
    'beforeTabFileRead',
  ]);
  const defaultControlOutput =
    eventName === 'beforeSubmitPrompt' ? '{"continue":true}' : '{"permission":"allow"}';

  // Internal events are written to a separate file and should not trigger chaining.
  if (isInternal) {
    if (eventName === 'stop') {
      process.stdout.write('{}');
    } else if (controlEvents.has(eventName)) {
      process.stdout.write(defaultControlOutput);
    }
    process.exit(0);
    return;
  }

  if (
    normalized.hook_event_name === 'beforeSubmitPrompt' ||
    normalized.hook_event_name === 'afterAgentResponse'
  ) {
    try {
      const stateDir = path.join(dataDir, 'state');
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(
        path.join(stateDir, 'last-agent-event.json'),
        JSON.stringify(
          {
            ...normalized,
            capturedAt: new Date().toISOString(),
          },
          null,
          2,
        ),
        'utf8',
      );
    } catch {
      // ignore writes to agent marker
    }
  }

  const chainsFile = await readChainsFile(dataDir);
  const chainsEnabled = chainsFile ? chainsFile.enabled !== false : false;
  const entries = chainsEnabled ? chainsFile?.chains?.[eventName] || [] : [];

  if (!entries.length) {
    if (eventName === 'stop') {
      process.stdout.write('{}');
    } else if (controlEvents.has(eventName)) {
      process.stdout.write(defaultControlOutput);
    }
    process.exit(0);
    return;
  }

  const outputs = await runChainedHooks(dataDir, entries, payloadString);

  if (eventName === 'stop' || controlEvents.has(eventName)) {
    for (let i = outputs.length - 1; i >= 0; i -= 1) {
      const output = outputs[i];
      try {
        JSON.parse(output);
        process.stdout.write(output);
        process.exit(0);
        return;
      } catch {
        continue;
      }
    }
    process.stdout.write(
      eventName === 'stop' ? '{}' : defaultControlOutput,
    );
  }

  process.exit(0);
}

main().catch(async (error) => {
  const dataDir = process.env.THREAD_ATLAS_DATA_DIR;
  if (dataDir) {
    await appendErrorLog(
      dataDir,
      `runner crash: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  process.exit(0);
});
