#!/usr/bin/env node
/* eslint-disable no-console */
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

function usage() {
  console.log('Usage: node scripts/force-hook-test.cjs <dataDir> <runnerPath> [nodePath]');
}

const [dataDir, runnerPath, nodePath] = process.argv.slice(2);
if (!dataDir || !runnerPath) {
  usage();
  process.exit(1);
}

const execPath = nodePath || process.execPath;
const runnerCommand = `"${execPath}" "${runnerPath}" --data-dir "${dataDir}"`;
const conversationId = `force-${Date.now()}-${randomUUID()}`;
const workspaceRoot = process.cwd();

const payloads = [
  {
    hook_event_name: 'beforeSubmitPrompt',
    conversation_id: conversationId,
    workspace_roots: [workspaceRoot],
    prompt: 'Force hook test: CLI payload',
  },
  {
    hook_event_name: 'afterAgentResponse',
    conversation_id: conversationId,
    workspace_roots: [workspaceRoot],
    text: 'Force hook test response',
  },
  {
    hook_event_name: 'stop',
    conversation_id: conversationId,
    workspace_roots: [workspaceRoot],
    status: 'completed',
    loop_count: 1,
  },
];

function run(payload) {
  return new Promise((resolve, reject) => {
    const proc = spawn(runnerCommand, { shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
    proc.stdin.write(JSON.stringify(payload));
    proc.stdin.end();
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code && code !== 0) {
        reject(new Error(`Runner exited ${code}: ${stderr.trim()}`));
        return;
      }
      resolve();
    });
  });
}

async function main() {
  for (const payload of payloads) {
    await run(payload);
  }
  const eventsPath = path.join(
    dataDir,
    'threads',
    conversationId,
    'events.jsonl',
  );
  const exists = fs.existsSync(eventsPath);
  console.log(`Wrote events: ${exists ? 'yes' : 'no'} -> ${eventsPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
