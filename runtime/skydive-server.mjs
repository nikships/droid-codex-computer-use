#!/usr/bin/env node
// Stdio MCP server that hands desktop work to OpenAI Skydive, the computer-use
// agent that ships with the ChatGPT desktop app. Skydive has no programmatic
// interface, so each task runs skydive-bridge, a small native helper that types
// the task into Skydive's launcher through macOS Accessibility and waits for
// Skydive to finish. Evidence comes back as a screenshot and, when Skydive is
// asked to record itself, keyframes from its own screen recording.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_INFO = { name: "skydive", version: "2.0.0" };
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 1800;
const VIDEO_EXTENSIONS = /\.(mov|mp4|m4v)$/i;
const here = path.dirname(fileURLToPath(import.meta.url));
const bridgePath = process.env.SKYDIVE_BRIDGE_PATH || path.join(here, "skydive-bridge");
const home = os.homedir();

const TOOLS = [
  {
    name: "skydive_run",
    title: "Run a Skydive task",
    description: [
      "Hand any job a person could do at this Mac to Skydive, OpenAI's computer-use agent from the ChatGPT desktop app.",
      "Skydive sees the screen and drives the real mouse and keyboard across every app: browsing and researching the web, working in Teams, Slack, Mail, or Messages,",
      "dogfooding and QA-testing apps and websites, filling forms, editing documents, and changing settings. It is signed in wherever the user is.",
      "Write the whole goal in plain language, including where results should end up (for example a file it saves, a message it sends, or a document it writes).",
      "Set record_video to have Skydive screen-record its own work with QuickTime; the video path and keyframes come back, which is the way to verify what it did or to produce a demo.",
      "Returns when Skydive ends its session, the timeout passes, or the call is cancelled (which stops Skydive). 'completed' means Skydive finished, not that it succeeded: check the screenshot, keyframes, or the outcome itself.",
      "One task runs at a time. Tasks count toward the ChatGPT account's weekly Skydive usage.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", minLength: 1, maxLength: 3500, description: "The goal for Skydive, written as you would type it into Skydive's launcher. Line breaks become spaces." },
        record_video: { type: "boolean", default: false, description: "Have Skydive screen-record the whole task with QuickTime and save the video; returns its path and keyframes." },
        video_name: { type: "string", maxLength: 120, description: "File name (without extension) for the recording, saved on the Desktop. Defaults to skydive-<date>-<time>." },
        video_frames: { type: "integer", minimum: 0, maximum: 12, default: 4, description: "Keyframes to return from the recording, evenly spaced and always including the end." },
        timeout_seconds: { type: "integer", minimum: 5, maximum: MAX_TIMEOUT_SECONDS, default: DEFAULT_TIMEOUT_SECONDS, description: "Stop Skydive if it is still working after this many seconds." },
        include_screenshot: { type: "boolean", default: true, description: "Return a screenshot of the screen after the task." },
      },
      required: ["task"],
      additionalProperties: false,
    },
    annotations: { title: "Run a Skydive task", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "skydive_video_frames",
    title: "Keyframes from a video",
    description: "Return evenly spaced keyframes (including the last frame) from a video file, such as a screen recording Skydive made, so you can see what happened without watching it.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Absolute path to a .mov, .mp4, or .m4v file. ~ expands to the home folder." },
        count: { type: "integer", minimum: 1, maximum: 12, default: 6, description: "Number of keyframes." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: { title: "Keyframes from a video", readOnlyHint: true, openWorldHint: false },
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
  typing_failed: "Skydive's launcher would not take the task even after a restart. Retry when the desktop is idle.",
  not_accepted: "Look at Skydive's launcher for a usage-limit or permission notice.",
  bridge_missing: "Re-run the installer from droid-codex-computer-use. Building the helper needs the Xcode Command Line Tools (xcode-select --install).",
  unreadable_video: "Check the path; the file must be a finished .mov, .mp4, or .m4v video.",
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

function runBridge(args, { requestId } = {}) {
  return new Promise((resolve) => {
    if (!fs.existsSync(bridgePath)) {
      resolve({ ok: false, status: "error", error: { code: "bridge_missing", message: `The Skydive helper is missing at ${bridgePath}.` } });
      return;
    }
    const child = spawn(bridgePath, args, { stdio: ["ignore", "pipe", "pipe"] });
    if (requestId !== undefined) active.set(requestId, child);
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

// MARK: recordings

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const expandHome = (value) => value === "~" ? home : value.startsWith("~/") ? path.join(home, value.slice(2)) : value;

function screenshotFolder() {
  try {
    const value = execFileSync("/usr/bin/defaults", ["read", "com.apple.screencapture", "location"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
    return value ? expandHome(value) : undefined;
  } catch {
    return undefined;
  }
}

/** Folders where a QuickTime or Screenshot-toolbar recording can land. */
function recordingFolders() {
  const folders = process.env.SKYDIVE_RECORDINGS_DIR
    ? process.env.SKYDIVE_RECORDINGS_DIR.split(path.delimiter)
    : [screenshotFolder(), ...["Desktop", "Movies", "Documents", "Downloads"].map((folder) => path.join(home, folder))];
  return [...new Set(folders.filter(Boolean).map((folder) => path.resolve(folder)))];
}

function videosSince(since) {
  const found = [];
  for (const folder of recordingFolders()) {
    let names = [];
    try {
      names = fs.readdirSync(folder);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!VIDEO_EXTENSIONS.test(name)) continue;
      const file = path.join(folder, name);
      try {
        const stat = fs.statSync(file);
        if (stat.isFile() && Math.max(stat.birthtimeMs, stat.mtimeMs) >= since - 2000) {
          found.push({ path: file, bytes: stat.size, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // Files can disappear while QuickTime moves them.
      }
    }
  }
  return found;
}

/**
 * Waits for the recording Skydive saved. macOS writes a screen recording a few
 * seconds after it stops, so wait until a candidate exists and its size holds
 * steady. Prefers the file with the requested name.
 */
async function collectRecording(since, name, waitMs = Number(process.env.SKYDIVE_RECORDING_WAIT_MS ?? 25_000)) {
  const deadline = Date.now() + waitMs;
  let previous = new Map();
  while (Date.now() < deadline) {
    const videos = videosSince(since);
    const stable = videos.length > 0 && videos.every((video) => previous.get(video.path) === video.bytes && video.bytes > 0);
    const named = videos.find((video) => path.parse(video.path).name.toLowerCase() === name.toLowerCase());
    if (stable && (named || Date.now() > deadline - waitMs / 2)) {
      videos.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const primary = named ?? videos[0];
      return { primary, others: videos.filter((video) => video !== primary) };
    }
    previous = new Map(videos.map((video) => [video.path, video.bytes]));
    await sleep(1000);
  }
  return undefined;
}

async function keyframes(video, count) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skydive-frames-"));
  try {
    const result = await runBridge(["frames", "--video", video, "--count", String(count), "--prefix", path.join(dir, "frame")]);
    const images = (result.frames ?? []).filter((frame) => fs.existsSync(frame.path)).map((frame) => ({
      seconds: frame.seconds,
      content: { type: "image", mimeType: "image/jpeg", data: fs.readFileSync(frame.path).toString("base64") },
    }));
    return { result, images };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function defaultVideoName() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `skydive-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** Asks Skydive to record itself with QuickTime around the task. */
function recordingTask(task, name) {
  return `Record your screen while you work. First start a screen recording of the entire screen with QuickTime Player. ` +
    `Then do this task: ${task} ` +
    `When the task is finished, stop the screen recording and save the video to the Desktop with the name ${name}.`;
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
  const took = result.durationMs !== undefined ? ` after ${(result.durationMs / 1000).toFixed(1)}s` : "";
  if (result.status === "completed") lines.push(`Skydive ended its session${took}. Check the evidence below to confirm the outcome.`);
  else if (result.status === "cancelled") lines.push(`The task was cancelled${result.stopped ? " and Skydive was stopped" : ""}.`);
  else if (result.status === "timeout") lines.push(`Skydive was still working after ${seconds}s${result.stopped ? " and was stopped" : ""}.`);
  else lines.push(describeError(result));
  if (result.launcherMessages?.length) lines.push(`Skydive's task title: ${result.launcherMessages.join(" | ")}`);
  if (result.actions?.length) lines.push(`Bridge actions: ${result.actions.join(", ")}.`);
  return lines.join("\n");
}

const isInteger = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

async function runTask(args, requestId, progress) {
  const task = typeof args.task === "string" ? args.task.trim() : "";
  if (!task) return { isError: true, content: [textContent("task must be a non-empty string.")] };
  if (task.length > 3500) return { isError: true, content: [textContent("task must be at most 3500 characters.")] };
  const seconds = args.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS;
  if (!isInteger(seconds, 5, MAX_TIMEOUT_SECONDS)) {
    return { isError: true, content: [textContent(`timeout_seconds must be an integer from 5 to ${MAX_TIMEOUT_SECONDS}.`)] };
  }
  const record = args.record_video === true;
  const frameCount = args.video_frames ?? 4;
  if (!isInteger(frameCount, 0, 12)) return { isError: true, content: [textContent("video_frames must be an integer from 0 to 12.")] };
  const videoName = (args.video_name ?? defaultVideoName()).trim().replace(/\.(mov|mp4|m4v)$/i, "");
  if (record && (!videoName || /[/:]/.test(videoName))) {
    return { isError: true, content: [textContent("video_name must be a plain file name without / or :.")] };
  }
  const screenshot = args.include_screenshot !== false;
  const artifacts = fs.mkdtempSync(path.join(os.tmpdir(), "skydive-mcp-"));
  const started = Date.now();
  const heartbeat = progress ? setInterval(() => progress(Math.round((Date.now() - started) / 1000)), 5000) : undefined;
  try {
    const bridgeArgs = ["run", "--task", record ? recordingTask(task, videoName) : task,
      "--timeout", String(seconds), "--artifacts", path.join(artifacts, "run")];
    if (!screenshot) bridgeArgs.push("--no-screenshot");
    const result = await runBridge(bridgeArgs, { requestId });
    const content = [textContent(summarize(result, seconds))];
    if (record && result.status !== "error") {
      const recording = await collectRecording(started, videoName);
      if (!recording) {
        content.push(textContent("No screen recording was found on the Desktop, in Movies, Documents, Downloads, or the screenshot folder. Look at the screenshot to see where Skydive stopped."));
      } else {
        const frames = frameCount > 0 ? await keyframes(recording.primary.path, frameCount) : { images: [], result: {} };
        const duration = frames.result.durationSeconds !== undefined ? `, ${frames.result.durationSeconds}s` : "";
        content.push(textContent(`Skydive's screen recording: ${recording.primary.path} (${(recording.primary.bytes / 1e6).toFixed(1)} MB${duration}).` +
          (recording.others.length ? ` Other new videos: ${recording.others.map((video) => video.path).join(", ")}.` : "")));
        for (const frame of frames.images) {
          content.push(textContent(`Recording keyframe at ${frame.seconds}s:`), frame.content);
        }
        result.video = { path: recording.primary.path, bytes: recording.primary.bytes, durationSeconds: frames.result.durationSeconds,
          others: recording.others.map((video) => video.path) };
      }
    }
    if (screenshot && result.screenshot && fs.existsSync(result.screenshot)) {
      content.push(textContent("Screen after the task:"),
        { type: "image", mimeType: "image/jpeg", data: fs.readFileSync(result.screenshot).toString("base64") });
    }
    const details = { ...result };
    delete details.screenshot;
    content.push(textContent(`Details: ${JSON.stringify(details)}`));
    return { isError: result.status !== "completed", content };
  } finally {
    clearInterval(heartbeat);
    fs.rmSync(artifacts, { recursive: true, force: true });
  }
}

async function videoFrames(args) {
  const file = typeof args.path === "string" ? path.resolve(expandHome(args.path.trim())) : "";
  const count = args.count ?? 6;
  if (!file || !VIDEO_EXTENSIONS.test(file)) return { isError: true, content: [textContent("path must be a .mov, .mp4, or .m4v file.")] };
  if (!isInteger(count, 1, 12)) return { isError: true, content: [textContent("count must be an integer from 1 to 12.")] };
  if (!fs.existsSync(file)) return { isError: true, content: [textContent(`${file} does not exist.`)] };
  const { result, images } = await keyframes(file, count);
  if (!result.ok || images.length === 0) return { isError: true, content: [textContent(describeError(result))] };
  const content = [textContent(`${file}: ${result.durationSeconds}s, ${images.length} keyframes.`)];
  for (const frame of images) content.push(textContent(`At ${frame.seconds}s:`), frame.content);
  return { isError: false, content };
}

function formatStatus(status) {
  if (!status.ok && status.error) return describeError(status);
  const lines = [
    `Installed: ${status.installed ? `yes (${status.version ?? "unknown version"}, ${status.appPath})` : "no"}`,
    `Setup complete: ${status.setupComplete ? "yes" : "no"}`,
    `Accessibility allowed for this process: ${status.accessibilityTrusted ? "yes" : "no"}`,
    `Screen Recording allowed for this process: ${status.screenRecordingAllowed ? "yes" : "no (no screenshots after tasks)"}`,
    `Running: ${status.running ? "yes" : "no"}`,
  ];
  if (status.running) {
    lines.push(`Busy: ${status.working || status.sessionActive ? "yes" : "no"}`);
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
  if (name === "skydive_video_frames") return videoFrames(args);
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
      instructions: "Skydive is OpenAI's computer-use agent. Delegate whole jobs on this Mac to skydive_run in plain language (browsing, messaging, app testing, documents, settings). Ask it to record itself (record_video) when you need proof of what it did or a demo video.",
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

const pending = new Set();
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
