// Starts the installed MCP entry the same way Droid does and runs a smoke test.
import { randomUUID } from "node:crypto";
import { McpClient } from "./mcp-client.mjs";
import {
  DEFAULT_SERVER_NAME,
  factoryDir,
  mcpConfigPath,
  parseArgs,
  readMcpConfig,
} from "./common.mjs";

const HELP = `Usage: ./verify.sh [options]

Starts the installed Droid MCP entry and checks that Computer Use works.

Options:
  --name <name>          MCP server name in mcp.json (default: ${DEFAULT_SERVER_NAME})
  --factory-dir <path>   Factory config directory (default: $FACTORY_HOME or ~/.factory)
  --app <name>           Also attach to this macOS app (for example "Calculator"),
                         which exercises the app-approval path end to end
  --require-browser     Fail unless a browser is available without inventory errors
  --exercise            Also test repeated AX reads, screenshots, error/timeout
                         recovery, reset, and cleanup (uses --app or Calculator)
  --iterations <n>      Repeated AX reads with --exercise (default: 10, max: 1000)
  --timeout-ms <ms>     Timeout per request (default: 120000)
  -h, --help             Show this help
`;

const options = parseArgs(process.argv.slice(2), {
  name: "string",
  "factory-dir": "string",
  app: "string",
  "require-browser": "boolean",
  exercise: "boolean",
  iterations: "string",
  "timeout-ms": "string",
});
if (options.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const name = options.name ?? DEFAULT_SERVER_NAME;
const configFile = mcpConfigPath(factoryDir(options["factory-dir"]));
const entry = readMcpConfig(configFile).mcpServers[name];
if (!entry) {
  console.error(`No "${name}" server in ${configFile}. Run the installer first.`);
  process.exit(1);
}
const timeoutMs = Number(options["timeout-ms"] ?? 120_000);
if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
  console.error("FAIL: --timeout-ms must be a positive integer no greater than 2147483647.");
  process.exit(1);
}
if (entry.disabled) {
  console.error(`FAIL: The "${name}" server is disabled in ${configFile}.`);
  process.exit(1);
}
const iterations = Number(options.iterations ?? 10);
if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 1000 ||
    (options.iterations !== undefined && !options.exercise)) {
  console.error("FAIL: --iterations requires --exercise and an integer between 1 and 1000.");
  process.exit(1);
}

function fail(message) {
  throw new Error(message);
}

const client = new McpClient(entry, timeoutMs);
const request = (method, params, timeout) => client.request(method, params, timeout);
const textOf = (result) => (result?.content ?? []).map((item) => item.text ?? "").join("\n");

async function callTool(name, args, timeout) {
  const result = await request("tools/call", { name, arguments: args }, timeout);
  if (result?.isError) fail(`${name}: ${textOf(result).slice(0, 1000)}`);
  return result;
}

async function runJs(code, title) {
  try {
    return textOf(await callTool("js", { code, title }));
  } catch (error) {
    throw new Error(`${title}: ${error.message}`);
  }
}

let tools = [];
let failure;
let ready;
try {
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "codex-computer-use-verify", version: "1.0.0" },
  });
  client.notify("notifications/initialized", {});
  console.log("ok  server started and initialized");

  tools = (await request("tools/list", {})).tools.map((tool) => tool.name);
  if (!tools.includes("js")) fail(`expected a "js" tool, got: ${tools.join(", ")}`);
  console.log(`ok  tools: ${tools.join(", ")}`);

  const stateText = await runJs(
    "var s = await cua.getState({ emit: false }); nodeRepl.write('@@' + JSON.stringify({ apps: s.apps.length, browsers: s.browsers.length, errors: s.errors ?? [] }) + '@@');",
    "Verify inventory",
  );
  const match = stateText.match(/@@(.*?)@@/s);
  if (!match) fail(`unexpected getState output: ${stateText.slice(-500)}`);
  const state = JSON.parse(match[1]);
  if (!Number.isInteger(state.browsers) || state.browsers < 0 || !Array.isArray(state.errors)) {
    fail("Unexpected inventory data from the server.");
  }
  if (!Number.isInteger(state.apps) || state.apps < 1) {
    fail("No apps are available on the computer surface. Check Codex Computer Use and its macOS permissions.");
  }
  console.log(`ok  computer surface: ${state.apps} apps visible`);
  if (state.errors.length > 0) {
    console.log(`warn browser surface: ${state.errors.join("; ")}`);
    if (state.errors.some((error) => /browser access host is unavailable/i.test(String(error)))) {
      console.log("warn this Codex build requires its browser-access host. Auto-approval does not replace host-issued access grants.");
    }
  } else if (state.browsers > 0) {
    console.log(`ok  browser surface: ${state.browsers} browser(s) visible`);
  } else {
    console.log("warn browser surface: no browsers available. Open Chrome and connect the Codex Chrome extension.");
  }
  if (options["require-browser"] && (state.browsers < 1 || state.errors.length > 0)) {
    fail("A working browser surface is required, but none could be verified.");
  }

  const appName = options.app ?? (options.exercise ? "Calculator" : undefined);
  if (appName) {
    const appText = await runJs(
      `var app = await cua.getApp(${JSON.stringify(appName)}); nodeRepl.write("@@ATTACHED@@");`,
      `Verify attach to ${appName}`,
    );
    if (!appText.includes("@@ATTACHED@@")) fail(`could not attach to ${appName}`);
    console.log(`ok  attached to ${appName} without an approval prompt`);
  }

  if (options.exercise) {
    for (const required of ["js_reset", "turn_ended"]) {
      if (!tools.includes(required)) fail(`exercise requires the "${required}" tool`);
    }
    const token = randomUUID();
    await runJs(`var __verifyToken = ${JSON.stringify(token)};`, "Set REPL marker");
    if (!(await runJs("nodeRepl.write(__verifyToken);", "Read REPL marker")).includes(token)) {
      fail("The JavaScript session did not preserve state between calls.");
    }
    console.log("ok  REPL state persists across calls");

    const timings = [];
    for (let i = 0; i < iterations; i++) {
      const started = performance.now();
      const text = await runJs(
        "var ax = await app.getAXState({ emit: false, disableDiffing: true }); if (!ax.trim()) throw new Error('Empty accessibility tree'); nodeRepl.write('@@AX@@');",
        `Accessibility read ${i + 1}/${iterations}`,
      );
      if (!text.includes("@@AX@@")) fail("The app did not return an accessibility tree.");
      timings.push(performance.now() - started);
    }
    timings.sort((a, b) => a - b);
    console.log(`ok  ${iterations} repeated accessibility reads (median ${Math.round(timings[Math.floor(timings.length / 2)])}ms, max ${Math.round(timings.at(-1))}ms)`);

    const screenshot = await callTool("js", {
      code: "await app.getScreenshot();", title: "Verify screenshot transport",
    });
    if (!screenshot?.content?.some((item) => item.type === "image" &&
        typeof item.data === "string" && item.data.length > 0 && /^image\//.test(item.mimeType))) {
      fail("Screenshot capture returned no image. Accessibility alone does not verify screen capture.");
    }
    console.log("ok  screenshot captured and forwarded as an image");

    let expectedError = false;
    try {
      await runJs("throw new Error('@@EXPECTED_VERIFY_ERROR@@');", "Exercise error recovery");
    } catch (error) {
      if (!error.message.includes("@@EXPECTED_VERIFY_ERROR@@")) throw error;
      expectedError = true;
    }
    if (!expectedError) fail("The runtime did not report a JavaScript error.");
    if (!(await runJs("nodeRepl.write('@@RECOVERED@@');", "Verify recovery")).includes("@@RECOVERED@@")) {
      fail("The runtime did not recover after a JavaScript error.");
    }
    console.log("ok  JavaScript errors do not break subsequent calls");

    let expectedTimeout = false;
    try {
      await callTool("js", {
        code: "await new Promise(resolve => setTimeout(resolve, 100));",
        timeout_ms: 10, title: "Exercise execution timeout without UI input",
      });
    } catch (error) {
      if (!/js execution timed out.*kernel reset/i.test(error.message)) throw error;
      expectedTimeout = true;
    }
    if (!expectedTimeout) fail("The runtime did not enforce the JavaScript execution timeout.");
    await runJs("var s = await cua.getState({ emit: false });", "Reinitialize after timeout");
    if (!(await runJs("nodeRepl.write('@@TIMEOUT_RECOVERED@@');", "Verify timeout recovery"))
      .includes("@@TIMEOUT_RECOVERED@@")) fail("The runtime did not recover after an execution timeout.");
    console.log("ok  execution timeout resets the kernel and subsequent calls recover");

    await runJs(`var __verifyToken = ${JSON.stringify(token)};`, "Set marker before explicit reset");
    await callTool("js_reset", {});
    await runJs(`var app = await cua.getApp(${JSON.stringify(appName)});`, "Reattach after reset");
    const reset = await runJs(
      "nodeRepl.write(typeof __verifyToken === 'undefined' && typeof cua.getState === 'function' ? '@@RESET@@' : '@@STALE@@');",
      "Verify fresh REPL after reset",
    );
    if (!reset.includes("@@RESET@@")) fail("REPL reset left stale state or did not reinitialize cua.");
    const reattached = await runJs(
      `var app = await cua.getApp(${JSON.stringify(appName)}); nodeRepl.write("@@REATTACHED@@");`,
      "Verify app access after reset",
    );
    if (!reattached.includes("@@REATTACHED@@")) fail("App access did not recover after reset.");
    console.log("ok  reset clears bindings and restores app access without a prompt");
  }

  ready = state.browsers > 0 && state.errors.length === 0
    ? "\nComputer Use is ready for Droid."
    : "\nDesktop Computer Use is ready for Droid. Browser control is not verified.";
} catch (error) {
  failure = error;
} finally {
  if (tools.includes("turn_ended") && !client.error) {
    try {
      await callTool("turn_ended", { hook_event_name: "Stop", session_id: "verify", turn_id: "verify" },
        Math.min(timeoutMs, 5000));
      if (options.exercise) console.log("ok  turn cleanup completed");
    } catch (error) {
      failure ??= new Error(`Turn cleanup failed: ${error.message}`);
    }
  }
  await client.close();
}
if (failure) {
  console.error(`FAIL: ${failure.message}`);
  if (/ScreenCaptureKit|SCStreamErrorDomain|-381[12]/.test(failure.message)) {
    console.error("Screen capture failed inside the Codex macOS helper. Check Screen Recording permission and an unlocked desktop; retry a read-only observation, not clicks or typing.");
  }
  if (client.stderr.trim()) console.error(`\nServer stderr:\n${client.stderr.trim()}`);
  process.exitCode = 1;
} else {
  console.log(ready);
}
