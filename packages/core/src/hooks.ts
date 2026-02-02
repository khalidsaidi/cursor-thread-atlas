import { z } from 'zod';

const HookEventBaseSchema = z.object({
  hook_event_name: z.string(),
  conversation_id: z.string(),
  generation_id: z.string().optional(),
  model: z.string().optional(),
  cursor_version: z.string().optional(),
  workspace_roots: z.array(z.string()).optional(),
  user_email: z.string().optional(),
});

const BeforeSubmitPromptSchema = HookEventBaseSchema.extend({
  prompt: z.string(),
  attachments: z.unknown().optional(),
});

const AfterAgentResponseSchema = HookEventBaseSchema.extend({
  text: z.string(),
});

const AfterFileEditSchema = HookEventBaseSchema.extend({
  file_path: z.string(),
  edits: z.unknown().optional(),
});

const StopSchema = HookEventBaseSchema.extend({
  status: z.string(),
  loop_count: z.number().optional(),
});

const KnownHookEventSchema = z.union([
  BeforeSubmitPromptSchema,
  AfterAgentResponseSchema,
  AfterFileEditSchema,
  StopSchema,
]);

export type TextPreview = {
  text: string;
  length: number;
  truncated: boolean;
};

export type FileEditSummary = {
  file_path: string;
  edits_count?: number;
  chars_added?: number;
  chars_removed?: number;
};

export type NormalizedHookEvent = {
  id: string;
  ts: string;
  hook_event_name: string;
  conversation_id: string;
  generation_id?: string;
  model?: string;
  cursor_version?: string;
  workspace_roots?: string[];
  status?: string;
  loop_count?: number;
  prompt?: TextPreview;
  response?: TextPreview;
  file_edit?: FileEditSummary;
};

const DEFAULT_TRUNCATE_LIMIT = 4000;

function truncateText(text: string, limit: number): TextPreview {
  if (text.length <= limit) {
    return { text, length: text.length, truncated: false };
  }
  return { text: text.slice(0, limit), length: text.length, truncated: true };
}

function pickStringField(
  value: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate === 'string') {
      return candidate;
    }
  }
  return undefined;
}

function extractEditLengths(edit: unknown): { added: number; removed: number } {
  if (!edit || typeof edit !== 'object') {
    return { added: 0, removed: 0 };
  }
  const record = edit as Record<string, unknown>;
  const addedField = record.added;
  const removedField = record.removed;
  if (typeof addedField === 'number' || typeof removedField === 'number') {
    return {
      added: typeof addedField === 'number' ? Math.max(addedField, 0) : 0,
      removed: typeof removedField === 'number' ? Math.max(removedField, 0) : 0,
    };
  }

  const before = pickStringField(record, [
    'old',
    'before',
    'previous',
    'from',
    'original',
  ]);
  const after = pickStringField(record, ['new', 'after', 'text', 'content']);
  const beforeLength = before ? before.length : 0;
  const afterLength = after ? after.length : 0;

  if (beforeLength === 0 && afterLength === 0) {
    return { added: 0, removed: 0 };
  }

  if (beforeLength === 0) {
    return { added: afterLength, removed: 0 };
  }
  if (afterLength === 0) {
    return { added: 0, removed: beforeLength };
  }

  if (afterLength >= beforeLength) {
    return { added: afterLength - beforeLength, removed: 0 };
  }

  return { added: 0, removed: beforeLength - afterLength };
}

export function normalizeHookEvent(
  input: unknown,
  options?: { truncateLimit?: number },
): NormalizedHookEvent {
  const ts = new Date().toISOString();
  const id = globalThis.crypto?.randomUUID?.() ?? `evt_${Date.now()}`;
  const truncateLimit = options?.truncateLimit ?? DEFAULT_TRUNCATE_LIMIT;
  const record = (input && typeof input === 'object'
    ? (input as Record<string, unknown>)
    : {}) as Record<string, unknown>;

  const hookEventName =
    typeof record.hook_event_name === 'string'
      ? record.hook_event_name
      : 'unknown';
  const conversationId =
    typeof record.conversation_id === 'string'
      ? record.conversation_id
      : 'unknown';

  const normalized: NormalizedHookEvent = {
    id,
    ts,
    hook_event_name: hookEventName,
    conversation_id: conversationId,
  };

  const baseParse = HookEventBaseSchema.safeParse(record);
  if (baseParse.success) {
    const base = baseParse.data;
    normalized.generation_id = base.generation_id;
    normalized.model = base.model;
    normalized.cursor_version = base.cursor_version;
    normalized.workspace_roots = base.workspace_roots;
  }

  const knownParse = KnownHookEventSchema.safeParse(record);
  if (!knownParse.success) {
    return normalized;
  }

  const parsed = knownParse.data;
  switch (parsed.hook_event_name) {
    case 'beforeSubmitPrompt': {
      const promptPreview = truncateText(parsed.prompt, truncateLimit);
      normalized.prompt = promptPreview;
      break;
    }
    case 'afterAgentResponse': {
      const responsePreview = truncateText(parsed.text, truncateLimit);
      normalized.response = responsePreview;
      break;
    }
    case 'afterFileEdit': {
      const edits = Array.isArray(parsed.edits) ? parsed.edits : undefined;
      let charsAdded = 0;
      let charsRemoved = 0;
      if (edits) {
        for (const edit of edits) {
          const { added, removed } = extractEditLengths(edit);
          charsAdded += added;
          charsRemoved += removed;
        }
      }
      normalized.file_edit = {
        file_path: parsed.file_path,
        edits_count: edits?.length,
        chars_added: edits ? charsAdded : undefined,
        chars_removed: edits ? charsRemoved : undefined,
      };
      break;
    }
    case 'stop': {
      normalized.status = parsed.status;
      normalized.loop_count = parsed.loop_count;
      break;
    }
    default: {
      if ('prompt' in parsed && typeof parsed.prompt === 'string') {
        normalized.prompt = truncateText(parsed.prompt, truncateLimit);
      }
      if ('text' in parsed && typeof parsed.text === 'string') {
        normalized.response = truncateText(parsed.text, truncateLimit);
      }
      if ('file_path' in parsed && typeof parsed.file_path === 'string') {
        normalized.file_edit = { file_path: parsed.file_path };
      }
      if ('status' in parsed && typeof parsed.status === 'string') {
        normalized.status = parsed.status;
      }
    }
  }

  return normalized;
}

function shorten(text: string, limit = 120): string {
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}…`;
}

export function summarizeHookEvent(event: NormalizedHookEvent): string {
  if (event.prompt) {
    return `Prompt (${event.prompt.length} chars): ${shorten(event.prompt.text)}`;
  }
  if (event.response) {
    return `Response (${event.response.length} chars): ${shorten(
      event.response.text,
    )}`;
  }
  if (event.file_edit) {
    const editsCount = event.file_edit.edits_count ?? 0;
    const added = event.file_edit.chars_added ?? 0;
    const removed = event.file_edit.chars_removed ?? 0;
    return `Edit: ${event.file_edit.file_path} (+${added}/-${removed}, ${editsCount} edits)`;
  }
  if (event.status) {
    const loops = event.loop_count ?? 0;
    return `Stop: ${event.status} (loops ${loops})`;
  }
  return event.hook_event_name;
}
