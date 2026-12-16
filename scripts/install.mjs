// Installs the Codex computer-use launcher and the Skydive MCP server, and
// registers both in Droid's mcp.json.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundledNodePath, codexHome, findCodexApp, helperAppPath, resolveServer } from "../runtime/codex.mjs";
import {
  DEFAULT_SERVER_NAME,
  DEFAULT_SKYDIVE_NAME,
  INSTALL_DIR_NAME,
  LAUNCHER_FILE,
  SKYDIVE_BRIDGE_FILE,
  SKYDIVE_SERVER_FILE,
  backupFile,
  factoryDir,
  isOurEntry,
  isOurSkydiveEntry,
  mcpConfigPath,
  parseArgs,
  readMcpConfig,
  writeJsonAtomic,
} from "./common.mjs";
import { bridgeSourcePath, buildBridge, findSkydiveApp } from "./skydive.mjs";

const HELP = `Usage: ./install.sh [options]

Registers the Codex computer-use MCP server and the Skydive MCP server in Factory Droid.

Options:
  --name <name>          MCP server name for Computer Use (default: ${DEFAULT_SERVER_NAME})
  --skydive-name <name>  MCP server name for Skydive (default: ${DEFAULT_SKYDIVE_NAME})
  --no-skydive           Do not install or update the Skydive server
  --skydive-app <path>   Skydive app bundle (default: auto-detect)
  --codex-app <path>     Codex app bundle (default: auto-detect)
  --codex-home <path>    Codex data directory (default: $CODEX_HOME or ~/.codex)
  --factory-dir <path>   Factory config directory (default: $FACTORY_HOME or ~/.factory)
  --print                Print the mcp.json entries and exit without changing anything
  --dry-run              Show what would change without writing
  --force                Replace existing entries with the same names that this tool did not create
  --no-verify            Skip the connection check that runs after installing
  -h, --help             Show this help
`;

const options = parseArgs(process.argv.slice(2), {
  name: "string",
  "skydive-name": "string",
  "no-skydive": "boolean",
  "skydive-app": "string",
  "codex-app": "string",
  "codex-home": "string",
  "factory-dir": "string",
  print: "boolean",
  "dry-run": "boolean",
  force: "boolean",
  "no-verify": "boolean",
});
if (options.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const name = options.name ?? DEFAULT_SERVER_NAME;
const skydiveName = options["skydive-name"] ?? DEFAULT_SKYDIVE_NAME;
if (skydiveName === name) {
  process.stderr.write("--skydive-name must differ from --name.\n");
  process.exit(1);
}
const appPath = findCodexApp(options["codex-app"]);
const home = codexHome(options["codex-home"]);
const factory = factoryDir(options["factory-dir"]);
const installDir = path.join(factory, INSTALL_DIR_NAME);
const launcherPath = path.join(installDir, LAUNCHER_FILE);
const nodePath = bundledNodePath(appPath);

// Fails early if this Codex build has no computer-use runtime.
const server = resolveServer({ appPath, home });
const readRuntime = (files) => files.map((file) => [file, fs.readFileSync(path.join(repoRoot, "runtime", file))]);
const fingerprint = (files) => {
  const hash = createHash("sha256");
  for (const [file, contents] of files) hash.update(file).update("\0").update(contents);
  return hash.digest("hex");
};
const runtimeFiles = readRuntime(["launcher.mjs", "codex.mjs"]);
const runtimeVersion = fingerprint(runtimeFiles);

const entry = {
  type: "stdio",
  command: nodePath,
  args: [launcherPath],
  // Changing this value forces clients to reconnect after a runtime upgrade.
  env: { CODEX_APP_PATH: appPath, CODEX_HOME: home, CODEX_CU_RUNTIME_VERSION: runtimeVersion },
  connectTimeout: 120000,
  timeout: 600000,
};

const log = (line = "") => process.stdout.write(`${line}\n`);

// Skydive is optional: a missing app, compiler, or name clash skips only it.
let skydive;
let skydiveSkip;
if (options["no-skydive"]) {
  skydiveSkip = "skipped (--no-skydive)";
} else {
  const app = findSkydiveApp({ explicit: options["skydive-app"], home, appPath });
  if (!app) {
    skydiveSkip = "skipped: this ChatGPT app has no Skydive. Update the ChatGPT app and re-run the installer to add it.";
  } else {
    const skydiveFiles = readRuntime([SKYDIVE_SERVER_FILE, "skydive-bridge.swift"]);
    skydive = {
      app,
      files: skydiveFiles,
      entry: {
        type: "stdio",
        command: nodePath,
        args: [path.join(installDir, SKYDIVE_SERVER_FILE)],
        env: {
          CODEX_HOME: home,
          ...(options["skydive-app"] ? { SKYDIVE_APP_PATH: app.path } : {}),
          SKYDIVE_RUNTIME_VERSION: fingerprint(skydiveFiles),
        },
        connectTimeout: 30000,
        // skydive_run accepts up to 1800 seconds and then stops Skydive.
        timeout: 1900000,
      },
    };
  }
}

if (options.print) {
  log(JSON.stringify({ [name]: entry, ...(skydive ? { [skydiveName]: skydive.entry } : {}) }, null, 2));
  process.exit(0);
}

log(`Codex app:        ${appPath}${server.version ? ` (version ${server.version})` : ""}`);
log(`Codex home:       ${home}`);
log(`Server source:    ${server.source === "codex-manifest" ? server.manifestPath : "derived from the app bundle"}`);
log(`Launcher:         ${launcherPath}`);
log(`Skydive:          ${skydive ? skydive.app.path : skydiveSkip}`);
log(`Droid MCP config: ${mcpConfigPath(factory)} (servers "${name}"${skydive ? ` and "${skydiveName}"` : ""})`);

const helper = helperAppPath(home);
if (!fs.existsSync(helper)) {
  log();
  log(`Warning: ${helper} was not found.`);
  log("Open the Codex app, turn on Computer Use, and grant its macOS permissions once. See the README.");
}

const configFile = mcpConfigPath(factory);
const config = readMcpConfig(configFile);
const existing = config.mcpServers[name];
if (existing && !isOurEntry(existing) && !options.force) {
  log();
  log(`mcp.json already has a server named "${name}" that this tool did not create.`);
  log("Re-run with --force to replace it (a backup is made first), or pick another --name.");
  process.exit(1);
}
const preserve = (target, previous) => {
  for (const key of ["disabled", "enabledTools", "disabledTools", "timeout", "connectTimeout"]) {
    if (previous && previous[key] !== undefined) target[key] = previous[key];
  }
  target.env = { ...(previous?.env ?? {}), ...target.env };
};
preserve(entry, existing);

if (skydive) {
  const previous = config.mcpServers[skydiveName];
  if (previous && !isOurSkydiveEntry(previous) && !options.force) {
    skydiveSkip = `skipped: mcp.json already has a server named "${skydiveName}" that this tool did not create. Use --force or --skydive-name.`;
    skydive = undefined;
  } else {
    preserve(skydive.entry, previous);
    if (!options["skydive-app"]) delete skydive.entry.env.SKYDIVE_APP_PATH;
  }
}

if (options["dry-run"]) {
  log();
  log("Dry run. These entries would be written:");
  log(JSON.stringify({ [name]: entry, ...(skydive ? { [skydiveName]: skydive.entry } : {}) }, null, 2));
  if (!skydive) log(`Skydive ${skydiveSkip}`);
  process.exit(0);
}

fs.mkdirSync(installDir, { recursive: true });
for (const [file, contents] of runtimeFiles) {
  fs.writeFileSync(path.join(installDir, file), contents);
}

if (skydive) {
  try {
    const build = buildBridge({ source: bridgeSourcePath(repoRoot), outFile: path.join(installDir, SKYDIVE_BRIDGE_FILE) });
    log();
    log(build.cached ? "Skydive helper is up to date." : "Built the Skydive helper.");
    for (const [file, contents] of skydive.files) {
      if (file.endsWith(".mjs")) fs.writeFileSync(path.join(installDir, file), contents);
    }
  } catch (error) {
    skydiveSkip = `skipped: ${error.message}`;
    skydive = undefined;
  }
}

const backup = backupFile(configFile, "codex-computer-use");
config.mcpServers[name] = entry;
if (skydive) config.mcpServers[skydiveName] = skydive.entry;
writeJsonAtomic(configFile, config);

log();
if (backup) log(`Backed up the previous mcp.json to ${backup}`);
if (!skydive) log(`Skydive ${skydiveSkip}`);
else if (!skydive.app.managed) {
  log("Skydive is bundled with the ChatGPT app but has not been opened yet. Open Skydive from the ChatGPT sidebar once and finish its setup.");
}
log("Installed. Droid reloads mcp.json automatically.");

if (options["no-verify"]) process.exit(0);
if (entry.disabled) {
  log("Server remains disabled. Skipping the connection check.");
  process.exit(0);
}

log();
log("Checking the connection...");
const verify = spawnSync(
  process.execPath,
  [path.join(repoRoot, "scripts", "verify.mjs"), "--name", name, "--skydive-name", skydiveName, "--factory-dir", factory],
  { stdio: ["ignore", "inherit", "inherit"] },
);
process.exit(verify.status ?? 1);
