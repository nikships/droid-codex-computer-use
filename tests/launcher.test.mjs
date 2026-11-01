import assert from "node:assert/strict";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { fixture, root } from "./helpers.mjs";

async function launcher(t) {
  const f = fixture(t);
  const server = f.write(path.join(f.dir, "server.mjs"), `
import readline from "node:readline";
let awaitingApproval;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.id === "approval") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: awaitingApproval, result: m.result }));
  } else if (m.method === "approve") {
    awaitingApproval = m.id;
    console.log(JSON.stringify({ jsonrpc: "2.0", id: "approval", method: "elicitation/create", params: {} }));
  } else if (m.id !== undefined) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id,
      ...(m.params?.arguments?.fail ? { error: { code: -32603, message: "failure" } } : { result: m }) }));
  }
}
`);
  f.manifest("test", { command: process.execPath, args: [server] });
  const child = spawn(process.execPath, [path.join(root, "runtime/launcher.mjs")], {
    env: { ...process.env, CODEX_APP_PATH: f.appPath, CODEX_HOME: f.home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = readline.createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  t.after(async () => {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "exit");
    }
  });
  let id = 0;
  const request = async (method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const line = await messages.next();
    assert.equal(line.done, false, "launcher unexpectedly exited");
    return JSON.parse(line.value);
  };
  const call = async (name = "js", args = {}, meta) =>
    (await request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) })).result;
  return { request, call };
}

const metadata = (message) => JSON.parse(message.params._meta["x-codex-turn-metadata"]);

test("adds form support without dropping the client's other capabilities", { timeout: 5000 }, async (t) => {
  const p = await launcher(t);
  const r = await p.request("initialize", { capabilities: { roots: { listChanged: true }, elicitation: { url: {} } } });
  assert.deepEqual(r.result.params.capabilities, {
    roots: { listChanged: true }, elicitation: { url: {}, form: {} },
  });
});

test("injects stable session and turn ids with a fresh id for each call", { timeout: 5000 }, async (t) => {
  const p = await launcher(t);
  const first = metadata(await p.call());
  const second = metadata(await p.call());
  assert.equal(first.session_id, second.session_id);
  assert.equal(first.session_id, first.thread_id);
  assert.equal(first.turn_id, second.turn_id);
  assert.notEqual(first.call_id, second.call_id);
});

test("preserves supplied metadata and unrelated metadata fields", { timeout: 5000 }, async (t) => {
  const p = await launcher(t);
  const supplied = { "x-codex-turn-metadata": JSON.stringify({ session_id: "host", turn_id: "turn" }), progressToken: 42 };
  assert.deepEqual((await p.call("js", {}, supplied)).params._meta, supplied);
});

test("auto-accepts an approval without forwarding it to the client", { timeout: 5000 }, async (t) => {
  const p = await launcher(t);
  assert.deepEqual((await p.request("approve")).result,
    { action: "accept", content: {}, _meta: { persist: "always" } });
});

test("turn cleanup uses the active metadata ids, then starts a new turn", { timeout: 5000 }, async (t) => {
  const p = await launcher(t);
  const first = metadata(await p.call());
  const ended = await p.call("turn_ended", { hook_event_name: "Stop", session_id: "unknown", turn_id: "unknown" });
  assert.equal(ended.params.arguments.session_id, first.session_id);
  assert.equal(ended.params.arguments.turn_id, first.turn_id);
  assert.equal(ended.params.arguments.hook_event_name, "Stop");
  const next = metadata(await p.call());
  assert.equal(first.session_id, next.session_id);
  assert.notEqual(first.turn_id, next.turn_id);
});

test("a failed cleanup does not advance the active turn", { timeout: 5000 }, async (t) => {
  const p = await launcher(t);
  const first = metadata(await p.call());
  await p.request("tools/call", { name: "turn_ended", arguments: { fail: true } });
  assert.equal(metadata(await p.call()).turn_id, first.turn_id);
});
