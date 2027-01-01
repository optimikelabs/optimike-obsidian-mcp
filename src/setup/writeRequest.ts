/**
 * The question `setup --writes on` leaves for the Obsidian plugin, and the answer
 * the plugin leaves in its place. Shared by both. The installer believes only the
 * answer to its own request, whose identifier it keeps outside the vault.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const REVIEW_WRITE_REQUEST_COMMAND = "review-write-request";
export const WRITE_REQUEST_LIFETIME_MS = 30 * 60_000;

export type WriteAnswer = "allowed" | "refused";
export type WriteRequest = { id: string; answer?: WriteAnswer };

/** Names this vault on this computer, so that a request synced or copied elsewhere is void. */
export function writeRequestPlace(vault: string): string {
  let real = path.resolve(vault);
  let folder = "";
  try {
    real = fs.realpathSync.native(vault);
    // Two Macs or Linux machines often share their name and their paths; Windows names each computer apart.
    if (process.platform !== "win32") folder = `\0${fs.statSync(real).ino}`;
  } catch {
    // Some virtual and network drives refuse this. Obsidian asks for this name each time it lists its commands: never throw.
  }
  return createHash("sha256").update(`${os.hostname()}\0${process.platform === "linux" ? real : real.toLowerCase()}${folder}`).digest("hex");
}

/** One file per computer: those sharing a synced vault never touch each other's question. */
export const writeRequestFile = (vault: string): string => `write-request-${writeRequestPlace(vault).slice(0, 16)}.json`;

export const writeRequest = (id: string, vault: string, askedAt: number, answer?: WriteAnswer): string =>
  `${JSON.stringify({ schemaVersion: 1, id, place: writeRequestPlace(vault), askedAt, answer })}\n`;

/** A request made here a short time ago, with its answer; undefined for anything else, a half-written file included. */
export function readWriteRequest(file: string, vault: string, now = Date.now()): WriteRequest | undefined {
  try {
    const request = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const { id, askedAt, answer } = request;
    if (request.schemaVersion !== 1 || typeof id !== "string" || id === "" || typeof askedAt !== "number") return undefined;
    if (request.place !== writeRequestPlace(vault)) return undefined;
    // Allowed in time, but read only the next day: still their answer.
    if (answer === "allowed") return { id, answer };
    const age = now - askedAt;
    if (age <= -60_000 || age >= WRITE_REQUEST_LIFETIME_MS) return undefined;
    return answer === "refused" ? { id, answer } : answer === undefined ? { id } : undefined;
  } catch {
    return undefined;
  }
}
