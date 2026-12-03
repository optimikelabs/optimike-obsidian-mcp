import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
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
  files.push("profiles/guarded-read-target.env", "package.json", "scripts/qualify-shadow-parity.mjs", "scripts/test-support/shadow-calibration-worker.mjs");
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    // Use content digests to delimit files unambiguously.
    hash.update(file + "\0" + createHash("sha256").update(await readFile(path.join(root, file))).digest("hex"));
  }
  return hash.digest("hex");
}

export async function qualifiedTarget(file: string | undefined) {
  if (!file) throw new Error("Shadow qualification report required.");
  const report = JSON.parse(await readFile(file, "utf8"));
  if (report.status !== "passed" || report.instrument !== await instrumentFingerprint() ||
      report.sampled !== 1000 || report.misclassified !== 0 ||
      !Object.entries(qualificationBudget).every(([key, n]) => report.budget?.[key] === n && report.correct?.[key] === n)) {
    throw new Error("Shadow instrument has no matching successful qualification.");
  }
  requireSameIdentity(report.target, report.worker);
  return { configurationFingerprint: String(report.target.configurationFingerprint),
    catalogFingerprint: String(report.target.catalogFingerprint), instrument: String(report.instrument) };
}
