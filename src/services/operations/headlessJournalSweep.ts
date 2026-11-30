import { createHash } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import path from "node:path";
import sqlite, { type DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { isHeadlessVaultLockBusy, operationDigest } from "./contract.js";
import {
  exchangeProbeName, filesystemJournalPath, filesystemLockDirectory, filesystemPathLock, filesystemProbeLock,
  PathLocks, vaultIdentity,
} from "./filesystemNoteBackend.js";
import { BASE_BATCH_CHILD_OWNER, HEADLESS_RETENTION_STATES, NOTE_REPLACE_TERMINAL_RETENTION_MS, type ObsidianNoteReplacePlan } from "./obsidianNoteReplaceJournal.js";
import { headlessWitnessNotePath, headlessWitnesses } from "./headlessJournalWitnesses.js";

const terminalRows = `${HEADLESS_RETENTION_STATES}
  AND NOT EXISTS (${BASE_BATCH_CHILD_OWNER})
  AND updated_at < ? AND json_type(payload_json, '$.filesystem') = 'object'
  AND json_extract(payload_json, '$.bindingFingerprint') = ?`;
const probeMinAgeMs = 24 * 60 * 60 * 1000;
const maxWitnessSize = 5 * 1024 * 1024;

type Row = { operation_id: string; payload_json: string };
type Artifact = { area: "vault" | "state"; name: string; stamp: string; backupNoteHashes?: readonly string[] };
type SkipReason = "backup_is_only_vault_copy" | "note_replaced_since_operation" | "windows_file_locked_or_denied" |
  "file_access_denied" | "lock_busy" | "candidate_changed";
type Candidate = { kind: "exchange-probe" | "terminal-operation"; path: string; id?: string; rowStamp?: string;
  files: Artifact[]; skipReason?: SkipReason };
type SweepTarget = { root: string; journal: string; binding: string; cutoff: string; probeCutoff: number };

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
function accessSkipReason(error: unknown): SkipReason | undefined {
  const code = (error as NodeJS.ErrnoException).code;
  if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
    return "windows_file_locked_or_denied";
  }
  return code === "EACCES" ? "file_access_denied" : undefined;
}
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

function stat(filename: string) {
  try { return lstatSync(filename, { bigint: true }); }
  catch (error) { if (absent(error)) return undefined; throw error; }
}

/** Exact paths only. Do not follow a link in the file or any ancestor. */
function ordinaryDirectory(directory: string) {
  return stat(directory)?.isDirectory() === true && !path.relative(directory, realpathSync.native(directory));
}

function artifactProof(filename: string) {
  const info = stat(filename);
  if (!info?.isFile() || info.nlink !== 1n || info.size > BigInt(maxWitnessSize) ||
      path.relative(filename, realpathSync.native(filename))) return undefined;
  return { info, stamp: [info.dev, info.ino, info.birthtimeNs, info.mtimeNs, info.ctimeNs, info.size].join(":") };
}

function keptHashes(plan: ObsidianNoteReplacePlan) {
  const proof = plan.filesystem!;
  const hashes = [proof.beforeContent, proof.stagedContent].flatMap(bytes => bytes === undefined ? [] : [sha256(bytes)]);
  for (const observed of [proof.displacedObservation, proof.divergentObservation, proof.exchangeRollback]) {
    if (observed && sha256(Buffer.from(observed.bytesBase64, "base64")) === observed.sha256) hashes.push(observed.sha256);
  }
  return new Set(hashes);
}

function backupNoteSkipReason(target: SweepTarget, relative: string, hashes: readonly string[]): SkipReason | undefined {
  const filename = path.join(target.root, relative);
  try {
    const checked = artifactProof(filename);
    if (!checked) return stat(filename) ? "note_replaced_since_operation" : "backup_is_only_vault_copy";
    if (!hashes.includes(sha256(readFileSync(filename))) || artifactProof(filename)?.stamp !== checked.stamp) {
      return "note_replaced_since_operation";
    }
  } catch (error) {
    if (absent(error)) return "backup_is_only_vault_copy";
    throw error;
  }
}

function terminalCandidate(target: SweepTarget, row: Row): Candidate | undefined {
  const plan = JSON.parse(row.payload_json) as ObsidianNoteReplacePlan;
  const id = row.operation_id;
  if (id !== plan.operationId || !plan.filesystem) return;
  const proof = plan.filesystem;
  if (proof.localStage && proof.divergentObservation !== undefined && !proof.witnessesCleaned) return;
  let relative: string, artifacts: readonly Pick<Artifact, "area" | "name">[];
  try { relative = headlessWitnessNotePath(plan); artifacts = headlessWitnesses(relative, id); } catch { return; }
  const parent = path.dirname(relative);
  const noteDir = path.join(target.root, parent);
  const removedDir = target.journal + ".removed";
  const files: Artifact[] = [];
  const candidate: Candidate = { kind: "terminal-operation", path: relative, id, rowStamp: sha256(row.payload_json), files };
  const hashes = keptHashes(plan);
  try {
    for (const artifact of artifacts) {
      const dir = artifact.area === "vault" ? noteDir : removedDir;
      if (!stat(dir)) continue;
      if (!ordinaryDirectory(dir)) return;
      const filename = artifactPath(target, artifact);
      if (!stat(filename)) continue;
      const backupNoteHashes = artifact.area === "vault" && filename.endsWith(".bak") && plan.status !== "committed"
        ? [plan.beforeSha256, proof.stagedSha256 ?? plan.afterSha256] : undefined;
      const skipReason = backupNoteHashes && backupNoteSkipReason(target, relative, backupNoteHashes);
      if (skipReason) return { ...candidate, skipReason };
      if (artifact.area === "state" && (plan.projection?.kind !== "obsidian.operation.revert" ||
          plan.projection.proof.restoreAbsence !== true)) return;
      const checked = artifactProof(filename);
      // Require a retained duplicate of each witness. A non-committed backup
      // also requires a note whose bytes match the operation's proof.
      if (!checked || !hashes.has(sha256(readFileSync(filename)))) return;
      files.push({ ...artifact, stamp: checked.stamp, ...(backupNoteHashes ? { backupNoteHashes } : {}) });
    }
  } catch (error) {
    const skipReason = accessSkipReason(error);
    if (!skipReason) throw error;
    return { ...candidate, skipReason };
  }
  return candidate;
}

function artifactPath(target: SweepTarget, file: Pick<Artifact, "area" | "name">) {
  return path.join(file.area === "vault" ? target.root : target.journal + ".removed", file.name);
}

function probeCandidate(target: SweepTarget, relative: string): Candidate | undefined {
  const filename = path.join(target.root, relative);
  if (!exchangeProbeName.test(path.basename(filename))) return;
  try {
    if (!ordinaryDirectory(path.dirname(filename))) return;
    const checked = artifactProof(filename);
    if (!checked || checked.info.size !== 0n || Number(checked.info.mtimeMs) >= target.probeCutoff) return;
    return { kind: "exchange-probe", path: relative, files: [{ area: "vault", name: relative, stamp: checked.stamp }] };
  } catch (error) {
    const skipReason = accessSkipReason(error);
    if (!skipReason) throw error;
    return { kind: "exchange-probe", path: relative, files: [], skipReason };
  }
}

function list(target: SweepTarget, db: DatabaseSync) {
  const candidates: Candidate[] = [];
  // Keep payloads bounded without StatementSync.iterate(), added after Node 22.12.
  const page = db.prepare(`SELECT operation_id, payload_json FROM obsidian_note_replace_plans
    WHERE ${terminalRows} AND operation_id > ? ORDER BY operation_id LIMIT 16`);
  let after = "";
  for (;;) {
    const rows = page.all(target.cutoff, target.binding, after) as Row[];
    if (!rows.length) break;
    for (const row of rows) {
      const candidate = terminalCandidate(target, row);
      if (candidate) candidates.push(candidate);
    }
    after = rows[rows.length - 1]!.operation_id;
  }
  const directories = [""];
  for (const relative of directories) {
    const directory = path.join(target.root, relative);
    if (!ordinaryDirectory(directory)) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = path.join(relative, entry.name);
      if (entry.isDirectory() && !entry.name.startsWith(".")) directories.push(name);
      if (entry.isFile() && exchangeProbeName.test(entry.name)) {
        const candidate = probeCandidate(target, name);
        if (candidate) candidates.push(candidate);
      }
    }
  }
  return candidates.sort((left, right) => left.path.localeCompare(right.path) || (left.id ?? "").localeCompare(right.id ?? ""));
}

function unlinkArtifact(target: SweepTarget, file: Artifact, note: string): SkipReason | undefined {
  const filename = artifactPath(target, file);
  const directory = path.dirname(filename);
  if (!ordinaryDirectory(directory) || artifactProof(filename)?.stamp !== file.stamp) {
    throw new Error("The sweep witness changed.");
  }
  const skipReason = file.backupNoteHashes && backupNoteSkipReason(target, note, file.backupNoteHashes);
  if (skipReason) return skipReason;
  unlinkSync(filename);
  if (process.platform !== "win32") {
    const descriptor = openSync(directory, "r");
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
  }
}

function readCandidates(target: SweepTarget, journalInfo: NonNullable<ReturnType<typeof stat>>) {
  const wal = stat(target.journal + "-wal");
  const shm = stat(target.journal + "-shm");
  if (Boolean(wal) !== Boolean(shm) || [wal, shm].some(info => info && (!info.isFile() || info.nlink !== 1n))) {
    throw new Error("The headless journal WAL state is incomplete or unsafe.");
  }
  // A normal read-only SQLite connection can create sidecars on an offline
  // WAL database. With no WAL present, read the checkpointed image and reject
  // it if a writer changed the image or opened a WAL while we listed it.
  let immutable = !wal;
  let reader: DatabaseSync;
  try {
    const filename = immutable ? new URL("?mode=ro&immutable=1", pathToFileURL(target.journal)).href : target.journal;
    reader = new sqlite.DatabaseSync(filename, { readOnly: true });
  } catch (error) {
    // Early Node 22 releases treat file: URIs as literal paths (SQLITE_CANTOPEN).
    if (!immutable || (error as { errcode?: number }).errcode !== 14) throw error;
    immutable = false;
    reader = new sqlite.DatabaseSync(target.journal, { readOnly: true });
  }
  let candidates: Candidate[];
  try {
    reader.exec("PRAGMA query_only=ON; BEGIN");
    candidates = list(target, reader);
  } finally { reader.close(); }
  if (immutable) {
    const after = stat(target.journal);
    if (!after || after.ino !== journalInfo.ino || after.dev !== journalInfo.dev || after.size !== journalInfo.size ||
        after.mtimeNs !== journalInfo.mtimeNs || after.ctimeNs !== journalInfo.ctimeNs ||
        stat(target.journal + "-wal") || stat(target.journal + "-shm")) {
      throw new Error("The headless journal changed during the preview.");
    }
  }
  return candidates;
}

/** Local operator entry point. An interrupted apply can be previewed again. */
export async function sweepHeadlessJournal(vault: string, journal: string, planDigest?: string, afterUnlink?: () => void) {
  const root = realpathSync.native(vault);
  const journalInfo = stat(journal);
  if (!journalInfo?.isFile() || journalInfo.nlink !== 1n ||
      path.relative(journal, filesystemJournalPath(root, journal))) {
    throw new Error("Expected an existing private headless journal.");
  }
  const now = Date.now();
  const target: SweepTarget = { root, journal, binding: vaultIdentity(root),
    cutoff: new Date(now - NOTE_REPLACE_TERMINAL_RETENTION_MS).toISOString(), probeCutoff: now - probeMinAgeMs };
  const candidates = readCandidates(target, journalInfo);
  const digest = operationDigest({ binding: target.binding, journal, candidates });
  if (planDigest === undefined) return {
    mode: "dry-run", planDigest: digest,
    entries: candidates.map(({ kind, path, id, files, skipReason }) => ({ kind, path, id, skipReason, files: files.map(({ area, name }) => ({ area, name })) })),
  };
  if (planDigest !== digest) throw new Error("The sweep preview changed. Run --dry-run again.");
  if (!candidates.length) return { mode: "apply", removed: 0, skipped: 0 };
  const locks = new PathLocks(filesystemLockDirectory(root, target.binding), journal);
  const db = new sqlite.DatabaseSync(journal);
  let removed = 0;
  let skipped = 0;
  const skipReasons: Partial<Record<SkipReason, number>> = {};
  const skip = (reason: SkipReason) => { skipped += 1; skipReasons[reason] = (skipReasons[reason] ?? 0) + 1; };
  try {
    db.exec("PRAGMA busy_timeout=1000; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL");
    for (const candidate of candidates) {
      if (candidate.skipReason) { skip(candidate.skipReason); continue; }
      const key = candidate.kind === "exchange-probe"
        ? filesystemProbeLock(root, path.dirname(path.join(root, candidate.path)))
        : filesystemPathLock(candidate.path);
      try {
        const reason = await locks.tryRun(key, async (): Promise<SkipReason | undefined> => {
          if (vaultIdentity(root) !== target.binding) throw new Error("The vault identity changed.");
          db.exec("BEGIN IMMEDIATE");
          try {
            const row = candidate.id ? db.prepare(`SELECT operation_id, payload_json FROM obsidian_note_replace_plans
              WHERE operation_id = ? AND ${terminalRows}`).get(candidate.id, target.cutoff, target.binding) as Row | undefined : undefined;
            const current = candidate.kind === "exchange-probe" ? probeCandidate(target, candidate.path)
              : row && terminalCandidate(target, row);
            let reason: SkipReason | undefined;
            if (current?.skipReason) reason = current.skipReason;
            else if (!current || operationDigest(current) !== operationDigest(candidate)) reason = "candidate_changed";
            else {
              for (const file of current.files) {
                reason = unlinkArtifact(target, file, current.path);
                if (reason) break;
                afterUnlink?.();
              }
              // The row keeps duplicate evidence until every unlink completes.
              if (row && !reason) db.prepare("DELETE FROM obsidian_note_replace_plans WHERE operation_id = ?").run(row.operation_id);
            }
            db.exec("COMMIT");
            return reason;
          } catch (error) {
            db.exec("ROLLBACK");
            throw error;
          }
        });
        if (reason) skip(reason);
        else removed += 1;
      } catch (error) {
        const reason = isHeadlessVaultLockBusy(error) ? "lock_busy" : accessSkipReason(error);
        if (!reason) throw error;
        skip(reason);
      }
    }
    if (removed) db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  return { mode: "apply", removed, skipped, ...(skipped ? { skipReasons } : {}) };
}
