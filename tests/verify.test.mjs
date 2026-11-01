import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fixture, root } from "./helpers.mjs";

function verify(t, mode, flags = []) {
  const f = fixture(t);
  const server = f.write(path.join(f.dir, "server.mjs"), `
import readline from "node:readline";
const mode = ${JSON.stringify(mode)};
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.id === undefined) continue;
  if (mode === "exit") process.exit(7);
  if (mode === "hang") continue;
  if (mode === "approval") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, method: "elicitation/create", params: {} }));
    continue;
  }
  let result = {};
  if (m.method === "tools/list") result = { tools: [{ name: "js" }, { name: "turn_ended" }] };
  if (m.method === "tools/call" && m.params.name === "js") {
    const state = { apps: mode === "no-apps" ? 0 : 3, browsers: mode === "browser" ? 1 : 0, errors: [] };
    if (mode === "inventory-error") state.errors = ["browser unavailable"];
    if (mode === "malformed") delete state.browsers;
    result = { content: [{ type: "text", text: "@@" + JSON.stringify(state) + "@@" }] };
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
}
`);
  f.write(path.join(f.factory, "mcp.json"), { mcpServers: {
    "computer-use": { command: mode === "missing" ? path.join(f.dir, "missing") : process.execPath,
      args: [server], disabled: mode === "disabled" },
  } });
  return spawnSync(process.execPath, [path.join(root, "scripts/verify.mjs"), "--factory-dir", f.factory, ...flags],
    { encoding: "utf8", timeout: 5000 });
}

test("warns instead of claiming browser success for an empty inventory", (t) => {
  const r = verify(t, "empty");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /warn browser surface: no browsers/i);
  assert.doesNotMatch(r.stdout, /ok  browser surface/);
});
test("can require browser availability for browser-dependent setups", (t) => {
  const r = verify(t, "empty", ["--require-browser"]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /FAIL:.*browser/i);
});
test("succeeds when a required browser is available", (t) => {
  const r = verify(t, "browser", ["--require-browser"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ok  browser surface: 1/);
});
test("does not report ready when no apps are available", (t) => {
  const r = verify(t, "no-apps");
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /FAIL:.*apps/i);
});
test("reports spawn failure without an unhandled exception", (t) => {
  const r = verify(t, "missing");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /FAIL:.*start/i);
  assert.doesNotMatch(r.stderr, /Unhandled 'error'/);
});
test("reports an early server exit promptly", (t) => {
  const r = verify(t, "exit");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /FAIL:.*exited early/);
});
test("does not mistake a server request for a response with the same id", (t) => {
  const r = verify(t, "approval");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /FAIL:.*approval request/);
});
test("bounds a hung request with an explicit timeout", (t) => {
  const r = verify(t, "hang", ["--timeout-ms", "50"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /FAIL:.*timed out/);
});
test("rejects invalid timeout values before starting a server", (t) => {
  for (const value of ["0", "-1", "NaN", "1.5", "2147483648"]) {
    const r = verify(t, "hang", ["--timeout-ms", value]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /FAIL: --timeout-ms must be a positive integer/);
  }
});
test("does not report a disabled configuration as ready", (t) => {
  const r = verify(t, "disabled");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /FAIL:.*disabled/);
});
test("reports inventory errors without claiming browser readiness", (t) => {
  const r = verify(t, "inventory-error");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /warn browser surface: browser unavailable/);
  assert.match(r.stdout, /Browser control is not verified/);
});
test("strict checks reject inventory failures", (t) => {
  const r = verify(t, "inventory-error", ["--require-browser"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /FAIL:.*browser/);
});
test("rejects malformed inventory data", (t) => {
  const r = verify(t, "malformed", ["--require-browser"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /FAIL: Unexpected inventory data/);
});
