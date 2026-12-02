import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { HistoryVersion } from "./detect.js";

export type HistoryClientState =
  | { state: "stopped" }
  | { state: "starting" }
  | { state: "ready"; client: { version: string; sha256: string } }
  | { state: "refused"; reason: string; client?: { version: string | null; sha256: string } }
  | { state: "failed"; reason: string };

export interface HistorySource {
  list(notePath: string, sinceMs: number): Promise<{ versions: HistoryVersion[]; complete: boolean }>;
  state(): HistoryClientState;
  close(): void;
}

const ADAPTER = fileURLToPath(new URL("../../../scripts/obsidian-sync-history-adapter.mjs", import.meta.url));

type Pending = { resolve: (value: { versions: HistoryVersion[]; complete: boolean }) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

/** Long-lived history adapter process, restarted after a failure. */
export class AdapterHistorySource implements HistorySource {
  private child?: ChildProcessWithoutNullStreams;
  private ready?: Promise<void>;
  private current: HistoryClientState = { state: "stopped" };
  private readonly pending = new Map<number, Pending>();
  private next = 1;

  constructor(private readonly options: { obCli: string; readerPath: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; adapter?: string }) {}

  state(): HistoryClientState { return this.current; }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    this.current = { state: "starting" };
    const child = spawn(process.execPath, [this.options.adapter ?? ADAPTER, "--ob-cli", this.options.obCli, "--path", this.options.readerPath], {
      env: this.options.env ?? process.env, stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr.resume();
    this.ready = new Promise<void>((resolve, reject) => {
      const lines = createInterface({ input: child.stdout });
      lines.on("line", line => {
        let message: Record<string, unknown>;
        try { message = JSON.parse(line) as Record<string, unknown>; } catch { return; }
        if (message.type === "ready") {
          this.current = { state: "ready", client: message.client as { version: string; sha256: string } };
          resolve();
        } else if (message.type === "refused") {
          this.current = { state: "refused", reason: String(message.reason), client: message.client as never };
          reject(new Error(`Sync history adapter refused: ${String(message.reason)}`));
        } else if (typeof message.id === "number") {
          const waiting = this.pending.get(message.id);
          if (!waiting) return;
          this.pending.delete(message.id);
          clearTimeout(waiting.timer);
          if (message.ok) waiting.resolve({ versions: message.versions as HistoryVersion[], complete: message.complete === true });
          else waiting.reject(new Error(String(message.error ?? "history read failed")));
        }
      });
      child.on("exit", code => {
        if (this.child === child) {
          this.child = undefined;
          this.ready = undefined;
          if (this.current.state !== "refused") this.current = { state: "failed", reason: `adapter exited with code ${code}` };
        }
        for (const [id, waiting] of this.pending) {
          clearTimeout(waiting.timer);
          waiting.reject(new Error("Sync history adapter stopped."));
          this.pending.delete(id);
        }
        reject(new Error(`Sync history adapter exited with code ${code}`));
      });
      child.on("error", error => reject(error));
    });
    this.ready.catch(() => undefined);
    return this.ready;
  }

  async list(notePath: string, sinceMs: number) {
    if (this.current.state === "refused") throw new Error("The installed Sync client is not qualified for history reads.");
    await this.start();
    const id = this.next++;
    return new Promise<{ versions: HistoryVersion[]; complete: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Sync history read timed out."));
        this.close();
      }, this.options.timeoutMs ?? 30_000);
      this.pending.set(id, { resolve, reject, timer });
      this.child!.stdin.write(JSON.stringify({ id, path: notePath, sinceMs }) + "\n");
    });
  }

  close(): void {
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    if (child && child.exitCode === null) {
      child.stdin.end();
      setTimeout(() => { if (child.exitCode === null) child.kill("SIGTERM"); }, 2_000).unref();
    }
  }
}
