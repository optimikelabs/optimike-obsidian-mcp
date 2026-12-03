import { BaseErrorCode, McpError } from "../types-global/errors.js";
import type { BaseQueryRow } from "./obsidianRestAPI/types.js";
import { requiresDesktop, type StoredSort } from "./headlessBaseSelectionCompiler.js";

export type OrderedRow = BaseQueryRow & { sortValues: number[]; viewValues: unknown[] };

export const nativeFileSort = new Set(["file.name", "file.path"]);
const ascii = /^[A-Za-z0-9._ /-]+$/u;
// Utility order cases cover one and two digits; the captured Bridge listing
// also covers three (the 507-row pagination fixture).
const unqualifiedDigitRun = /[0-9]{4}/u;
const options: Intl.CollatorOptions = { usage: "sort", sensitivity: "base", numeric: true };
const referenceLocale = "en-US";
// Obsidian 1.15.1's bundled Electron locale packs, including the reference locale.
const desktopLocales = [
  referenceLocale,
  "af", "am", "ar", "bg", "bn", "ca", "cs", "da", "de", "el", "en-GB",
  "es", "es-419", "et", "fa", "fi", "fil", "fr", "gu", "he", "hi", "hr", "hu", "id",
  "it", "ja", "kn", "ko", "lt", "lv", "ml", "mr", "ms", "nb", "nl", "pl", "pt-BR",
  "pt-PT", "ro", "ru", "sk", "sl", "sr", "sv", "sw", "ta", "te", "th", "tr", "uk", "ur", "vi",
  "zh-CN", "zh-TW",
];

type CompareString = (a: string, b: string) => number;
let otherComparators: CompareString[] | undefined;
function localeComparators(): CompareString[] {
  if (otherComparators) return otherComparators;
  if (Intl.Collator.supportedLocalesOf(desktopLocales).length !== desktopLocales.length) {
    throw new McpError(BaseErrorCode.FORBIDDEN,
      "Node.js ICU is missing an Obsidian Desktop locale required to verify row order.",
      { reasonCode: "base_order_locale_unavailable" });
  }
  return otherComparators = desktopLocales.map(locale => new Intl.Collator(locale, options).compare);
}

// A folder prefix shared by every tied row cannot decide their order. The cut
// ends at a slash, so no digit run or contraction spans it.
function decidingSuffixes(group: OrderedRow[]): string[] {
  const paths = group.map(row => row.file.path);
  let shared = paths[0]!.slice(0, paths[0]!.lastIndexOf("/") + 1);
  for (const file of paths) {
    while (!file.startsWith(shared)) shared = shared.slice(0, shared.lastIndexOf("/", shared.length - 2) + 1);
  }
  return paths.map(file => file.slice(shared.length));
}

function viewComparison(sort: StoredSort[], compare: CompareString, left: OrderedRow, right: OrderedRow): number {
  if (!sort.length) return compare(left.file.name, right.file.name);
  for (const [index, column] of sort.entries()) {
    const a = left.viewValues[index];
    const b = right.viewValues[index];
    if (a == null && b == null) continue;
    // The native comparator returns before applying the direction to a missing value.
    if (a == null) return 1;
    if (b == null) return -1;
    const cmp = nativeFileSort.has(column.property) ? compare(a as string, b as string) : (a as number) - (b as number);
    if (cmp) return column.direction === "DESC" ? -cmp : cmp;
  }
  return 0;
}

export function establishNativeTieOrder(
  rows: OrderedRow[],
  compareRequest: (left: OrderedRow, right: OrderedRow) => number,
  sort: StoredSort[],
  nativeValues: unknown[][],
  unseenViewRows: boolean,
): void {
  if (!rows.some((row, i) => i > 0 && !compareRequest(rows[i - 1]!, row))) return;
  for (const [i, column] of sort.entries()) {
    if (nativeFileSort.has(column.property)) continue;
    if (unseenViewRows || nativeValues.some(values =>
      values[i] != null && (typeof values[i] !== "number" || !Number.isFinite(values[i])))) {
      return requiresDesktop("view_sort_type");
    }
  }

  for (let start = 0; start < rows.length;) {
    let end = start + 1;
    while (end < rows.length && !compareRequest(rows[start]!, rows[end]!)) end++;
    if (end > start + 1) {
      const group = rows.slice(start, end);
      if (group.some(row => !ascii.test(row.file.path))) return requiresDesktop("native_order_locale");
      if (decidingSuffixes(group).some(suffix => unqualifiedDigitRun.test(suffix))) {
        return requiresDesktop("native_order_numeric_width");
      }
      const locales = localeComparators();
      const comparePath = locales[0]!;
      group.sort((a, b) => comparePath(a.file.path, b.file.path));
      for (let i = 1; i < group.length; i++) {
        const a = group[i - 1]!.file.path, b = group[i]!.file.path;
        if (!comparePath(a, b)) return requiresDesktop("native_row_order");
        if (locales.some(compare => compare(a, b) >= 0)) return requiresDesktop("native_order_locale");
      }
      group.sort((a, b) => viewComparison(sort, comparePath, a, b));
      for (let i = 1; i < group.length; i++) {
        const a = group[i - 1]!, b = group[i]!;
        if (locales.some(compare => (viewComparison(sort, compare, a, b) ||
            compare(a.file.path, b.file.path)) >= 0)) return requiresDesktop("native_order_locale");
      }
      for (const [i, row] of group.entries()) rows[start + i] = row;
    }
    start = end;
  }
}
