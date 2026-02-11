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

  it('preserves internal_event so callers can avoid polluting user data', () => {
    const input = {
      hook_event_name: 'beforeSubmitPrompt',
      conversation_id: 'c3',
      prompt: 'internal',
      internal_event: true,
    };

    const normalized = normalizeHookEvent(input);

    expect(normalized.internal_event).toBe(true);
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

  it('captures shell command previews with redaction', () => {
    const input = {
      hook_event_name: 'beforeShellExecution',
      conversation_id: 'c4',
      command: 'curl https://example.com?token=ghp_1234567890abcdef1234567890abcdef',
    };

    const normalized = normalizeHookEvent(input, { truncateLimit: 200 });
    const summary = summarizeHookEvent(normalized);

    expect(normalized.command?.text).toContain('[REDACTED_TOKEN]');
    expect(summary).toContain('Shell:');
  });

  it('captures MCP tool input safely', () => {
    const input = {
      hook_event_name: 'beforeMCPExecution',
      conversation_id: 'c5',
      tool: 'search',
      arguments: { query: 'hello', token: 'sk-12345678901234567890' },
    };

    const normalized = normalizeHookEvent(input, { truncateLimit: 200 });
    const summary = summarizeHookEvent(normalized);

    expect(normalized.tool).toBe('search');
    expect(normalized.tool_input?.text).toContain('[REDACTED_TOKEN]');
    expect(summary).toContain('MCP: search');
  });
});
