// Spawns the built MCP server over stdio and exercises it like a real client.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const API_KEY = process.env.GUARDIAN_API_KEY;
if (!API_KEY) {
  console.error("set GUARDIAN_API_KEY to run the verify");
  process.exit(1);
}

const transport = new StdioClientTransport({
  command: "node",
  args: ["dist/index.js"],
  env: { ...process.env, GUARDIAN_API_KEY: API_KEY },
});

const client = new Client({ name: "verify", version: "1.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log("TOOLS:", tools.map((t) => t.name).join(", "));
for (const t of tools) {
  console.log(`  - ${t.name} readOnly=${t.annotations?.readOnlyHint ?? "?"}`);
}

console.log("\nCALL guardian_recall(q='price objection', limit=2):");
const res = await client.callTool({
  name: "guardian_recall",
  arguments: { query: "price objection", limit: 2 },
});
const text = res.content?.[0]?.text ?? JSON.stringify(res);
console.log("isError:", res.isError ?? false);
try {
  const j = JSON.parse(text);
  console.log("total:", j.total);
  for (const p of j.precedents ?? []) console.log(`  • "${p.query}"  sim=${p.similarity} conf=${p.confidence}`);
} catch {
  console.log(text.slice(0, 500));
}

await client.close();
console.log("\nVERIFY_DONE");
