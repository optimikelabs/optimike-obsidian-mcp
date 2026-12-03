import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Client } from "@modelcontextprotocol/client";

export type ReadIdentity = { configurationFingerprint: string; catalogFingerprint: string };

export const qualificationBudget = {
  exact: 750, alteredContent: 25, missingResult: 25, inventedPath: 25, stableNotFound: 25,
  refused: 100, concurrentChange: 50,
} as const;

export function toolsFingerprint(tools: { name: string }[]) {
  // Compare complete descriptors independent of JSON object insertion order.
  const sorted = [...tools].sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name));
  const canonical = JSON.stringify(sorted, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash("sha256").update(canonical).digest("hex");
}

export async function listedTools(client: Client) {
  const catalog = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools({ cursor });
    catalog.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return catalog;
}

export async function observedReadIdentity(client: Client): Promise<ReadIdentity> {
  const catalog = await listedTools(client);
  const status = await client.callTool({ name: "obsidian_runtime_status", arguments: {} });
  const first = status.content[0];
  if (status.isError || first?.type !== "text") throw new Error("Cannot verify target configuration.");
  return { configurationFingerprint: JSON.parse(first.text).readConfigurationFingerprint,
    catalogFingerprint: toolsFingerprint(catalog) };
}

export async function checkServingTarget(url: string, token: string | undefined, expected: ReadIdentity) {
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const endpoint = new URL(url);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !(endpoint.protocol === "https:" || (endpoint.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname)))) {
    throw new Error("Use an HTTPS target or a loopback MCP endpoint.");
  }
  const client = new Client({ name: "shadow-identity", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: {
      redirect: "error", signal: AbortSignal.timeout(30_000),
      ...(token && { headers: { Authorization: "Bearer " + token } }),
    } }));
    requireSameIdentity(expected, await observedReadIdentity(client));
  } finally { await client.close(); }
}

export function requireSameIdentity(target: ReadIdentity, worker: ReadIdentity) {
  for (const key of ["configurationFingerprint", "catalogFingerprint"] as const) {
    if (!/^[a-f0-9]{64}$/u.test(target?.[key]) || worker?.[key] !== target[key]) {
      throw new Error("Shadow qualification failed: " + key + " mismatch.");
    }
  }
}

export async function instrumentFingerprint() {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const dist = path.join(root, "dist");
  const files = (await readdir(dist, { recursive: true })).filter(file => file.endsWith(".js"))
    .map(file => "dist/" + file.split(path.sep).join("/"));
  files.push("profiles/guarded-read-target.env", "package.json", "scripts/qualify-shadow-parity.mjs");
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    // Use content digests to delimit files unambiguously.
    hash.update(file + "\0" + createHash("sha256").update(await readFile(path.join(root, file))).digest("hex"));
  }
  return hash.digest("hex");
}

// The receipt is authenticated with a private key outside the vault and
// repository, so a hand-written or edited JSON is refused. Anyone who can read
// this key can still forge a receipt: it is an integrity check, not a proof.
export function qualificationKeyPath(env: NodeJS.ProcessEnv = process.env) {
  const configured = env.MCP_SHADOW_QUALIFICATION_KEY;
  if (configured !== undefined) {
    if (!path.isAbsolute(configured)) throw new Error("Shadow qualification key path must be absolute.");
    return configured;
  }
  const state = env.LOCALAPPDATA || env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(state, "optimike-obsidian-mcp", "shadow-qualification.key");
}

async function qualificationKey(file: string, create: boolean) {
  const read = async () => {
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1) throw new Error("Unsafe shadow qualification key.");
    const key = await readFile(file);
    if (key.length !== 32) throw new Error("Invalid shadow qualification key.");
    return key;
  };
  try { return await read(); }
  catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + process.pid + ".tmp";
  const handle = await open(temporary, "wx", 0o600);
  try { await handle.writeFile(randomBytes(32)); } finally { await handle.close(); }
  try { await link(temporary, file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  finally { await unlink(temporary); }
  return read();
}

function signable(report: Record<string, unknown>) {
  const { signature: _signature, ...rest } = report;
  return JSON.stringify(rest, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

export async function signQualification(report: Record<string, unknown>, keyFile: string) {
  const key = await qualificationKey(keyFile, true);
  return createHmac("sha256", key).update(signable(report)).digest("hex");
}

async function verifySignature(report: Record<string, unknown>) {
  let key: Buffer;
  try { key = await qualificationKey(qualificationKeyPath(), false); }
  catch { throw new Error("Shadow qualification key unavailable."); }
  const expected = createHmac("sha256", key).update(signable(report)).digest();
  const actual = Buffer.from(typeof report.signature === "string" ? report.signature : "", "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error("Shadow qualification report is not authentic.");
  }
}

export async function qualifiedTarget(file: string | undefined) {
  if (!file) throw new Error("Shadow qualification report required.");
  const report = JSON.parse(await readFile(file, "utf8"));
  await verifySignature(report);
  if (report.status !== "passed" || report.instrument !== await instrumentFingerprint() ||
      report.sampled !== 1000 || report.misclassified !== 0 ||
      !Object.entries(qualificationBudget).every(([key, n]) => report.budget?.[key] === n && report.correct?.[key] === n)) {
    throw new Error("Shadow instrument has no matching successful qualification.");
  }
  requireSameIdentity(report.target, report.worker);
  return { configurationFingerprint: String(report.target.configurationFingerprint),
    catalogFingerprint: String(report.target.catalogFingerprint), instrument: String(report.instrument) };
}
