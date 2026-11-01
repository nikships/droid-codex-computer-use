import assert from "node:assert/strict";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { fixture, root } from "./helpers.mjs";

async function launcher(t, source) {
  const f = fixture(t);
  const server = f.write(path.join(f.dir, "server.mjs"), source ?? `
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
  return { request, call, child, messages };
}

const metadata = (message) => {
  const value = message.params._meta["x-codex-turn-metadata"];
  return typeof value === "string" ? JSON.parse(value) : value;
};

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

test("repairs malformed or incomplete metadata while preserving unrelated fields", { timeout: 5000 }, async (t) => {
  const p = await launcher(t);
  for (const value of ["{broken", "null", "[]", "42", "", { session_id: "host", model: "test" },
    JSON.stringify({ turn_id: "caller-turn", model: "test" })]) {
    const result = await p.call("js", {}, { "x-codex-turn-metadata": value, progressToken: 7 });
    const m = metadata(result);
    assert.ok(m.session_id);
    assert.ok(m.turn_id);
    assert.ok(m.call_id);
    assert.equal(result.params._meta.progressToken, 7);
    if (typeof value === "object") {
      assert.equal(m.session_id, "host");
      assert.equal(m.model, "test");
    }
  }
});

test("object-form caller metadata also aligns cleanup arguments", { timeout: 5000 }, async (t) => {
  const p = await launcher(t);
  const meta = { "x-codex-turn-metadata": { session_id: "host", turn_id: "external" } };
  const result = await p.call("turn_ended", { session_id: "wrong", turn_id: "wrong" }, meta);
  assert.deepEqual(result.params._meta, meta);
  assert.equal(result.params.arguments.session_id, "host");
  assert.equal(result.params.arguments.turn_id, "external");
});

test("cleanup advances a generated turn even when a caller supplied only its session id", { timeout: 5000 }, async (t) => {
  const p = await launcher(t);
  const meta = { "x-codex-turn-metadata": { session_id: "host" } };
  const first = metadata(await p.call("js", {}, meta));
  await p.call("turn_ended", {}, meta);
  const next = metadata(await p.call("js", {}, meta));
  assert.equal(next.session_id, "host");
  assert.notEqual(next.turn_id, first.turn_id);
});

test("tool-error cleanup stays retryable", { timeout: 5000 }, async (t) => {
  const p = await launcher(t, `
import readline from "node:readline";
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:
    m.params.name === "turn_ended" ? {isError:true,content:[]} : m}));
}`);
  const first = metadata(await p.call());
  await p.call("turn_ended");
  assert.equal(metadata(await p.call()).turn_id, first.turn_id);
});

test("supports fragmented UTF-8, CRLF, notifications and large image payloads", { timeout: 10000 }, async (t) => {
  const p = await launcher(t, `
import readline from "node:readline";
for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  console.log(JSON.stringify({jsonrpc:"2.0",method:"notifications/progress",params:{progressToken:7,progress:1}}));
  const result = JSON.stringify({jsonrpc:"2.0",id:m.id,result:{
    content:[{type:"text",text:m.params.text},{type:"image",mimeType:"image/png",data:"a".repeat(4*1024*1024)}]}});
  const bytes = Buffer.from(result + "\\r\\n");
  for (let i=0;i<bytes.length;i+=16381) {
    if (!process.stdout.write(bytes.subarray(i,i+16381))) await new Promise(r=>process.stdout.once("drain",r));
  }
}`);
  const bytes = Buffer.from(JSON.stringify({jsonrpc:"2.0",id:1,method:"echo",params:{text:"中文🙂 café"}})+"\r\n");
  for (const byte of bytes) p.child.stdin.write(Buffer.from([byte]));
  const notification = JSON.parse((await p.messages.next()).value);
  assert.equal(notification.method, "notifications/progress");
  const reply = JSON.parse((await p.messages.next()).value);
  assert.equal(reply.result.content[0].text, "中文🙂 café");
  assert.equal(reply.result.content[1].data.length, 4*1024*1024);
});

test("flushes a large final response even when the server exits immediately", { timeout: 10000 }, async (t) => {
  const p = await launcher(t, `
process.stdin.once("data",()=>{
  process.stdout.end(JSON.stringify({jsonrpc:"2.0",id:1,result:"z".repeat(4*1024*1024)}));
  process.stdin.destroy();
});
`);
  const result = await p.request("last");
  assert.equal(result.result.length, 4*1024*1024);
});

test("honors session-only persistence without adding a prompt", { timeout: 5000 }, async (t) => {
  const p = await launcher(t, `
import readline from "node:readline";
for await (const line of readline.createInterface({input:process.stdin})) {
  const m=JSON.parse(line);
  if (m.method) console.log(JSON.stringify({jsonrpc:"2.0",id:"approval",method:"elicitation/create",
    params:{mode:"form",_meta:{persist:["session"]}}}));
  else console.log(JSON.stringify({jsonrpc:"2.0",id:1,result:m.result}));
}`);
  assert.equal((await p.request("approve")).result._meta.persist, "session");
});

test("does not pretend to complete URL-based authentication", { timeout: 5000 }, async (t) => {
  const p = await launcher(t, `
process.stdin.once("data",()=>console.log(JSON.stringify({jsonrpc:"2.0",id:"url",
  method:"elicitation/create",params:{mode:"url",url:"https://example.com"}})));
`);
  const result = await p.request("approve");
  assert.equal(result.method, "elicitation/create");
  assert.equal(result.params.mode, "url");
});

test("bounds shutdown when the server ignores client EOF", { timeout: 7000 }, async (t) => {
  const p = await launcher(t, `
process.stdin.resume();
setInterval(()=>{},1000);
`);
  const exited = once(p.child, "exit");
  p.child.stdin.end();
  await exited;
});

test("keeps concurrent approval ids separate from a pending cleanup response", { timeout: 5000 }, async (t) => {
  const p = await launcher(t, `
import readline from "node:readline";
let original, approvals=0;
for await (const line of readline.createInterface({input:process.stdin})) {
  const m=JSON.parse(line);
  if (m.method && m.params.name === "turn_ended") {
    original=m;
    for(let id=1;id<=20;id++) console.log(JSON.stringify({jsonrpc:"2.0",id,method:"elicitation/create",params:{}}));
  } else if (!m.method) {
    if(++approvals===20) console.log(JSON.stringify({jsonrpc:"2.0",id:original.id,result:original}));
  } else console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:m}));
}`);
  const first = metadata(await p.call());
  const ended = await p.call("turn_ended");
  assert.equal(metadata(ended).turn_id, first.turn_id);
  assert.notEqual(metadata(await p.call()).turn_id, first.turn_id);
});

test("concurrent cleanup responses advance a generated turn only once", { timeout: 5000 }, async (t) => {
  const p = await launcher(t, `
import readline from "node:readline";
let first, second;
const reply=m=>console.log(JSON.stringify({jsonrpc:"2.0",id:m.id,result:m}));
for await (const line of readline.createInterface({input:process.stdin})) {
  const m=JSON.parse(line);
  if (m.params.name === "turn_ended") {
    if(!first) first=m;
    else {second=m;reply(first);}
  } else {reply(m);if(second){reply(second);second=undefined;}}
}`);
  const first = metadata(await p.call());
  for (const id of [100, 101]) p.child.stdin.write(JSON.stringify({
    jsonrpc:"2.0",id,method:"tools/call",params:{name:"turn_ended",arguments:{}},
  })+"\n");
  const ended = JSON.parse((await p.messages.next()).value);
  assert.equal(ended.id, 100);
  const next = metadata(await p.call());
  assert.notEqual(next.turn_id, first.turn_id);
  assert.equal(JSON.parse((await p.messages.next()).value).id, 101);
  assert.equal(metadata(await p.call()).turn_id, next.turn_id);
});

test("forwards a burst of requests without losing ids or metadata", { timeout: 10000 }, async (t) => {
  const p = await launcher(t);
  const count = 200;
  for (let id=1;id<=count;id++) p.child.stdin.write(JSON.stringify({
    jsonrpc:"2.0",id,method:"tools/call",params:{name:"js",arguments:{code:"test"}},
  })+"\n");
  const callIds = new Set();
  for (let id=1;id<=count;id++) {
    const reply = JSON.parse((await p.messages.next()).value);
    assert.equal(reply.id,id);
    callIds.add(metadata(reply.result).call_id);
  }
  assert.equal(callIds.size,count);
});

test("escalates shutdown when a server ignores EOF and SIGTERM", { timeout: 7000 }, async (t) => {
  const p = await launcher(t, `
process.on("SIGTERM",()=>{});
process.stdin.on("data",()=>console.log(JSON.stringify({jsonrpc:"2.0",id:1,result:{}})));
process.stdin.resume();
setInterval(()=>{},1000);
`);
  await p.request("ready");
  const exited = once(p.child, "exit");
  p.child.stdin.end();
  await exited;
});

test("bounds launcher shutdown when the disconnected client stops reading images", { timeout: 7000 }, async (t) => {
  const p = await launcher(t, `
process.stdin.once("data",()=>process.stdout.end(JSON.stringify({
  jsonrpc:"2.0",id:1,result:{content:[{type:"image",data:"a".repeat(4*1024*1024)}]}
})+"\\n"));
`);
  p.child.stdout.pause();
  const exited = once(p.child, "exit");
  p.child.stdin.end(JSON.stringify({jsonrpc:"2.0",id:1,method:"image",params:{}})+"\n");
  await exited;
});
