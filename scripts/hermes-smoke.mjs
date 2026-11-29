#!/usr/bin/env node
/**
 * Manual Hermes smoke test (plan §2.4). Not part of pnpm test.
 *
 *   MORROW_MCP_TOKEN=... node scripts/hermes-smoke.mjs http://127.0.0.1:3001
 *
 * Verifies initialize + tools/list and the exact four morrow tools. With
 * HERMES_SMOKE_MUTATE=1 it also proposes one change, so only run it against a
 * scratch workspace.
 */
const base = (process.argv[2] ?? process.env["MORROW_MCP_URL"] ?? "http://127.0.0.1:3001").replace(/\/+$/, "");
const token = process.env["MORROW_MCP_TOKEN"] ?? process.env["REMINDERS_MCP_TOKEN"];
if (!token) {
  console.error("MORROW_MCP_TOKEN (or REMINDERS_MCP_TOKEN) is required.");
  process.exit(2);
}

const expected = [
  "morrow_get_workspace",
  "morrow_propose_changes",
  "morrow_search_items",
  "morrow_get_proposals",
];

async function rpc(id, method, params = {}) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      host: new URL(base).hostname,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
  const text = await response.text();
  if (text.trim().startsWith("{")) return JSON.parse(text);
  const data = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  return JSON.parse(data[data.length - 1] ?? "{}");
}

const init = await rpc(1, "initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "morrow-hermes-smoke", version: "1" },
});
if (!init.result?.serverInfo) throw new Error("initialize returned no serverInfo");

const listed = await rpc(2, "tools/list");
const names = (listed.result?.tools ?? []).map((tool) => tool.name).sort();
if (JSON.stringify(names) !== JSON.stringify([...expected].sort())) {
  throw new Error(`tools/list mismatch: ${names.join(", ")}`);
}
console.log(`ok  initialize + ${names.length} tools`);

if (process.env["HERMES_SMOKE_MUTATE"] === "1") {
  const workspace = await rpc(3, "tools/call", {
    name: "morrow_get_workspace",
    arguments: {},
  });
  const text = workspace.result?.content?.[0]?.text ?? "";
  if (!text.includes("serverNowUtc")) throw new Error("clock missing from tool text");
  console.log("ok  morrow_get_workspace carries clock");
  const proposed = await rpc(4, "tools/call", {
    name: "morrow_propose_changes",
    arguments: {
      summary: "Smoke proposal",
      operations: [{ kind: "create_item", title: "Hermes smoke proposal" }],
      clientRequestId: `smoke-${Date.now()}`,
    },
  });
  const proposalText = proposed.result?.content?.[0]?.text ?? "";
  if (!proposalText.includes("?review=")) {
    throw new Error("reviewUrl missing from morrow_propose_changes text");
  }
  console.log("ok  morrow_propose_changes carries reviewUrl");
}
