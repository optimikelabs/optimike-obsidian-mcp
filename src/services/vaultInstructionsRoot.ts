import { createHash } from "node:crypto";
import { hostname, userInfo } from "node:os";
import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

/** Only compare spellings after checking each path component for links. */
export function samePathSpelling(a: string, b: string): boolean {
  return a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
}

export async function inspectInstructionsRoot(configured: string) {
  if (!path.isAbsolute(configured) || configured.split(/[\\/]/u).includes("..")) {
    throw new Error("A canonical absolute vault path is required");
  }
  const absolute = path.resolve(configured);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (!(await lstat(current)).isDirectory()) throw new Error("Unsupported vault directory");
  }
  const canonical = await realpath(absolute);
  if (!samePathSpelling(absolute, canonical)) throw new Error("Redirected vault root");
  const stat = await lstat(canonical, { bigint: true });
  return { path: canonical, stat };
}


// Shared by the Desktop Bridge and the backend. The challenge makes a cached
// status response unusable. Neither the path nor host identifiers go on the wire.
export function instructionsRootProof(
  challenge: string, canonical: string, directory: BigIntStats,
  clientPort: number | undefined, serverPort: number | undefined,
): string {
  if (!clientPort || !serverPort) throw new Error("Unidentifiable REST connection");
  if (!directory.isDirectory() || !directory.ino) throw new Error("Unidentifiable vault root");
  return createHash("sha256").update(JSON.stringify([
    "vault-instructions-root-v1", challenge, hostname(), userInfo().username,
    process.geteuid?.(), process.getegid?.(), process.getgroups?.().sort((a, b) => a - b),
    canonical, clientPort, serverPort,
    String(directory.dev), String(directory.ino), String(directory.birthtimeNs),
  ])).digest("hex");
}
