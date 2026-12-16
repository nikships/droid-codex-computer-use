<div align="center">

<img src="assets/banner.png" alt="Codex Computer Use for Factory Droid" width="100%" />

# droid-codex-computer-use

**Let Factory Droid control your Mac with the Codex app's Computer Use tool and OpenAI's Skydive agent.**<br/>
One command to install. No approval forms. No hand-edited paths.

[![Stars](https://img.shields.io/github/stars/nikships/droid-codex-computer-use?style=for-the-badge&labelColor=020202&color=EE6018&logo=github)](https://github.com/nikships/droid-codex-computer-use/stargazers)
[![License](https://img.shields.io/github/license/nikships/droid-codex-computer-use?style=for-the-badge&labelColor=020202&color=EE6018)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-only-EE6018?style=for-the-badge&labelColor=020202&color=EE6018&logo=apple&logoColor=white)](#requirements)
[![Last commit](https://img.shields.io/github/last-commit/nikships/droid-codex-computer-use?style=for-the-badge&labelColor=020202&color=EE6018)](https://github.com/nikships/droid-codex-computer-use/commits/main)

[Quick Start](#quick-start) · [How it works](docs/how-it-works.md) · [Security](#security) · [Troubleshooting](#troubleshooting)

</div>

## What is this?

The Codex desktop app includes a Computer Use MCP server that can read and control macOS apps and Chrome. You can point Factory Droid at the same server, but every call fails with this error:

```
nodeRepl.createElicitation is unavailable because the MCP client does not support form elicitation
```

This repo installs a small launcher between Droid and the Codex server that fixes that error. It finds the Codex app on your machine, so you don't need to edit any paths by hand.

It also installs a **Skydive** MCP server. [Skydive](https://openai.com/index/meet-skydive/) is the computer-use agent in the ChatGPT desktop app. You give it a goal in plain language, and it works the mouse and keyboard until the job is done. Skydive has no API, so this repo includes a small native helper that types the task into Skydive's launcher and waits until Skydive's session ends. Droid gets four tools:

| Tool | What it does |
|------|--------------|
| `skydive_run` | Hands Skydive a task, waits until its session ends, and returns a screenshot of the screen afterwards. With `record_video`, Skydive records itself doing the task with QuickTime Player, and the tool returns the video's path and keyframes. Cancelling the call stops Skydive. |
| `skydive_video_frames` | Returns evenly spaced keyframes from any video file, such as a recording Skydive made. |
| `skydive_status` | Reports whether Skydive is installed, set up, permitted, and busy. Does not touch the screen. |
| `skydive_stop` | Stops whatever Skydive is doing. |

Use `computer-use` when Droid should drive apps step by step itself. Use `skydive` when you want to hand off a whole desktop task, such as browsing a site, working in Teams or Slack, or clicking through an app you are building to find bugs.

## Requirements

- macOS on Apple silicon or Intel.
- The Codex desktop app, installed anywhere (it's usually `/Applications/ChatGPT.app` or `/Applications/Codex.app`).
- Computer Use turned on in the Codex app at least once, with its macOS permissions granted. Codex installs a helper app at `~/.codex/computer-use/Codex Computer Use.app` and asks for Accessibility and Screen Recording access. Droid uses the same helper.
- Factory Droid (the CLI or the Factory App).
- For Skydive (optional): a ChatGPT desktop app that includes Skydive, with Skydive opened once from the ChatGPT sidebar and its setup finished. You also need the Xcode Command Line Tools (`xcode-select --install`) to build the helper, and Accessibility access for the app that runs Droid (your terminal or the Factory app). Screen Recording access for that app lets the helper return a screenshot after each task. If any of this is missing, the installer sets up Computer Use and skips Skydive.

You don't need your own Node.js. The scripts use the Node runtime that ships inside the Codex app.

## Quick Start

```sh
curl -fsSL https://raw.githubusercontent.com/nikships/droid-codex-computer-use/main/install.sh | sh
```

That one command does everything:

1. Downloads this repo to a temporary folder.
2. Finds the Codex app and its Computer Use server on your machine.
3. Copies the launcher to `~/.factory/codex-computer-use/`.
4. Finds Skydive and builds its helper with `swiftc` (skipped when Skydive or the Command Line Tools are missing).
5. Adds `computer-use` and `skydive` servers to `~/.factory/mcp.json`, after backing up the existing file.
6. Starts each server the same way Droid does, to check that it works.
7. Deletes the temporary folder.

A good run ends like this:

```
Installed. Droid reloads mcp.json automatically.

Checking the connection...
ok  server started and initialized
ok  tools: js, js_add_node_module_dir, js_reset, turn_ended
ok  computer surface: 30 apps visible
ok  browser surface: 1 browser(s) visible
ok  skydive server started; tools: skydive_run, skydive_status, skydive_stop
ok  skydive 26.1214.1002552 installed and set up; Accessibility granted

Computer Use is ready for Droid.
Skydive is ready for Droid.
```

Droid reloads `mcp.json` automatically, so the tools show up in your current session. If they don't, run `/mcp` in Droid or start a new session.

Prefer to read the script before running it? Download it first, or clone the repo and run `./install.sh` from there. It works the same way.

Then try it in Droid:

> Use computer use to open the Calculator app and calculate the square root of pi.

Droid opens Calculator, switches to Scientific mode, and shows `√(π) = 1.77245385`.

> Have Skydive open Hacker News in Safari and record a video of it, then tell me what the top story is.

Droid calls `skydive_run` with `record_video`. Skydive starts a QuickTime screen recording, opens the site, stops the recording, and saves it to your Desktop. Droid gets the video's path, keyframes from it, and a final screenshot, and reads the answer from those images.

Skydive reports nothing back by itself. A `completed` result means Skydive's session ended, not that the task succeeded. Check the screenshot, the keyframes, or the files and apps Skydive was asked to change. To get an answer back as text, ask Skydive to write it somewhere Droid can read, such as a file.

Skydive works on the real screen. While it runs, it moves the pointer and types, and its launcher takes keyboard focus for a moment while the task is typed in. Skydive runs one task at a time, and each task counts toward your ChatGPT plan's weekly Skydive usage.

> [!TIP]
> If this saved you some digging, [star the repo](https://github.com/nikships/droid-codex-computer-use/stargazers) so other Droid users can find it.

## What gets installed

| Path | Purpose |
|------|---------|
| `~/.factory/codex-computer-use/launcher.mjs` | The MCP launcher Droid starts. |
| `~/.factory/codex-computer-use/codex.mjs` | Finds the Codex app and its server definition. |
| `~/.factory/codex-computer-use/skydive-server.mjs` | The Skydive MCP server Droid starts. |
| `~/.factory/codex-computer-use/skydive-bridge` | Native helper, compiled from `runtime/skydive-bridge.swift`, that drives Skydive's launcher. |
| `~/.factory/mcp.json` | Gets `computer-use` and `skydive` entries. A timestamped backup is made first. |

The `mcp.json` entry looks like this, with your own paths filled in:

```json
{
  "computer-use": {
    "type": "stdio",
    "command": "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node",
    "args": ["/Users/you/.factory/codex-computer-use/launcher.mjs"],
    "env": {
      "CODEX_APP_PATH": "/Applications/ChatGPT.app",
      "CODEX_HOME": "/Users/you/.codex",
      "CODEX_CU_RUNTIME_VERSION": "<runtime-sha256>"
    },
    "connectTimeout": 120000,
    "timeout": 600000
  }
}
```

The `skydive` entry runs `skydive-server.mjs` with the same bundled Node, sets `CODEX_HOME` and a `SKYDIVE_RUNTIME_VERSION` fingerprint, and allows 1,900,000 ms per call, because a Skydive task can run for up to 30 minutes.

Pass `--print` to see the exact entries for your machine without changing anything:

```sh
curl -fsSL https://raw.githubusercontent.com/nikships/droid-codex-computer-use/main/install.sh | sh -s -- --print
```

## Options

Pass options after `sh -s --`:

```sh
curl -fsSL https://raw.githubusercontent.com/nikships/droid-codex-computer-use/main/install.sh | sh -s -- --force
```

| Option | What it does |
|--------|--------------|
| `--print` | Print the `mcp.json` entry and exit without changing anything. |
| `--dry-run` | Show what would change without writing. |
| `--force` | Replace an existing entry with the same name that this tool didn't create. |
| `--no-verify` | Skip the connection check after installing. |
| `--name <name>` | Use a different server name (default `computer-use`). |
| `--skydive-name <name>` | Use a different name for the Skydive server (default `skydive`). |
| `--no-skydive` | Don't install or update the Skydive server. |
| `--skydive-app <path>` | Use this Skydive app instead of auto-detecting it. |
| `--codex-app <path>` | Use this Codex app instead of auto-detecting it. |
| `--codex-home <path>` | Non-default Codex data folder (default `~/.codex`). |
| `--factory-dir <path>` | Non-default Factory config folder (default `~/.factory`). |

`CODEX_APP_PATH`, `CODEX_HOME`, and `FACTORY_HOME` work in place of the matching flags. Set `CODEX_CU_REF` to a tag, branch, or commit to install that version instead of `main`.

To test that Computer Use can control a specific app without an approval prompt, run the check on its own:

```sh
curl -fsSL https://raw.githubusercontent.com/nikships/droid-codex-computer-use/main/verify.sh | sh -s -- --app Calculator
```

The check warns when no browsers are connected, even if desktop control works. Use `./verify.sh --require-browser` to fail unless browser control is available, or `--timeout-ms 30000` to limit each check request to 30 seconds.

To check Skydive on its own, or to have it run a real task through the installed entry:

```sh
./verify.sh --skydive-only
./verify.sh --skydive-only --skydive-task "Open Calculator and calculate 37 times 3"
```

Without `--skydive-only`, `--require-skydive`, or `--skydive-task`, a Skydive server that isn't ready only produces warnings.

For a deeper, repeatable desktop stress check:

```sh
./verify.sh --exercise --app Calculator --iterations 100
```

This checks persistent JavaScript state, repeated full accessibility reads with latency measurements, actual screenshot image delivery, recovery after a JavaScript error and a short execution timeout, fresh bindings after reset, app access after reset, and turn cleanup. It opens the selected app but does not click, type, edit documents, or record audio. `--iterations` accepts 1–1000 (default 10). Ordinary verification checks inventory and optional app attachment, not screenshot delivery.

Some Codex builds require a browser-access host in addition to the Chrome extension. If verification reports `The browser access host is unavailable`, desktop control can still work, but browser control cannot be claimed. The launcher preserves Codex's host requirements rather than fabricating access grants.

If you already set up a `computer-use` server by hand, the installer stops rather than overwrite it. Re-run with `--force` to replace it. Your old file is still backed up first.

Reinstalling preserves your server's enabled/disabled state, tool filters, timeouts, and extra environment variables. The Codex app and home paths are updated to match the install options. Runtime edits in a checkout are not live: run `./install.sh` to copy them into the installed launcher. A content fingerprint in the MCP entry changes with the runtime, so upgrades trigger a config reconnect rather than rewriting an identical entry. If the session does not reconnect, use `/mcp` or restart it.

## How it works

The launcher fixes two gaps between Droid and the Codex server. See [docs/how-it-works.md](docs/how-it-works.md) for the details.

1. **Approval forms.** Before it controls an app, the server asks for approval through MCP form elicitation. Droid doesn't support form elicitation, so the server fails. The launcher tells the server that forms are supported, then answers every form approval with "accept, always" (or session-only when the server disallows saving). Approved apps are saved to the same list the Codex app uses.
2. **Codex turn metadata.** The browser surface expects each tool call to carry `x-codex-turn-metadata`, which only Codex sends. The launcher adds a session ID and turn ID to every call, aligns `turn_ended` with those IDs, and starts a new turn after cleanup succeeds.

The launcher reads the server definition each time it starts. It prefers the one the Codex app writes to `~/.codex/plugins/cache/*/unified-computer-use/<version>/.mcp.json`, so Codex app updates take effect without reinstalling. If that file doesn't exist yet, the launcher builds the same definition from the app bundle.

Node preload flags such as `--import` are preserved. Large image responses use backpressure and are flushed before exit; disconnected clients trigger bounded server shutdown. The launcher never automatically replays a tool call, so a timeout cannot silently duplicate clicks or typing.

### Skydive

Skydive has no programmatic interface. Its launcher only accepts real keystrokes: setting the text field through Accessibility changes what you see, but Skydive does not submit it. For each `skydive_run` call, `skydive-bridge` does the following:

1. Opens Skydive if needed and makes sure its launcher is showing.
2. Mutes a live microphone so background speech can't turn into instructions.
3. Clicks **Continue** if Skydive paused at a usage notice.
4. Focuses the launcher's Instructions field and types the task as keyboard events. Before every character it checks that the field still has focus. It presses Return only once the field holds exactly the task.
5. Waits until Skydive's session has ended (no **Working** indicator and no connected session) for 2.5 seconds, then takes a screenshot.
6. Stops Skydive if the call times out or is cancelled.

If the launcher will not take keyboard focus, the helper reopens Skydive and, if that doesn't help, restarts it. For `record_video`, the server wraps the task in instructions to record the screen with QuickTime Player and save the video to the Desktop under a given name. It then finds that video and extracts keyframes with AVFoundation. See [docs/how-it-works.md](docs/how-it-works.md#skydive) for details.

## Security

- **Every form approval from this server is accepted automatically.** That includes using any app, recording computer audio, and running JavaScript in the server's REPL. Session-only persistence restrictions are respected. URL-based authentication is not completed automatically. Install this only if you want Droid to control your Mac without asking first.
- Apps that Codex blocks outright, by organization policy or for safety reasons, stay blocked. Those blocks aren't approval prompts.
- Droid's own tool permission checks still apply, based on your Droid autonomy level.
- **Skydive acts on your real desktop as soon as Droid calls `skydive_run`.** No confirmation step sits between them other than Droid's own tool permission checks. The helper needs Accessibility access for the app that runs Droid, which also lets that app send keystrokes.
- Saved app approvals live in `~/Library/Group Containers/2DC432GLL2.com.openai.sky.CUAService/Library/Application Support/Software/ComputerUseAppApprovals.json`. The Codex app shares this file. Delete it to clear every saved app approval.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `Could not find the Codex desktop app` | Install the Codex app, or pass `--codex-app /path/to/App.app`. |
| `This Codex app build does not include the computer-use runtime` | Update the Codex app. |
| Warning that `Codex Computer Use.app` wasn't found | Open the Codex app, turn on Computer Use, and grant its permissions once. |
| The connection check shows a browser surface warning | Computer Use for desktop apps still works. Browser control needs Chrome and the Codex Chrome extension from the Codex app. |
| Tools don't appear in Droid | Run `/mcp` in Droid to see the server's status, or start a new session. |
| Clicks or screenshots fail | Check System Settings > Privacy & Security, under Accessibility and Screen Recording, for `Codex Computer Use`. |
| `SCStreamErrorDomain` / `-3811` / `-3812` | Capture failed inside the Codex macOS helper. Check Screen Recording access and an unlocked desktop. Re-observe the app before retrying; do not blindly replay clicks or typing. |
| `js execution timed out; kernel reset` | JavaScript bindings were cleared. Rebind the app or tab and observe its current state. Earlier actions may already have happened. |
| `Skydive skipped: Could not compile the Skydive helper` or `The Xcode Command Line Tools are not installed` | Install the Xcode Command Line Tools with `xcode-select --install`, then re-run the installer. |
| `skydive_status` says Accessibility is not allowed | Grant Accessibility to the app that runs Droid (your terminal or the Factory app) in System Settings > Privacy & Security > Accessibility, then restart that app. |
| `skydive_run` returns no screenshot | Grant Screen Recording to the app that runs Droid in System Settings > Privacy & Security > Screen Recording. |
| `No screen recording was found` | Skydive did not save a recording. Look at the keyframes or screenshot to see where it stopped, and check that QuickTime Player is allowed to record the screen. |
| `typing_failed` | Another window kept taking keyboard focus while the task was typed, even after the helper restarted Skydive. The error lists what happened on each attempt. Retry when the desktop is idle. |
| `Skydive did not accept the task` | Look at Skydive's launcher for a usage-limit or permission notice. |
| `The browser access host is unavailable` | This Codex build requires its browser-access host. Auto-approving forms does not provide host-issued access grants. Desktop control remains independently usable. |

## Uninstall

```sh
curl -fsSL https://raw.githubusercontent.com/nikships/droid-codex-computer-use/main/uninstall.sh | sh
```

This removes the `computer-use` and `skydive` entries from `~/.factory/mcp.json`, after a backup, and deletes `~/.factory/codex-computer-use/`. Pass `--keep-skydive` to remove only Computer Use. It leaves the shared app-approval file in place.

If another named MCP entry still uses the installed launcher, its files are kept until that entry is removed too.

## Tests

Run the dependency-free protocol and setup regression suite with the Codex-bundled Node runtime:

```sh
./scripts/run-node.sh --test tests/*.test.mjs
```

These tests use isolated temporary configurations. The Skydive tests use a fake helper and a fake compiler, and they type-check the real helper source when the Command Line Tools are installed. For a real desktop smoke test, run `./verify.sh --app Calculator` or `./verify.sh --skydive-only --skydive-task "Open Calculator and calculate 37 times 3"`; for screenshot and recovery coverage, run `./verify.sh --exercise --app Calculator --iterations 100`.

## Project Structure

```
droid-codex-computer-use/
├── assets/
│   └── banner.png
├── docs/
│   └── how-it-works.md   # protocol details and design notes
├── runtime/
│   ├── codex.mjs         # finds the Codex app and the server definition
│   ├── launcher.mjs      # the MCP launcher Droid starts
│   ├── skydive-bridge.swift # native helper that drives Skydive's launcher
│   └── skydive-server.mjs   # the Skydive MCP server Droid starts
├── scripts/
│   ├── common.mjs        # shared helpers for the setup scripts
│   ├── install.mjs
│   ├── mcp-client.mjs    # bounded diagnostic client; does not auto-approve
│   ├── run-node.sh       # runs scripts with Node from the Codex app
│   ├── skydive.mjs       # finds Skydive and builds its helper
│   ├── uninstall.mjs
│   └── verify.mjs
├── install.sh            # works from a clone or piped from curl
├── LICENSE
├── README.md
├── uninstall.sh
└── verify.sh
```

## License

[MIT](LICENSE). This project is not affiliated with OpenAI or Factory. It uses the Codex app's Computer Use runtime and the Skydive app as installed on your machine and does not redistribute either.

## Star History

<div align="center">

<a href="https://star-history.com/#nikships/droid-codex-computer-use&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=nikships/droid-codex-computer-use&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=nikships/droid-codex-computer-use&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=nikships/droid-codex-computer-use&type=Date" width="600" />
  </picture>
</a>

## Stargazers

<a href="https://github.com/nikships/droid-codex-computer-use/stargazers">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://bytecrank.com/nastyox/reporoster/php/stargazersSVG.php?theme=dark&user=nikships&repo=droid-codex-computer-use" />
    <source media="(prefers-color-scheme: light)" srcset="https://bytecrank.com/nastyox/reporoster/php/stargazersSVG.php?user=nikships&repo=droid-codex-computer-use" />
    <img alt="Stargazers" src="https://bytecrank.com/nastyox/reporoster/php/stargazersSVG.php?user=nikships&repo=droid-codex-computer-use" />
  </picture>
</a>

</div>
