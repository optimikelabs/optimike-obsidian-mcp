import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packageVersion } from "../../config/index.js";
import { vaultTimeZone } from "../vaultTimeZone.js";

// Everything here can change a read response without changing the read
// configuration: the code that ran, the ICU data behind collation and dates,
// the effective time zone and locale, and the files of the vault being read.
export type ServingIdentity = {
  protocol: 2;
  build: { version: string; commit: string | null; codeDigest: string };
  runtime: { node: string; icu: string | null; unicode: string | null; tzdata: string | null };
  timezone: { process: string; vault: string | null; offsets: number[] };
  locale: { format: string; collation: string };
  vault: { files: number; pathsDigest: string };
  bootId: string;
};

const bootId = randomUUID();
let code: Promise<string> | undefined;

// Line endings are normalized: the same commit built on Windows and Linux must
// compare equal, while any changed statement does not.
export function codeDigest(root?: string): Promise<string> {
  const compute = async () => {
    const dist = path.join(root ?? fileURLToPath(new URL("../../../", import.meta.url)), "dist");
    const files = (await readdir(dist, { recursive: true }))
      .filter(file => file.endsWith(".js")).map(file => file.split(path.sep).join("/")).sort();
    const hash = createHash("sha256");
    for (const file of files) {
      const text = (await readFile(path.join(dist, file), "utf8")).replace(/\r\n/gu, "\n");
      hash.update(file + "\0" + createHash("sha256").update(text).digest("hex") + "\n");
    }
    return hash.digest("hex");
  };
  if (root) return compute();
  return code ??= compute();
}

// Two fixed instants, winter and summer, expose a missing or different tz
// database even when the zone name agrees.
const probes = [Date.UTC(2026, 0, 15, 12), Date.UTC(2026, 6, 15, 12)];

export function timezoneIdentity() {
  let vault: string | null;
  try { vault = vaultTimeZone() ?? null; } catch { vault = "invalid"; }
  return {
    process: Intl.DateTimeFormat().resolvedOptions().timeZone,
    vault,
    offsets: probes.map(at => new Date(at).getTimezoneOffset()),
  };
}

export function localeIdentity() {
  return {
    format: Intl.DateTimeFormat().resolvedOptions().locale,
    collation: new Intl.Collator().resolvedOptions().locale,
  };
}

export function runtimeIdentity() {
  return {
    node: process.versions.node,
    icu: process.versions.icu ?? null,
    unicode: process.versions.unicode ?? null,
    tzdata: process.versions.tz ?? null,
  };
}

// The set of vault-relative paths outside hidden folders. Equal sets show that
// both sides read the same vault (or the declared copy); content is compared
// per sample, on the files a response refers to.
export async function vaultIdentity(root: string) {
  const paths: string[] = [];
  const walk = async (directory: string, prefix: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const relative = prefix + entry.name.normalize("NFC");
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), relative + "/");
      else if (entry.isFile()) paths.push(relative);
    }
  };
  await walk(root, "");
  paths.sort();
  return { files: paths.length, pathsDigest: createHash("sha256").update(paths.join("\0")).digest("hex") };
}

const vaultMemo = new Map<string, { at: number; value: Promise<ServingIdentity["vault"]> }>();
function memoizedVault(root: string) {
  const hit = vaultMemo.get(root);
  if (hit && Date.now() - hit.at < 30_000) return hit.value;
  const value = vaultIdentity(root);
  vaultMemo.set(root, { at: Date.now(), value });
  value.catch(() => vaultMemo.delete(root));
  return value;
}

export async function servingIdentity(vaultRoot: string): Promise<ServingIdentity> {
  return {
    protocol: 2,
    build: { version: packageVersion, commit: process.env.MCP_BUILD_COMMIT?.trim() || null, codeDigest: await codeDigest() },
    runtime: runtimeIdentity(),
    timezone: timezoneIdentity(),
    locale: localeIdentity(),
    vault: await memoizedVault(vaultRoot),
    bootId,
  };
}

// A difference that changes responses refuses the campaign with a stable,
// non-secret reason. Node's patch version is recorded but does not refuse.
export function servingDifference(expected: Omit<ServingIdentity, "bootId" | "vault"> & { vault?: ServingIdentity["vault"] },
  observed: ServingIdentity): string | undefined {
  if (observed?.protocol !== 2) return "the target does not report its serving identity (deploy the same build)";
  const { build: a, timezone: tz, locale } = expected;
  const { build: b } = observed;
  if (a.codeDigest !== b.codeDigest) return "the target runs different code from the live build";
  if (a.commit && b.commit && a.commit !== b.commit) return "the target was built from a different commit";
  if (a.version !== b.version) return "the target runs a different package version";
  for (const key of ["icu", "unicode", "tzdata"] as const) {
    if (expected.runtime[key] !== observed.runtime[key]) return `the target uses a different ${key === "tzdata" ? "time zone database" : key.toUpperCase()} version`;
  }
  if (tz.process !== observed.timezone.process || tz.offsets.join() !== observed.timezone.offsets.join()) {
    return `time zones differ (live ${tz.process}, target ${observed.timezone.process})`;
  }
  if (tz.vault !== observed.timezone.vault) {
    return `vault time zones differ (live ${tz.vault ?? "unset"}, target ${observed.timezone.vault ?? "unset"})`;
  }
  if (locale.format !== observed.locale.format || locale.collation !== observed.locale.collation) {
    return `locales differ (live ${locale.collation}, target ${observed.locale.collation})`;
  }
  if (expected.vault && (expected.vault.pathsDigest !== observed.vault?.pathsDigest)) {
    return "the target reads a different vault or copy (file sets differ)";
  }
  return undefined;
}
