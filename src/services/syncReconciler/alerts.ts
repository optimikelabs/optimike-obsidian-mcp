import { createHash } from "node:crypto";
import path from "node:path";
import { normalizeVaultPathIdentity } from "../vaultPathIdentity.js";
import type { Finding } from "./detect.js";

/**
 * An alert is one finding of severity `alert`, identified by what defines it inside its vault: the note's identity,
 * the kind, the governed operation involved, the lines it cites, and for an overwrite the two Sync versions. The ledger and the alert notes
 * belong to one vault, so no spelling of the vault's path enters the identifier: a link, another drive-letter case or
 * a moved vault give the same identifier. The same alert seen again (a restart, a retry, a second pass) has the same
 * identifier, in the ledger, in the alert note and through MCP.
 */
export type AlertState = "open" | "closed";

/** What the alert note says now: never written, written open, written closed, or removed by a person. */
export type AlertNoteState = "none" | "open" | "closed" | "gone";

/**
 * 0: an alert with its own note (it cites no line). 1: grouped into the vault's incident note. 2: the incident itself.
 * 5: a disappearance, with its own note (see `disappearances`).
 */
export type AlertGrouping = 0 | 1 | 2 | 5;

export type AlertRow = {
  alertId: string;
  /** The note the alert is about ("" for an incident, which concerns the vault). */
  path: string;
  kind: Finding["kind"];
  /**
   * The finding as first recorded: the note is rendered from it, so a retry renders the very same bytes. For a
   * disappearance, `constats` lists the kinds of alert that cited its lines when it was recorded.
   */
  finding: Finding & { affected?: string[]; constats?: Finding["kind"][] };
  state: AlertState;
  /** Each change of state adds one; the note follows the revisions. */
  revision: number;
  createdAtMs: number;
  /** Observed time (both clocks, downtime not counted) when the alert's episode began: every deadline counts from it. */
  openedObservedMs: number;
  /** The episode the alert belongs to (null only for a row an older build inserted, until the next pass). */
  episodeId: number | null;
  closedAtMs: number | null;
  grouping: AlertGrouping;
  notePath: string | null;
  noteState: AlertNoteState;
  noteRevision: number;
  noteOperationId: string | null;
  /** `governed`: the receipt of the governed write. `existing`: a note already there bore this identifier. */
  noteReceipt: "governed" | "existing" | null;
  noteWrittenAtMs: number | null;
  noteError: string | null;
  noteAttempts: number;
  /** Consecutive failed attempts for the note's current target; reset by a committed write. */
  noteFailures: number;
  /** Each failed attempt moves to a new idempotency key: a key that ended without a commit is never reused. */
  noteKeySeq: number;
  /** Observed time before which no new attempt is made (backoff after a failure). */
  noteNextAttemptObservedMs: number;
};

/** Writes alert notes through the governed path (plan, apply, receipt), idempotent by key. */
export type AlertNoteWriter = {
  /** Vault-relative folder that holds the alert notes. */
  readonly folder: string;
  /** Exclusive creation of the alert note; a retry with the same key returns the same operation. */
  create(notePath: string, content: string, idempotencyKey: string, alertId: string): Promise<AlertNoteReceipt>;
  /** Frontmatter patch of the alert's state only; the rest of the note, and a person's edits, are kept. */
  setState(notePath: string, state: AlertState, closedAtIso: string, idempotencyKey: string): Promise<AlertNoteReceipt>;
};

/**
 * `committed`: the governed operation is committed. `existing`: a note already at this path bears this alert's
 * identifier (an earlier attempt whose receipt was lost). `missing`: the note no longer exists. `pending`: the operation
 * is still running elsewhere. `failed`: the operation ended without a commit (conflict, rejection): its key is spent.
 */
export type AlertNoteReceipt = { operationId: string | null; outcome: "committed" | "existing" | "missing" | "pending" | "failed"; reason?: string };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
/**
 * Kinds whose Sync versions define the event (one version replaced another). Other findings cite the current head,
 * which moves with every upload while the loss stays the same: their versions never enter the identifier.
 */
const VERSIONED_KINDS = new Set<Finding["kind"]>(["server_overwrote_other", "other_overwrote_server", "server_overwrote_server", "other_overwrote_other"]);
const ALERT_NOTE_NAME = /^sra-[0-9a-f]{24}\.md$/u;

/** Stable identifier of an alert finding (`scope` only separates test fixtures; production leaves it empty). */
export function alertIdentity(scope: string | null, finding: Finding): string {
  const lines = (values: string[]) => [...values].sort();
  const defining = {
    v: 2,
    ...(scope ? { scope } : {}),
    note: normalizeVaultPathIdentity(finding.path),
    kind: finding.kind,
    operationId: finding.operationId ?? null,
    ...(VERSIONED_KINDS.has(finding.kind) ? { lostUid: finding.lostUid ?? null, overwriterUid: finding.overwriterUid ?? null } : {}),
    ...(finding.checkFailure === "history" ? { historyAccessFailure: true } : {}),
    missing: lines(finding.missingLines),
    revived: lines(finding.revivedLines),
  };
  return "sra-" + sha256(JSON.stringify(defining)).slice(0, 24);
}

/** Identifier of the vault's incident note for a period when the history could not be read. */
export function incidentIdentity(scope: string | null, startedAtMs: number, collision = 0): string {
  return "sra-" + sha256(JSON.stringify({ v: 2, ...(scope ? { scope } : {}), incident: "history_unreachable", startedAtMs,
    ...(collision ? { collision } : {}) })).slice(0, 24);
}

/** The alert findings of a proposal: digests are summaries, not alerts. */
export function alertFindings(findings: readonly Finding[]): Finding[] {
  return findings.filter(f => f.severity !== "digest");
}

/** Two alerts of a note continue one loss when they share the governed operation or a cited line, lost or revived. */
export function alertsLinked(a: Finding, b: Finding): boolean {
  if (a.operationId && a.operationId === b.operationId) return true;
  const lines = new Set([...a.missingLines, ...a.revivedLines]);
  return [...b.missingLines, ...b.revivedLines].some(line => lines.has(line));
}

/** A failed history read with no cited lines or operation belongs to the vault's incident. */
export function groupedInIncident(finding: Finding): boolean {
  return finding.kind === "check_unverified" && finding.checkFailure === "history" &&
    finding.missingLines.length === 0 && finding.revivedLines.length === 0 && !finding.operationId;
}

/** The lines an alert cites, lost or revived, each once, in the order it cites them. */
export function citedLines(finding: Finding): string[] {
  return [...new Set([...finding.missingLines, ...finding.revivedLines])];
}

/** Identifier of a disappearance: the note's identity and the lines it holds as first recorded, nothing else. */
export function disappearanceIdentity(scope: string | null, notePath: string, lines: readonly string[]): string {
  return "sra-" + sha256(JSON.stringify({ v: 2, ...(scope ? { scope } : {}), note: normalizeVaultPathIdentity(notePath),
    disappearance: [...new Set(lines)].sort() })).slice(0, 24);
}

/**
 * A disappearance of the note a pass may keep (open) or reopen (closed less than 30 observed minutes ago); `noted` once
 * its note was attempted.
 */
export type KnownDisappearance = { alertId: string; finding: AlertRow["finding"]; lines: string[]; open: boolean; noted: boolean };
/** Lost lines an alert of this pass cites. */
export type LostCitation = { finding: Finding; lines: string[] };
export type Disappearance = { alertId: string; finding: AlertRow["finding"]; lines: string[]; members: LostCitation[] };

/** The kind a new disappearance's note leads with when several alerts cite its lines (the most specific first). */
const KIND_ORDER: Finding["kind"][] = ["server_content_missing", "other_overwrote_server", "server_overwrote_server", "deleted_after_server_write",
  "server_overwrote_other", "other_overwrote_other", "server_write_never_published", "conflict_copy_overwritten", "conflict_copy_pending",
  "overlapping_edit", "deleted_note_restored", "local_copy_diverged", "check_unverified"];
const kindRank = (kind: Finding["kind"]) => (KIND_ORDER.indexOf(kind) + KIND_ORDER.length + 1) % (KIND_ORDER.length + 1);

/**
 * Rule of identity of a disappearance, the only place it is decided. A disappearance is the content of one note found
 * lost together: lost lines cited together by one alert, or by alerts of the same write, in one pass (transitively). Its
 * identifier comes
 * from the note's identity and its lines when first recorded (`disappearanceIdentity`), never from the kind of alert,
 * a Sync version or the lines still missing later. Every later alert citing one of its lines belongs to it (another
 * kind, another overwriting version, part of the lines restored); until its note is written, lines cited together with
 * its own join it (one removal seen in stages stays one note); after, they are a new disappearance with its own note.
 * It stays open while an alert of the note (`cited`: every line the note's alerts cite in this pass) cites one of its
 * lines, or while one of its lost lines is not `established` (back on the server's copy, unless the server's own
 * writes removed it): it closes only when all its content is back. A disappearance closed less than 30 observed
 * minutes ago reopens when lines of it alone are lost again. One disappearance, one identifier, one note.
 */
export function disappearances(scope: string | null, notePath: string, known: readonly KnownDisappearance[],
  lost: readonly LostCitation[], cited: ReadonlySet<string>, established: (line: string) => boolean): Disappearance[] {
  const kept: KnownDisappearance[] = [];
  const held = new Set<string>();
  for (const d of known) {
    const own = new Set(d.lines);
    const keep = d.open
      ? d.lines.some(line => cited.has(line)) || d.finding.missingLines.some(line => !established(line))
      : lost.some(c => c.lines.some(line => own.has(line)) && c.lines.every(line => own.has(line)));
    if (!keep) continue;
    kept.push(d);
    for (const line of d.lines) held.add(line);
  }
  // Lines no disappearance holds, joined when one alert cites them together; a kept open disappearance whose note was
  // never attempted joins its group and takes its lines.
  const parent = new Map<string, string>();
  for (const c of lost) for (const line of c.lines) if (!held.has(line)) parent.set("l:" + line, "l:" + line);
  const absorbing = kept.filter(d => d.open && !d.noted);
  for (const d of absorbing) parent.set("d:" + d.alertId, "d:" + d.alertId);
  const root = (node: string): string => parent.get(node) === node ? node : root(parent.get(node)!);
  const rank = (node: string) => node.startsWith("d:") ? absorbing.findIndex(d => "d:" + d.alertId === node) : absorbing.length;
  const operations = [...new Set(lost.map(c => c.finding.operationId).filter(op => op !== undefined))];
  const together = [...lost.map(c => c.lines), ...operations.map(op => lost.filter(c => c.finding.operationId === op).flatMap(c => c.lines))];
  for (const lines of together) {
    const nodes = [...lines.filter(line => !held.has(line)).map(line => "l:" + line),
      ...absorbing.filter(d => d.lines.some(line => lines.includes(line))).map(d => "d:" + d.alertId)];
    for (const node of nodes.slice(1)) {
      // The oldest disappearance stays the root of its group.
      const [a, b] = [root(node), root(nodes[0])].sort((x, y) => rank(x) - rank(y));
      if (a !== b) parent.set(b, a);
    }
  }
  const extra = new Map<string, string[]>();
  for (const node of parent.keys()) {
    if (!node.startsWith("l:")) continue;
    const r = root(node);
    extra.set(r, [...(extra.get(r) ?? []), node.slice(2)]);
  }
  const membersOf = (lines: readonly string[]) => lost.filter(c => c.lines.some(line => lines.includes(line)));
  const result: Disappearance[] = kept.map(d => {
    const added = extra.get("d:" + d.alertId) ?? [];
    extra.delete("d:" + d.alertId);
    const lines = [...d.lines, ...added];
    const members = membersOf(lines);
    return { alertId: d.alertId, lines, members, finding: added.length ? extendedFinding(d.finding, added, members) : d.finding };
  });
  for (const [r, lines] of extra) {
    if (r.startsWith("d:")) continue;
    const members = membersOf(lines);
    result.push({ alertId: disappearanceIdentity(scope, notePath, lines), finding: disappearanceFinding(notePath, lines, members), lines, members });
  }
  return result;
}

/** How many times the alerts of a disappearance cite a line at most, as lost or revived. */
function multiplicity(members: readonly LostCitation[], pick: (f: Finding) => string[], line: string): number {
  return Math.max(0, ...members.map(m => pick(m.finding).filter(l => l === line).length));
}

/** A disappearance not yet noted, with lines cited together with its own: its facts stay, the lines are added. */
function extendedFinding(finding: AlertRow["finding"], added: string[], members: LostCitation[]): AlertRow["finding"] {
  const missing = added.filter(line => multiplicity(members, f => f.missingLines, line) > 0);
  const revived = added.filter(line => !missing.includes(line));
  const constats = [...new Set([...(finding.constats ?? [finding.kind]), ...members.map(m => m.finding.kind)])].sort((a, b) => kindRank(a) - kindRank(b));
  return {
    ...finding,
    missingLines: [...finding.missingLines, ...missing.flatMap(line => Array<string>(multiplicity(members, f => f.missingLines, line)).fill(line))],
    revivedLines: [...finding.revivedLines, ...revived.flatMap(line => Array<string>(multiplicity(members, f => f.revivedLines, line)).fill(line))],
    ...(constats.length > 1 ? { constats } : {}),
  };
}

/** What a new disappearance's note says: the leading alert's facts, restricted to the disappearance's lines. */
function disappearanceFinding(notePath: string, lines: string[], members: LostCitation[]): AlertRow["finding"] {
  const lead = [...members].sort((a, b) => kindRank(a.finding.kind) - kindRank(b.finding.kind))[0].finding;
  const missingLines = lines.flatMap(line => Array<string>(multiplicity(members, f => f.missingLines, line)).fill(line));
  const revivedLines = lines.filter(line => !missingLines.includes(line)).flatMap(line => Array<string>(multiplicity(members, f => f.revivedLines, line)).fill(line));
  const constats = [...new Set(members.map(m => m.finding.kind))].sort((a, b) => kindRank(a) - kindRank(b));
  const { missingLines: _m, revivedLines: _r, checkFailure: _c, ...facts } = lead;
  return { ...facts, path: notePath, missingLines, revivedLines, ...(constats.length > 1 ? { constats } : {}) };
}

function folderOf(folder: string): string {
  return folder.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, "");
}

/** Vault-relative path of the alert note, named by its identifier. */
export function alertNotePath(folder: string, alertId: string): string {
  return path.posix.join(folderOf(folder), `${alertId}.md`);
}

/** Whether a name is an alert note's name (`sra-` and 24 hex digits). */
export function isAlertNoteName(name: string): boolean {
  return ALERT_NOTE_NAME.test(name);
}

/**
 * Whether a governed write is one of the server's alert notes: directly in the alert folder, named by an identifier,
 * and bearing that identifier in its frontmatter. Any other note of that folder stays watched.
 */
export function isAlertNoteWrite(folder: string | undefined, notePath: string, afterText: string | null | undefined): boolean {
  if (!folder) return false;
  const target = normalizeVaultPathIdentity(notePath.replace(/\\/gu, "/").replace(/^\/+/u, ""));
  const dir = path.posix.dirname(target), name = path.posix.basename(target);
  if (normalizeVaultPathIdentity(folderOf(folder)).toLowerCase() !== dir.toLowerCase() || !isAlertNoteName(name)) return false;
  return typeof afterText === "string" && new RegExp(`^sync_alert_id: "?${name.slice(0, -3)}"?$`, "mu").test(afterText);
}

const MEANING: Record<string, string> = {
  server_overwrote_other: "Le serveur a envoyé une version qui a remplacé celle d'un autre appareil, qu'il n'avait pas reçue : des lignes de cette version ne sont plus dans la note.",
  other_overwrote_server: "Un autre appareil a envoyé une version qui a remplacé celle du serveur : des lignes écrites par le serveur ne sont plus dans la note.",
  server_content_missing: "Des lignes ajoutées par une écriture gouvernée du serveur ne sont plus dans la note.",
  server_write_never_published: "Une écriture gouvernée du serveur n'est jamais arrivée dans Sync.",
  overlapping_edit: "Le serveur et un autre appareil ont modifié les mêmes lignes.",
  conflict_copy_overwritten: "Une copie de conflit a été écrasée.",
  conflict_copy_pending: "Des lignes ne survivent que dans une copie de conflit.",
  deleted_after_server_write: "La note a été supprimée après une écriture gouvernée du serveur.",
  local_copy_diverged: "La copie de la note sur le serveur diffère de la dernière version Sync.",
  check_unverified: "La note n'a pas pu être contrôlée : une perte ne peut pas être exclue.",
  deleted_note_restored: "Une note supprimée a été restaurée.",
};

const MAX_LINES = 40;
const MAX_LINE_CHARS = 300;

function quoted(lines: string[]): string[] {
  const shown = lines.slice(0, MAX_LINES).map(line => "> " + (line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) + " …" : line).replace(/\s+$/u, ""));
  if (lines.length > MAX_LINES) shown.push(`> … et ${lines.length - MAX_LINES} lignes de plus`);
  return shown;
}

/** Wikilink target for a note path (no extension for Markdown). */
function link(notePath: string): string {
  return notePath.replace(/\.md$/iu, "").replace(/[[\]|#^]/gu, " ");
}

function frontmatter(alert: Pick<AlertRow, "alertId" | "kind" | "createdAtMs">): string[] {
  return ["---", `sync_alert_id: ${alert.alertId}`, "sync_alert_state: open", `sync_alert_kind: ${alert.kind}`,
    `sync_alert_since: "${new Date(alert.createdAtMs).toISOString()}"`, "---"];
}

/** The alert note as first written. It depends only on the stored alert, so a retry renders the same bytes. */
export function renderAlertNote(alert: Pick<AlertRow, "alertId" | "path" | "kind" | "finding" | "createdAtMs" | "grouping">): string {
  if (alert.grouping === 2) return renderIncidentNote(alert);
  const f = alert.finding;
  const since = new Date(alert.createdAtMs).toISOString();
  const lines = [
    ...frontmatter(alert),
    `Alerte Sync sur [[${link(alert.path)}]] (\`${alert.path.replace(/`/gu, "'")}\`).`,
    "",
    MEANING[alert.kind] ?? `Constat : ${alert.kind}.`,
    ...(f.constats && f.constats.length > 1 ? ["", `Une même disparition, citée par plusieurs constats : ${f.constats.join(", ")}.`] : []),
    "",
    "## Depuis quand",
    "",
    `Enregistrée par le réconciliateur du serveur le ${since}.`,
  ];
  if (f.lostUid !== undefined) lines.push(`Version perdue : version Sync ${f.lostUid}${f.lostDevice ? ` de ${f.lostDevice}` : ""}.`);
  if (f.overwriterUid !== undefined) lines.push(`Remplacée par : version Sync ${f.overwriterUid}${f.overwriterDevice ? ` de ${f.overwriterDevice}` : ""}.`);
  if (f.operationId) lines.push(`Opération gouvernée : ${f.operationId}.`);
  if (f.missingLines.length) lines.push("", "## Ce qui a disparu", "", ...quoted(f.missingLines));
  if (f.revivedLines.length) lines.push("", "## Ce qui est revenu", "", ...quoted(f.revivedLines));
  lines.push(
    "",
    "## Comment récupérer",
    "",
    "- Rien n'a été modifié dans la note : le serveur n'applique jamais une réparation de lui-même.",
    `- Le serveur garde une proposition de réparation pour cette note. Lisez-la avec l'outil MCP \`obsidian_sync_alerts\` (alerte \`${alert.alertId}\`), ou avec \`GET /sync-reconciler\`.`,
    f.lostUid !== undefined
      ? `- La version perdue est aussi dans l'historique des versions Sync de la note (version ${f.lostUid}).`
      : "- Les versions antérieures sont dans l'historique des versions Sync de la note et dans la récupération de fichiers.",
    "- Quand tout ce contenu est de nouveau dans la note, le contrôle suivant ferme cette alerte : son état passe à « closed » ici. Un retour partiel la laisse ouverte.",
    "- Supprimer cette note vaut traitement : elle n'est pas réécrite, sauf si la perte revient plus tard.",
    "",
  );
  return lines.join("\n");
}

/** The vault's incident note: the history could not be read; the notes concerned are listed. */
function renderIncidentNote(alert: Pick<AlertRow, "alertId" | "kind" | "finding" | "createdAtMs">): string {
  const since = new Date(alert.createdAtMs).toISOString();
  const affected = alert.finding.affected ?? [];
  return [
    ...frontmatter(alert),
    "Incident Sync : l'historique Sync ne peut pas être lu.",
    "",
    "Les contrôles des notes écrites par le serveur sont en attente : une perte ne peut pas être exclue tant que l'historique ne répond pas.",
    "",
    "## Depuis quand",
    "",
    `Depuis le ${since}.`,
    "",
    "## Notes concernées",
    "",
    ...(affected.length ? affected.map(p => `- [[${link(p)}]]`) : ["- (liste à jour dans l'outil MCP `obsidian_sync_alerts`)"]),
    "",
    "## Que faire",
    "",
    "- Vérifier la connexion du serveur et son client Sync.",
    "- Au retour de l'historique, les notes sont contrôlées aussitôt ; une perte trouvée aura sa propre note d'alerte.",
    "- Quand l'historique répond de nouveau, cet incident se ferme : son état passe à « closed » ici.",
    "",
  ].join("\n");
}
