import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { BaseErrorCode, McpError } from "../types-global/errors.js";
import { normalizeVaultPathIdentity } from "./vaultPathIdentity.js";

/**
 * OBSIDIAN_DENIED_FOLDERS: vault folders closed to the AI.
 *
 * This module owns the only decision ("is this path inside a denied folder?").
 * The MCP gate, the Obsidian HTTP guard, the caches, the journals and the
 * direct filesystem tools all ask `deniedFolders()`; none of them compares
 * folder names itself.
 */
const SETTING = "OBSIDIAN_DENIED_FOLDERS";
export const DENIED_FOLDER = "denied_folder";
export const DENIED_FOLDER_MISSING = "denied_folder_missing";
const DENIED_FOLDERS_TOOL_OFF = "denied_folders_tool_off";
const DENIED_FOLDERS_TEMPLATE_CODE = "denied_folders_template_code";
/** How long one directory's links, or the presence of a denied folder, stay known. */
const OBSERVATION_TTL_MS = 1_000;

/** One wording for every refusal: it never says whether a given note exists. */
export function deniedFolderRefusal(mutationMayHaveApplied?: true): McpError {
  return new McpError(
    BaseErrorCode.FORBIDDEN,
    "The vault owner closed one or more folders to AI access. This request targets such a folder, or cannot be answered without it.",
    { reasonCode: DENIED_FOLDER, ...(mutationMayHaveApplied && { mutationMayHaveApplied }) },
  );
}

function missingFolderRefusal(): McpError {
  return new McpError(
    BaseErrorCode.FORBIDDEN,
    `A folder listed in ${SETTING} was renamed, moved or deleted. Vault access stays closed until the owner corrects the setting or restores the folder.`,
    { reasonCode: DENIED_FOLDER_MISSING },
  );
}

/** The whole tool is off, whatever the request: the public boundary adds what to use instead. */
export function toolOffRefusal(): McpError {
  return new McpError(BaseErrorCode.FORBIDDEN, "This tool is turned off while folders are closed.", { reasonCode: DENIED_FOLDERS_TOOL_OFF });
}

/** A plugin of Obsidian would run it with access to every note. */
export function templateCodeRefusal(): McpError {
  return new McpError(BaseErrorCode.FORBIDDEN, "Template code is not written while folders are closed.", { reasonCode: DENIED_FOLDERS_TEMPLATE_CODE });
}

/** For a file made from a text the vault already holds: the AI may have built the code in several edits. */
export function assertNoTemplateCodeCopied(text: string): void {
  if (deniedFolders().active && text.includes("<%")) throw templateCodeRefusal();
}

export function isDeniedFolderRefusal(error: unknown): error is McpError {
  return error instanceof McpError &&
    (error.details?.reasonCode === DENIED_FOLDER || error.details?.reasonCode === DENIED_FOLDER_MISSING);
}

/**
 * The spelling two names share when any supported filesystem could treat them
 * as one: Unicode form, letter case, no-break spaces, invisible characters,
 * the trailing dots and spaces Windows drops, and NTFS stream suffixes. It
 * closes too much rather than too little on a case-sensitive disk.
 */
function foldSegment(segment: string): string {
  return normalizeVaultPathIdentity(segment.replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/gu, ""))
    .replace(/:.*$/u, "")
    .replace(/[. ]+$/u, "")
    .toUpperCase().toLowerCase().normalize("NFC");
}

function foldPath(value: string): string[] {
  const folded: string[] = [];
  for (const segment of value.replace(/\\/gu, "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") folded.pop();
    else folded.push(foldSegment(segment));
  }
  return folded;
}

const startsWith = (value: readonly string[], prefix: readonly string[]) =>
  value.length >= prefix.length && prefix.every((segment, index) => value[index] === segment);

/** `guidance` is written here for the owner: unlike a filesystem error, it can be printed at startup. */
export class DeniedFoldersSettingError extends Error {
  constructor(readonly guidance: string) {
    super(guidance);
    this.name = "DeniedFoldersSettingError";
  }
}

function invalid(message: string): never {
  throw new DeniedFoldersSettingError(`${SETTING}: ${message}`);
}

/** `OBSIDIAN_DENIED_FOLDER`, `OBSIDIAN_DENY_FOLDERS`… No server reads these names everywhere: the folder could stay open without a word. */
export function assertSettingName(names: readonly string[]): void {
  // Whole words only: `OBSIDIAN_VAULT_DENIS` or `OBSIDIAN_GARDENING` belong to someone else. The second form also catches swapped letters.
  const wrong = names.find(name => name !== SETTING && /OBSIDIAN(?:.*[^a-z])?DEN+(?:Y|IED)|(?<![a-z])D[DEINY]{3,6}[^a-z]*FOLDER/iu.test(name));
  if (wrong !== undefined)
    throw new DeniedFoldersSettingError(`${JSON.stringify(wrong)} is not a setting of this server. Write its name exactly: ${SETTING}.`);
}

/** A JSON list says where each name stops. Undefined: the simple form, names separated by commas. */
function parseList(value: string): string[] | undefined {
  if (!value.trim().startsWith("[")) return undefined;
  let list: unknown;
  try { list = JSON.parse(value); } catch { /* refused below */ }
  if (!Array.isArray(list) || !list.every(item => typeof item === "string" && item.trim() !== ""))
    invalid('starts with "[" but is not a JSON list of folder names. Example: ["Journal intime", "Clients, anciens"].');
  return list as string[];
}

/** Reads the setting. Every doubtful entry is an error: a typo must not leave a folder open. */
function parseFolders(value: string | undefined): string[] {
  if (value === undefined || value.trim() === "") return [];
  const items = parseList(value) ?? value.split(/[,\n]/u).filter(item => item.trim() !== "");
  if (items.length === 0) invalid('names no folder. Example: "Journal intime, Clients/Santé".');
  const folders = items.map(item => item.trim().replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, ""));
  for (const [index, folder] of folders.entries()) {
    if (folder === "" || foldPath(folder).join("") === "")
      invalid(`"${items[index]!.trim()}" would close the whole vault. Name the folders to close, or do not connect this vault.`);
    if (/[*?"<>|\x00-\x1f]/u.test(folder)) invalid(`"${folder}" must be a plain folder name, without wildcards or quotes.`);
    if (folder.includes(":")) invalid(`"${folder}" must be a folder of the vault, written from the vault root.`);
    if (folder.split("/").some(part => part.trim() === "" || part === "." || part === ".."))
      invalid(`"${folder}" must not contain ".", ".." or an empty part.`);
  }
  return folders;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type DirectoryObservation = { at: number; real: string | undefined; links: ReadonlySet<string> };

export class DeniedFolders {
  /** False without the setting: every method then answers "allowed" at once. */
  readonly active: boolean;
  private readonly denied: ReadonlyArray<{ folder: string; key: string[] }>;
  private readonly directories = new Map<string, DirectoryObservation>();
  private roots: { at: number; spellings: string[]; real: string[][]; missing: boolean } | undefined;
  private readonly vaultKey: string[];

  constructor(private readonly vault: string, folders: readonly string[]) {
    this.active = folders.length > 0;
    this.denied = folders.map(folder => ({ folder, key: foldPath(folder) }));
    this.vaultKey = this.active ? foldPath(realpathSync.native(vault)) : [];
  }

  /** For the installer, which the owner runs: a tool never gives them. */
  get names(): string[] {
    return this.denied.map(({ folder }) => folder);
  }

  /** What a shared server tells its stdio proxies: enough to compare two settings, no name. */
  get statement(): { folders: string; vault: string } | undefined {
    return this.active ? { folders: digest(this.denied.map(({ key }) => key.join("/")).sort()), vault: digest(this.vaultKey) } : undefined;
  }

  /** Known without the setting too: a proxy may have to stay out of a vault whose shared server closes folders. */
  get vaultDigest(): string | undefined {
    try { return digest(foldPath(realpathSync.native(this.vault))); } catch { return undefined; }
  }

  /** A plugin is about to make a new file from this note. One that cannot be read is refused. */
  assertCopyable(notePath: string): void {
    if (!this.active) return;
    let text: string;
    try { text = readFileSync(path.join(this.vault, notePath), "utf8"); } catch { throw deniedFolderRefusal(); }
    assertNoTemplateCodeCopied(text);
  }

  /** Whether a folder contains the vault, or is inside it. */
  overlapsVault(absolute: string): boolean {
    try {
      const vault = foldPath(realpathSync.native(this.vault)), other = foldPath(realpathSync.native(absolute));
      return startsWith(vault, other) || startsWith(other, vault);
    } catch { return true; }
  }

  /** For the owner and the AI alike: how many folders, never which ones. */
  get summary(): { protection: string; closedFolderCount: number } | undefined {
    if (!this.active) return undefined;
    const count = new Set(this.denied.map(({ key }) => key.join("/"))).size;
    return { protection: `Protection active: ${count} folder${count > 1 ? "s" : ""} closed to AI access.`, closedFolderCount: count };
  }

  /** gitignore patterns for the scanners that run in worker threads. */
  get excludePatterns(): string[] {
    if (!this.active) return [];
    // The names on disk too: the owner may have written another spelling of them.
    // `.*`: hidden folders at any depth, which no reading tool opens either.
    return [...new Set([...this.denied.map(({ folder }) => folder), ...this.spellings])].map(folder => `/${folder.replace(/[\\[\]!# ]/gu, "\\$&")}`).concat(".*");
  }

  /** Every on-disk spelling of the denied folders, vault-relative. */
  get spellings(): string[] {
    return this.observeRoots().spellings;
  }

  /** Case, Unicode or both can give several folders the same key on Linux. */
  private onDisk(key: readonly string[], fold = foldSegment): string[] {
    let found = [""];
    for (const segment of key) {
      found = found.flatMap(parent => {
        try {
          return readdirSync(path.join(this.vault, parent))
            .filter(name => fold(name) === segment)
            .map(name => parent ? `${parent}/${name}` : name);
        } catch { return []; }
      });
    }
    return found.filter(relative => {
      try { return statSync(path.join(this.vault, relative)).isDirectory(); } catch { return false; }
    });
  }

  private observeRoots(fresh = false) {
    if (!fresh && this.roots && Date.now() - this.roots.at < OBSERVATION_TTL_MS) return this.roots;
    const found = this.denied.map(({ key }) => this.onDisk(key));
    const spellings = found.flat();
    return this.roots = {
      at: Date.now(), spellings, missing: found.some(names => names.length === 0),
      real: spellings.flatMap(relative => {
        try { return [foldPath(realpathSync.native(path.join(this.vault, relative)))]; } catch { return []; }
      }),
    };
  }

  /** Vault access is refused as a whole while a denied folder cannot be located. */
  assertLocated(): void {
    if (this.active && this.observeRoots(true).missing) throw missingFolderRefusal();
  }

  /** In the simple form, a comma that belongs to a real folder name would silently be read as a separator. */
  assertUnambiguous(value: string): void {
    if (parseList(value)) return;
    const fold = (name: string) => foldSegment(name).replace(/\s*,\s*/gu, ",");
    for (const line of value.split("\n")) {
      const items = line.split(",");
      for (let from = 0; from < items.length; from += 1) for (let to = from + 2; to <= items.length; to += 1) {
        const joined = items.slice(from, to).join(",").trim().replace(/\\/gu, "/");
        const [name] = this.onDisk(joined.split("/").filter(Boolean).map(fold), fold);
        if (name) invalid(`"${name}" is a folder of this vault, and a comma also separates two names. Write the setting as a JSON list, one name per item. For this folder alone: ${JSON.stringify([name])}.`);
      }
    }
  }

  assertConfigured(): void {
    for (const { folder, key } of this.denied) {
      if (this.onDisk(key).length === 0) invalid(`"${folder}" is not a folder of this vault. Check its spelling from the vault root.`);
    }
  }

  private observeDirectory(directory: string, fresh: boolean): DirectoryObservation {
    const known = this.directories.get(directory);
    if (!fresh && known && Date.now() - known.at < OBSERVATION_TTL_MS) return known;
    let observation: DirectoryObservation;
    try {
      observation = {
        at: Date.now(), real: realpathSync.native(directory),
        links: new Set(readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isSymbolicLink()).map(entry => foldSegment(entry.name))),
      };
    } catch { observation = { at: Date.now(), real: undefined, links: new Set() }; }
    if (this.directories.size > 20_000) this.directories.clear();
    this.directories.set(directory, observation);
    return observation;
  }

  /** Where the disk really leads: symbolic links, junctions, short 8.3 names, other spellings of the vault. */
  private realPath(absolute: string, fresh: boolean): string | undefined {
    for (let directory = path.dirname(absolute), rest = [path.basename(absolute)]; ;) {
      const { real, links } = this.observeDirectory(directory, fresh);
      if (real !== undefined) {
        if (links.has(foldSegment(rest[0]!)) || (rest.length === 1 && rest[0]!.includes("~"))) {
          try { return path.join(realpathSync.native(path.join(directory, rest[0]!)), ...rest.slice(1)); } catch { /* a dangling link leads nowhere */ }
        }
        return path.join(real, ...rest);
      }
      const parent = path.dirname(directory);
      if (parent === directory) return undefined;
      rest = [path.basename(directory), ...rest];
      directory = parent;
    }
  }

  /** `fresh` ignores the short-lived observations: use it for one requested path, not for a scan. */
  deniesAbsolute(absolute: string, fresh = false): boolean {
    if (!this.active) return false;
    const { real, missing } = this.observeRoots(fresh);
    if (missing) return true;
    const target = this.realPath(path.resolve(absolute), fresh);
    if (target === undefined) return false;
    const key = foldPath(target);
    return real.some(root => startsWith(key, root)) ||
      (startsWith(key, this.vaultKey) && this.deniesKey(key.slice(this.vaultKey.length)));
  }

  private deniesKey(key: readonly string[]): boolean {
    return this.denied.some(folder => startsWith(key, folder.key));
  }

  /** Names only, no disk access: for text that may merely look like a path. */
  namesDenied(value: string): boolean {
    return this.active && this.deniesKey(foldPath(value));
  }

  /** THE decision, for a vault-relative (or absolute) path that may not exist. */
  denies(value: string, fresh = false): boolean {
    if (!this.active) return false;
    return this.namesDenied(value) ||
      this.deniesAbsolute(this.inVault(value), fresh) ||
      (path.isAbsolute(value) && this.deniesAbsolute(value, fresh));
  }

  /**
   * Hidden folders of the vault: Obsidian and its plugins keep closed titles, and deleted closed notes, in
   * `.obsidian`, `.trash` or `.smart-env`. Not part of `denies`: the server itself reads settings there.
   */
  hidesAbsolute(absolute: string): boolean {
    if (!this.active) return false;
    return [absolute, this.realPath(path.resolve(absolute), true)].some(place => {
      const key = foldPath(place ?? "");
      return startsWith(key, this.vaultKey) && key.slice(this.vaultKey.length).some(segment => segment.startsWith("."));
    });
  }

  hides(value: string): boolean {
    return this.active && this.hidesAbsolute(this.inVault(value));
  }

  private inVault(value: string): string {
    return path.resolve(this.vault, value.replace(/\\/gu, "/").replace(/^\/+(?![A-Za-z]:)/u, ""));
  }

  assertAllowed(value: string): void {
    this.assertLocated();
    if (this.denies(value, true)) throw deniedFolderRefusal();
  }
}

/** Two spellings of one folder, as the decision sees them. */
export const sameDeniedFolder = (left: string, right: string): boolean => foldPath(left).join("/") === foldPath(right).join("/");

/** Reads and checks a setting without applying it. */
export function checkDeniedFolders(value: string | undefined, vault: string | undefined): DeniedFolders {
  const folders = parseFolders(value);
  if (folders.length > 0 && (!vault || !existsSync(vault)))
    invalid("OBSIDIAN_VAULT must also give the vault folder, so that the names can be checked.");
  const next = new DeniedFolders(vault ?? "", folders);
  if (next.active) next.assertUnambiguous(value!);
  next.assertConfigured();
  return next;
}

let current = new DeniedFolders("", []);

/** Called once by the configuration module, before anything can read the vault. */
export function configureDeniedFolders(value: string | undefined, vault: string | undefined): DeniedFolders {
  return current = checkDeniedFolders(value, vault);
}

export const deniedFolders = (): DeniedFolders => current;
