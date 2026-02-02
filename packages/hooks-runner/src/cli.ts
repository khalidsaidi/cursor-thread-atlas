#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { appendErrorLog, processHookPayload } from './runner';

type HookChainEntry = {
  command: string;
  baseDir?: string;
};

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

function runHookCommand(
  entry: HookChainEntry,
  payload: string,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(entry.command, {
      shell: true,
      cwd: entry.baseDir || process.cwd(),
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
    try {
      const result = await runHookCommand(entry, payload);
      if (result.code !== 0) {
        await appendErrorLog(
          dataDir,
          `hook chain failed (${entry.command}) exit=${result.code} stderr=${result.stderr.trim()}`,
        );
        continue;
      }
      if (result.stdout.trim().length > 0) {
        outputs.push(result.stdout.trim());
      }
    } catch (error) {
      await appendErrorLog(
        dataDir,
        `hook chain error (${entry.command}): ${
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

  const { normalized } = await processHookPayload(payload, dataDir);
  const eventName = args.event || normalized.hook_event_name;

  const chainsFile = await readChainsFile(dataDir);
  const chainsEnabled = chainsFile ? chainsFile.enabled !== false : false;
  const entries = chainsEnabled ? chainsFile?.chains?.[eventName] || [] : [];

  if (!entries.length) {
    if (eventName === 'stop') {
      process.stdout.write('{}');
    }
    process.exit(0);
    return;
  }

  const outputs = await runChainedHooks(dataDir, entries, payloadString);

  if (eventName === 'stop') {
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
    process.stdout.write('{}');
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
