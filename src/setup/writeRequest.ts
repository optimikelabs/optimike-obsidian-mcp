/**
 * The question `setup --writes on` leaves for the Obsidian plugin. Shared by both.
 * It only makes the plugin ask the person: nothing in it can stand for their answer.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const WRITE_REQUEST_FILE = "write-request.json";
export const REVIEW_WRITE_REQUEST_COMMAND = "review-write-request";
export const WRITE_REQUEST_LIFETIME_MS = 30 * 60_000;

/** Names this vault on this computer, so that a request synced or copied elsewhere is void. */
export function writeRequestPlace(vault: string): string {
  const real = fs.realpathSync.native(vault);
  return createHash("sha256").update(`${os.hostname()}\0${process.platform === "linux" ? real : real.toLowerCase()}`).digest("hex");
}

export const writeRequest = (id: string, vault: string, askedAt: number): string =>
  `${JSON.stringify({ schemaVersion: 1, id, place: writeRequestPlace(vault), askedAt })}\n`;

/** The identifier of a request made here a short time ago; undefined for anything else. */
export function readWriteRequest(file: string, vault: string, now = Date.now()): string | undefined {
  try {
    const request = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const age = now - Number(request.askedAt);
    const valid =
      request.schemaVersion === 1 && typeof request.id === "string" && request.id !== "" &&
      typeof request.askedAt === "number" && age > -60_000 && age < WRITE_REQUEST_LIFETIME_MS &&
      request.place === writeRequestPlace(vault);
    return valid ? (request.id as string) : undefined;
  } catch {
    return undefined;
  }
}
