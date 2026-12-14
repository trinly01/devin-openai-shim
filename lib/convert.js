// lib/convert.js — PURE message/usage conversion. No I/O: every function is
// a deterministic mapping, unit-testable in milliseconds.
//
// These functions bridge two vocabularies: OpenAI chat-completions request
// shape (roles, content parts, tool_calls) and the plain-text transcript
// format used when a session must be (re)primed or the print transport
// flattens history into a single prompt.

/**
 * Flatten an OpenAI messages array into the plain-text transcript the agent
 * sees when a session is (re)created. Multi-part content keeps only its text
 * (images/files are handled by the blocks layer for ACP; the print transport
 * can't carry them at all).
 *
 * Tool-exchange fidelity: assistant tool calls are annotated with their call
 * id, and tool results repeat that id — on rounds 3+ the model must be able
 * to tell which result answers which call, or it misattributes them.
 * @param {Array} messages
 * @returns {string}
 */
export function flattenMessages(messages) {
  return messages
    .map((m) => {
      const content = contentText(m.content);
      if (m.role === "assistant" && m.tool_calls?.length) {
        const calls = m.tool_calls
          .map((t) => `${t.function.name}(${t.function.arguments})${t.id ? ` id=${t.id}` : ""}`)
          .join(", ");
        return `ASSISTANT: ${content} [tool_calls: ${calls}]`;
      }
      if (m.role === "tool" && m.tool_call_id) {
        return `TOOL RESULT ${m.tool_call_id}: ${content}`;
      }
      const prefix = { system: "SYSTEM", user: "USER", assistant: "ASSISTANT", tool: "TOOL" }[m.role] ?? m.role.toUpperCase();
      return `${prefix}: ${content}`;
    })
    .join("\n\n");
}

/**
 * The unsent delta of a conversation: everything AFTER the last assistant
 * message. Sessions with history already contain every prior turn including
 * their own replies — the genuinely new input is what follows the last
 * assistant turn: tool results (the client executed the calls!) and new
 * user messages. Forwarding only the last USER message — the naive version —
 * silently drops tool results and breaks the multi-round tool loop that is
 * the shim's primary workload. When no assistant message exists yet the
 * whole array is the delta (first turn).
 * @param {Array} messages
 * @returns {Array}
 */
export function deltaMessages(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") return messages.slice(i + 1);
  }
  // No assistant message in the array. Two shapes hide behind this: a first
  // turn (the caller uses the full-array path then anyway) or a client that
  // never echoes assistant replies — where forwarding everything would
  // duplicate what the session already has. The trailing user-ward sequence
  // is the safe delta for both.
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return messages.slice(i);
  }
  return messages;
}

/**
 * Extract text from a message content field regardless of shape (string or
 * OpenAI multi-part array). Pure convenience used across routes.
 * @param {string|Array|null|undefined} content
 * @returns {string}
 */
export function contentText(content) {
  return Array.isArray(content)
    ? content.filter((p) => p.type === "text").map((p) => p.text).join("\n")
    : content ?? "";
}

/**
 * Apply the post-hoc output constraints the backend can't enforce natively:
 * `stop` sequences truncate at first match; max tokens truncate at ~4
 * chars/token (the CLI exposes no sampling or length controls).
 * @param {string} text
 * @param {{stop?: string|string[], max_tokens?: number, max_completion_tokens?: number, max_output_tokens?: number}} opts
 * @returns {string}
 */
export function applyPostHoc(text, { stop, max_tokens, max_completion_tokens, max_output_tokens } = {}) {
  const cap = max_tokens ?? max_completion_tokens ?? max_output_tokens;
  let out = text;
  for (const s of [].concat(stop ?? [])) {
    if (s) {
      const i = out.indexOf(s);
      if (i !== -1) out = out.slice(0, i);
    }
  }
  if (cap) {
    // rough token cap: ~4 chars/token
    out = out.slice(0, cap * 4);
  }
  return out;
}

/** Rough estimate (~4 chars/token) — used only where real counts are missing. */
export const estimateTokens = (s) => Math.ceil((s ?? "").length / 4);

/**
 * ACP prompt-result usage -> OpenAI chat usage. Real counts (including
 * cached input tokens) pass through when the transport reports them;
 * otherwise fall back to estimates flagged `estimated: true`.
 * @param {{inputTokens:number,outputTokens:number,totalTokens:number,cachedReadTokens?:number}|null} u
 * @param {number} estPrompt
 * @param {number} estCompletion
 */
export function realUsage(u, estPrompt, estCompletion) {
  if (!u) {
    return { prompt_tokens: estPrompt, completion_tokens: estCompletion, total_tokens: estPrompt + estCompletion, estimated: true };
  }
  return {
    prompt_tokens: u.inputTokens,
    completion_tokens: u.outputTokens,
    total_tokens: u.totalTokens,
    ...(u.cachedReadTokens ? { prompt_tokens_details: { cached_tokens: u.cachedReadTokens } } : {}),
  };
}
