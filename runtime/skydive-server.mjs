#!/usr/bin/env node
// Stdio MCP server that hands desktop tasks to OpenAI Skydive, the computer-use
// agent that ships with the ChatGPT desktop app. Skydive has no programmatic
// interface, so each call runs skydive-bridge, a small native helper that types
// the task into Skydive's launcher through macOS Accessibility, waits for
// Skydive to finish, and reports what it showed on screen. No dependencies.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_INFO = { name: "skydive", version: "1.0.0" };
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_TIMEOUT_SECONDS = 1800;
const here = path.dirname(fileURLToPath(import.meta.url));
const bridgePath = process.env.SKYDIVE_BRIDGE_PATH || path.join(here, "skydive-bridge");

const TOOLS = [
  {
    name: "skydive_run",
    title: "Run a Skydive task",
    description: [
      "Hand a desktop task to Skydive, OpenAI's computer-use agent from the ChatGPT desktop app.",
      "Skydive sees the screen and controls the real mouse and keyboard on this Mac until the task is done, so describe the whole goal in one plain-language instruction",
      "(for example \"Open Calculator and compute 25 times 4\" or \"In Safari, find the opening hours of the Louvre\").",
      "To get an answer back, ask Skydive to show it as an on-screen note; notes it shows are returned as text along with a screenshot of the final screen.",
      "Runs one task at a time and blocks until Skydive finishes, the timeout passes, or the call is cancelled (which stops Skydive).",
      "Skydive uses the ChatGPT account's weekly usage.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", minLength: 1, maxLength: 4000, description: "The instruction for Skydive, written as you would type it into Skydive's launcher. Line breaks become spaces." },
        timeout_seconds: { type: "integer", minimum: 5, maximum: MAX_TIMEOUT_SECONDS, default: DEFAULT_TIMEOUT_SECONDS, description: "Stop Skydive if it is still working after this many seconds." },
        include_screenshot: { type: "boolean", default: true, description: "Return a screenshot of the screen after the task." },
      },
      required: ["task"],
      additionalProperties: false,
    },
    annotations: { title: "Run a Skydive task", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "skydive_status",
    title: "Skydive status",
    description: "Report whether Skydive is installed, set up, permitted, running, and busy. Does not touch the screen.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Skydive status", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "skydive_stop",
    title: "Stop Skydive",
    description: "Stop the task Skydive is working on, including one started by skydive_run or by the user.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "Stop Skydive", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const HINTS = {
  accessibility_denied: "Grant Accessibility access to the app that runs Droid (your terminal or the Factory app) in System Settings > Privacy & Security > Accessibility, then restart that app.",
  not_installed: "Update the ChatGPT desktop app and open Skydive from its sidebar once.",
  setup_incomplete: "Open Skydive from the ChatGPT app and finish its setup.",
  busy: "Wait for the current task, or call skydive_stop.",
  typing_failed: "Another window kept taking keyboard focus. Retry when the desktop is idle.",
  not_accepted: "Look at Skydive's launcher for a usage-limit or permission notice.",
  bridge_missing: "Re-run the installer from droid-codex-computer-use. Building the helper needs the Xcode Command Line Tools (xcode-select --install).",
};

// MARK: transport

async function onLines(stream, handle) {
  let buffer = "";
  stream.setEncoding("utf8");
  for await (const chunk of stream) {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim() !== "") handle(line);
    }
  }
  if (buffer.trim() !== "") handle(buffer);
}

let outputQueue = Promise.resolve();
function send(message) {
  outputQueue = outputQueue.then(() => new Promise((resolve) => {
    process.stdout.write(`${JSON.stringify(message)}\n`, () => resolve());
  }));
  return outputQueue;
}
process.stdout.on("error", () => shutdown(1));

const respond = (id, result) => send({ jsonrpc: "2.0", id, result });
const respondError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

// MARK: bridge

const active = new Map();
let runQueue = Promise.resolve();

function runBridge(args, { requestId, onSpawn } = {}) {
  return new Promise((resolve) => {
    if (!fs.existsSync(bridgePath)) {
      resolve({ ok: false, status: "error", error: { code: "bridge_missing", message: `The Skydive helper is missing at ${bridgePath}.` } });
      return;
    }
    const child = spawn(bridgePath, args, { stdio: ["ignore", "pipe", "pipe"] });
    if (requestId !== undefined) active.set(requestId, child);
    onSpawn?.(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-8192); });
    child.on("error", (error) => resolve({ ok: false, status: "error", error: { code: "bridge_failed", message: `Could not start the Skydive helper: ${error.message}` } }));
    child.on("close", (code, signal) => {
      if (requestId !== undefined) active.delete(requestId);
      const line = stdout.trim().split("\n").at(-1) ?? "";
      try {
        resolve(JSON.parse(line));
      } catch {
        resolve({ ok: false, status: "error", error: { code: "bridge_failed",
          message: `The Skydive helper exited (${signal ?? `code ${code}`}) without a result.${stderr.trim() ? ` ${stderr.trim()}` : ""}` } });
      }
    });
  });
}

function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  // The helper stops Skydive before exiting; give it time, then force it.
  setTimeout(() => child.kill("SIGKILL"), 20_000).unref();
}

// MARK: tools

const textContent = (text) => ({ type: "text", text });

function describeError(result) {
  const code = result.error?.code ?? result.status ?? "error";
  const lines = [`Skydive ${code === "timeout" ? "timed out" : "failed"}: ${result.error?.message ?? "unknown error"}`];
  if (HINTS[code]) lines.push(HINTS[code]);
  return lines.join("\n");
}

function summarize(result, seconds) {
  const lines = [];
  const took = result.durationMs !== undefined ? ` in ${(result.durationMs / 1000).toFixed(1)}s` : "";
  if (result.status === "completed") lines.push(`Skydive finished the task${took}.`);
  else if (result.status === "cancelled") lines.push(`The task was cancelled${result.stopped ? " and Skydive was stopped" : ""}.`);
  else if (result.status === "timeout") lines.push(`Skydive was still working after ${seconds}s${result.stopped ? " and was stopped" : ""}.`);
  else lines.push(describeError(result));
  if (result.notes?.length) {
    lines.push("", "Notes Skydive showed on screen:", ...result.notes.map((note) => `- ${note}`));
  } else if (result.status === "completed") {
    lines.push("", "Skydive showed no new on-screen notes. Check the screenshot to confirm the result.");
  }
  if (result.launcherMessages?.length) lines.push("", `Skydive launcher: ${result.launcherMessages.join(" | ")}`);
  if (result.actions?.length) lines.push(`Before the task: ${result.actions.join(", ")}.`);
  if (result.status === "completed" && result.screenRecordingAllowed === false) {
    lines.push("Screen Recording is not allowed for this process, so notes and screenshots may be blank.");
  }
  return lines.join("\n");
}

async function runTask(args, requestId, progress) {
  const task = typeof args.task === "string" ? args.task.trim() : "";
  if (!task) return { isError: true, content: [textContent("task must be a non-empty string.")] };
  if (task.length > 4000) return { isError: true, content: [textContent("task must be at most 4000 characters.")] };
  const seconds = args.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS;
  if (!Number.isInteger(seconds) || seconds < 5 || seconds > MAX_TIMEOUT_SECONDS) {
    return { isError: true, content: [textContent(`timeout_seconds must be an integer from 5 to ${MAX_TIMEOUT_SECONDS}.`)] };
  }
  const screenshot = args.include_screenshot !== false;
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "skydive-mcp-"));
  const started = Date.now();
  const heartbeat = progress ? setInterval(() => progress(Math.round((Date.now() - started) / 1000)), 5000) : undefined;
  try {
    const bridgeArgs = ["run", "--task", task, "--timeout", String(seconds), "--artifacts", path.join(artifacts, "run")];
    if (!screenshot) bridgeArgs.push("--no-screenshot");
    const result = await runBridge(bridgeArgs, { requestId });
    const content = [textContent(summarize(result, seconds))];
    if (screenshot && result.screenshot && fs.existsSync(result.screenshot)) {
      content.push({ type: "image", mimeType: "image/jpeg", data: fs.readFileSync(result.screenshot).toString("base64") });
    }
    const details = { ...result };
    delete details.screenshot;
    delete details.overlayImages;
    content.push(textContent(`Details: ${JSON.stringify(details)}`));
    return { isError: result.status !== "completed", content };
  } finally {
    clearInterval(heartbeat);
    fs.rmSync(artifacts, { recursive: true, force: true });
  }
}

function formatStatus(status) {
  if (!status.ok && status.error) return describeError(status);
  const lines = [
    `Installed: ${status.installed ? `yes (${status.version ?? "unknown version"}, ${status.appPath})` : "no"}`,
    `Setup complete: ${status.setupComplete ? "yes" : "no"}`,
    `Accessibility allowed for this process: ${status.accessibilityTrusted ? "yes" : "no"}`,
    `Screen Recording allowed for this process: ${status.screenRecordingAllowed ? "yes" : "no (notes and screenshots unavailable)"}`,
    `Running: ${status.running ? "yes" : "no"}`,
  ];
  if (status.running) {
    lines.push(`Working on a task: ${status.working ? "yes" : "no"}`);
    if (status.usagePaused) lines.push("Paused at a usage limit (skydive_run continues past it).");
    if (status.messages?.length) lines.push(`Launcher: ${status.messages.join(" | ")}`);
  }
  const ready = status.installed && status.setupComplete && status.accessibilityTrusted;
  if (!status.installed) lines.push(HINTS.not_installed);
  else if (!status.setupComplete) lines.push(HINTS.setup_incomplete);
  else if (!status.accessibilityTrusted) lines.push(HINTS.accessibility_denied);
  lines.unshift(ready ? "Skydive is ready." : "Skydive is not ready.");
  return lines.join("\n");
}

async function callTool(name, args, requestId, progress) {
  if (name === "skydive_run") {
    const previous = runQueue;
    let release;
    runQueue = new Promise((resolve) => { release = resolve; });
    try {
      await previous;
      return await runTask(args, requestId, progress);
    } finally {
      release();
    }
  }
  if (name === "skydive_status") {
    const status = await runBridge(["status"]);
    return { isError: !status.ok, content: [textContent(formatStatus(status)), textContent(`Details: ${JSON.stringify(status)}`)] };
  }
  if (name === "skydive_stop") {
    for (const child of active.values()) stopChild(child);
    const result = await runBridge(["stop"]);
    const text = result.status === "not_running" ? "Skydive is not running."
      : result.status === "stopped" ? (result.wasWorking ? "Stopped Skydive's task." : "Skydive was idle.")
      : result.error ? describeError(result) : "Skydive is still working after the stop request.";
    return { isError: !result.ok, content: [textContent(text)] };
  }
  return undefined;
}

// MARK: dispatch

async function handle(message) {
  const { id, method, params } = message;
  if (method === "notifications/cancelled") {
    const child = active.get(params?.requestId);
    if (child) stopChild(child);
    return;
  }
  if (id === undefined) return;
  if (method === "initialize") {
    const requested = params?.protocolVersion;
    return respond(id, {
      protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: SERVER_INFO,
      instructions: "Skydive is OpenAI's computer-use agent. Use skydive_run to delegate a whole desktop task in plain language; it controls the real mouse and keyboard while it works.",
    });
  }
  if (method === "ping") return respond(id, {});
  if (method === "tools/list") return respond(id, { tools: TOOLS });
  if (method === "tools/call") {
    const name = params?.name;
    const token = params?._meta?.progressToken;
    const progress = token === undefined ? undefined : (elapsed) => send({
      jsonrpc: "2.0", method: "notifications/progress",
      params: { progressToken: token, progress: elapsed, message: `Skydive is working (${elapsed}s)` },
    });
    let result;
    try {
      result = await callTool(name, params?.arguments ?? {}, id, progress);
    } catch (error) {
      result = { isError: true, content: [textContent(`skydive: ${error.message}`)] };
    }
    if (result === undefined) return respondError(id, -32602, `Unknown tool: ${name}`);
    return respond(id, result);
  }
  return respondError(id, -32601, `Method not found: ${method}`);
}

let exiting = false;
async function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  const children = [...active.values()];
  children.forEach(stopChild);
  // Let each helper stop Skydive, but never outlive the client for long.
  const deadline = setTimeout(() => process.exit(code), 25_000);
  deadline.unref();
  await Promise.all(children.map((child) => child.exitCode !== null || child.signalCode !== null
    ? undefined : new Promise((resolve) => child.once("close", resolve))));
  await Promise.all(pending);
  await outputQueue.catch(() => {});
  process.exit(code);
}

const pending = new Set();
onLines(process.stdin, (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  const work = handle(message).catch((error) => {
    process.stderr.write(`skydive: ${error.stack ?? error}\n`);
  });
  pending.add(work);
  work.finally(() => pending.delete(work));
}).then(async () => {
  // Client EOF: stop running tasks rather than leave Skydive working unattended.
  await shutdown(0);
}).catch(() => shutdown(1));

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => shutdown(0));
