# How it works

This page explains why the Codex Computer Use server fails in Droid, and what the launcher changes to fix it.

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

## Updates

- **Codex app updates:** nothing to do. The launcher looks up the server definition each time it starts.
- **Codex app moved or renamed:** run the install command again. The `mcp.json` entry stores the app path because Droid needs a fixed `command` to run.
- **New versions of this repo or local edits:** run the install command again. It copies the launcher into `~/.factory/codex-computer-use/` and rewrites `mcp.json`, which [Droid watches for changes](https://docs.factory.com/harness/mcp#configuration-file). The `CODEX_CU_RUNTIME_VERSION` environment value is a SHA-256 of the installed runtime files. It changes on runtime upgrades to ensure the server configuration differs, even when all paths stay the same. Reinstalling identical runtime bytes keeps the fingerprint stable. Editing the checkout alone does not update a running server. Reconnection resets the persistent JavaScript REPL; if tools remain stale, reconnect through `/mcp` or start a new session.

## The curl installer

`install.sh`, `verify.sh`, and `uninstall.sh` each check whether they are running from a checkout. If they are, they run the matching script in `scripts/` directly. If they are piped from `curl`, they download the repo tarball for `main` (or `CODEX_CU_REF`) into a temporary folder, run the script from there, and delete the folder on exit. The installed launcher lives in `~/.factory/codex-computer-use/`, so it doesn't depend on the temporary copy.

Each script wraps its body in a function that runs on the last line. So when the script is piped into `sh`, nothing runs until the whole file has downloaded. A dropped connection can't run half a script.
