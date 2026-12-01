import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";

export function semanticVaultBinding(
  canonicalVault: string,
  { dev, ino, birthtimeNs }: Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">,
): string {
  return createHash("sha256").update([canonicalVault, [dev, ino, birthtimeNs].join(":")].join("\0")).digest("hex");
}
