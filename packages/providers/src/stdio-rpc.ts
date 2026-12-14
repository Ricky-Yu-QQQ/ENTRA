import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { RunnerDiagnostic } from "@entra/contracts";
import { RunnerStartupError, startupDiagnostic } from "./runner-startup.js";
import type { SpawnCommand } from "./sandbox.js";

export type RpcRecord = Record<string, unknown>;
export type RequestId = string | number;

export function record(value: unknown): RpcRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RpcRecord : {};
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class RpcError extends Error {
  constructor(message: string, readonly code: number, readonly data?: unknown) {
    super(message);
  }
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export class StdioRpc {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<RequestId, Pending>();
  private nextId = 1;
  private hasResponse = false;
  private failure?: Error;
  private stopping?: Promise<void>;
  onNotification?: (method: string, params: RpcRecord) => void;
  onRequest?: (id: RequestId, method: string, params: RpcRecord) => void;
  onDisconnect?: (error: Error) => void;

  constructor(target: SpawnCommand, cwd: string, env: NodeJS.ProcessEnv,
    private readonly versioned: boolean, private readonly requestTimeoutMs: number, sandboxed: boolean,
    private readonly cleanup?: () => Promise<void>) {
    this.child = spawn(target.command, target.args, { windowsHide: true, cwd, env, stdio: "pipe" });
    let stderrTail = "";
    let diagnostic: RunnerDiagnostic | undefined;
    this.child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.hasResponse) return;
      const stderr = stderrTail + chunk;
      const matched = startupDiagnostic(stderr, sandboxed);
      if (matched && (!diagnostic || diagnostic === "sandbox_setup_failed")) diagnostic = matched;
      stderrTail = stderr.slice(-512);
    });
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.receive(line));
    this.exited = new Promise((resolve) => {
      this.child.once("close", (code, signal) => {
        this.disconnect(diagnostic && !this.hasResponse ? new RunnerStartupError(diagnostic)
          : new Error(`Provider process exited (${signal ?? code ?? "unknown status"})`));
        resolve();
      });
    });
    this.child.on("error", (error: NodeJS.ErrnoException) => {
      this.disconnect(new RunnerStartupError(sandboxed
        ? (error.code === "ENOENT" ? "sandbox_missing" : "sandbox_setup_failed")
        : (error.code === "ENOENT" || error.code === "EACCES" ? "executable_unusable" : "startup_failed")));
    });
    this.child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      // An early exit can close stdin before its diagnostic reaches stderr.
      if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") this.disconnect(error);
    });
    this.child.stdout.on("error", (error) => this.disconnect(error));
  }

  get connected(): boolean {
    return this.failure === undefined;
  }

  request(method: string, params: RpcRecord, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new RunnerStartupError("startup_timeout", `Provider request timed out: ${method}`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method: string, params?: RpcRecord): void {
    this.write({ method, params });
  }

  reply(id: RequestId, result: unknown): void {
    this.write({ id, result });
  }

  replyDelivered(id: RequestId, result: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = this.requestTimeoutMs > 0 ? setTimeout(() => {
        const error = new Error("Provider did not receive the approval response in time");
        reject(error);
        // A partially written reply cannot safely be retried on this connection.
        void this.close(error).catch(() => undefined);
      }, this.requestTimeoutMs) : undefined;
      const done = (error?: unknown) => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      try { this.write({ id, result }, done); }
      catch (error) { done(error); }
    });
  }

  reject(id: RequestId, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  close(error?: Error): Promise<void> {
    return this.stopping ??= this.stop(error);
  }

  private async stop(error = new Error("Provider connection closed")): Promise<void> {
    this.disconnect(error);
    this.child.stdin.end();
    const terminate = setTimeout(() => this.child.kill("SIGTERM"), 250);
    const kill = setTimeout(() => this.child.kill("SIGKILL"), 1_000);
    try {
      await this.exited;
    } finally {
      clearTimeout(terminate);
      clearTimeout(kill);
      await this.cleanup?.();
    }
  }

  private write(message: RpcRecord, onWritten?: (error?: Error | null) => void): void {
    if (this.failure) throw this.failure;
    this.child.stdin.write(JSON.stringify(this.versioned ? { jsonrpc: "2.0", ...message } : message) + "\n", onWritten);
  }

  private receive(line: string): void {
    if (this.failure) return;
    let message: RpcRecord;
    try {
      message = record(JSON.parse(line));
    } catch {
      return;
    }
    const { method, id } = message;
    const requestId = typeof id === "string" || typeof id === "number" ? id : undefined;
    if (typeof method === "string") {
      if (requestId === undefined) {
        this.onNotification?.(method, record(message.params));
      } else if (this.onRequest) {
        this.onRequest(requestId, method, record(message.params));
      } else {
        this.reject(requestId, -32601, `Unsupported provider request: ${method}`);
      }
      return;
    }
    if (requestId === undefined) return;
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    if (message.error) {
      const error = record(message.error);
      pending.reject(new RpcError(asString(error.message) ?? "Provider request failed",
        typeof error.code === "number" ? error.code : -32603, error.data));
    } else {
      this.hasResponse = true;
      pending.resolve(message.result);
    }
  }

  private disconnect(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    this.onDisconnect?.(error);
  }
}
