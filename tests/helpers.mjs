import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-cu-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const appPath = path.join(dir, "Codex.app");
  const resources = path.join(appPath, "Contents/Resources");
  const node = path.join(resources, "cua_node/bin/node");
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.symlinkSync(process.execPath, node);
  const home = path.join(dir, "codex");
  const factory = path.join(dir, "factory");
  fs.mkdirSync(factory, { recursive: true });
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
    return file;
  };
  const manifest = (version, server) => write(
    path.join(home, "plugins/cache/test/unified-computer-use", version, ".mcp.json"),
    { mcpServers: { cua_repl: server } },
  );
  return { dir, appPath, resources, home, factory, write, manifest, node };
}
