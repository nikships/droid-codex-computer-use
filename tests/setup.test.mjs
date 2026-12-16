import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { resolveServer } from "../runtime/codex.mjs";
import { fixture, root } from "./helpers.mjs";

test("ignores malformed manifests and tries the next usable cache entry", (t) => {
  const f = fixture(t);
  const server = { command: process.execPath, args: [f.write(path.join(f.dir, "server.mjs"), "")] };
  const good = f.manifest("good", server);
  const bad = f.manifest("bad", server);
  fs.writeFileSync(bad, "{incomplete");
  fs.utimesSync(good, 1, 1);
  fs.utimesSync(bad, 2, 2);
  assert.equal(resolveServer(f).manifestPath, good);
});

test("tries older manifests when the newest points at a removed runtime", (t) => {
  const f = fixture(t);
  const good = f.manifest("good", { command: process.execPath, args: [f.write(path.join(f.dir, "server.mjs"), "")] });
  const bad = f.manifest("bad", { command: "/missing/node", args: ["/missing/server.mjs"] });
  fs.utimesSync(good, 1, 1);
  fs.utimesSync(bad, 2, 2);
  assert.equal(resolveServer(f).manifestPath, good);
});

test("preserves Node preload flags from current Codex manifests", (t) => {
  const f = fixture(t);
  const preload = f.write(path.join(f.dir, "preload.mjs"), "");
  const script = f.write(path.join(f.dir, "server.mjs"), "");
  const server = { command: process.execPath, args: ["--import", new URL(`file://${preload}`).href, script], env: { TEST: "1" } };
  const manifest = f.manifest("current", server);
  assert.equal(resolveServer(f).manifestPath, manifest);
  assert.deepEqual(resolveServer(f).args, server.args);
  assert.deepEqual(resolveServer(f).env, server.env);
});

test("skips stale preload paths and malformed manifest environments", (t) => {
  const f = fixture(t);
  const script = f.write(path.join(f.dir, "server.mjs"), "");
  const good = f.manifest("good", { command: process.execPath, args: [script] });
  const bad = f.manifest("bad", { command: process.execPath, args: ["--import=file:///missing/preload.mjs", script] });
  const invalid = f.manifest("invalid", { command: process.execPath, args: [script], env: "not-an-object" });
  fs.utimesSync(good, 1, 1);
  fs.utimesSync(bad, 2, 2);
  fs.utimesSync(invalid, 3, 3);
  assert.equal(resolveServer(f).manifestPath, good);
});

test("reinstall preserves tool allowlists, timeouts, and user environment", (t) => {
  const f = fixture(t);
  f.manifest("test", { command: process.execPath, args: [f.write(path.join(f.dir, "server.mjs"), "")] });
  const launcher = path.join(f.factory, "codex-computer-use/launcher.mjs");
  const configFile = f.write(path.join(f.factory, "mcp.json"), { mcpServers: {
    "computer-use": {
      command: f.node, args: [launcher], disabled: true,
      enabledTools: ["js"], disabledTools: ["turn_ended"], timeout: 123456,
      connectTimeout: 54321, env: { SKY_ENABLE_AUDIO: "1", CODEX_HOME: "/old/home" },
    },
    unrelated: { command: "unchanged" },
  } });
  const result = spawnSync(process.execPath, [path.join(root, "scripts/install.mjs"),
    "--codex-app", f.appPath, "--codex-home", f.home, "--factory-dir", f.factory, "--no-skydive"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Server remains disabled. Skipping/);
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  const entry = config.mcpServers["computer-use"];
  assert.deepEqual(entry.enabledTools, ["js"]);
  assert.deepEqual(entry.disabledTools, ["turn_ended"]);
  assert.equal(entry.disabled, true);
  assert.equal(entry.timeout, 123456);
  assert.equal(entry.connectTimeout, 54321);
  assert.equal(entry.env.SKY_ENABLE_AUDIO, "1");
  assert.equal(entry.env.CODEX_HOME, f.home);
  assert.deepEqual(config.mcpServers.unrelated, { command: "unchanged" });
});

test("uninstall keeps the shared launcher while another named entry uses it", (t) => {
  const f = fixture(t);
  const launcher = f.write(path.join(f.factory, "codex-computer-use/launcher.mjs"), "");
  const entry = { command: process.execPath, args: [launcher] };
  const configFile = f.write(path.join(f.factory, "mcp.json"), { mcpServers: { first: entry, second: entry } });
  const run = (name) => spawnSync(process.execPath, [path.join(root, "scripts/uninstall.mjs"),
    "--name", name, "--factory-dir", f.factory], { encoding: "utf8" });
  assert.equal(run("first").status, 0);
  assert.ok(fs.existsSync(launcher), "the second entry still needs the shared launcher");
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(configFile)).mcpServers), ["second"]);
  assert.equal(run("second").status, 0);
  assert.ok(!fs.existsSync(launcher));
});

test("runtime fingerprint is stable on reinstall and changes when either runtime file changes", (t) => {
  const f = fixture(t);
  f.manifest("test", { command: process.execPath, args: [f.write(path.join(f.dir, "server.mjs"), "")] });
  const checkout = path.join(f.dir, "checkout");
  for (const folder of ["scripts", "runtime"]) {
    fs.cpSync(path.join(root, folder), path.join(checkout, folder), { recursive: true });
  }
  const install = () => {
    const r = spawnSync(process.execPath, [path.join(checkout, "scripts/install.mjs"),
      "--codex-app", f.appPath, "--codex-home", f.home, "--factory-dir", f.factory, "--no-verify", "--no-skydive"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(fs.readFileSync(path.join(f.factory, "mcp.json"), "utf8"))
      .mcpServers["computer-use"].env.CODEX_CU_RUNTIME_VERSION;
  };
  const first = install();
  assert.match(first ?? "", /^[a-f0-9]{64}$/);
  assert.equal(install(), first, "unchanged bytes must produce an unchanged fingerprint");
  fs.appendFileSync(path.join(checkout, "runtime/launcher.mjs"), "\n// launcher update\n");
  const second = install();
  assert.notEqual(second, first);
  fs.appendFileSync(path.join(checkout, "runtime/codex.mjs"), "\n// resolver update\n");
  assert.notEqual(install(), second);
});
