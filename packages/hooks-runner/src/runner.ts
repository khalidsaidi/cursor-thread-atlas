import { promises as fs } from 'node:fs';
import path from 'node:path';
import { normalizeHookEvent, type NormalizedHookEvent } from '@thread-atlas/core';

export type HookProcessResult = {
  normalized: NormalizedHookEvent;
  eventsPath: string;
};

export type RedactionOptions = {
  truncateLimit?: number;
  truncationLength?: number;
  extraPatterns?: string[];
};

export async function processHookPayload(
  payload: unknown,
  dataDir: string,
  options?: RedactionOptions,
): Promise<HookProcessResult> {
  const normalized = normalizeHookEvent(payload, options);
  const isInternal =
    normalized.internal_event === true || normalized.hook_event_name === 'self_check';

  if (isInternal) {
    const stateDir = path.join(dataDir, 'state');
    await fs.mkdir(stateDir, { recursive: true });
    const eventsPath = path.join(stateDir, 'self-check.jsonl');
    await fs.appendFile(eventsPath, `${JSON.stringify(normalized)}\n`, 'utf8');
    await writeLastSelfCheck(dataDir, normalized);
    return { normalized, eventsPath };
  }

  const conversationId = normalized.conversation_id || 'unknown';
  const threadDir = path.join(dataDir, 'threads', conversationId);
  await fs.mkdir(threadDir, { recursive: true });
  const eventsPath = path.join(threadDir, 'events.jsonl');
  await fs.appendFile(eventsPath, `${JSON.stringify(normalized)}\n`, 'utf8');
  await writeLastEvent(dataDir, normalized);
  return { normalized, eventsPath };
}

async function writeLastEvent(
  dataDir: string,
  event: NormalizedHookEvent,
): Promise<void> {
  const stateDir = path.join(dataDir, 'state');
  await fs.mkdir(stateDir, { recursive: true });
  const payload = {
    ts: event.ts,
    hook_event_name: event.hook_event_name,
    conversation_id: event.conversation_id,
  };
  const target = path.join(stateDir, 'last-event.json');
  await fs.writeFile(target, JSON.stringify(payload, null, 2), 'utf8');
}

async function writeLastSelfCheck(
  dataDir: string,
  event: NormalizedHookEvent,
): Promise<void> {
  const stateDir = path.join(dataDir, 'state');
  await fs.mkdir(stateDir, { recursive: true });
  const payload = {
    ts: event.ts,
    hook_event_name: event.hook_event_name,
    conversation_id: event.conversation_id,
  };
  const target = path.join(stateDir, 'last-self-check.json');
  await fs.writeFile(target, JSON.stringify(payload, null, 2), 'utf8');
}

export async function appendErrorLog(dataDir: string, message: string) {
  const logPath = path.join(dataDir, 'errors.log');
  const line = `[${new Date().toISOString()}] ${message}\n`;
  await fs.appendFile(logPath, line, 'utf8');
}
