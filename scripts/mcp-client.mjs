// Minimal stdio MCP client for diagnostics. It never approves requests itself.
import { spawn } from "node:child_process";

export class McpClient {
  constructor(entry, timeoutMs) {
    this.timeoutMs = timeoutMs;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    this.child = spawn(entry.command, entry.args ?? [], {
      env: { ...process.env, ...(entry.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-32_768);
    });
    this.child.on("error", (error) => this.abort(new Error(`Could not start the server: ${error.message}`)));
    this.child.stdin.on("error", (error) => this.abort(new Error(`Could not write to the server: ${error.message}`)));
    this.closed = new Promise((resolve) => this.child.on("close", (code) => {
      this.abort(new Error(`The server exited early (code ${code}).`));
      resolve();
    }));
    let buffer = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        try {
          this.receive(JSON.parse(line));
        } catch (error) {
          this.abort(new Error(`Invalid server message: ${error.message}`));
        }
      }
    });
  }

  abort(error) {
    this.error ??= error;
    for (const pending of this.pending.values()) pending.reject(this.error);
    this.pending.clear();
  }

  receive(message) {
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    if (message.method === "elicitation/create") {
      this.abort(new Error("The server sent an approval request to the client. Auto-approval is not active."));
    } else if (message.method !== undefined && message.id !== undefined) {
      this.abort(new Error(`The server requested unsupported client method "${message.method}".`));
    } else if (message.method === undefined && this.pending.has(message.id)) {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(`${pending.method} failed: ${message.error.message}`));
      else pending.resolve(message.result);
    }
  }

  request(method, params, timeoutMs = this.timeoutMs) {
    if (this.error) return Promise.reject(this.error);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (result) => { clearTimeout(timer); resolve(result); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method, params) {
    if (this.error) throw this.error;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async close() {
    this.child.stdin.end();
    let force;
    const terminate = setTimeout(() => {
      this.child.kill();
      force = setTimeout(() => this.child.kill("SIGKILL"), 2000);
    }, 2000);
    await this.closed;
    clearTimeout(terminate);
    clearTimeout(force);
  }
}
