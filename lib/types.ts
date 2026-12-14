// lib/types.ts — shared wire shapes. Type declarations only: this module
// emits nothing at runtime (every export is a type). Shapes that are truly
// cross-cutting live here; shapes owned by one module stay in that module.
//
// Boundary philosophy: OpenAI request bodies are inherently dynamic — they
// carry whatever fields a client felt like sending — so wire-boundary types
// are permissive (optional fields, index signatures). INTERNAL types
// (ToolCall, ParsedToolCalls, ServingDecision, SessionEntry) are strict:
// that's where correctness lives.

// --- OpenAI message shapes ------------------------------------------------

export interface ContentPart {
  type: string;
  text?: string;
  image_url?: { url?: string };
  file?: { file_data?: string; filename?: string };
}

export interface ToolCall {
  id: string;
  type: string;
  /** Streaming delta position — required by strict OpenAI clients. */
  index?: number;
  function: { name: string; arguments: string };
}

/**
 * tool_calls as echoed back inside client message history — input wire
 * data, loosely shaped by definition. Distinct from ToolCall, which is the
 * strict shape the shim itself emits.
 */
export interface MessageToolCall {
  id?: string;
  type?: string;
  index?: number;
  function?: { name?: string; arguments?: string };
}

export interface Message {
  role: string;
  content?: string | ContentPart[] | null;
  tool_calls?: MessageToolCall[];
  tool_call_id?: string;
  name?: string;
}

// --- Tool declarations ----------------------------------------------------

export interface ToolFunction {
  name?: string;
  description?: string;
  parameters?: unknown;
}

export interface Tool {
  type?: string;
  function?: ToolFunction;
  // Built-in tools (image_generation, web_search, ...) carry their own
  // fields — the wire boundary stays permissive about them.
  [key: string]: unknown;
}

export type ToolChoice =
  | string
  | { type?: string; function?: { name?: string } }
  | null
  | undefined;

// --- Usage ----------------------------------------------------------------

/** What the ACP transport reports on a completed prompt. */
export interface AcpUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedReadTokens?: number;
}

/** OpenAI-shaped usage object. `estimated` flags fallback counting. */
export interface OpenAiUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  estimated?: boolean;
  prompt_tokens_details?: { cached_tokens: number };
}

// --- Request bodies ---------------------------------------------------------

/**
 * Chat-completions request body. Permissive by design: clients send fields
 * from many API generations and the shim normalizes/ignores as documented.
 */
export interface ChatBody {
  model?: string;
  messages?: Message[];
  tools?: Tool[];
  tool_choice?: ToolChoice;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  n?: number;
  user?: string;
  max_tokens?: number;
  max_completion_tokens?: number;
  max_output_tokens?: number;
  stop?: string | string[];
  reasoning_effort?: string;
  thought_level?: string;
  speed?: string;
  response_format?: {
    type?: string;
    json_schema?: { schema?: unknown; [key: string]: unknown };
  };
  functions?: ToolFunction[];
  function_call?: string | { name?: string };
  /** Internal: x-session-id header, injected by the route. */
  __sessionHeader?: string;
  [key: string]: unknown;
}
