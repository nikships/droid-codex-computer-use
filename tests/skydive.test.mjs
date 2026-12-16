import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { fixture, root } from "./helpers.mjs";

// A stand-in for the native skydive-bridge. FAKE_LOG records each invocation.
const FAKE_BRIDGE = `
import fs from "node:fs";
const [command, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === "--no-screenshot") flags["no-screenshot"] = true;
  else flags[rest[i].slice(2)] = rest[++i];
}
const mode = process.env.FAKE_MODE ?? "ok";
const log = (event) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ command, flags, event, at: Date.now() }) + "\\n");
const out = (value, code = 0) => { process.stdout.write(JSON.stringify(value) + "\\n"); process.exit(code); };
log("start");
if (command === "status") {
  out(mode === "untrusted"
    ? { ok: true, installed: true, setupComplete: true, accessibilityTrusted: false, screenRecordingAllowed: true, running: false }
    : { ok: true, installed: true, setupComplete: true, accessibilityTrusted: true, screenRecordingAllowed: true,
        running: true, working: false, version: "1.2.3", appPath: "/Fake/Skydive.app" });
}
if (command === "stop") out({ ok: true, status: "stopped", wasWorking: true, stopped: true });
if (command === "frames") {
  if (!fs.existsSync(flags.video)) out({ ok: false, error: { code: "unreadable_video", message: "not a video" } }, 1);
  const frames = [];
  for (let i = 0; i < Number(flags.count); i++) {
    fs.writeFileSync(flags.prefix + "-" + i + ".jpg", "FRAME" + i);
    frames.push({ path: flags.prefix + "-" + i + ".jpg", seconds: i * 2 });
  }
  out({ ok: true, durationSeconds: 9.5, frames });
}
if (command === "run") {
  if (mode === "denied") out({ ok: false, status: "error", error: { code: "accessibility_denied", message: "not trusted" } }, 1);
  if (mode === "garbage") { process.stdout.write("not json\\n"); process.exit(3); }
  const finish = () => {
    if (!flags["no-screenshot"]) fs.writeFileSync(flags.artifacts + "-screen.jpg", "JPEGDATA");
    // Like Skydive asked to record itself: QuickTime saves under the requested name.
    const name = flags.task.match(/save the video to the Desktop with the name (.+)\.$/)?.[1];
    if (name && process.env.SKYDIVE_RECORDINGS_DIR && mode !== "no-video") {
      fs.writeFileSync(process.env.SKYDIVE_RECORDINGS_DIR + "/" + name + ".mov", "MOVIE");
      fs.writeFileSync(process.env.SKYDIVE_RECORDINGS_DIR + "/Screen Recording raw.mov", "RAW");
    }
    log("end");
    out({ ok: true, status: "completed", task: flags.task, durationMs: 1500,
      launcherMessages: ["Check Hacker News"], actions: ["muted microphone"], screenRecordingAllowed: true,
      ...(flags["no-screenshot"] ? {} : { screenshot: flags.artifacts + "-screen.jpg" }) });
  };
  if (mode === "slow") {
    process.on("SIGTERM", () => { log("sigterm"); out({ ok: false, status: "cancelled", stopped: true, task: flags.task }, 1); });
    setTimeout(finish, Number(process.env.FAKE_DELAY ?? 60000));
  } else if (mode === "queued") {
    setTimeout(finish, 300);
  } else {
    finish();
  }
}
`;

function fakeBridge(f) {
  const script = f.write(path.join(f.dir, "fake-bridge.mjs"), FAKE_BRIDGE);
  const bridge = f.write(path.join(f.dir, "skydive-bridge"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  fs.chmodSync(bridge, 0o755);
  return { bridge, logFile: path.join(f.dir, "bridge.log") };
}

const events = (logFile) => fs.existsSync(logFile)
  ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

async function server(t, { mode = "ok", bridgePath, env = {} } = {}) {
  const f = fixture(t);
  const fake = fakeBridge(f);
  const child = spawn(process.execPath, [path.join(root, "runtime/skydive-server.mjs")], {
    env: { ...process.env, SKYDIVE_BRIDGE_PATH: bridgePath ?? fake.bridge, FAKE_MODE: mode, FAKE_LOG: fake.logFile, TMPDIR: f.dir,
      SKYDIVE_RECORDINGS_DIR: path.join(f.dir, "Desktop"), SKYDIVE_RECORDING_WAIT_MS: "3000", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = readline.createInterface({ input: child.stdout });
  const received = [];
  const waiters = [];
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    received.push(message);
    for (const waiter of [...waiters]) {
      if (waiter.match(message)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    }
  });
  t.after(async () => {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  });
  const next = (match) => {
    const found = received.find(match);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => waiters.push({ match, resolve }));
  };
  let id = 0;
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const request = (method, params = {}) => {
    const requestId = ++id;
    send({ jsonrpc: "2.0", id: requestId, method, params });
    return { id: requestId, response: next((m) => m.id === requestId) };
  };
  const call = async (name, args = {}) => (await request("tools/call", { name, arguments: args }).response).result;
  return { f, child, send, request, call, logFile: fake.logFile };
}

test("negotiates the protocol and lists the Skydive tools", { timeout: 5000 }, async (t) => {
  const s = await server(t);
  const init = (await s.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} }).response).result;
  assert.equal(init.protocolVersion, "2025-03-26");
  assert.deepEqual(init.capabilities, { tools: { listChanged: false } });
  const future = (await s.request("initialize", { protocolVersion: "2099-01-01" }).response).result;
  assert.equal(future.protocolVersion, "2025-06-18");
  const tools = (await s.request("tools/list").response).result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), ["skydive_run", "skydive_video_frames", "skydive_status", "skydive_stop"]);
  assert.deepEqual(tools[0].inputSchema.required, ["task"]);
  assert.equal((await s.request("ping").response).result.constructor, Object);
  assert.equal((await s.request("resources/list").response).error.code, -32601);
  assert.equal((await s.request("tools/call", { name: "nope", arguments: {} }).response).error.code, -32602);
});

test("runs a task and returns a screenshot and raw details", { timeout: 5000 }, async (t) => {
  const s = await server(t);
  const result = await s.call("skydive_run", { task: "  Open Hacker News\nand read the top story.  ", timeout_seconds: 42 });
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /ended its session after 1\.5s/);
  assert.match(result.content[0].text, /task title: Check Hacker News/);
  assert.match(result.content[0].text, /Bridge actions: muted microphone/);
  assert.equal(result.content[1].text, "Screen after the task:");
  assert.deepEqual(result.content[2], { type: "image", mimeType: "image/jpeg", data: Buffer.from("JPEGDATA").toString("base64") });
  const details = JSON.parse(result.content.at(-1).text.replace(/^Details: /, ""));
  assert.equal(details.screenshot, undefined, "artifact paths are not leaked after cleanup");
  const run = events(s.logFile).find((event) => event.command === "run");
  assert.equal(run.flags.task, "Open Hacker News\nand read the top story.");
  assert.equal(run.flags.timeout, "42");
  assert.ok(!fs.existsSync(path.dirname(run.flags.artifacts)), "the per-call artifact folder is removed");
});

test("asks Skydive to record itself and returns the recording with keyframes", { timeout: 10000 }, async (t) => {
  const s = await server(t);
  fs.mkdirSync(path.join(s.f.dir, "Desktop"));
  fs.writeFileSync(path.join(s.f.dir, "Desktop", "old.mov"), "OLD");
  fs.utimesSync(path.join(s.f.dir, "Desktop", "old.mov"), 1, 1);
  const result = await s.call("skydive_run", { task: "Open Hacker News.", record_video: true, video_name: "hn-demo", video_frames: 3 });
  assert.equal(result.isError, false, JSON.stringify(result));
  const run = events(s.logFile).find((event) => event.command === "run");
  assert.match(run.flags.task, /^Record your screen while you work\. First start a screen recording of the entire screen with QuickTime Player\. Then do this task: Open Hacker News\. When the task is finished, stop the screen recording and save the video to the Desktop with the name hn-demo\.$/);
  const text = result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
  assert.ok(text.includes(`recording: ${path.join(s.f.dir, "Desktop", "hn-demo.mov")} (0.0 MB, 9.5s)`), text);
  assert.match(text, /Other new videos: .*Screen Recording raw\.mov/);
  assert.doesNotMatch(text, /old\.mov/, "videos from before the task are ignored");
  const images = result.content.filter((item) => item.type === "image").map((item) => Buffer.from(item.data, "base64").toString());
  assert.deepEqual(images, ["FRAME0", "FRAME1", "FRAME2", "JPEGDATA"]);
  const details = JSON.parse(result.content.at(-1).text.replace(/^Details: /, ""));
  assert.equal(details.video.path, path.join(s.f.dir, "Desktop", "hn-demo.mov"));
});

test("reports a missing recording without failing the task", { timeout: 10000 }, async (t) => {
  const s = await server(t, { mode: "no-video" });
  fs.mkdirSync(path.join(s.f.dir, "Desktop"));
  const result = await s.call("skydive_run", { task: "Open Hacker News.", record_video: true });
  assert.equal(result.isError, false);
  assert.match(result.content.map((item) => item.text ?? "").join("\n"), /No screen recording was found/);
});

test("returns keyframes from any video", { timeout: 5000 }, async (t) => {
  const s = await server(t);
  const video = s.f.write(path.join(s.f.dir, "clip.mp4"), "MOVIE");
  const result = await s.call("skydive_video_frames", { path: video, count: 2 });
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.match(result.content[0].text, /9\.5s, 2 keyframes/);
  assert.deepEqual(result.content.filter((item) => item.type === "image").length, 2);
  for (const args of [{ path: path.join(s.f.dir, "missing.mov") }, { path: video, count: 13 }, { path: path.join(s.f.dir, "notes.txt") }]) {
    assert.equal((await s.call("skydive_video_frames", args)).isError, true, JSON.stringify(args));
  }
});

test("can skip the screenshot", { timeout: 5000 }, async (t) => {
  const s = await server(t);
  const result = await s.call("skydive_run", { task: "hi", include_screenshot: false });
  assert.equal(result.isError, false);
  assert.ok(!result.content.some((item) => item.type === "image"));
  assert.equal(events(s.logFile)[0].flags["no-screenshot"], true);
});

test("validates arguments before touching Skydive", { timeout: 5000 }, async (t) => {
  const s = await server(t);
  for (const args of [{}, { task: "   " }, { task: "x".repeat(3501) }, { task: "ok", timeout_seconds: 4 },
    { task: "ok", timeout_seconds: 1801 }, { task: "ok", timeout_seconds: 2.5 }, { task: "ok", video_frames: 13 },
    { task: "ok", record_video: true, video_name: "a/b" }]) {
    const result = await s.call("skydive_run", args);
    assert.equal(result.isError, true, JSON.stringify(args));
  }
  assert.deepEqual(events(s.logFile), []);
});

test("reports helper errors with an actionable hint", { timeout: 5000 }, async (t) => {
  const denied = await server(t, { mode: "denied" });
  const result = await denied.call("skydive_run", { task: "hi" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /accessibility_denied|not trusted/);
  assert.match(result.content[0].text, /Privacy & Security > Accessibility/);

  const garbage = await server(t, { mode: "garbage" });
  const broken = await garbage.call("skydive_run", { task: "hi" });
  assert.equal(broken.isError, true);
  assert.match(broken.content[0].text, /exited \(code 3\) without a result/);

  const missing = await server(t, { bridgePath: "/nonexistent/skydive-bridge" });
  const absent = await missing.call("skydive_status");
  assert.equal(absent.isError, true);
  assert.match(absent.content[0].text, /xcode-select --install/);
});

test("reports status and stop results", { timeout: 5000 }, async (t) => {
  const s = await server(t);
  const status = await s.call("skydive_status");
  assert.equal(status.isError, false);
  assert.match(status.content[0].text, /^Skydive is ready\./);
  const stop = await s.call("skydive_stop");
  assert.equal(stop.isError, false);
  assert.match(stop.content[0].text, /Stopped Skydive's task/);
  const untrusted = await server(t, { mode: "untrusted" });
  assert.match((await untrusted.call("skydive_status")).content[0].text, /not ready[\s\S]*Accessibility/);
});

test("cancelling a call stops Skydive through the helper", { timeout: 10000 }, async (t) => {
  const s = await server(t, { mode: "slow" });
  const run = s.request("tools/call", { name: "skydive_run", arguments: { task: "slow" } });
  while (!events(s.logFile).some((event) => event.event === "start")) await new Promise((r) => setTimeout(r, 20));
  s.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: run.id } });
  const response = await run.response;
  assert.match(response.result.content[0].text, /cancelled and Skydive was stopped/);
  assert.ok(events(s.logFile).some((event) => event.event === "sigterm"));
});

test("client disconnect stops a running task before exiting", { timeout: 10000 }, async (t) => {
  const s = await server(t, { mode: "slow" });
  s.request("tools/call", { name: "skydive_run", arguments: { task: "slow" } });
  while (!events(s.logFile).some((event) => event.event === "start")) await new Promise((r) => setTimeout(r, 20));
  s.child.stdin.end();
  const [code] = await once(s.child, "exit");
  assert.equal(code, 0);
  assert.ok(events(s.logFile).some((event) => event.event === "sigterm"));
});

test("runs one task at a time", { timeout: 10000 }, async (t) => {
  const s = await server(t, { mode: "queued" });
  const results = await Promise.all([s.call("skydive_run", { task: "a" }), s.call("skydive_run", { task: "b" })]);
  assert.ok(results.every((result) => result.isError === false));
  const runs = events(s.logFile).filter((event) => event.command === "run");
  const [firstEnd, secondStart] = [runs.find((e) => e.event === "end"), runs.filter((e) => e.event === "start")[1]];
  assert.ok(secondStart.at >= firstEnd.at, "the second task starts after the first one ends");
});

// MARK: install, uninstall, verify

function installFixture(t) {
  const f = fixture(t);
  f.manifest("test", { command: process.execPath, args: [f.write(path.join(f.dir, "server.mjs"), "")] });
  const skydiveApp = path.join(f.dir, "Skydive.app");
  f.write(path.join(skydiveApp, "Contents/MacOS/Skydive"), "");
  const compilerLog = path.join(f.dir, "compiler.log");
  const compiler = f.write(path.join(f.dir, "swiftc"), `#!/bin/sh
echo "$@" >> "${compilerLog}"
while [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; fi; shift; done
printf '#!/bin/sh\\necho compiled\\n' > "$out"
`);
  fs.chmodSync(compiler, 0o755);
  const install = (flags = [], env = {}) => spawnSync(process.execPath, [path.join(root, "scripts/install.mjs"),
    "--codex-app", f.appPath, "--codex-home", f.home, "--factory-dir", f.factory, "--no-verify", ...flags],
  { encoding: "utf8", env: { ...process.env, CODEX_CU_SWIFTC: compiler, ...env } });
  const config = () => JSON.parse(fs.readFileSync(path.join(f.factory, "mcp.json"), "utf8")).mcpServers;
  const compiles = () => fs.existsSync(compilerLog) ? fs.readFileSync(compilerLog, "utf8").trim().split("\n").length : 0;
  return { f, skydiveApp, install, config, compiles };
}

test("installs the Skydive server next to Computer Use and caches the helper build", (t) => {
  const x = installFixture(t);
  const first = x.install(["--skydive-app", x.skydiveApp]);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.match(first.stdout, /Built the Skydive helper/);
  const installDir = path.join(x.f.factory, "codex-computer-use");
  const entry = x.config().skydive;
  assert.equal(entry.command, x.f.node);
  assert.deepEqual(entry.args, [path.join(installDir, "skydive-server.mjs")]);
  assert.equal(entry.env.CODEX_HOME, x.f.home);
  assert.equal(entry.env.SKYDIVE_APP_PATH, x.skydiveApp);
  assert.match(entry.env.SKYDIVE_RUNTIME_VERSION, /^[a-f0-9]{64}$/);
  assert.equal(entry.timeout, 1900000);
  assert.ok(x.config()["computer-use"], "Computer Use is still installed");
  assert.ok(fs.statSync(path.join(installDir, "skydive-bridge")).mode & 0o100);
  assert.deepEqual(fs.readFileSync(path.join(installDir, "skydive-server.mjs")),
    fs.readFileSync(path.join(root, "runtime/skydive-server.mjs")));
  assert.equal(x.compiles(), 1);

  const again = x.install(["--skydive-app", x.skydiveApp]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /Skydive helper is up to date/);
  assert.equal(x.compiles(), 1, "identical source is not rebuilt");
  assert.equal(x.config().skydive.env.SKYDIVE_RUNTIME_VERSION, entry.env.SKYDIVE_RUNTIME_VERSION);
});

test("preserves user settings on the Skydive entry", (t) => {
  const x = installFixture(t);
  assert.equal(x.install(["--skydive-app", x.skydiveApp]).status, 0);
  const file = path.join(x.f.factory, "mcp.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  Object.assign(config.mcpServers.skydive, { disabledTools: ["skydive_stop"], timeout: 1234, env: { ...config.mcpServers.skydive.env, EXTRA: "1" } });
  fs.writeFileSync(file, JSON.stringify(config));
  assert.equal(x.install(["--skydive-app", x.skydiveApp]).status, 0);
  const entry = x.config().skydive;
  assert.deepEqual(entry.disabledTools, ["skydive_stop"]);
  assert.equal(entry.timeout, 1234);
  assert.equal(entry.env.EXTRA, "1");
});

test("a missing compiler or Skydive app skips only Skydive", (t) => {
  const x = installFixture(t);
  const noCompiler = x.install(["--skydive-app", x.skydiveApp], { CODEX_CU_SWIFTC: "/nonexistent/swiftc" });
  assert.equal(noCompiler.status, 0, noCompiler.stderr);
  assert.match(noCompiler.stdout, /Skydive skipped: Could not compile the Skydive helper/);
  assert.ok(x.config()["computer-use"]);
  assert.equal(x.config().skydive, undefined);

  const optOut = x.install(["--no-skydive"]);
  assert.equal(optOut.status, 0);
  assert.match(optOut.stdout, /Skydive skipped \(--no-skydive\)/);
  assert.equal(x.config().skydive, undefined);

  const badApp = x.install(["--skydive-app", path.join(x.f.dir, "missing.app")]);
  assert.notEqual(badApp.status, 0);
  assert.match(badApp.stderr, /is not a Skydive app/);
});

test("does not replace a Skydive entry this tool did not create unless forced", (t) => {
  const x = installFixture(t);
  x.f.write(path.join(x.f.factory, "mcp.json"), { mcpServers: { skydive: { command: "mine" } } });
  const kept = x.install(["--skydive-app", x.skydiveApp]);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /already has a server named "skydive"/);
  assert.deepEqual(x.config().skydive, { command: "mine" });
  assert.equal(x.install(["--skydive-app", x.skydiveApp, "--force"]).status, 0);
  assert.match(x.config().skydive.args[0], /skydive-server\.mjs$/);
});

test("print and dry run include the Skydive entry without writing", (t) => {
  const x = installFixture(t);
  const printed = x.install(["--skydive-app", x.skydiveApp, "--print"]);
  assert.equal(printed.status, 0, printed.stderr);
  assert.ok(JSON.parse(printed.stdout).skydive);
  const dry = x.install(["--skydive-app", x.skydiveApp, "--dry-run", "--skydive-name", "sky"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /"sky": \{/);
  assert.ok(!fs.existsSync(path.join(x.f.factory, "mcp.json")));
  assert.equal(x.compiles(), 0);
  assert.notEqual(x.install(["--skydive-name", "computer-use"]).status, 0);
});

test("uninstall removes both servers and the install folder", (t) => {
  const x = installFixture(t);
  assert.equal(x.install(["--skydive-app", x.skydiveApp]).status, 0);
  const file = path.join(x.f.factory, "mcp.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.mcpServers.unrelated = { command: "unchanged" };
  fs.writeFileSync(file, JSON.stringify(config));
  const uninstall = (flags = []) => spawnSync(process.execPath, [path.join(root, "scripts/uninstall.mjs"),
    "--factory-dir", x.f.factory, ...flags], { encoding: "utf8" });
  const keep = uninstall(["--keep-skydive"]);
  assert.equal(keep.status, 0, keep.stderr);
  assert.deepEqual(Object.keys(x.config()).sort(), ["skydive", "unrelated"]);
  assert.match(keep.stdout, /Kept .*another MCP entry still uses it/);
  const all = uninstall();
  assert.equal(all.status, 0, all.stderr);
  assert.deepEqual(Object.keys(x.config()), ["unrelated"]);
  assert.ok(!fs.existsSync(path.join(x.f.factory, "codex-computer-use")));
});

function verifySkydive(t, mode, flags = [], { entry = true } = {}) {
  const f = fixture(t);
  const fake = fakeBridge(f);
  f.write(path.join(f.factory, "mcp.json"), { mcpServers: entry ? {
    skydive: { command: process.execPath, args: [path.join(root, "runtime/skydive-server.mjs")],
      env: { SKYDIVE_BRIDGE_PATH: fake.bridge, FAKE_MODE: mode, FAKE_LOG: fake.logFile } },
  } : {} });
  return spawnSync(process.execPath, [path.join(root, "scripts/verify.mjs"), "--factory-dir", f.factory, "--skydive-only", ...flags],
    { encoding: "utf8", timeout: 10000 });
}

test("verify reports a ready Skydive server", (t) => {
  const r = verifySkydive(t, "ok");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ok  skydive server started; tools: skydive_run, skydive_video_frames, skydive_status, skydive_stop/);
  assert.match(r.stdout, /ok  skydive 1\.2\.3 installed and set up/);
  assert.match(r.stdout, /Skydive is ready for Droid/);
});

test("verify can hand Skydive a real task", (t) => {
  const r = verifySkydive(t, "ok", ["--skydive-task", "Open Hacker News."]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ok  skydive ended its session after 1\.5s \(task: Check Hacker News\)/);
});

test("verify fails when a required Skydive is not ready or missing", (t) => {
  const untrusted = verifySkydive(t, "untrusted");
  assert.equal(untrusted.status, 1);
  assert.match(untrusted.stderr, /FAIL: Skydive: .*Accessibility/);
  const missing = verifySkydive(t, "ok", [], { entry: false });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No "skydive" server/);
  const failedTask = verifySkydive(t, "denied", ["--skydive-task", "hi"]);
  assert.equal(failedTask.status, 1);
  assert.match(failedTask.stderr, /FAIL: Skydive: skydive_run/);
});

test("the native helper source type-checks", { skip: spawnSync("/usr/bin/xcode-select", ["-p"]).status !== 0 && "no Xcode Command Line Tools" }, () => {
  const r = spawnSync("/usr/bin/xcrun", ["swiftc", "-typecheck", path.join(root, "runtime/skydive-bridge.swift")], { encoding: "utf8", timeout: 240000 });
  assert.equal(r.status, 0, r.stderr);
});
