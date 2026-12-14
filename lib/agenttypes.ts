// lib/agenttypes.ts — PURE virtual agent-model logic. The Devin CLI ships
// specialist agent harnesses (`devin acp --agent-type …`) — different tool
// surfaces and output handling around the same models. The shim exposes
// them as virtual models because the model name is the ONE configuration
// surface OpenAI-compatible clients (OpenClaw, Directus) are guaranteed to
// have: selecting `devin-summarizer` in a dropdown requires zero
// client-side support for custom extension fields.
//
// The mapping is deliberately static and closed — the CLI's own possible
// values are fixed, and `lister` is excluded: it's an internal session-
// listing utility, not a conversational agent.

export interface AgentTypeMeta {
  /** CLI --agent-type value. */
  type: string;
  /** Virtual model id as exposed to clients. */
  model: string;
  label: string;
  description: string;
  /** Tool surface of the harness — informational for catalog consumers. */
  tools: "none" | "read-only" | "read-only+shell";
}

export const AGENT_TYPES: readonly AgentTypeMeta[] = [
  {
    type: "summarizer",
    model: "devin-summarizer",
    label: "Devin Summarizer",
    description: "Tool-less summarization agent — fast and cheap. Ideal for memory compaction, thread digests, and document condensation in orchestrated workflows.",
    tools: "none",
  },
  {
    type: "review",
    model: "devin-review",
    label: "Devin Reviewer",
    description: "Code-review agent with read-only + shell tools. Reviews diffs for correctness, style, security, performance, completeness.",
    tools: "read-only+shell",
  },
  {
    type: "codemap",
    model: "devin-codemap",
    label: "Devin Codemap",
    description: "Code-map generation agent with read-only tools. Emits the structured <CODEMAP> trace for a codebase.",
    tools: "read-only",
  },
];

const byType = new Map(AGENT_TYPES.map((a) => [a.type, a]));
const byModel = new Map(AGENT_TYPES.map((a) => [a.model, a]));

/** "summarizer" -> meta, or null when the CLI knows no such type. */
export function agentTypeMeta(type: string): AgentTypeMeta | null {
  return byType.get(type) ?? null;
}

/**
 * "devin-summarizer" -> meta, or null for ordinary model uids. Exact match
 * only — virtual names are closed vocabulary, never prefixes or patterns.
 */
export function virtualAgentMeta(uid: string): AgentTypeMeta | null {
  return byModel.get(uid) ?? null;
}

export const isVirtualAgentModel = (uid: string): boolean => byModel.has(uid);
