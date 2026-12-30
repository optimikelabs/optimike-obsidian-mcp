/* Read-only access to the alerts of the save journal (Obsidian Desktop extension
 * optimike-save-journal), for obsidian_save_journal_alerts.
 *
 * The lists are the store's own: the reader module's openAlertReader gives what the
 * store's publicationsToVerify (open, closed) and its loss alerts give, through a
 * read-only SQLite connection. Nothing here marks a notice shown, handles it, settles
 * or confirms a plan, or writes anything. The journal is reached only on this machine:
 * the server sees it when it runs beside the Obsidian Desktop that keeps it. */
import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { NOTE_CREATE_PREFIX } from "./noteCreateContract.js";

export type SaveJournalAlertState = "open" | "closed" | "all";
type Which = "open" | "closed";
type Identity = { seq: number; triggerSeq: number };
type Notice = Identity & {
  planId: string; path: string; state: string; copy: string; abandonedAt?: string; reasonCode: string; reason: string;
  event: string; savedAt: string; sha256: string; size: number; notifiedAt: string | null; resolvedAt?: string; resolution?: string;
};
type Loss = Identity & Record<string, unknown> & { notifiedAt: string | null; resolvedAt?: string; resolution?: string };
type AlertReader = {
  read<T>(run: () => T): T;
  publicationNotices(which: Which): Notice[];
  losses(which: Which): Loss[];
  unreadNotes?(): string[];
  restoreAlert(identity: Identity): { sha256: string; bytes: Uint8Array | null } | null;
  close(): void;
};
type Cause = { id: number; kind: string; path: string | null; sha256: string | null; size: number; planId: string | null;
  refusedAt: string; count: number; attestation: string | null; attestedAt?: string; active: boolean; liftedAt?: string;
  liftedBy?: string; proof?: string; resolution?: string | null };
type ReaderModule = {
  openAlertReader(directory: string, options?: { file?: string }): AlertReader;
  openReader?(directory: string, options?: { file?: string }): { causes?(): Iterable<Cause>; close(): void };
};

export class SaveJournalAlertsError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export const SAVE_JOURNAL_ALERTS_MAX_LIMIT = 200;
export const SAVE_JOURNAL_ALERTS_DEFAULT_LIMIT = 50;
/** Unread notes named in one answer; `total` counts them all. */
const MAX_UNREAD_PATHS = 50;
const MAX_RESTORED_BYTES = 8 * 1024 * 1024;
/** Lifted refusal causes shown as history, most recent first. */
export const SAVE_JOURNAL_REFUSAL_HISTORY = 10;
/** The resolutions a person's lift records through the journal's own interface. Any other value (written by another client,
 * or altered in the journal) is shown as "other", never as written: it may hold a path or any text. */
const REFUSAL_RESOLUTIONS = new Set(["accepted-unattested"]);
const CURSOR_VERSION = 1;
const SECTIONS = {
  open: ["publications-open", "losses-open"],
  closed: ["publications-closed", "losses-closed"],
  all: ["publications-open", "publications-closed", "losses-open", "losses-closed"],
} as const;
type Section = (typeof SECTIONS)[SaveJournalAlertState][number];
type Item = { section: Section; key: number[]; value: Record<string, unknown> };

const foldCase = (value: string) => process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value;
function inside(child: string, parent: string): boolean {
  const relative = path.relative(foldCase(parent), foldCase(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
const real = (value: string) => { try { return realpathSync.native(value); } catch { return path.resolve(value); } };

export interface SaveJournalAlertsOptions {
  directory: string;
  readerModule: string;
  vaultPath?: string;
}

export interface SaveJournalAlertsRequest {
  state: SaveJournalAlertState;
  limit: number;
  cursor?: string;
  alertId?: string;
  includeBytes?: boolean;
}

/** Loads the reader module from the repository or the operator's path, never from the vault. */
function loadReader({ readerModule, vaultPath }: SaveJournalAlertsOptions): { module: ReaderModule; file: string } {
  const resolved = real(readerModule);
  if (vaultPath && inside(resolved, real(vaultPath))) {
    throw new SaveJournalAlertsError("save_journal_reader_in_vault",
      "The save journal reader module is inside the vault; no code is loaded from the vault. Set MCP_SAVE_JOURNAL_READER_MODULE to the reader.cjs of this repository or of an installation outside the vault.");
  }
  if (!existsSync(resolved)) {
    throw new SaveJournalAlertsError("save_journal_reader_unavailable",
      "The save journal reader module is missing (MCP_SAVE_JOURNAL_READER_MODULE, or plugins/optimike-save-journal/reader.cjs of this repository).");
  }
  try {
    const require = createRequire(import.meta.url);
    const module = require(resolved) as Partial<ReaderModule>;
    const store = require(path.join(path.dirname(resolved), "store.cjs")) as { DB_NAME?: string };
    if (typeof module.openAlertReader !== "function" || typeof store.DB_NAME !== "string") throw new Error("no openAlertReader");
    return { module: module as ReaderModule, file: store.DB_NAME };
  } catch (error) {
    throw new SaveJournalAlertsError("save_journal_reader_unavailable",
      "The save journal reader module could not be loaded, or has no openAlertReader: " + (error as Error).message);
  }
}

function journalIdentity(directory: string, file: string): string {
  return createHash("sha256").update(foldCase(real(directory)) + "\n" + file).digest("hex").slice(0, 24);
}

function encodeCursor(payload: { v: number; s: SaveJournalAlertState; j: string; k: number; a: number[] }): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}
function decodeCursor(cursor: string, state: SaveJournalAlertState, journal: string): { k: number; a: number[] } {
  let payload: { v?: unknown; s?: unknown; j?: unknown; k?: unknown; a?: unknown };
  try { payload = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); }
  catch { throw new SaveJournalAlertsError("invalid_alerts_cursor", "The cursor is not one this tool returned."); }
  if (payload?.v !== CURSOR_VERSION || typeof payload.k !== "number" || !Number.isInteger(payload.k) || payload.k < 0 ||
      !Array.isArray(payload.a) || !payload.a.every(value => typeof value === "number" && Number.isFinite(value)) ||
      typeof payload.s !== "string" || typeof payload.j !== "string") {
    throw new SaveJournalAlertsError("invalid_alerts_cursor", "The cursor is not one this tool returned, or comes from another version of it.");
  }
  if (payload.s !== state) {
    throw new SaveJournalAlertsError("alerts_cursor_filter_mismatch", `The cursor was returned for state ${payload.s}, not ${state}.`);
  }
  if (payload.j !== journal) {
    throw new SaveJournalAlertsError("alerts_cursor_journal_mismatch", "The cursor was returned for another save journal.");
  }
  return { k: payload.k, a: payload.a as number[] };
}

// Position of an item in its section, in the store's order: open notices by plan (rowid); closed
// notices and closed losses newest handling first; open losses by entry and trigger.
const PUBLICATION_ALERT = -2_000_000_000_000;
function keyOf(section: Section, alert: Identity & { resolvedAt?: string }): number[] {
  const resolved = alert.resolvedAt ? -Date.parse(alert.resolvedAt) : 0;
  switch (section) {
    case "publications-open": return [PUBLICATION_ALERT - alert.triggerSeq];
    case "publications-closed": return [resolved, PUBLICATION_ALERT - alert.triggerSeq];
    case "losses-open": return [alert.seq, alert.triggerSeq];
    case "losses-closed": return [resolved, alert.seq, alert.triggerSeq];
  }
}
const after = (key: number[], position: number[]) => {
  for (let index = 0; index < key.length; index++) {
    if (key[index] !== position[index]) return key[index] > (position[index] ?? -Infinity);
  }
  return false;
};

const readerCommand = (directory: string, sha256: string) => `node reader.cjs get "${directory}" ${sha256}`;

function projectNotice(notice: Notice, open: boolean, directory: string): Record<string, unknown> {
  return {
    alertId: "publication:" + notice.planId,
    kind: "publication-to-verify",
    status: open ? "open" : "closed",
    identity: { planId: notice.planId, seq: notice.seq, triggerSeq: notice.triggerSeq },
    path: notice.path,
    state: notice.state,
    ...(notice.abandonedAt ? { abandonedAt: notice.abandonedAt } : {}),
    reasonCode: notice.reasonCode,
    reason: notice.reason,
    preparedAt: notice.savedAt,
    restoration: {
      sha256: notice.sha256, size: notice.size, copy: notice.copy,
      readerCommand: readerCommand(directory, notice.sha256),
      bytes: { tool: "obsidian_save_journal_alerts", arguments: { alertId: "publication:" + notice.planId, includeBytes: true } },
    },
    statusAction: { tool: "obsidian_note_create_status", arguments: { planRef: NOTE_CREATE_PREFIX + notice.planId } },
    notifiedAt: notice.notifiedAt,
    ...(open ? {} : { resolution: notice.resolution, resolvedAt: notice.resolvedAt }),
  };
}

/** A refused capture (seq 0, triggerSeq -id) and the alerts a full journal could only count keep the journal saturated, so
 * they refuse every agent write until a person closes them; the notice of an earlier journal file (below) does not. */
const EARLIER_NOTICE = -1_000_000_000_000;
const suspendsAgentWrites = (loss: Loss) => loss.seq === 0 && loss.triggerSeq < 0 && loss.triggerSeq > EARLIER_NOTICE;

function projectLoss(loss: Loss, open: boolean, directory: string): Record<string, unknown> {
  const { seq, triggerSeq, notifiedAt, resolvedAt, resolution, ...report } = loss;
  const alertId = `loss:${seq}:${triggerSeq}`;
  return {
    alertId,
    kind: "loss",
    status: open ? "open" : "closed",
    identity: { seq, triggerSeq },
    path: report.path,
    reasonCode: report.reasonCode,
    restoration: { bytes: { tool: "obsidian_save_journal_alerts", arguments: { alertId, includeBytes: true } } },
    report,
    notifiedAt,
    ...(open && suspendsAgentWrites(loss) ? {
      suspendsAgentWrites: true,
      operatorAction: "Only a person closes this notice: ask them to run operatorCommand in their own terminal on the journal's host, once room is back and the notes it names are checked. Do not run it yourself: it refuses an input that is not a terminal. <vault-path> is the server's OBSIDIAN_VAULT_PATH. Agent writes stay refused until then.",
      operatorCommand: `node resolve.cjs ignore "${directory}" ${alertId} --reason "<reason>" --vault "<vault-path>"`,
    } : {}),
    ...(open ? {} : { resolution, resolvedAt }),
  };
}

/** The causes that suspend agent writes in this journal (refusal_causes): a storage error neither the journal's limit nor
 * the disk explains, kept with the identity of what was refused until a proof tied to it, or a person's decision, ends it.
 * Read-only, from the reader module's causes(); absent (undefined) with a reader that cannot list them. */
function refusalCausesOf(module: ReaderModule, directory: string, file: string): Record<string, unknown> | undefined {
  if (typeof module.openReader !== "function") return undefined;
  let reader: ReturnType<NonNullable<ReaderModule["openReader"]>>;
  try { reader = module.openReader(directory, { file }); } catch { return undefined; }
  try {
    if (typeof reader.causes !== "function") return undefined;
    const all = [...reader.causes()];
    // The recovery's attestation describes an active cause, and a cause a person lifted on it. A cause lifted later by its
    // proof (plan-bytes, exact-version) keeps the journal's earlier 'unattested' row: shown, it would contradict the proof.
    const attested = (cause: Cause) => cause.active || cause.liftedBy === "person";
    const view = (cause: Cause) => ({
      id: cause.id, kind: cause.kind, class: "error", refusedAt: cause.refusedAt, count: cause.count,
      ...(cause.planId ? { planId: cause.planId } : {}), ...(cause.path ? { path: cause.path } : {}),
      ...(cause.sha256 ? { sha256: cause.sha256, size: cause.size } : {}),
      ...(attested(cause) ? { attestation: cause.attestation ?? "not-tried" } : {}),
      ...(attested(cause) && cause.attestedAt ? { attestedAt: cause.attestedAt } : {}),
      ...(cause.active
        ? { humanDecisionNeeded: cause.attestation === "unattested" }
        : { liftedAt: cause.liftedAt, liftedBy: cause.liftedBy, proof: cause.proof, ...(cause.resolution ? { resolution: REFUSAL_RESOLUTIONS.has(cause.resolution) ? cause.resolution : "other" } : {}) }),
    });
    const lifted = all.filter(cause => !cause.active).sort((a, b) => Date.parse(b.liftedAt ?? "") - Date.parse(a.liftedAt ?? "") || b.id - a.id);
    return {
      active: all.filter(cause => cause.active).map(view),
      history: lifted.slice(0, SAVE_JOURNAL_REFUSAL_HISTORY).map(view),
      historyTotal: lifted.length,
      note: "While a cause is active the journal refuses every new agent write (save_journal_prepare_refused). A preparation's cause is lifted by the journal's controlled recovery when its server still has the exact refused bytes (proof plan-bytes), tried before its next preparation; humanDecisionNeeded: the recovery could not attest it so far; a person's decision in the journal ends it, unless a later recovery, before a next preparation, finds the exact refused bytes again (proof plan-bytes). Read-only: nothing here lifts a cause.",
    };
  } catch { return undefined; }
  finally { try { reader.close(); } catch { /* read-only */ } }
}

/** One read of the journal, through a fresh read-only connection closed before returning. */
export function readSaveJournalAlerts(options: SaveJournalAlertsOptions, request: SaveJournalAlertsRequest): Record<string, unknown> {
  if (request.includeBytes && !request.alertId) {
    throw new SaveJournalAlertsError("include_bytes_needs_alert_id", "includeBytes gives back the kept bytes of one alert: name it with alertId.");
  }
  const { module, file } = loadReader(options);
  const directory = options.directory;
  const journalFile = path.join(directory, file);
  let present = false;
  try { present = statSync(directory).isDirectory() && statSync(journalFile).isFile(); } catch { present = false; }
  if (!present) {
    throw new SaveJournalAlertsError("save_journal_absent",
      `No save journal (${file}) in the configured folder MCP_SAVE_JOURNAL_DIR. No alert can be read; this is not an empty list. The server reads the journal only on the machine where Obsidian Desktop keeps it.`);
  }
  const journal = journalIdentity(directory, file);
  let reader: AlertReader;
  try { reader = module.openAlertReader(directory, { file }); }
  catch (error) {
    throw new SaveJournalAlertsError("save_journal_unreadable", "The save journal could not be opened for reading: " + (error as Error).message);
  }
  try {
    let lists: Record<Section, Item[]>;
    try {
      lists = reader.read(() => {
        const notices = (which: Which) => reader.publicationNotices(which).map(notice => ({
          section: `publications-${which}` as Section, key: keyOf(`publications-${which}`, notice),
          value: projectNotice(notice, which === "open", directory) }));
        const losses = (which: Which) => reader.losses(which).map(loss => ({
          section: `losses-${which}` as Section, key: keyOf(`losses-${which}`, loss), value: projectLoss(loss, which === "open", directory) }));
        return {
          "publications-open": notices("open"), "publications-closed": notices("closed"),
          "losses-open": losses("open"), "losses-closed": losses("closed"),
        };
      });
    } catch (error) {
      throw new SaveJournalAlertsError("save_journal_unreadable", "The save journal could not be read: " + (error as Error).message);
    }

    const base = {
      journal: { available: true, file, readOnly: true },
      notice: "Read-only: nothing is repaired, acknowledged, handled, settled or confirmed. Restoring into the vault stays a governed write.",
    };
    if (request.alertId) {
      const found = Object.values(lists).flat().find(item => item.value.alertId === request.alertId);
      if (!found) throw new SaveJournalAlertsError("alert_not_found", `No alert ${request.alertId} in this save journal.`);
      const result: Record<string, unknown> = { ...base, alert: found.value };
      if (request.includeBytes) {
        const identity = found.value.identity as Identity;
        const kept = reader.read(() => reader.restoreAlert(identity));
        if (!kept || !kept.bytes) {
          result.restored = { available: false, ...(kept ? { expectedSha256: kept.sha256 } : {}),
            reason: kept ? "The kept copy is absent or fails its SHA-256 check; no bytes are given." : "This alert keeps no version to give back." };
        } else if (kept.bytes.byteLength > MAX_RESTORED_BYTES) {
          result.restored = { available: false, expectedSha256: kept.sha256, size: kept.bytes.byteLength,
            reason: `The kept copy is larger than ${MAX_RESTORED_BYTES} bytes; read it with the reader command.` };
        } else {
          const bytes = Buffer.from(kept.bytes);
          const digest = createHash("sha256").update(bytes).digest("hex");
          const text = bytes.toString("utf8");
          result.restored = { available: true, sha256: digest, expectedSha256: kept.sha256, verified: digest === kept.sha256,
            size: bytes.byteLength, base64: bytes.toString("base64"),
            ...(Buffer.from(text, "utf8").equals(bytes) ? { text } : {}) };
        }
      }
      return result;
    }

    const sections = SECTIONS[request.state];
    const position = request.cursor ? decodeCursor(request.cursor, request.state, journal) : undefined;
    if (position && position.k >= sections.length) {
      throw new SaveJournalAlertsError("invalid_alerts_cursor", "The cursor is not one this tool returned.");
    }
    const remaining = sections.flatMap((section, index) => lists[section]
      .filter(item => !position || index > position.k || (index === position.k && after(item.key, position.a))));
    const page = remaining.slice(0, request.limit);
    const causes = refusalCausesOf(module, directory, file);
    const unread = reader.unreadNotes?.();
    const last = page.at(-1);
    const nextCursor = remaining.length > page.length && last
      ? encodeCursor({ v: CURSOR_VERSION, s: request.state, j: journal, k: sections.indexOf(last.section as never), a: last.key })
      : null;
    return {
      ...base,
      filter: { state: request.state, limit: request.limit },
      counts: Object.fromEntries(sections.map(section => [section, lists[section].length])),
      publicationsToVerify: page.filter(item => item.section.startsWith("publications-")).map(item => item.value),
      losses: page.filter(item => item.section.startsWith("losses-")).map(item => item.value),
      nextCursor,
      ...(causes ? { refusalCauses: causes } : {}),
      ...(unread ? { unreadNotes: { total: unread.length, paths: unread.slice(0, MAX_UNREAD_PATHS),
        note: "Watched notes the journal's runs could not read, and none has read since (a link, a folder, a missing right, too large). They are not verified: a loss there would not be seen. An uncertainty, not a loss." } } : {}),
    };
  } finally {
    reader.close();
  }
}
