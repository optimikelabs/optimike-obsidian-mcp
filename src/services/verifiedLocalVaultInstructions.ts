import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { logger } from "../utils/internal/logger.js";
import { sameVersion } from "./headlessVaultFilesystem.js";
import { inspectInstructionsRoot, instructionsRootProof, samePathSpelling } from "./vaultInstructionsRoot.js";
import {
  InstructionProbeLimiter, normalizeVaultPath, untilAborted, VAULT_INSTRUCTIONS_LIMITS,
  VaultInstructionsUnavailableError, type InstructionReadOptions, type VaultInstructionsSource,
} from "./vaultInstructions.js";

type Lease = {
  proof: unknown;
  clientPort?: number;
  serverPort?: number;
  connected(): boolean;
  onClose(callback: () => void): void;
  close(): void;
};
type BoundRoot = { path: string; stat: BigIntStats; lease: Lease };
type Entry = { path: string; stat: BigIntStats };

function unavailable(): never {
  throw new VaultInstructionsUnavailableError("source_error");
}

async function confirmPath(chain: Entry[]) {
  const last = chain[chain.length - 1].path;
  const canonical = await realpath(last);
  const relative = path.relative(chain[0].path, canonical);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) ||
      !samePathSpelling(last, canonical)) unavailable();
  for (const observed of chain) {
    if (!sameVersion(observed.stat, await lstat(observed.path, { bigint: true }))) unavailable();
  }
}

async function readBoundFile(root: BoundRoot, requested: string, options?: InstructionReadOptions) {
  const segments = requested.split("/");
  if (!requested || normalizeVaultPath(requested) !== requested ||
      segments.some(part => /[:\x00-\x1f]/u.test(part))) unavailable();
  if (process.platform === "win32" && segments.some(part =>
    /[<>"|?*]/u.test(part) || /[. ]$/u.test(part) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part))) unavailable();
  const maxBytes = options?.maxBytes ?? VAULT_INSTRUCTIONS_LIMITS.maxFileBytes;
  const checkActive = () => {
    options?.signal?.throwIfAborted();
    if (!root.lease.connected()) unavailable();
  };
  checkActive();
  let current = { path: root.path, stat: await lstat(root.path, { bigint: true }) };
  if (!current.stat.isDirectory() || current.stat.dev !== root.stat.dev ||
      current.stat.ino !== root.stat.ino || current.stat.birthtimeNs !== root.stat.birthtimeNs) unavailable();
  const parents: Entry[] = [];
  for (const segment of segments) {
    checkActive();
    if (!current.stat.isDirectory()) unavailable();
    parents.push(current);
    const child = path.join(current.path, segment);
    let stat: BigIntStats;
    try {
      stat = await lstat(child, { bigint: true });
    } catch (error) {
      // Only a missing child of the same chain of ordinary directories is absent.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await confirmPath(parents);
      checkActive();
      return null;
    }
    if (stat.isSymbolicLink() || stat.dev !== root.stat.dev) unavailable();
    current = { path: child, stat };
  }
  if (!current.stat.isFile() || current.stat.nlink !== 1n) unavailable();
  if (current.stat.size > maxBytes) throw new VaultInstructionsUnavailableError("too_large");
  const chain = [...parents, current];
  await confirmPath(chain);
  const handle = await open(current.path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!sameVersion(current.stat, await handle.stat({ bigint: true }))) unavailable();
    await confirmPath(chain);
    const buffer = Buffer.alloc(Number(current.stat.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      checkActive();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) throw new VaultInstructionsUnavailableError("too_large");
    if (offset !== Number(current.stat.size) || !sameVersion(current.stat, await handle.stat({ bigint: true }))) unavailable();
    await confirmPath(chain);
    checkActive();
    // The REST UTF-8 transport removes exactly one leading BOM before the gate.
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
  } finally {
    await handle.close();
  }
}

const retryDelaysMs = [1_000, 2_000, 5_000, 15_000] as const;
const stableLeaseMs = 30_000;
const warningIntervalMs = 10 * 60_000;
type BindingFailure = "local_root_unavailable" | "bridge_unavailable" | "proof_rejected" | "timeout";

export class VerifiedLocalVaultInstructions implements VaultInstructionsSource {
  private bound?: BoundRoot;
  private pending?: Promise<void>;
  private retry?: { timer: NodeJS.Timeout; dueAt: number };
  private retryStep = 0;
  private advanceAfter = 0;
  private readonly lastWarningAt = new Map<BindingFailure, number>();
  private readonly lifetime = new AbortController();

  constructor(
    private readonly configuredRoot: string,
    private readonly rest: VaultInstructionsSource,
    private readonly attest: (challenge: string, signal: AbortSignal) => Promise<Lease>,
    private readonly limiter: InstructionProbeLimiter,
  ) {}

  get kind(): "filesystem" | "rest" {
    return this.bound?.lease.connected() ? "filesystem" : "rest";
  }

  prepare(): Promise<void> {
    if (this.pending) return this.pending;
    if (this.bound || this.retry || this.lifetime.signal.aborted) return Promise.resolve();
    this.pending = this.bind().catch(() => this.scheduleRetry())
      .finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private scheduleRetry() {
    if (this.retry || this.lifetime.signal.aborted) return;
    const delay = retryDelaysMs[this.retryStep];
    const dueAt = performance.now() + delay;
    const timer = setTimeout(() => {
      this.retry = undefined;
      void this.prepare();
    }, delay);
    timer.unref();
    this.retry = { timer, dueAt };
    this.retryStep = Math.min(this.retryStep + 1, retryDelaysMs.length - 1);
  }

  private warnBindingFailure(cause: BindingFailure) {
    if (this.lifetime.signal.aborted) return;
    const now = performance.now();
    const last = this.lastWarningAt.get(cause);
    if (last !== undefined && now - last < warningIntervalMs) return;
    this.lastWarningAt.set(cause, now);
    logger.warning(`Vault instructions local binding failed (${cause}).`);
  }

  private async bind() {
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 15_000);
    deadline.unref();
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
    let release: (() => void) | undefined;
    let lease: Lease | undefined;
    let cause: BindingFailure = "local_root_unavailable";
    try {
      release = await this.limiter.acquire(signal);
      const { path: root, stat } = await inspectInstructionsRoot(this.configuredRoot);
      const challenge = randomUUID();
      cause = "bridge_unavailable";
      lease = await this.attest(challenge, signal);
      signal.throwIfAborted();
      cause = "proof_rejected";
      const expected = instructionsRootProof(challenge, root, stat, lease.clientPort, lease.serverPort);
      if (lease.proof !== expected || !lease.connected()) unavailable();
      const bound = { path: root, stat, lease };
      this.bound = bound;
      const acquiredAt = performance.now();
      lease.onClose(() => {
        if (this.bound !== bound) return;
        this.bound = undefined;
        if (performance.now() - acquiredAt >= stableLeaseMs) this.retryStep = 0;
        this.scheduleRetry();
      });
      lease = undefined; // Ownership passes to the source until the stream closes.
    } catch (error) {
      this.warnBindingFailure(controller.signal.aborted ? "timeout" : cause);
      throw error;
    } finally {
      clearTimeout(deadline);
      lease?.close();
      release?.();
    }
  }

  async snapshot(signal?: AbortSignal) {
    if (!signal?.aborted && !this.bound && !this.pending && this.retry && performance.now() >= this.advanceAfter) {
      // Requests can consume a scheduled retry early, again once the replaced retry was due,
      // even if it fails quickly: about two attempts per retry interval under continuous checks.
      this.advanceAfter = this.retry.dueAt;
      clearTimeout(this.retry.timer);
      this.retry = undefined;
      void this.prepare();
    }
    // All evaluations share the attempt. One caller's deadline only ends its wait.
    if (this.pending) {
      await untilAborted(this.pending, signal ?? AbortSignal.timeout(VAULT_INSTRUCTIONS_LIMITS.evaluationTimeoutMs));
    }
    const root = this.bound;
    if (!root?.lease.connected()) return this.rest;
    return {
      confirm: () => { if (!root.lease.connected()) unavailable(); },
      async read(requested: string, options?: InstructionReadOptions) {
        try {
          return await readBoundFile(root, requested, options);
        } catch (error) {
          if (error instanceof VaultInstructionsUnavailableError) throw error;
          if (options?.signal?.aborted) throw new VaultInstructionsUnavailableError("timeout");
          unavailable();
        }
      },
    };
  }

  async read(requested: string, options?: InstructionReadOptions) {
    return (await this.snapshot(options?.signal)).read(requested, options);
  }

  close() {
    clearTimeout(this.retry?.timer);
    this.retry = undefined;
    this.lifetime.abort();
    this.bound?.lease.close();
    this.bound = undefined;
  }
}
