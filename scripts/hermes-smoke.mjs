#!/usr/bin/env node
/**
 * Manual Hermes smoke test (plan §2.4). Not part of pnpm test.
 *
 *   MORROW_MCP_TOKEN=... node scripts/hermes-smoke.mjs http://127.0.0.1:3001
 *
 * Verifies initialize + tools/list and the exact 11 reminders tools. With
 * HERMES_SMOKE_MUTATE=1 it also creates one task and proposes one change, so
 * only run it against a scratch workspace.
 */
const base = (process.argv[2] ?? process.env["MORROW_MCP_URL"] ?? "http://127.0.0.1:3001").replace(/\/+$/, "");
const token = process.env["MORROW_MCP_TOKEN"] ?? process.env["REMINDERS_MCP_TOKEN"];
if (!token) {
  console.error("MORROW_MCP_TOKEN (or REMINDERS_MCP_TOKEN) is required.");
  process.exit(2);
}

const expected = [
  "reminders_list", "reminders_get", "reminders_search", "reminders_lists",
  "reminders_day", "reminders_create", "reminders_update", "reminders_complete",
  "reminders_snooze", "reminders_skip", "reminders_propose",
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
  const created = await rpc(3, "tools/call", {
    name: "reminders_create",
    arguments: { title: "Hermes smoke test", clientRequestId: `smoke-${Date.now()}` },
  });
  const text = created.result?.content?.[0]?.text ?? "";
  if (!text.includes("serverNowUtc")) throw new Error("clock missing from tool text");
  console.log("ok  reminders_create carries clock");
  const proposed = await rpc(4, "tools/call", {
    name: "reminders_propose",
    arguments: {
      summary: "Smoke proposal",
      operations: [{ kind: "create_task", input: { title: "Hermes smoke proposal" } }],
    },
  });
  const proposalText = proposed.result?.content?.[0]?.text ?? "";
  if (!proposalText.includes("/proposal/")) {
    throw new Error("approvalUrl missing from reminders_propose text");
  }
  console.log("ok  reminders_propose carries approvalUrl");
}
