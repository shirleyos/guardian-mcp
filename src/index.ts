#!/usr/bin/env node
/**
 * Guardian MCP server.
 *
 * Exposes Guardian's core loop as MCP tools so any MCP-capable agent
 * (Claude Desktop, Cursor, Claude Code, …) can use Guardian as durable,
 * governed memory:
 *
 *   guardian_recall  — read-only: ask memory what it already knows
 *   guardian_signal  — record what happened, get a governed decision (+provenance)
 *   guardian_outcome — close the loop: report what worked so memory improves
 *   guardian_pending — list decisions from this session still awaiting an outcome
 *
 * Transport is stdio; auth is an API key passed via the GUARDIAN_API_KEY
 * environment variable (set it in your MCP client config). The API base URL
 * defaults to production and can be overridden with GUARDIAN_API_URL.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const API_URL = (process.env.GUARDIAN_API_URL ?? "https://guardian.useshirley.com").replace(/\/+$/, "");
const API_KEY = process.env.GUARDIAN_API_KEY;
// Optional workload domain (e.g. "engineering"). When set, recall is scoped to
// this domain's memory and emitted signals are tagged with it, so one tenant can
// keep a workload's recall separate from its other-domain memory. This is a
// default tag, not a hard boundary — true isolation needs a domain-scoped key.
const DOMAIN = process.env.GUARDIAN_DOMAIN;
const TIMEOUT_MS = 30_000;

if (!API_KEY) {
  console.error(
    "guardian-mcp: GUARDIAN_API_KEY is required. Set it in your MCP client config " +
      "(get a key at https://portal.useshirley.com)."
  );
  process.exit(1);
}

type Json = Record<string, unknown>;

async function api(method: "GET" | "POST", path: string, body?: Json): Promise<Json> {
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method,
      headers: {
        "X-API-Key": API_KEY as string,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      throw new Error(`Guardian request to ${API_URL}${path} timed out after ${TIMEOUT_MS / 1000}s.`);
    }
    throw new Error(`Could not reach Guardian at ${API_URL} (${e instanceof Error ? e.message : String(e)})`);
  }
  const text = await res.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (res.status === 429) {
    const retry = res.headers.get("retry-after");
    throw new Error(
      `Guardian rate limit (HTTP 429)${retry ? `, retry after ${retry}s` : ""}. Back off and retry.`
    );
  }
  if (!res.ok) {
    const err = (data as { error?: unknown })?.error ?? data;
    const detail = typeof err === "string" ? err : JSON.stringify(err);
    throw new Error(`Guardian ${method} ${path} → HTTP ${res.status}: ${detail}`);
  }
  return data as Json;
}

function qs(params: Record<string, string | number | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") u.set(k, String(v));
  }
  return u.toString();
}

function ok(data: unknown, structuredContent?: Json) {
  const res: {
    content: { type: "text"; text: string }[];
    structuredContent?: Json;
  } = { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
  if (structuredContent) res.structuredContent = structuredContent;
  return res;
}

function fail(e: unknown) {
  return {
    content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }],
    isError: true,
  };
}

// Decisions emitted this session that have not yet had an outcome reported.
// In-process only (one key per server lifetime). Lets an agent — or guardian_pending —
// see which correlation_ids still need guardian_outcome to close the loop.
const pending = new Map<string, { content: string; at: string }>();

const server = new McpServer(
  { name: "guardian", version: "0.2.4" },
  {
    instructions:
      "Guardian is durable, governed memory for your agent. Work the loop: " +
      "(1) call guardian_recall before acting to see what has worked in similar situations; " +
      "(2) call guardian_signal to record what happened and get a governed decision with a correlation_id; " +
      "(3) once you know the result, call guardian_outcome with that correlation_id to report whether it " +
      "worked — this is the step that makes Guardian learn, so always close the loop. " +
      "Use guardian_pending to see decisions still awaiting an outcome.",
  }
);

server.registerTool(
  "guardian_recall",
  {
    title: "Recall from Guardian memory",
    description:
      "Recall what Guardian has already learned that is relevant to a query — a read-only semantic " +
      "search over your organization's memory. Returns the nearest matches, each with a similarity " +
      "score and an evidence record of the wins and losses behind it, so you can weigh what actually " +
      "worked before. Use this BEFORE acting to check whether a situation has come up before. " +
      "Read-only: nothing is written and nothing counts against quota.",
    inputSchema: {
      query: z.string().describe("The situation, question, or content to recall relevant memory for."),
      entity_id: z
        .string()
        .optional()
        .describe("Restrict recall to memory recorded against this entity (your system's stable ID)."),
      limit: z.number().int().min(1).max(25).optional().describe("Max matches to return (default 5)."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ query, entity_id, limit }) => {
    try {
      return ok(await api("GET", `/v2/recall?${qs({ q: query, entity_id, limit, domain: DOMAIN })}`));
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "guardian_signal",
  {
    title: "Record a signal and get a governed decision",
    description:
      "Record a signal with Guardian and get back a governed decision — a recommended action, the " +
      "evidence behind it, and a correlation_id for provenance. SIDE EFFECTS: this writes a signal to " +
      "memory and counts against your signal quota (it does not modify or delete anything). Keep the " +
      "returned correlation_id and report an outcome later with guardian_outcome — that is what makes " +
      "the memory improve.",
    inputSchema: {
      content: z.string().describe("What happened, in plain text."),
      source_type: z
        .string()
        .optional()
        .describe("call | chat | email | event | telemetry | … (default: system)."),
      entity_id: z
        .string()
        .optional()
        .describe("Stable external ID of the entity this is about (your system's ID, not a display name)."),
      thread_id: z.string().optional().describe("Groups related signals into one causal chain."),
      metadata: z
        .record(z.any())
        .optional()
        .describe("Your context; Guardian stores provenance. May include a domain_config object."),
    },
    outputSchema: {
      correlation_id: z
        .string()
        .optional()
        .describe("Pass this to guardian_outcome to close the loop on this decision."),
      reminder: z.string().optional().describe("Next step to make Guardian learn from this decision."),
      decision: z.any().optional().describe("The full decision payload."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async ({ content, source_type, entity_id, thread_id, metadata }) => {
    try {
      const body: Json = { content };
      if (source_type) body.source_type = source_type;
      if (entity_id) body.entity_id = entity_id;
      if (thread_id) body.thread_id = thread_id;
      const md: Json = { ...(metadata ?? {}) };
      if (DOMAIN) {
        const dc = { ...((md.domain_config as Json) ?? {}) };
        if (dc.domain === undefined) dc.domain = DOMAIN; // default tag; don't override a caller-set domain
        md.domain_config = dc;
      }
      if (Object.keys(md).length) body.metadata = md;
      const data = await api("POST", "/v2/signal", body);
      const cid = typeof data.correlation_id === "string" ? data.correlation_id : undefined;
      let reminder: string | undefined;
      if (cid) {
        pending.set(cid, { content: content.slice(0, 160), at: new Date().toISOString() });
        reminder =
          `After you act on this decision, call guardian_outcome with correlation_id="${cid}" to ` +
          `report whether it worked — that is what makes Guardian learn.`;
      }
      const structured: Json = { decision: data };
      if (cid) structured.correlation_id = cid;
      if (reminder) structured.reminder = reminder;
      return ok(data, structured);
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "guardian_outcome",
  {
    title: "Report an outcome so Guardian learns",
    description:
      "Report the outcome of a prior decision so Guardian learns which responses actually worked. " +
      "Reference the correlation_id returned by guardian_signal. This is the step that closes the " +
      "loop — without it, there is no learning. Outcomes are free and unlimited, and reporting the " +
      "same correlation_id again just updates that decision's record.",
    inputSchema: {
      correlation_id: z.string().describe("The correlation_id from the originating signal's decision."),
      outcome_success: z.boolean().describe("Whether the outcome was a success."),
      outcome_value: z.number().optional().describe("Optional numeric value tied to the outcome (e.g. revenue)."),
      feedback: z.string().optional().describe("Optional free-text note about what happened."),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  async ({ correlation_id, outcome_success, outcome_value, feedback }) => {
    try {
      const body: Json = { correlation_id, outcome_success };
      if (outcome_value !== undefined) body.outcome_value = outcome_value;
      if (feedback) body.feedback = feedback;
      const data = await api("POST", "/v2/outcome", body);
      pending.delete(correlation_id);
      return ok(data);
    } catch (e) {
      return fail(e);
    }
  }
);

server.registerTool(
  "guardian_pending",
  {
    title: "List decisions awaiting an outcome",
    description:
      "List the signal decisions recorded in this session that have not yet had an outcome reported. " +
      "For each, call guardian_outcome with its correlation_id once you know whether it worked, to " +
      "close the loop. Read-only; reflects this server session only.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => {
    const items = [...pending.entries()].map(([correlation_id, v]) => ({
      correlation_id,
      content: v.content,
      at: v.at,
    }));
    return ok({ pending: items, total: items.length });
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
// stderr only — stdout is the MCP channel and must stay clean.
console.error(`guardian-mcp: connected (stdio) → ${API_URL}`);
