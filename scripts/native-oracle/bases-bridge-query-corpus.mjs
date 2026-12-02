import { createHash } from "node:crypto";
import { stringify } from "yaml";

export function buildBridgeQueryCorpus() {
  const files = { "Probe.md": "[[Ready]]", "Ready.md": "# Ready" };
  const probes = [];
  const note = "# Synthetic row\n";

  function add(id, { filters, viewFilters, limit, request = {}, refused, colon = false }) {
    const path = "Bases/" + id + ".base";
    files[path] = stringify({
      ...(filters && { filters }),
      views: [{ name: "Rows", type: "table", ...(viewFilters && { filters: viewFilters }), ...(limit !== undefined && { limit }) }],
    });
    probes.push({ id, path, request, refused, colon });
  }

  for (let i = 1; i <= 27; i++) files["Pagination/row " + i + ".md"] = note;
  for (let i = 1; i <= 507; i++) files["Large/row " + i + ".md"] = note;
  const filters = 'file.inFolder("Pagination")';
  add("page-default", { filters });
  add("page-zero", { filters, limit: 0 });
  add("page-zero-second", { filters, limit: 0, request: { page: 2 } });
  add("page-zero-explicit", { filters, limit: 0, request: { limit: 3 } });
  add("page-stored", { filters, limit: 21 });
  add("page-stored-second", { filters, limit: 21, request: { page: 2 } });
  add("page-larger-than-view", { filters, limit: 30 });
  add("page-capped-500", { filters: 'file.inFolder("Large")', limit: 600 });
  add("page-capped-500-second", { filters: 'file.inFolder("Large")', limit: 600, request: { page: 2 } });

  files["Shelf/Good/a.md"] = note;
  files["Shelf/Good/sub/b.md"] = note;
  files["Shelf/Good old/x: 1.md"] = note;
  files["Loose/y: 2.md"] = note;
  const inside = 'file.inFolder("Shelf/Good")';
  const possiblyInside = 'file.inFolder("Shelf")';
  add("scope-root", { filters: inside, colon: true });
  add("scope-view", { viewFilters: inside, colon: true });
  add("scope-starts-with", { filters: 'file.path.startsWith("Shelf/Good/")', colon: true });
  add("scope-starts-with-leaf", { filters: 'file.path.startsWith("Shelf/Good/a")', colon: true });
  add("scope-starts-with-partial", { filters: 'file.path.startsWith("Shelf/Good")', colon: true, refused: "entry_identity" });
  add("scope-nested-and", { filters: { and: [{ and: [inside] }, 'file.ext == "md"'] }, colon: true });
  add("scope-no-folder", { filters: 'file.path.startsWith("Shelf/")', colon: true, refused: "entry_identity" });
  add("scope-overlap-parent", { filters: possiblyInside, colon: true, refused: "entry_identity" });
  add("scope-overlap-child", { filters: 'file.inFolder("Shelf/Good old/Deep")', colon: true, refused: "entry_identity" });
  add("scope-or", { filters: { or: [inside, possiblyInside] }, colon: true, refused: "entry_identity" });
  add("scope-not", { filters: { and: ['file.path.startsWith("Shelf/")', { not: [inside] }] }, colon: true, refused: "entry_identity" });
  add("scope-request-only", { filters: possiblyInside, request: { filter: { "file.path": "Shelf/Good/a.md" } },
    colon: true, refused: "entry_identity" });
  add("scope-case-ambiguity", { filters: 'file.inFolder("shelf/good old")', colon: true, refused: "entry_identity" });

  return {
    files, bases: [], nativeQueries: probes, corpusId: "bases-bridge-query",
    corpusDigest: createHash("sha256").update(JSON.stringify({ files, probes })).digest("hex"),
  };
}
