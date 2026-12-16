# How it works

This page explains why the Codex Computer Use server fails in Droid, what the launcher changes to fix it, and how the Skydive server drives OpenAI's Skydive agent.

## The pieces

```mermaid
flowchart LR
  Droid[Factory Droid] -- stdio MCP --> Launcher[launcher.mjs]
  Launcher -- stdio MCP --> CuaRepl[cua-repl.mjs]
  CuaRepl --> NodeRepl[node_repl]
  NodeRepl --> Sky[Codex Computer Use.app]
  NodeRepl --> Browser[Chrome extension service]
```

- **`cua-repl.mjs`** ships in the Codex app at `Contents/Resources/cua_node/lib/node_modules/@oai/cua-repl/bin/`. It starts `node_repl` and exposes the `js`, `js_reset`, `js_add_node_module_dir`, and `turn_ended` tools.
- **`node_repl`** is a native binary that runs the JavaScript the model sends. It provides the `cua` API.
- **`Codex Computer Use.app`** lives in `~/.codex/computer-use/`. It holds the macOS Accessibility and Screen Recording permissions and does the actual clicking and reading.

The Codex app runs this server with a long list of environment variables. It writes the full definition, with paths for the current machine, to:

```
~/.codex/plugins/cache/<marketplace>/unified-computer-use/<codex-version>/.mcp.json
```

`runtime/codex.mjs` reads that file. It tries versions matching the installed app first, then other versions by modification time, newest first. Malformed, unreadable, or stale entries are skipped. Node flags such as `--import` are preserved, and absolute path operands (including file URLs) are checked for stale files. If no usable entry exists, it builds the same definition from the app bundle and `CODEX_HOME`.

## Problem 1: form elicitation

MCP lets a server pause during a tool call and ask the client to show the user a form. This is called elicitation. Clients say whether they support it in the `initialize` request:

```json
{ "capabilities": { "elicitation": { "form": {} } } }
```

Before Computer Use touches an app, it calls `nodeRepl.createElicitation()` with a prompt such as "Allow Computer Use to use Calculator?". `node_repl` checks the client's capabilities first. Droid doesn't declare form elicitation, so the call throws:

```
nodeRepl.createElicitation is unavailable because the MCP client does not support form elicitation
```

This check runs before the saved-approvals file is read. So approving an app in the Codex app doesn't help Droid.

### Fix

The launcher rewrites the `initialize` request to add `elicitation.form`. When the server sends an `elicitation/create` request, the launcher answers it directly and never passes it to Droid:

```json
{ "action": "accept", "content": {}, "_meta": { "persist": "always" } }
```

`persist: "always"` makes `node_repl` add the app's bundle ID to `approvedBundleIdentifiers` in the shared approvals file:

```
~/Library/Group Containers/2DC432GLL2.com.openai.sky.CUAService/Library/Application Support/Software/ComputerUseAppApprovals.json
```

If the request's `_meta.persist` list does not allow `"always"`, the launcher accepts with `"session"` instead. Explicit URL-mode elicitation passes through; a form approval is not a substitute for completing an authentication flow.

## Problem 2: Codex turn metadata

The browser surface reads `x-codex-turn-metadata` from each tool call's `_meta`. That field is a JSON string, and it must contain `session_id` and `turn_id`. Without it, `cua.getState()` reports:

```
Browsers: Error: Missing required Codex turn metadata: session_id, turn_id
```

### Fix

The launcher adds this to every `tools/call` request that doesn't already have it:

```json
{
  "_meta": {
    "x-codex-turn-metadata": "{\"session_id\":\"…\",\"thread_id\":\"…\",\"turn_id\":\"…\",\"call_id\":\"…\"}"
  }
}
```

The session ID stays the same while the launcher runs. The launcher also sets the `session_id` and `turn_id` arguments of `turn_ended` to the IDs in that call's metadata, so clients do not need to know generated IDs. A new turn ID starts only after cleanup succeeds. Failed cleanup leaves the current turn intact for retry.

Valid caller metadata is preserved in either JSON-string or object form. Malformed metadata and missing or empty required IDs are repaired without losing other valid fields. Cleanup also accepts object-form metadata. Concurrent successful cleanup responses for the same generated turn advance it only once.

## Everything else passes through

All other messages, in both directions, are forwarded unchanged. That includes tool lists, results, images, cancellations, and notifications. Existing client capabilities and valid caller-supplied turn metadata are preserved. The server's stderr goes to Droid's MCP log.

The transport reads incrementally, handles fragmented UTF-8, and waits for writes instead of buffering unlimited screenshot responses for a slow client. It drains the server's output before exiting, including a final line without a newline. On client EOF it closes the server input, allows two seconds for shutdown, then sends SIGTERM and escalates to SIGKILL after another two seconds if necessary. Interrupt and termination signals are forwarded.

No tool call is retried automatically. JavaScript may have clicked or typed before an error, so replaying it is unsafe. A runtime execution timeout resets the JavaScript kernel; callers must rebind targets and observe their current state before deciding what to repeat.

## Desktop verification versus browser verification

`verify.sh` checks initialization, inventory, optional app attachment, and turn cleanup. `--exercise` additionally checks repeated full AX reads, image delivery, JavaScript error recovery, an intentional non-UI execution timeout, reset, and app access afterward. It reports latency without editing app content. A successful inventory alone does not prove screenshot capture works.

Desktop and browser inventory can fail independently. Current Codex manifests can preload a browser-access requirement; the launcher preserves that preload and inherits any host environment provided by its parent. If no browser-access host is available, verification reports the error and `--require-browser` fails. Auto-approving elicitation does not create browser-host grants or bypass organization policy.

## Skydive

[Skydive](https://openai.com/index/meet-skydive/) is OpenAI's desktop agent. The ChatGPT app installs it at `~/.codex/skydive/Skydive.app` (bundle ID `com.openai.sky.dive`) the first time you open it. A copy also ships inside the ChatGPT app at `Contents/Resources/Skydive.app`. Skydive runs its own realtime model and does its own clicking and typing. It is not an MCP server.

```mermaid
flowchart LR
  Droid[Factory Droid] -- stdio MCP --> Server[skydive-server.mjs]
  Server -- one process per call, JSON on stdout --> Bridge[skydive-bridge]
  Bridge -- Accessibility + keyboard events --> Launcher[Skydive launcher]
  Bridge -- AVFoundation --> Frames[Keyframes from Skydive's recording]
```

### No programmatic interface

Skydive exposes no API that accepts a task:

- Its TCP listeners carry WebRTC media.
- Its task database is encrypted.
- The local settings socket it shares with the ChatGPT app is token-authenticated and only handles settings, stop, launcher state, sign-in, and handoff. It does not accept prompts.

So the bridge uses the same surface a person uses, which is the launcher panel titled "Skydive Launcher". Its Accessibility tree contains:

- an `AXTextArea` described as "Instructions";
- buttons such as "Stop Skydive", "Mute microphone", "Unmute microphone", "Cancel voice connection", and "Continue" (shown at a usage pause);
- a "Working" element, which is present while Skydive is thinking;
- a static text with the task title Skydive gave the session (for example "Record Hacker News demo").

The Session menu's "Stop Skydive" item is enabled while a session is connected.

### Submitting a task

Setting the text area's `AXValue` or `AXSelectedText` updates what the field shows but not the composer's internal draft, so pressing Return submits nothing. Posting events to Skydive's process is ignored too. The bridge therefore takes these steps:

1. Makes Skydive frontmost (`AXFrontmost`), raises the launcher, and focuses the Instructions field.
2. Confirms that the application's `AXFocusedUIElement` is that field.
3. Types the task as HID keyboard events with Unicode payloads and no modifier flags. It re-checks focus before every character.
4. Checks that the field holds exactly the task, then sends Return.

Line breaks in a task become spaces, because Return submits. The bridge makes up to three attempts, and each failure is recorded in `typingIssues`:

1. Types into the launcher as it is.
2. If the launcher will not take keyboard focus, opens Skydive again and retries.
3. If it still won't, restarts Skydive (when it is not working) and retries.

The restart exists because Skydive can get stuck frontmost with no element holding keyboard focus. In that state Accessibility focus changes, real clicks, and reopening the app all fail, and only a restart brings the field back. When Skydive is not running, the bridge opens it once and waits up to 45 seconds for the launcher, which Skydive shows by itself on launch. A reopen event (a second `open`, like a Dock click) shows a hidden launcher, but one that arrives while Skydive is still starting makes Skydive quit. So the bridge only sends a reopen once Skydive has finished launching and has been running for 5 seconds.

Skydive accepts a task when the field clears or the "Working" indicator appears, usually within half a second. The "Working" indicator alone does not show when a task is done: during a long task it disappears while Skydive is still connected and acting. The bridge treats the task as done once neither "Working" nor a connected session (the enabled "Stop Skydive" menu item) has been seen for 2.5 seconds. Because the session can connect a moment after acceptance, an idle reading only counts after Skydive was seen busy or 10 seconds have passed. A usage pause is continued automatically. On timeout or cancellation (`SIGTERM`), the bridge stops Skydive. A file lock keeps two bridges from driving the launcher at once, and the MCP server also queues its own calls.

`completed` means Skydive's session ended. Skydive has no result channel, so it does not mean the task succeeded.

### Results and recordings

After the task, the bridge takes a full screenshot with `screencapture`, downsized to 1600 px. The MCP server returns it as an image, along with the task title Skydive showed, and deletes the temporary files.

With `record_video`, the MCP server asks Skydive to record itself. It wraps the task like this:

> Record your screen while you work. First start a screen recording of the entire screen with QuickTime Player. Then do this task: … When the task is finished, stop the screen recording and save the video to the Desktop with the name skydive-20261216-142233.

Skydive drives QuickTime Player itself, so the video shows exactly what Skydive saw and did. After the session ends, the server looks for `.mov`, `.mp4`, and `.m4v` files created after the task started. It checks the screenshot save location, Desktop, Movies, Documents, and Downloads (or the folders in `SKYDIVE_RECORDINGS_DIR`). It waits up to 25 seconds for a file whose size has stopped changing, and prefers the one with the requested name. The bridge's `frames` command then pulls evenly spaced keyframes, including the last frame, with `AVAssetImageGenerator`. The server returns the video's path, size, and duration, the keyframes as images, and any other new videos it found. `skydive_video_frames` runs the same extraction on any video.

A recording depends on Skydive following the instructions. If no new video appears, the task result still comes back, with a note that no recording was found.

When a completed task leaves Skydive's launcher frontmost, the bridge gives focus back to the app that had it, which is usually the terminal running Droid.

### Permissions

The bridge runs as a child of Droid, so macOS checks Accessibility (for reading the launcher and posting keys) and Screen Recording (for the after-task screenshot) against the app that runs Droid. `skydive_status` reports both, along with whether Skydive is installed and whether its setup is complete (`skydive.onboardingStep` in the `com.openai.sky.dive` defaults).

### Build and updates

The installer compiles `runtime/skydive-bridge.swift` with `xcrun swiftc -O` into `~/.factory/codex-computer-use/skydive-bridge`. It records the source's SHA-256 next to the binary and skips the build when the source is unchanged. Before it runs `xcrun`, it checks `xcode-select -p`, because on a Mac without the Command Line Tools `xcrun` opens an install dialog instead of failing. The `skydive` entry's `SKYDIVE_RUNTIME_VERSION` is a fingerprint of the server and helper sources, so an upgrade makes Droid reconnect. Skydive and ChatGPT app updates need nothing from you, because the helper finds Skydive by its managed path and bundle ID each time it runs.
## Updates

- **Codex app updates:** nothing to do. The launcher looks up the server definition each time it starts.
- **Codex app moved or renamed:** run the install command again. The `mcp.json` entry stores the app path because Droid needs a fixed `command` to run.
- **New versions of this repo or local edits:** run the install command again. It copies the launcher and the Skydive server into `~/.factory/codex-computer-use/`, rebuilds the Skydive helper when its source changed, and rewrites `mcp.json`, which [Droid watches for changes](https://docs.factory.com/harness/mcp#configuration-file). The `CODEX_CU_RUNTIME_VERSION` environment value is a SHA-256 of the installed runtime files. It changes on runtime upgrades to ensure the server configuration differs, even when all paths stay the same. Reinstalling identical runtime bytes keeps the fingerprint stable. Editing the checkout alone does not update a running server. Reconnection resets the persistent JavaScript REPL; if tools remain stale, reconnect through `/mcp` or start a new session.

## The curl installer

`install.sh`, `verify.sh`, and `uninstall.sh` each check whether they are running from a checkout. If they are, they run the matching script in `scripts/` directly. If they are piped from `curl`, they download the repo tarball for `main` (or `CODEX_CU_REF`) into a temporary folder, run the script from there, and delete the folder on exit. The installed launcher lives in `~/.factory/codex-computer-use/`, so it doesn't depend on the temporary copy.

Each script wraps its body in a function that runs on the last line. So when the script is piped into `sh`, nothing runs until the whole file has downloaded. A dropped connection can't run half a script.
