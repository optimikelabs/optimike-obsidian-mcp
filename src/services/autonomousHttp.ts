import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod/v3";
import { config } from "../config/index.js";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { autonomyDenied, autonomousWriteContext } from "./autonomousWriteContext.js";
import { inside, lowSpace, restoreSnapshot, snapshotVault } from "./autonomousSnapshot.js";
import { readUpstreamSync } from "./upstreamSyncEvidence.js";

const hour = 3_600_000;
const families = ["create", "text", "trash"] as const;
type Family = typeof families[number];

const prefixes: Record<Family, string> = {
  create: "obsidian_note_create", text: "obsidian_text_patch", trash: "obsidian_note_delete",
};

const actionByTool = new Map(families.flatMap(family =>
  ["plan", "apply", "status"].map(phase => [prefixes[family] + "_" + phase, {
    family, phase: phase as "plan" | "apply" | "status",
  }] as const)));
const safeTools = new Set(["obsidian_read_note"]);

export function autonomousToolAvailable(name: string) {
  return !autonomousHttp || safeTools.has(name) || actionByTool.has(name);
}

export function autonomousMethodAvailable(method: unknown) {
  return !autonomousHttp || (typeof method === "string" && [
    "initialize", "server/discover", "ping", "notifications/initialized", "notifications/cancelled",
    "notifications/progress", "tools/list", "tools/call",
  ].includes(method));
}

// Accept only explicit, unambiguous vault-relative paths. No path aliases,
// access to control directories, or portable Windows reserved components.
function validScope(value: string) {
  return value.length > 0 && value.length <= 1024 && !value.startsWith("/") &&
    value === value.normalize("NFC") && value.split("/").every(part =>
      part.length > 0 && !part.startsWith(".") && !/[\\:%\x00-\x1f]/u.test(part) &&
      !/[. ]$/u.test(part) && !/^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part));
}

const folder = z.string().refine(validScope);
const policySchema = z.object({
  stateDirectory: z.string().refine(isAbsolute),
  minimumFreeBytes: z.number().int().min(1).safe(),
  maximumSyncAgeSeconds: z.number().int().positive().max(86_400),
  notesPerHour: z.number().int().min(1).max(1000),
  creationsPerHour: z.number().int().min(1).max(1000),
  errorPercent: z.number().int().min(1).max(100),
  minimumSamples: z.number().int().min(1).max(1000),
  clients: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/u),
    tokenSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    readFolders: z.array(folder).max(32).default([]),
    writeFolders: z.array(folder).max(32).default([]),
    operations: z.array(z.enum(families)).max(3).default([]),
  }).strict()).min(1).max(32),
}).strict();

type Policy = z.infer<typeof policySchema>;
type Client = Policy["clients"][number];
type Auth = { token: string; clientId: string } | undefined;
type Ledger = {
  version: 1;
  vaultBinding: string;
  breaker: string | null;
  snapshot: { hour: number; id: string } | null;
  charges: Array<{ at: number; client: string; create: boolean }>;
  results: Array<{ at: number; failed: boolean }>;
  plans: Array<{ at: number; ref: string; client: string; family: Family; target: string }>;
};

const vaultIdentity = (vault: string) => createHash("sha256").update(vault).digest("hex");
const newLedger = (vault: string): Ledger => ({ version: 1, vaultBinding: vaultIdentity(vault), breaker: null, snapshot: null, charges: [], results: [], plans: [] });
const ledgerSchema = z.object({
  version: z.literal(1), vaultBinding: z.string(), breaker: z.string().nullable(),
  snapshot: z.object({ hour: z.number().int(), id: z.string().uuid() }).nullable(),
  charges: z.array(z.object({ at: z.number().int(), client: z.string(), create: z.boolean() })),
  results: z.array(z.object({ at: z.number().int(), failed: z.boolean() })),
  plans: z.array(z.object({ at: z.number().int(), ref: z.string(), client: z.string(), family: z.enum(families), target: folder })),
});

export let autonomousHttp: AutonomousHttp | undefined;
let releaseAutonomousHttp: (() => Promise<void>) | undefined;
let closingAutonomousHttp: Promise<void> | undefined;

export async function stopAutonomousHttp() {
  if (releaseAutonomousHttp) {
    closingAutonomousHttp = releaseAutonomousHttp();
    releaseAutonomousHttp = undefined;
  }
  return closingAutonomousHttp;
}

async function readPolicy() {
  const filename = process.env.MCP_AUTONOMOUS_HTTP_CONFIG;
  if (!filename || !isAbsolute(filename) || !config.obsidianVaultPath) {
    throw new Error("Autonomous HTTP requires an absolute configuration path and a configured vault.");
  }
  const vault = await realpath(config.obsidianVaultPath);
  const physicalConfig = await realpath(filename);
  if (inside(vault, physicalConfig) || (await lstat(physicalConfig)).size > 262_144) {
    throw new Error("Autonomous HTTP configuration must be a bounded file outside the vault.");
  }
  let raw: unknown;
  try { raw = JSON.parse(await readFile(physicalConfig, "utf8")); }
  catch { throw new Error("Invalid autonomous HTTP configuration."); }
  const parsed = policySchema.safeParse(raw);
  if (!parsed.success) throw new Error("Invalid autonomous HTTP configuration.");
  const policy = parsed.data;
  if (new Set(policy.clients.map(client => client.id)).size !== policy.clients.length ||
      new Set(policy.clients.map(client => client.tokenSha256)).size !== policy.clients.length) {
    throw new Error("Autonomous HTTP requires distinct client identities and token hashes.");
  }
  if (policy.clients.some(client => client.writeFolders.some(writeFolder =>
    !client.readFolders.some(readFolder => writeFolder === readFolder || writeFolder.startsWith(readFolder + "/"))))) {
    throw new Error("Autonomous HTTP write folders must also be covered by read grants.");
  }
  const state = await realpath(policy.stateDirectory);
  const stateInfo = await lstat(state);
  if (inside(vault, state) || inside(state, vault) || !stateInfo.isDirectory() ||
      (process.platform !== "win32" && (stateInfo.mode & 0o077) !== 0)) {
    throw new Error("Autonomous HTTP state and vault directories must be disjoint.");
  }
  return { vault, state, policy };
}

async function readLedger(state: string, vault: string) {
  try {
    const ledger = ledgerSchema.parse(JSON.parse(await readFile(join(state, "ledger.json"), "utf8")));
    if (ledger.vaultBinding !== vaultIdentity(vault)) throw new Error("Vault mismatch.");
    return ledger;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return newLedger(vault);
    throw new Error("Invalid autonomous HTTP ledger.");
  }
}

async function withStateLock(state: string) {
  const filename = join(state, "server.lock");
  const handle = await open(filename, "wx", 0o600);
  try {
    await handle.writeFile(String(process.pid));
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(filename);
    throw error;
  }
  return async () => { await handle.close(); await rm(filename); };
}

export async function startAutonomousHttp() {
  if (process.env.MCP_AUTONOMOUS_HTTP_CONFIG === undefined) return undefined;
  if (config.mcpTransportType !== "http" || config.obsidianRuntimeMode !== "headless-filesystem" ||
      (!config.mcpAuthSecretKey && config.mcpAuthMode !== "oauth")) {
    throw new Error("Autonomous HTTP requires the authenticated HTTP headless-filesystem runtime.");
  }
  const { vault, state, policy } = await readPolicy();
  const release = await withStateLock(state);
  try {
    const ledger = await readLedger(state, vault);
    const guard = new AutonomousHttp(vault, state, policy, ledger);
    await guard.checkHealth();
    await guard.persist();
    autonomousHttp = guard;
    const healthTimer = setInterval(() => { void guard.checkHealth().catch(() => undefined); }, 15_000);
    healthTimer.unref();
    releaseAutonomousHttp = async () => { clearInterval(healthTimer); autonomousHttp = undefined; await release(); };
    return stopAutonomousHttp;
  } catch (error) {
    await release();
    throw error;
  }
}

export function assertAutonomousTransport() {
  if (process.env.MCP_AUTONOMOUS_HTTP_CONFIG !== undefined && config.mcpTransportType !== "http") {
    throw new Error("Autonomous HTTP configuration requires the HTTP transport.");
  }
}

async function storeLedger(state: string, ledger: Ledger) {
  const temporary = join(state, randomUUID() + ".ledger.tmp");
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(ledger));
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temporary, join(state, "ledger.json"));
    if (process.platform !== "win32") {
      const directory = await open(state, "r");
      try { await directory.sync(); }
      finally { await directory.close(); }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

async function health(vault: string, state: string, policy: Policy) {
  try {
    if (await lowSpace(vault, policy.minimumFreeBytes) || await lowSpace(state, policy.minimumFreeBytes)) {
      return "autonomy_disk_low";
    }
  } catch { return "autonomy_disk_unknown"; }
  const sync = await readUpstreamSync().catch(() => undefined);
  if (!sync || sync.upstreamSync === "unknown") return "autonomy_sync_missing";
  if (sync.upstreamSync === "stalled" || sync.upstreamSync === "error" ||
      sync.lagSecondsUpperBound === null || sync.lagSecondsUpperBound > policy.maximumSyncAgeSeconds) {
    return "autonomy_sync_stale";
  }
  return null;
}

export async function runAutonomousOperator(action: string, id?: string, destination?: string) {
  const { vault, state, policy } = await readPolicy();
  const release = await withStateLock(state);
  try {
    const ledger = await readLedger(state, vault);
    if (action === "status") return { readOnly: Boolean(ledger.breaker), reason: ledger.breaker, snapshot: ledger.snapshot?.id };
    if (action === "resume") {
      const reason = await health(vault, state, policy);
      if (reason) return { readOnly: true, reason };
      ledger.breaker = null;
      ledger.results = [];
      ledger.snapshot = null;
      await storeLedger(state, ledger);
      return { readOnly: false };
    }
    if (action !== "restore" || !id || !destination || !isAbsolute(destination)) {
      throw new Error("Use status, resume, or restore <snapshot ID> <new absolute directory>.");
    }
    const parent = await realpath(join(destination, ".."));
    const target = join(parent, relative(join(destination, ".."), destination));
    if (inside(state, target) || inside(vault, target) || inside(target, vault) || inside(target, state)) {
      throw new Error("Restore into a new directory outside the vault and state directory.");
    }
    return { restoredFiles: await restoreSnapshot(state, id, target, policy.minimumFreeBytes) };
  } finally { await release(); }
}

function bodyOf(result: any): Record<string, any> {
  try { return JSON.parse(result?.content?.[0]?.text) ?? {}; }
  catch { return {}; }
}

export class AutonomousHttp {
  private busy = false;
  private readonly clients: Map<string, Client>;

  constructor(private readonly vault: string, private readonly state: string,
    private readonly policy: Policy, private readonly ledger: Ledger) {
    this.clients = new Map(policy.clients.map(client => [client.tokenSha256, client]));
  }

  verify(auth: Auth) {
    const client = auth && this.clients.get(createHash("sha256").update(auth.token).digest("hex"));
    if (!client || client.id !== auth?.clientId) {
      throw new McpError(BaseErrorCode.UNAUTHORIZED, "An enrolled autonomous HTTP client token is required.");
    }
    return client;
  }

  status() {
    return { readOnly: Boolean(this.ledger.breaker), reason: this.ledger.breaker, snapshot: this.ledger.snapshot?.id };
  }

  async checkHealth() {
    if (this.busy || this.ledger.breaker) return;
    this.busy = true;
    try {
      const reason = await health(this.vault, this.state, this.policy);
      if (reason) { this.ledger.breaker = reason; await this.persist(); }
    } finally { this.busy = false; }
  }

  async persist() {
    try { await storeLedger(this.state, this.ledger); }
    catch {
      this.ledger.breaker ??= "autonomy_state_unavailable";
      autonomyDenied(this.ledger.breaker);
    }
  }

  private async trip(reason: string): Promise<never> {
    this.ledger.breaker ??= reason;
    await this.persist();
    return autonomyDenied(this.ledger.breaker);
  }

  private async exactTarget(target: unknown, folders: string[], missing = false) {
    if (typeof target !== "string" || !validScope(target) || !target.toLowerCase().endsWith(".md") ||
        !folders.some(folderPath => target.startsWith(folderPath + "/"))) {
      return autonomyDenied("autonomy_target_denied");
    }
    const candidate = join(this.vault, target);
    const parent = join(candidate, "..");
    try {
      if (await realpath(parent) !== parent) return autonomyDenied("autonomy_target_denied");
      const info = await lstat(candidate);
      if (!info.isFile() || info.nlink !== 1 || await realpath(candidate) !== candidate ||
          relative(this.vault, candidate).split(sep).join("/") !== target) {
        return autonomyDenied("autonomy_target_denied");
      }
    } catch (error) {
      if (!missing || (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          await realpath(parent).catch(() => undefined) !== parent) return autonomyDenied("autonomy_target_denied");
    }
    return target;
  }

  async invoke<T>(auth: Auth, name: string, args: any, invoke: (args: any) => Promise<T>): Promise<T> {
    const client = this.verify(auth);
    if (safeTools.has(name)) {
      await this.exactTarget(args?.filePath, client.readFolders);
      return invoke(args);
    }
    const action = actionByTool.get(name);
    if (!action || !client.operations.includes(action.family)) return autonomyDenied("autonomy_operation_denied");
    if (this.busy) return autonomyDenied("autonomy_mutation_busy");
    this.busy = true;
    try {
      const { family, phase } = action;
      const now = Date.now();
      const cutoff = now - hour;
      this.ledger.charges = this.ledger.charges.filter(item => item.at > cutoff);
      this.ledger.results = this.ledger.results.filter(item => item.at > cutoff);
      this.ledger.plans = this.ledger.plans.filter(item => item.at > cutoff);
      const owned = phase !== "plan" && this.ledger.plans.find(p =>
        p.ref === args?.planRef && p.client === client.id && p.family === family);
      if (phase !== "plan" && !owned) return autonomyDenied("autonomy_plan_unavailable");
      // Creation status only reconciles a receipt. Trash status may finish a
      // pending effect and goes through the same quota and breaker as apply.
      if (phase === "status" && family !== "trash") return invoke(args);
      if (this.ledger.breaker) return autonomyDenied(this.ledger.breaker);
      const target = await this.exactTarget(owned ? owned.target : args?.path, client.writeFolders, family === "create" || phase === "status");
      if (family === "trash" && args?.acknowledgeBacklinks) return autonomyDenied("autonomy_backlinks_require_operator");
      if (family === "text" && (args?.frontmatterOperations !== undefined || args?.proposal !== undefined)) {
        return autonomyDenied("autonomy_operation_denied");
      }
      const input = typeof args?.idempotencyKey === "string" ? { ...args,
        idempotencyKey: createHash("sha256").update(JSON.stringify([client.id, args.idempotencyKey])).digest("hex"),
      } : args;
      const create = family === "create" && phase === "apply";
      if (this.ledger.charges.filter(item => item.client === client.id).length >= this.policy.notesPerHour ||
          (create && this.ledger.charges.filter(item => item.create).length >= this.policy.creationsPerHour)) {
        return autonomyDenied("autonomy_hourly_quota");
      }
      const unhealthy = await health(this.vault, this.state, this.policy);
      if (unhealthy) return this.trip(unhealthy);
      const window = Math.floor(now / hour);
      if (this.ledger.snapshot?.hour !== window) {
        try {
          const id = await snapshotVault(this.vault, this.state, this.policy.minimumFreeBytes);
          this.ledger.snapshot = { hour: window, id };
        } catch { return this.trip((await health(this.vault, this.state, this.policy)) ?? "autonomy_snapshot_failed"); }
      }
      const recheck = await health(this.vault, this.state, this.policy);
      if (recheck) return this.trip(recheck);
      this.ledger.charges.push({ at: now, client: client.id, create });
      await this.persist();
      const result = await autonomousWriteContext.run({
        check: (operation, resolved) => {
          const validOperation = operation === name ||
            (phase === "status" && family === "trash" && operation === prefixes.trash + "_apply") ||
            (family === "text" && operation === "obsidian_note_replace_" + phase);
          if (!validOperation || resolved !== target) autonomyDenied("autonomy_sealed_target_denied");
        },
      }, () => invoke(input)).catch(async error => {
        await this.recordOutcome(now, true);
        throw error;
      });
      const body = bodyOf(result);
      if (phase === "plan" && typeof body.planRef === "string" && !this.ledger.plans.some(p => p.ref === body.planRef)) {
        this.ledger.plans.push({ at: now, client: client.id, ref: body.planRef, family, target });
      }
      const failed = (result as { isError?: boolean })?.isError === true ||
        ["conflict", "failed", "outcome_unknown"].includes(body.outcome);
      await this.recordOutcome(now, failed);
      if (family === "trash" && body.incomingLinks && Array.isArray(body.incomingLinks.sources)) {
        body.incomingLinks.sources = body.incomingLinks.sources.filter(({ sourcePath }: { sourcePath?: unknown }) =>
          typeof sourcePath === "string" && client.readFolders.some(folder => sourcePath.startsWith(folder + "/")));
        (result as { content: Array<{ text: string }> }).content[0].text = JSON.stringify(body);
      }
      return result;
    } finally { this.busy = false; }
  }

  private async recordOutcome(at: number, failed: boolean) {
    this.ledger.results.push({ at, failed });
    if (this.ledger.results.length >= this.policy.minimumSamples &&
        this.ledger.results.filter(item => item.failed).length * 100 >
          this.ledger.results.length * this.policy.errorPercent) {
      this.ledger.breaker = "autonomy_error_rate";
    }
    await this.persist();
  }
}
