import { createHash } from "node:crypto";
import path from "node:path";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";
import type { Finding } from "./detect.js";

/**
 * An alert is one finding of severity `alert`, identified by what defines it: the vault, the note's identity, the kind,
 * the versions and the governed operation involved, and the lines it cites. The same alert seen again (a restart, a
 * retry, a second pass) has the same identifier, in the ledger, in the alert note and through MCP.
 */
export type AlertState = "open" | "closed";

/** What the alert note says now: never written, written open, written closed, or removed by a person. */
export type AlertNoteState = "none" | "open" | "closed" | "gone";

export type AlertRow = {
  alertId: string;
  path: string;
  kind: Finding["kind"];
  /** The finding as first recorded: the note is rendered from it, so a retry renders the very same bytes. */
  finding: Finding;
  state: AlertState;
  /** Each change of state adds one; the note follows the revisions. */
  revision: number;
  createdAtMs: number;
  /** Observed time (both clocks, downtime not counted) when the alert was last opened. */
  openedObservedMs: number;
  closedAtMs: number | null;
  notePath: string | null;
  noteState: AlertNoteState;
  noteRevision: number;
  noteOperationId: string | null;
  noteWrittenAtMs: number | null;
  noteError: string | null;
  noteAttempts: number;
};

/** Writes alert notes through the governed path (plan, apply, receipt), idempotent by key. */
export type AlertNoteWriter = {
  /** Vault-relative folder that holds the alert notes; the reconciler never watches it. */
  readonly folder: string;
  /** Exclusive creation of the alert note; a retry with the same key returns the same operation. */
  create(notePath: string, content: string, idempotencyKey: string): Promise<AlertNoteReceipt>;
  /** Frontmatter patch of the alert's state only; the rest of the note, and a person's edits, are kept. */
  setState(notePath: string, state: AlertState, atIso: string, idempotencyKey: string): Promise<AlertNoteReceipt>;
};

/** `committed`: the governed operation is committed (the note holds the bytes). `missing`: the note no longer exists. */
export type AlertNoteReceipt = { operationId: string | null; outcome: "committed" | "missing" | "pending" };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Stable identifier of an alert finding in a vault. */
export function alertIdentity(vaultKey: string, finding: Finding): string {
  const lines = (values: string[]) => [...values].sort();
  const defining = {
    v: 1,
    vault: vaultKey,
    note: normalizeVaultPathIdentity(finding.path),
    kind: finding.kind,
    operationId: finding.operationId ?? null,
    lostUid: finding.lostUid ?? null,
    overwriterUid: finding.overwriterUid ?? null,
    missing: lines(finding.missingLines),
    revived: lines(finding.revivedLines),
  };
  return "sra-" + sha256(JSON.stringify(defining)).slice(0, 24);
}

/** The alert findings of a proposal: digests are summaries, not alerts. */
export function alertFindings(findings: readonly Finding[]): Finding[] {
  return findings.filter(f => f.severity !== "digest");
}

/** Vault-relative path of the alert note, named by its identifier. */
export function alertNotePath(folder: string, alertId: string): string {
  return path.posix.join(folder.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, ""), `${alertId}.md`);
}

/** Whether a vault-relative path lies in the alert folder (normalized as the backend writes paths). */
export function inAlertFolder(folder: string | undefined, notePath: string): boolean {
  if (!folder) return false;
  const root = normalizeVaultPathIdentity(folder.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, "")).toLowerCase();
  const target = normalizeVaultPathIdentity(notePath.replace(/\\/gu, "/").replace(/^\/+/u, "")).toLowerCase();
  return root.length > 0 && (target === root || target.startsWith(root + "/"));
}

const MEANING: Record<string, string> = {
  server_overwrote_other: "The server uploaded a version that replaced another device's version it had not received: lines of that version are no longer in the note.",
  other_overwrote_server: "Another device uploaded a version that replaced the server's: lines the server wrote are no longer in the note.",
  server_content_missing: "Lines a governed write of the server added are no longer in the note.",
  server_write_never_published: "A governed write of the server never reached Sync.",
  overlapping_edit: "The server and another device changed the same lines.",
  conflict_copy_overwritten: "A conflict copy was overwritten.",
  conflict_copy_pending: "Lines survive only in a conflict copy.",
  deleted_after_server_write: "The note was deleted after a governed write of the server.",
  local_copy_diverged: "The server's copy of the note differs from the Sync head.",
  check_unverified: "The note could not be checked; a loss cannot be excluded.",
  deleted_note_restored: "A deleted note was restored.",
};

const MAX_LINES = 40;
const MAX_LINE_CHARS = 300;

function quoted(lines: string[]): string[] {
  const shown = lines.slice(0, MAX_LINES).map(line => "> " + (line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) + " …" : line).replace(/\s+$/u, ""));
  if (lines.length > MAX_LINES) shown.push(`> … ${lines.length - MAX_LINES} more lines`);
  return shown;
}

/** Wikilink target for a note path (no extension for Markdown). */
function link(notePath: string): string {
  return notePath.replace(/\.md$/iu, "").replace(/[[\]|#^]/gu, " ");
}

/** The alert note as first written. It depends only on the stored alert, so a retry renders the same bytes. */
export function renderAlertNote(alert: Pick<AlertRow, "alertId" | "path" | "kind" | "finding" | "createdAtMs">): string {
  const f = alert.finding;
  const since = new Date(alert.createdAtMs).toISOString();
  const lines = [
    "---",
    `sync_alert_id: ${alert.alertId}`,
    "sync_alert_state: open",
    `sync_alert_kind: ${alert.kind}`,
    `sync_alert_since: "${since}"`,
    "---",
    `Sync alert on [[${link(alert.path)}]] (\`${alert.path.replace(/`/gu, "'")}\`).`,
    "",
    MEANING[alert.kind] ?? `Finding: ${alert.kind}.`,
    "",
    "## Since",
    "",
    `Recorded by the server's reconciler on ${since}.`,
  ];
  if (f.lostUid !== undefined) lines.push(`Lost version: Sync version ${f.lostUid}${f.lostDevice ? ` from ${f.lostDevice}` : ""}.`);
  if (f.overwriterUid !== undefined) lines.push(`Replaced by: Sync version ${f.overwriterUid}${f.overwriterDevice ? ` from ${f.overwriterDevice}` : ""}.`);
  if (f.operationId) lines.push(`Governed operation: ${f.operationId}.`);
  if (f.missingLines.length) lines.push("", "## What disappeared", "", ...quoted(f.missingLines));
  if (f.revivedLines.length) lines.push("", "## What came back", "", ...quoted(f.revivedLines));
  lines.push(
    "",
    "## How to recover",
    "",
    "- Nothing was changed in the note: the server never applies a repair by itself.",
    `- The server keeps a repair proposal for this note. Read it with the MCP tool \`obsidian_sync_alerts\` (alert \`${alert.alertId}\`), or with \`GET /sync-reconciler\`.`,
    f.lostUid !== undefined
      ? `- The lost version is also in Obsidian's Sync version history of the note (version ${f.lostUid}).`
      : "- Earlier versions are in Obsidian's Sync version history of the note and in File recovery.",
    "- When the note is whole again, the next check closes this alert: its state changes to closed here.",
    "",
  );
  return lines.join("\n");
}
