import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { processHookPayload } from './runner';

describe('processHookPayload', () => {
  it('writes a JSONL event without raw edit strings', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-atlas-'));
    const payload = {
      hook_event_name: 'afterFileEdit',
      conversation_id: 'conv-test',
      file_path: 'src/app.ts',
      edits: [{ old: 'secret', new: 'redacted' }],
    };

    const result = await processHookPayload(payload, tempDir, {
      truncationLength: 1000,
    });
    const logged = await fs.readFile(result.eventsPath, 'utf8');

    expect(logged).toContain('afterFileEdit');
    expect(logged).toContain('src/app.ts');
    expect(logged).not.toContain('secret');
    expect(logged).not.toContain('redacted');
  });

  it('writes internal self-check events to a separate file (no threads)', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'thread-atlas-'));
    const payload = {
      hook_event_name: 'self_check',
      conversation_id: 'verify-1',
      internal_event: true,
      prompt: 'internal check',
    };

    const result = await processHookPayload(payload, tempDir, {
      truncationLength: 1000,
    });

    expect(path.basename(result.eventsPath)).toBe('self-check.jsonl');
    expect(result.eventsPath).toContain(path.join('state', 'self-check.jsonl'));

    await expect(
      fs.stat(path.join(tempDir, 'threads', 'verify-1', 'events.jsonl')),
    ).rejects.toBeTruthy();
    await expect(fs.stat(path.join(tempDir, 'state', 'last-event.json'))).rejects.toBeTruthy();
    await expect(fs.stat(path.join(tempDir, 'state', 'last-self-check.json'))).resolves.toBeTruthy();
  });
});
