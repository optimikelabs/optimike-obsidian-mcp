import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { sameVersion } from "./headlessVaultFilesystem.js";
import { inspectInstructionsRoot, instructionsRootProof, samePathSpelling } from "./vaultInstructionsRoot.js";
import {
  InstructionProbeLimiter, normalizeVaultPath, VAULT_INSTRUCTIONS_LIMITS,
  VaultInstructionsUnavailableError, type InstructionReadOptions, type VaultInstructionsSource,
} from "./vaultInstructions.js";

type Lease = {
  proof: unknown;
  clientPort?: number;
  serverPort?: number;
  connected(): boolean;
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

/** REST stays authoritative during the single, independently timed handshake. */
export class VerifiedLocalVaultInstructions implements VaultInstructionsSource {
  private bound?: BoundRoot;
  private pending?: Promise<void>;
  private retryAfter = 0;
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
    if (this.kind === "filesystem" || this.lifetime.signal.aborted) return Promise.resolve();
    if (!this.pending && Date.now() >= this.retryAfter) {
      this.pending = this.bind().catch(() => { this.retryAfter = Date.now() + 15_000; })
        .finally(() => { this.pending = undefined; });
    }
    return this.pending ?? Promise.resolve();
  }

  private async bind() {
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 15_000);
    deadline.unref();
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
    let release: (() => void) | undefined;
    let lease: Lease | undefined;
    try {
      release = await this.limiter.acquire(signal);
      const { path: root, stat } = await inspectInstructionsRoot(this.configuredRoot);
      const challenge = randomUUID();
      lease = await this.attest(challenge, signal);
      signal.throwIfAborted();
      const expected = instructionsRootProof(challenge, root, stat, lease.clientPort, lease.serverPort);
      if (lease.proof !== expected || !lease.connected()) unavailable();
      this.bound = { path: root, stat, lease };
      lease = undefined; // Ownership passes to the source until the stream closes.
    } finally {
      clearTimeout(deadline);
      lease?.close();
      release?.();
    }
  }

  snapshot() {
    const root = this.bound;
    if (!root?.lease.connected()) {
      void this.prepare();
      return this.rest;
    }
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

  read(requested: string, options?: InstructionReadOptions) {
    return this.snapshot().read(requested, options);
  }

  close() {
    this.lifetime.abort();
    this.bound?.lease.close();
    this.bound = undefined;
  }
}
