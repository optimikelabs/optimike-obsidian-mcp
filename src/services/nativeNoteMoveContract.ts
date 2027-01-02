import { createHash } from "node:crypto";
import { assertNoteName } from "./noteNameRules.js";

export const NATIVE_MOVE_CONTRACT = 1 as const;
/** Most files that may cite the moved note. */
export const NATIVE_MOVE_MAX_NEIGHBORS = 200;
/** The bound of a Bridge or a server that names none. */
export const NATIVE_MOVE_BASE_NEIGHBORS = 16;
export const nativeMoveNeighborLimit = (named: unknown): number =>
  Number.isInteger(named) ? Math.max(NATIVE_MOVE_BASE_NEIGHBORS, Math.min(NATIVE_MOVE_MAX_NEIGHBORS, named as number)) : NATIVE_MOVE_BASE_NEIGHBORS;
/** How long Obsidian may take to show the repaired links of this many files, once the rename has returned. */
export const nativeMoveRepairWindowMs = (files: number): number => Math.max(5_000, files * 75);
/** Most links, unresolved links or backlinks of one sealed note. A Canvas keeps the base bound. */
export const NATIVE_MOVE_MAX_REFERENCES = 2_000;
/** The same, for a Bridge or a server that names no `maxNeighbors`. */
export const NATIVE_MOVE_BASE_REFERENCES = 200;
export const NATIVE_MOVE_MAX_PLAN_BYTES = 256 * 1024;
export const NATIVE_MOVE_PREFIX = "obsidian-note-move:v1:";
export const nativeDigest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");

export function nativeNotePath(value: unknown): string {
  return nativeVaultFilePath(value, ".md");
}

/** Same ordinary vault-relative path rules for the other native file kinds. */
export function nativeVaultFilePath(value: unknown, extension: ".md" | ".base" | ".canvas"): string {
  if (typeof value !== "string" || !value || value.length > 1024 || value !== value.trim()) {
    throw new Error("invalid_note_path");
  }
  const parts = value.split("/");
  if (!new RegExp(`\\${extension}$`, "iu").test(value) || /[\\:\u0000-\u001f<>"|?*]/u.test(value) ||
      parts.some((part) => !part || part.startsWith(".") || /[. ]$/u.test(part) ||
        /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part))) {
    throw new Error("invalid_note_path");
  }
  return value;
}

/** A file that cites the moved note and is sealed with it: a note or a Canvas. */
export function nativeCitingPath(value: unknown): string {
  return nativeVaultFilePath(value, typeof value === "string" && isCanvasPath(value) ? ".canvas" : ".md");
}
export const isCanvasPath = (value: string): boolean => /\.canvas$/iu.test(value);

export function nativeMovePaths(source: unknown, destination: unknown) {
  const sourcePath = nativeNotePath(source);
  // The destination is a NEW name: shared cross-platform rule. The source and the
  // neighbourhood may already exist under a legacy name and stay on the lenient check.
  const destinationPath = nativeNotePath(assertNoteName(destination));
  if (sourcePath.toLowerCase() === destinationPath.toLowerCase()) {
    throw new Error("same_or_case_only_path");
  }
  return { sourcePath, destinationPath };
}

export type NativeSemanticReference = {
  /** `canvas`: a note card, or a link written in a text card (which keeps no subpath here). */
  kind: "link" | "embed" | "frontmatter" | "canvas";
  targetPath: string | null;
  unresolvedPath: string | null;
  subpath: string;
  anchor: string;
};
export type NativeSemanticNote = {
  path: string;
  sha256: string;
  references: NativeSemanticReference[];
  backlinks: Array<{ sourcePath: string; count: number }>;
  unresolved: Array<{ linkText: string; count: number }>;
};
/** In the short form (see `isShort`) a sealed note has no links of its own: `expectedGraphDigest` is sealed in their place. */
export type NativeSealedNote = Pick<NativeSemanticNote, "path" | "sha256"> & Partial<Omit<NativeSemanticNote, "path" | "sha256">>;
export type NativeMovePreflight = {
  contractVersion: 1;
  bindingFingerprint: string;
  sourcePath: string;
  destinationPath: string;
  updateLinks: boolean;
  /** Folders the move creates, parents first. Absent when the destination folder exists. */
  createsFolders?: string[];
  notes: NativeSealedNote[];
  /** Short form only: the sealed files that do not cite the moved note, but another one of the name it leaves or takes. */
  attracted?: string[];
  preconditionDigest: string;
  expectedGraphDigest: string;
};
/** What the Bridge sends. `linked`, beside a short seal and outside it: every path its notes cite, or that cites them.
 * A seal that keeps its links shows them itself. Read to refuse what touches a closed folder, then dropped: never stored, never told. */
export type NativeMovePreflightAnswer = NativeMovePreflight & { linked?: string[] };
export const isShortSeal = (notes: readonly NativeSealedNote[]): boolean => !notes.every(keepsLinks);
/** A link that leads to no note yet. `path` is null for a file of a closed folder; `asked`: the path it asks for, in lower case. */
export type WaitingLink = { path: string | null; asked: string };
export type NativeMoveApply = {
  contractVersion: 1;
  operationId: string;
  sourcePath: string;
  destinationPath: string;
  bindingFingerprint: string;
  preconditionDigest: string;
  /** Effect fence token recorded by the MCP journal before dispatch. */
  fence?: { contractVersion: 1; epoch: string; attemptId: string };
};
export type NativeMoveObservation = {
  contractVersion: 1;
  operationId: string;
  bindingFingerprint: string;
  preconditionDigest: string;
  outcome: "committed" | "conflict" | "rejected" | "outcome_unknown";
  reason: string;
  afterSha256?: string;
  graphPostflight: "pending" | "verified" | "failed" | "indeterminate";
  observedGraphDigest?: string;
  scope: "sealed_neighborhood_only";
  replayAllowed: false;
};

const ordinal = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
export const sortedSemantic = <T>(values: readonly T[]): T[] =>
  values.map((value) => ({ value, text: JSON.stringify(value) })).sort((a, b) => ordinal(a.text, b.text)).map(({ value }) => value);

/** Count-based semantic projection, not a Markdown renderer or graph transaction. */
export function nativeGraphDigest(
  notes: readonly NativeSemanticNote[],
  sourcePath?: string,
  destinationPath?: string,
): string {
  const remap = (path: string): string =>
    sourcePath !== undefined && path === sourcePath ? destinationPath! : path;
  return nativeDigest(sortedSemantic(notes.map((note) => ({
    path: remap(note.path),
    references: sortedSemantic(note.references.map((ref) => ({
      ...ref,
      targetPath: ref.targetPath === null ? null : remap(ref.targetPath),
    }))),
    backlinks: sortedSemantic(note.backlinks.map((ref) => ({
      sourcePath: remap(ref.sourcePath), count: ref.count,
    }))),
    unresolved: sortedSemantic(note.unresolved),
  }))));
}

/** Parents first, each one the parent of the next, the last one holding the destination. */
function folderChain(folders: readonly string[], destinationPath: string): boolean {
  const parts = destinationPath.split("/").slice(0, -1);
  const from = parts.length - folders.length;
  return from >= 0 && folders.every((folder, index) => folder === parts.slice(0, from + index + 1).join("/"));
}

type NativeMoveSealInput = Omit<NativeMovePreflight, "contractVersion" | "preconditionDigest" | "expectedGraphDigest" | "notes">;
/** Many notes, or one with many links: only the digest of the links is sealed. The vault alone decides, so it always gives the same seal. */
const isShort = (notes: readonly NativeSemanticNote[]): boolean => notes.length > NATIVE_MOVE_BASE_NEIGHBORS + 1 ||
  notes.some((note) => [note.references, note.backlinks, note.unresolved].some((links) => links.length > NATIVE_MOVE_BASE_REFERENCES));
const keepsLinks = (note: NativeSealedNote): note is NativeSemanticNote => !!note.references && !!note.backlinks && !!note.unresolved;

function sealed(input: NativeMoveSealInput, notes: NativeSealedNote[], expectedGraphDigest: string): NativeMovePreflight {
  const canonical = {
    bindingFingerprint: input.bindingFingerprint,
    sourcePath: input.sourcePath,
    destinationPath: input.destinationPath,
    updateLinks: input.updateLinks,
    // Left out when empty: every other seal keeps the bytes of earlier versions.
    ...(input.createsFolders?.length ? { createsFolders: [...input.createsFolders] } : {}),
    notes,
    ...(isShortSeal(notes) ? { ...(input.attracted?.length ? { attracted: [...input.attracted].sort(ordinal) } : {}), expectedGraphDigest } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(canonical), "utf8") > NATIVE_MOVE_MAX_PLAN_BYTES) {
    throw new Error("move_snapshot_byte_limit");
  }
  return { contractVersion: NATIVE_MOVE_CONTRACT, ...canonical, preconditionDigest: nativeDigest(canonical), expectedGraphDigest };
}

function assertSealable(input: NativeMoveSealInput, notes: readonly NativeSealedNote[]): void {
  nativeMovePaths(input.sourcePath, input.destinationPath);
  if (!/^[a-f0-9]{64}$/u.test(input.bindingFingerprint) ||
      typeof input.updateLinks !== "boolean" || !folderChain(input.createsFolders ?? [], input.destinationPath) || notes.length < 1 ||
      notes.length > NATIVE_MOVE_MAX_NEIGHBORS + 1 ||
      new Set(notes.map((note) => note.path)).size !== notes.length ||
      !notes.some((note) => note.path === input.sourcePath)) {
    throw new Error("invalid_move_snapshot");
  }
  if (input.attracted?.some((path) => path === input.sourcePath || !notes.some((note) => note.path === path))) throw new Error("invalid_move_snapshot");
  for (const note of notes) {
    nativeCitingPath(note.path);
    if (!/^[a-f0-9]{64}$/u.test(note.sha256)) throw new Error("invalid_or_unbounded_move_snapshot");
  }
}

export function sealNativeMove(input: NativeMoveSealInput & { notes: NativeSemanticNote[] }): NativeMovePreflight {
  assertSealable(input, input.notes);
  for (const note of input.notes) {
    if (note.references.length > NATIVE_MOVE_MAX_REFERENCES ||
        // A note may also link to itself, next to the files that cite it.
        note.backlinks.length > NATIVE_MOVE_MAX_REFERENCES + (note.path === input.sourcePath ? 1 : 0) ||
        note.unresolved.length > NATIVE_MOVE_MAX_REFERENCES) {
      throw new Error("invalid_or_unbounded_move_snapshot");
    }
  }
  const source = input.notes.find((note) => note.path === input.sourcePath)!;
  if (!input.updateLinks && (source.references.length || source.backlinks.length || source.unresolved.length)) {
    throw new Error("update_links_disabled_for_linked_note");
  }
  const short = isShort(input.notes);
  return sealed(input, sortedSemantic(input.notes.map((note): NativeSealedNote => ({
    path: note.path,
    sha256: note.sha256,
    ...(short ? {} : {
      references: sortedSemantic(note.references),
      backlinks: sortedSemantic(note.backlinks),
      unresolved: sortedSemantic(note.unresolved),
    }),
  }))), nativeGraphDigest(input.notes, input.sourcePath, input.destinationPath));
}

/** A short seal has no links to compute its graph from: the digest the Bridge computed is part of what is sealed. */
function resealed(value: NativeMovePreflight, input: NativeMoveSealInput): NativeMovePreflight {
  if (value.notes.every(keepsLinks) && !isShort(value.notes)) return sealNativeMove({ ...input, notes: value.notes });
  if (value.notes.some((note) => note.references || note.backlinks || note.unresolved) ||
      !input.updateLinks || !/^[a-f0-9]{64}$/u.test(value.expectedGraphDigest)) throw new Error("invalid_move_snapshot");
  assertSealable(input, value.notes);
  return sealed(input, sortedSemantic(value.notes.map(({ path, sha256 }) => ({ path, sha256 }))), value.expectedGraphDigest);
}

export function verifyNativeMovePreflight(input: unknown): NativeMovePreflight {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid_move_preflight");
  const value = input as NativeMovePreflight;
  if (value.contractVersion !== 1 || !Array.isArray(value.notes)) throw new Error("invalid_move_preflight");
  const verified = resealed(value, {
    sourcePath: value.sourcePath, destinationPath: value.destinationPath,
    bindingFingerprint: value.bindingFingerprint, updateLinks: value.updateLinks,
    ...(value.createsFolders === undefined ? {} : { createsFolders: value.createsFolders }),
    ...(value.attracted === undefined ? {} : { attracted: value.attracted }),
  });
  if (value.preconditionDigest !== verified.preconditionDigest || value.expectedGraphDigest !== verified.expectedGraphDigest) {
    throw new Error("move_preflight_digest_mismatch");
  }
  return verified;
}
