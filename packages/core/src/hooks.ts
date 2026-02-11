import { z } from 'zod';

const HookEventBaseSchema = z.object({
  hook_event_name: z.string(),
  conversation_id: z.string(),
  // Internal events are emitted by Thread Atlas itself (self-checks, diagnostics).
  // These should not be treated as user sessions/threads.
  internal_event: z.boolean().optional(),
  generation_id: z.string().optional(),
  model: z.string().optional(),
  cursor_version: z.string().optional(),
  workspace_roots: z.array(z.string()).optional(),
  user_email: z.string().optional(),
});

const BeforeSubmitPromptSchema = HookEventBaseSchema.extend({
  hook_event_name: z.literal('beforeSubmitPrompt'),
  prompt: z.string(),
  attachments: z.unknown().optional(),
});

const AfterAgentResponseSchema = HookEventBaseSchema.extend({
  hook_event_name: z.literal('afterAgentResponse'),
  text: z.string(),
});

const AfterFileEditSchema = HookEventBaseSchema.extend({
  hook_event_name: z.literal('afterFileEdit'),
  file_path: z.string(),
  edits: z.unknown().optional(),
});

const BeforeShellExecutionSchema = HookEventBaseSchema.extend({
  hook_event_name: z.literal('beforeShellExecution'),
  command: z.string().optional(),
});

const BeforeMCPExecutionSchema = HookEventBaseSchema.extend({
  hook_event_name: z.literal('beforeMCPExecution'),
  tool: z.string().optional(),
  arguments: z.unknown().optional(),
  input: z.unknown().optional(),
  tool_input: z.unknown().optional(),
});

const BeforeReadFileSchema = HookEventBaseSchema.extend({
  hook_event_name: z.literal('beforeReadFile'),
  path: z.string().optional(),
  file_path: z.string().optional(),
});

const BeforeTabFileReadSchema = HookEventBaseSchema.extend({
  hook_event_name: z.literal('beforeTabFileRead'),
  path: z.string().optional(),
  file_path: z.string().optional(),
});

const AfterTabFileEditSchema = HookEventBaseSchema.extend({
  hook_event_name: z.literal('afterTabFileEdit'),
  file_path: z.string().optional(),
  edits: z.unknown().optional(),
});

const AfterAgentThoughtSchema = HookEventBaseSchema.extend({
  hook_event_name: z.literal('afterAgentThought'),
  text: z.string().optional(),
  thought: z.string().optional(),
});

const StopSchema = HookEventBaseSchema.extend({
  hook_event_name: z.literal('stop'),
  status: z.string(),
  loop_count: z.number().optional(),
});

const KnownHookEventSchema = z.discriminatedUnion('hook_event_name', [
  BeforeSubmitPromptSchema,
  AfterAgentResponseSchema,
  AfterFileEditSchema,
  BeforeShellExecutionSchema,
  BeforeMCPExecutionSchema,
  BeforeReadFileSchema,
  BeforeTabFileReadSchema,
  AfterTabFileEditSchema,
  AfterAgentThoughtSchema,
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
  internal_event?: boolean;
  generation_id?: string;
  model?: string;
  cursor_version?: string;
  workspace_roots?: string[];
  status?: string;
  loop_count?: number;
  prompt?: TextPreview;
  response?: TextPreview;
  thought?: TextPreview;
  command?: TextPreview;
  tool?: string;
  tool_input?: TextPreview;
  file_read?: { file_path: string };
  file_edit?: FileEditSummary;
};

const DEFAULT_TRUNCATE_LIMIT = 4000;
const DEFAULT_REDACTION_PATTERNS: RegExp[] = [
  /AIza[0-9A-Za-z\-_]{10,}/g,
  /ya29\.[0-9A-Za-z\-_]+/g,
  /ghp_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
  /xox[baprs]-[0-9A-Za-z-]{10,}/g,
];

function buildExtraPatterns(patterns?: string[]): RegExp[] {
  if (!patterns || patterns.length === 0) {
    return [];
  }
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

function redactText(text: string, extraPatterns?: string[]): string {
  let result = text;
  for (const pattern of DEFAULT_REDACTION_PATTERNS) {
    result = result.replace(pattern, '[REDACTED_TOKEN]');
  }
  for (const pattern of buildExtraPatterns(extraPatterns)) {
    result = result.replace(pattern, '[REDACTED_TOKEN]');
  }
  return result;
}

function truncateText(
  text: string,
  limit: number,
  originalLength?: number,
): TextPreview {
  const length = typeof originalLength === 'number' ? originalLength : text.length;
  const truncated = length > limit;
  if (text.length <= limit) {
    return { text, length, truncated };
  }
  return { text: text.slice(0, limit), length, truncated };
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

function stringifyInput(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value && typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function buildPreview(
  raw: string | undefined,
  truncateLimit: number,
  extraPatterns?: string[],
): TextPreview | undefined {
  if (!raw) {
    return undefined;
  }
  const redacted = redactText(raw, extraPatterns);
  return truncateText(redacted, truncateLimit, raw.length);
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
  options?: {
    truncateLimit?: number;
    truncationLength?: number;
    extraPatterns?: string[];
  },
): NormalizedHookEvent {
  const ts = new Date().toISOString();
  const id = globalThis.crypto?.randomUUID?.() ?? `evt_${Date.now()}`;
  const truncateLimit =
    options?.truncateLimit ??
    options?.truncationLength ??
    DEFAULT_TRUNCATE_LIMIT;
  const extraPatterns = options?.extraPatterns;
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
    normalized.internal_event = base.internal_event;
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
      const promptPreview = buildPreview(parsed.prompt, truncateLimit, extraPatterns);
      if (promptPreview) {
        normalized.prompt = promptPreview;
      }
      break;
    }
    case 'afterAgentResponse': {
      const responsePreview = buildPreview(parsed.text, truncateLimit, extraPatterns);
      if (responsePreview) {
        normalized.response = responsePreview;
      }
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
      const redactedPath = redactText(parsed.file_path, extraPatterns);
      normalized.file_edit = {
        file_path: redactedPath,
        edits_count: edits?.length,
        chars_added: edits ? charsAdded : undefined,
        chars_removed: edits ? charsRemoved : undefined,
      };
      break;
    }
    case 'beforeShellExecution': {
      const preview = buildPreview(parsed.command, truncateLimit, extraPatterns);
      if (preview) {
        normalized.command = preview;
      }
      break;
    }
    case 'beforeMCPExecution': {
      const toolName = parsed.tool ? redactText(parsed.tool, extraPatterns) : undefined;
      const inputValue =
        stringifyInput(parsed.arguments ?? parsed.input ?? parsed.tool_input) ?? undefined;
      const inputPreview = buildPreview(inputValue, truncateLimit, extraPatterns);
      if (toolName) {
        normalized.tool = toolName;
      }
      if (inputPreview) {
        normalized.tool_input = inputPreview;
      }
      break;
    }
    case 'beforeReadFile':
    case 'beforeTabFileRead': {
      const filePath = parsed.file_path ?? parsed.path;
      if (filePath) {
        normalized.file_read = {
          file_path: redactText(filePath, extraPatterns),
        };
      }
      break;
    }
    case 'afterTabFileEdit': {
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
      if (parsed.file_path) {
        normalized.file_edit = {
          file_path: redactText(parsed.file_path, extraPatterns),
          edits_count: edits?.length,
          chars_added: edits ? charsAdded : undefined,
          chars_removed: edits ? charsRemoved : undefined,
        };
      }
      break;
    }
    case 'afterAgentThought': {
      const thoughtText = parsed.thought ?? parsed.text;
      const thoughtPreview = buildPreview(thoughtText, truncateLimit, extraPatterns);
      if (thoughtPreview) {
        normalized.thought = thoughtPreview;
      }
      break;
    }
    case 'stop': {
      normalized.status = parsed.status;
      normalized.loop_count = parsed.loop_count;
      break;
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
  if (event.thought) {
    return `Thought (${event.thought.length} chars): ${shorten(event.thought.text)}`;
  }
  if (event.command) {
    return `Shell: ${shorten(event.command.text)}`;
  }
  if (event.tool) {
    const suffix = event.tool_input
      ? ` (${event.tool_input.length} chars)`
      : '';
    return `MCP: ${event.tool}${suffix}`;
  }
  if (event.file_read) {
    return `Read: ${event.file_read.file_path}`;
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
