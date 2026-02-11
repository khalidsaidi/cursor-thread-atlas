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
  id?: string;
  ts?: string;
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
