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
  const conversationId = normalized.conversation_id || 'unknown';
  const threadDir = path.join(dataDir, 'threads', conversationId);
  await fs.mkdir(threadDir, { recursive: true });
  const eventsPath = path.join(threadDir, 'events.jsonl');
  await fs.appendFile(eventsPath, `${JSON.stringify(normalized)}\n`, 'utf8');
  return { normalized, eventsPath };
}

export async function appendErrorLog(dataDir: string, message: string) {
  const logPath = path.join(dataDir, 'errors.log');
  const line = `[${new Date().toISOString()}] ${message}\n`;
  await fs.appendFile(logPath, line, 'utf8');
}
