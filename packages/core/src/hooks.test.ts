import { describe, expect, it } from 'vitest';
import { normalizeHookEvent, summarizeHookEvent } from './hooks';

describe('normalizeHookEvent', () => {
  it('truncates prompt text and removes email', () => {
    const input = {
      hook_event_name: 'beforeSubmitPrompt',
      conversation_id: 'c1',
      prompt: 'x'.repeat(5000),
      user_email: 'user@example.com',
    };

    const normalized = normalizeHookEvent(input, { truncateLimit: 4000 });

    expect(normalized.prompt?.text.length).toBe(4000);
    expect(normalized.prompt?.length).toBe(5000);
    expect(normalized.prompt?.truncated).toBe(true);
    expect((normalized as Record<string, unknown>).user_email).toBeUndefined();
  });

  it('summarizes file edits without raw content', () => {
    const input = {
      hook_event_name: 'afterFileEdit',
      conversation_id: 'c2',
      file_path: 'src/index.ts',
      edits: [
        { old: 'hello', new: 'hello world' },
        { before: 'abc', after: 'ab' },
      ],
    };

    const normalized = normalizeHookEvent(input);
    const summary = summarizeHookEvent(normalized);

    expect(normalized.file_edit?.file_path).toBe('src/index.ts');
    expect(normalized.file_edit?.chars_added).toBeGreaterThan(0);
    expect(normalized.file_edit?.chars_removed).toBeGreaterThan(0);
    expect(summary).toContain('Edit: src/index.ts');
    expect(JSON.stringify(normalized)).not.toContain('hello');
  });
});
