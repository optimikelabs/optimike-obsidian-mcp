import { z } from "zod/v3";
import { createHash } from "node:crypto";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { requireAtomicBridgeVersion } from "./atomicBridgeVersion.js";
import type { AtomicWriteBackend } from "./operations/obsidianNoteReplaceOperationAdapter.js";
import type { OperationReceipt } from "./operations/contract.js";
import { changesValueText, clipComments, describeFrontmatterLoss, type FrontmatterLoss } from "./frontmatterSource.js";

const WarningSchema = z.object({
  key: z.string().max(1024),
  reason: z.enum(["untyped", "type_mismatch", "unknown_widget", "empty_value"]),
  declaredType: z.string().max(128).optional(),
  actualType: z.string().max(128).optional(),
}).strict();
const ResultSchema = z.object({
  ok: z.literal(true), contractVersion: z.literal(1), bindingFingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  canonicalYaml: z.string().max(5 * 1024 * 1024), warnings: z.array(WarningSchema).max(4096),
}).strict();
export type FrontmatterTypeWarning = z.infer<typeof WarningSchema>;
export type FrontmatterAssessment = {
  normalization: { applied: boolean; reason?: string; sourceSha256?: string; normalizedSha256?: string; beforeFrontmatterSha256?: string; afterFrontmatterSha256?: string };
  typeWarnings: FrontmatterTypeWarning[];
};

/** What a plan changes in the header beyond the requested values, in words, before the caller applies it.
 * - requested_property: comments inside the lines of a property the caller changes or deletes;
 * - server_rewrite: a header the compiler cannot edit in place is written in Obsidian's own format;
 * - date_plugin_rewrite: the active date plugin may write the header again after this write. */
export type FrontmatterChange = FrontmatterLoss & {
  cause: "requested_property" | "server_rewrite" | "date_plugin_rewrite";
  plugins?: string[];
  /** The note uses CRLF: Obsidian writes the lines between the two "---" with LF. */
  lineEndings?: "LF";
};

export function requestedPropertyChange(removedComments: string[]): FrontmatterChange[] {
  return removedComments.length ? [{ cause: "requested_property", ...clipComments(removedComments), reformattedProperties: [] }] : [];
}

export function frontmatterLoss(before: string, after: string): FrontmatterLoss {
  return describeFrontmatterLoss(frontmatterEnvelope(before)?.yaml ?? "", frontmatterEnvelope(after)?.yaml ?? "");
}

/** True when a rewritten header would no longer hold the same words in its values. */
export function frontmatterValuesChange(before: string, after: string): boolean {
  return changesValueText(frontmatterEnvelope(before)?.yaml ?? "", frontmatterEnvelope(after)?.yaml ?? "");
}

/** The same note with another header text between its delimiters. */
export function withFrontmatter(content: string, yaml: string): string {
  const envelope = frontmatterEnvelope(content);
  return envelope ? content.slice(0, envelope.start) + yaml + content.slice(envelope.end) : content;
}

/** What a date plugin may leave of `content` when it writes the header again as `yaml`: with the line endings of the
 * note, or with the LF Obsidian writes. */
export function pluginWrittenForms(content: string, yaml: string): string[] {
  return [...new Set([yaml, yaml.replace(/\r\n/gu, "\n")])].map((form) => withFrontmatter(content, form));
}

export function frontmatterAssessment(source: string, normalized: string, warnings: FrontmatterTypeWarning[]): FrontmatterAssessment {
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
  const applied = source !== normalized;
  return { normalization: applied ? {
    applied: true, reason: "existing_frontmatter_not_obsidian_canonical",
    sourceSha256: digest(source), normalizedSha256: digest(normalized),
    beforeFrontmatterSha256: digest(frontmatterEnvelope(source)?.yaml ?? ""),
    afterFrontmatterSha256: digest(frontmatterEnvelope(normalized)?.yaml ?? ""),
  } : { applied: false }, typeWarnings: warnings };
}

/** This exception contains only a canonical representation of the caller's own input.
 * It must be projected explicitly by the two plan tools, never the generic logger. */
export class FrontmatterNotCanonical extends Error {
  constructor(readonly expectedFrontmatter: string) { super("frontmatter_not_obsidian_canonical"); }
}

export function rejectNonCanonical(result: { content: string; normalized: boolean }): void {
  if (!result.normalized) return;
  const envelope = frontmatterEnvelope(result.content);
  if (!envelope) throw unavailable();
  throw new FrontmatterNotCanonical(result.content.slice(0, envelope.end) + "---");
}

/** The dedicated field is permitted only for the caller's supplied frontmatter. */
export function canonicalRejection(error: unknown) {
  return error instanceof FrontmatterNotCanonical ? {
    code: "VALIDATION_ERROR", reason: "frontmatter_not_obsidian_canonical", expectedFrontmatter: error.expectedFrontmatter,
    nextAction: "fix_request", retryable: false, mutationMayHaveApplied: false,
  } : undefined;
}

export class DatePreparationPlanFailure extends Error {
  constructor(readonly datePreparation: NonNullable<OperationReceipt["datePreparation"]>) {
    super("date_preparation_completed_plan_unverified");
  }
}

export function preparationPlanRejection(error: unknown) {
  return error instanceof DatePreparationPlanFailure ? {
    ok: false,
    error: { code: "CONFLICT", reasonCode: "date_preparation_completed_plan_unverified",
      message: "La préparation des dates a modifié la note avant l'échec du plan. Relisez la note et les opérations en attente avant toute reprise.", nextAction: "reread_state", retryable: false, mutationMayHaveApplied: true },
    datePreparation: error.datePreparation,
  } : undefined;
}

export function frontmatterEnvelope(content: string): { start: number; end: number; yaml: string } | undefined {
  const opening = /^\uFEFF?---\r?\n/u.exec(content);
  if (!opening) return undefined;
  const close = /^---(?=\r?$)/gmu;
  close.lastIndex = opening[0].length;
  const found = close.exec(content);
  if (!found) throw new McpError(BaseErrorCode.VALIDATION_ERROR, "Invalid frontmatter envelope.", { reason: "frontmatter_envelope_invalid" });
  return { start: opening[0].length, end: found.index, yaml: content.slice(opening[0].length, found.index) };
}

export async function inspectNativeFrontmatter(backend: Pick<AtomicWriteBackend, "status" | "inspectFrontmatterFormat">, content: string, expectedBinding?: string) {
  let status;
  try { status = await backend.status(); } catch (error) {
    if (error instanceof McpError && error.details?.reasonCode === "atomic_bridge_version_unsupported") throw error;
    throw unavailable();
  }
  requireAtomicBridgeVersion(status);
  const binding = status?.backend?.bindingFingerprint;
  if (status?.frontmatterFormat?.contractVersion !== 1 || status.frontmatterFormat.supported !== true ||
      !backend.inspectFrontmatterFormat || !/^[a-f0-9]{64}$/u.test(binding ?? "") || (expectedBinding && binding !== expectedBinding)) throw unavailable();
  const envelope = frontmatterEnvelope(content);
  if (!envelope) return { content, warnings: [] as FrontmatterTypeWarning[], normalized: false, bindingFingerprint: binding };
  let result: z.infer<typeof ResultSchema>;
  // Obsidian reads a header of comments alone as null, which the Bridge refuses: it holds no property, like an empty one.
  const hasProperties = envelope.yaml.split("\n").some(line => !/^\s*(?:#|$)/u.test(line));
  try { result = ResultSchema.parse(await backend.inspectFrontmatterFormat(hasProperties ? envelope.yaml : "")); } catch (error) {
    if (error instanceof McpError && error.code === BaseErrorCode.VALIDATION_ERROR && error.details?.reasonCode === "invalid_frontmatter") {
      throw new McpError(BaseErrorCode.VALIDATION_ERROR, "The frontmatter must be a valid YAML mapping without duplicate keys.", { reasonCode: "invalid_frontmatter" });
    }
    throw unavailable();
  }
  if (result.bindingFingerprint !== binding) throw unavailable();
  // The native serializer uses LF. Preserve an existing uniform CRLF envelope
  // so its canonical YAML can round-trip without rewriting the source bytes.
  const yaml = envelope.yaml.includes("\r\n") && !envelope.yaml.replace(/\r\n/gu, "").includes("\n")
    ? result.canonicalYaml.replace(/\r?\n/gu, "\r\n") : result.canonicalYaml;
  return { content: content.slice(0, envelope.start) + yaml + content.slice(envelope.end),
    warnings: result.warnings, normalized: yaml !== envelope.yaml, bindingFingerprint: binding };
}

function unavailable() {
  return new McpError(BaseErrorCode.SERVICE_UNAVAILABLE, "Native frontmatter format inspection is unavailable.", { reasonCode: "frontmatter_format_capability_missing" });
}
