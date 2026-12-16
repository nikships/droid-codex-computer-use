// Install-time helpers for the Skydive MCP server: finds Skydive and builds the
// native skydive-bridge helper from source.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SKYDIVE_BUNDLE_ID = "com.openai.sky.dive";
const BRIDGE_SOURCE = "skydive-bridge.swift";

const hasBinary = (app) => Boolean(app) && fs.existsSync(path.join(app, "Contents", "MacOS", "Skydive"));

/**
 * Finds Skydive. The ChatGPT app installs its working copy under CODEX_HOME
 * the first time Skydive is opened; before that only the copy bundled inside
 * the ChatGPT app exists. Returns undefined when this ChatGPT build has none.
 */
export function findSkydiveApp({ explicit, home, appPath }) {
  if (explicit) {
    if (hasBinary(explicit)) return { path: path.resolve(explicit), managed: true };
    throw new Error(`${explicit} is not a Skydive app (missing Contents/MacOS/Skydive).`);
  }
  const managed = path.join(home, "skydive", "Skydive.app");
  if (hasBinary(managed)) return { path: managed, managed: true };
  let spotlight = [];
  try {
    spotlight = execFileSync("/usr/bin/mdfind", [`kMDItemCFBundleIdentifier == '${SKYDIVE_BUNDLE_ID}'`], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000,
    }).split("\n").map((line) => line.trim()).filter(Boolean);
  } catch {
    // Spotlight can be disabled; the bundled copy is still checked below.
  }
  const bundled = appPath ? path.join(appPath, "Contents", "Resources", "Skydive.app") : undefined;
  const outside = spotlight.find((candidate) => hasBinary(candidate) && !candidate.includes(".app/Contents/"));
  if (outside) return { path: outside, managed: true };
  if (hasBinary(bundled)) return { path: bundled, managed: false };
  return undefined;
}

export const bridgeSourcePath = (repoRoot) => path.join(repoRoot, "runtime", BRIDGE_SOURCE);

export const sourceHash = (source) => createHash("sha256").update(source).digest("hex");

/**
 * Compiles skydive-bridge into `outFile`, skipping the build when the binary
 * was already built from identical source. Returns { built, cached } or
 * throws with an actionable message.
 */
export function buildBridge({ source, outFile }) {
  const hash = sourceHash(fs.readFileSync(source));
  const stamp = `${outFile}.sha256`;
  if (fs.existsSync(outFile) && fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8").trim() === hash) {
    return { built: false, cached: true };
  }
  let command = process.env.CODEX_CU_SWIFTC;
  let prefix = [];
  if (!command) {
    // Without the Command Line Tools, /usr/bin/xcrun opens an install dialog
    // instead of failing, so check for a developer directory first.
    const devDir = spawnSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" });
    if (devDir.status !== 0) {
      throw new Error("The Xcode Command Line Tools are not installed. Run `xcode-select --install`, then re-run the installer.");
    }
    command = "/usr/bin/xcrun";
    prefix = ["swiftc"];
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.build-${process.pid}`;
  const result = spawnSync(command, [...prefix, "-O", source, "-o", tmp], { encoding: "utf8", timeout: 300_000 });
  if (result.error || result.status !== 0 || !fs.existsSync(tmp)) {
    fs.rmSync(tmp, { force: true });
    const detail = (result.error?.message ?? `${result.stderr ?? ""}${result.stdout ?? ""}`).trim().split("\n").slice(-8).join("\n");
    throw new Error(`Could not compile the Skydive helper with ${[command, ...prefix].join(" ")}.${detail ? `\n${detail}` : ""}`);
  }
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, outFile);
  fs.writeFileSync(stamp, `${hash}\n`);
  return { built: true, cached: false };
}
