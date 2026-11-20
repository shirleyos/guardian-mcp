#!/usr/bin/env node
/**
 * Guardian MCP server.
 *
 * Exposes Guardian's core loop as MCP tools so any MCP-capable agent
 * (Claude Desktop, Cursor, Claude Code, …) can use Guardian as durable,
 * governed memory:
 *
 *   guardian_recall  — read-only: ask memory what it already knows
 *   guardian_signal  — emit a signal, get a governed decision (+provenance)
 *   guardian_outcome — close the loop so the next decision is sharper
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
// precedents learned under this domain and emitted signals are tagged with it —
// so one tenant can host an isolated workload (a coding agent) without its recall
// pulling the tenant's other-domain (e.g. sales) memory. Omit for the whole tenant.
const DOMAIN = process.env.GUARDIAN_DOMAIN;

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
    });
  } catch (e) {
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

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(e: unknown) {
  return {
    content: [{ type: "text" as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }],
    isError: true,
  };
}

const server = new McpServer({ name: "guardian", version: "0.1.0" });

server.registerTool(
  "guardian_recall",
  {
    title: "Recall from Guardian memory",
    description:
      "Recall what Guardian has already learned that is relevant to a query — a read-only semantic " +
      "search over your organization's learned precedents (memory). Returns the nearest precedents, " +
      "each with a similarity score, maturity confidence, and the success/failure counts behind it. " +
      "Use this BEFORE acting to check whether a situation has come up before. Read-only: nothing is " +
      "written and nothing counts against quota.",
    inputSchema: {
      query: z.string().describe("The situation, question, or content to recall relevant memory for."),
      entity_id: z
        .string()
        .optional()
        .describe("Restrict recall to precedents recorded against this entity (your system's stable ID)."),
      limit: z.number().int().min(1).max(25).optional().describe("Max precedents to return (default 5)."),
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
    title: "Emit a signal and get a governed decision",
    description:
      "Emit a signal to Guardian and get back a governed decision — a recommended action with its " +
      "confidence, the path used (a learned precedent vs. fresh reasoning), and a correlation_id for " +
      "provenance. Guardian matches learned precedents automatically; novel signals route to a " +
      "reasoning model. SIDE EFFECTS: this writes a signal to memory and counts against your signal " +
      "quota. Keep the returned correlation_id to report an outcome later with guardian_outcome.",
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
    annotations: { readOnlyHint: false, openWorldHint: true },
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
        if (dc.domain === undefined) dc.domain = DOMAIN; // don't override a caller-set domain
        md.domain_config = dc;
      }
      if (Object.keys(md).length) body.metadata = md;
      return ok(await api("POST", "/v2/signal", body));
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
      "loop and makes the next decision sharper — without it, there is no learning. Outcomes are " +
      "free and unlimited.",
    inputSchema: {
      correlation_id: z.string().describe("The correlation_id from the originating signal's decision."),
      outcome_success: z.boolean().describe("Whether the outcome was a success."),
      outcome_value: z.number().optional().describe("Optional numeric value tied to the outcome (e.g. revenue)."),
      feedback: z.string().optional().describe("Optional free-text note about what happened."),
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  async ({ correlation_id, outcome_success, outcome_value, feedback }) => {
    try {
      const body: Json = { correlation_id, outcome_success };
      if (outcome_value !== undefined) body.outcome_value = outcome_value;
      if (feedback) body.feedback = feedback;
      return ok(await api("POST", "/v2/outcome", body));
    } catch (e) {
      return fail(e);
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
// stderr only — stdout is the MCP channel and must stay clean.
console.error(`guardian-mcp: connected (stdio) → ${API_URL}`);
