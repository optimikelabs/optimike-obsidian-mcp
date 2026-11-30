import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";

async function text(path) {
  return readFile(path, "utf8");
}

function markdownReleaseSection(changelog, heading) {
  const start = changelog.indexOf(heading);
  assert.ok(start >= 0, `changelog omits ${heading}`);
  const afterHeading = changelog.slice(start + heading.length);
  const nextRelease = afterHeading.search(/\n## \[/u);
  return nextRelease >= 0 ? afterHeading.slice(0, nextRelease) : afterHeading;
}

const tools = [
  "obsidian_note_replace_plan",
  "obsidian_note_replace_apply",
  "obsidian_note_replace_status",
  "obsidian_note_replace_recover",
];

const surface = await text("docs/obsidian_mcp_tools_spec.md");
const matrix = await text("docs/runtime-capability-matrix.md");
const matrixFr = await text("docs/runtime-capability-matrix.fr.md");
const readme = await text("README.md");
const readmeFr = await text("README.fr.md");
const adr = await text("docs/adr/ADR-Common-Operation-Runtime.md");
const contract = await text("docs/governed-note-replacement.md");
const contractFr = await text("docs/governed-note-replacement.fr.md");
const bridgeReadme = await text(
  "plugins/obsidian-atomic-write-bridge/README.md",
);
const liveCanary = await text("scripts/smoke-atomic-note-mcp-live.mjs");
const frontmatterLiveCanary = await text(
  "scripts/smoke-governed-frontmatter-live.mjs",
);
const modifiedTimeLiveCanary = await text(
  "scripts/smoke-modified-time-settlement-live.mjs",
);
const modifiedTimeCanaryHelpers = await text(
  "scripts/modified-time-canary-helpers.mjs",
);
const operations = await text("OPERATIONS.md");
const operationsFr = await text("OPERATIONS.fr.md");
const security = await text("SECURITY.md");
const securityFr = await text("SECURITY.fr.md");
const pkg = JSON.parse(await text("package.json"));

for (const tool of tools) {
  assert.ok(surface.includes(`\`${tool}\``), `tool surface omits ${tool}`);
  assert.ok(matrix.includes(`\`${tool}\``), `runtime matrix omits ${tool}`);
  assert.ok(matrixFr.includes(`\`${tool}\``), `French matrix omits ${tool}`);
}

assert.match(surface, /Recovery is not undo/i);
assert.match(surface, /No generic public `operation_\*` surface/i);
assert.match(adr, /exact-plan reconciliation(?:\/| or )resumption/i);
assert.match(adr, /outside that boundary/i);
assert.match(contract, /not undo/i);
assert.match(contractFr, /n[’']est pas `?undo`?/i);
assert.match(contract, /Optimike Obsidian MCP 2\.6\.0 exposes/i);
assert.match(contractFr, /Optimike Obsidian MCP 2\.6\.0 expose/i);
assert.match(
  contract,
  /guarantees are released in Optimike Obsidian MCP\s+2\.6\.0/i,
);
assert.match(
  contractFr,
  /garanties sont\s+publiées dans Optimike Obsidian MCP 2\.6\.0/i,
);
assert.doesNotMatch(contract, /The 2\.6 candidate/i);
assert.doesNotMatch(contractFr, /Le candidat 2\.6/i);
assert.doesNotMatch(contract, /versioning, and release remain/i);
assert.doesNotMatch(contractFr, /Merge, version et\s+release restent/i);
assert.match(readme, /test:governed-note-replace-mcp/);
assert.match(readmeFr, /test:governed-note-replace-mcp/);
assert.equal(
  pkg.scripts["test:governed-note-replace-mcp"],
  "npm run build && node scripts/test-governed-note-replace-mcp.mjs",
);
assert.equal(
  pkg.scripts["smoke:atomic-note-mcp-live"],
  "npm run build && node scripts/smoke-atomic-note-mcp-live.mjs",
);
assert.equal(
  pkg.scripts["smoke:modified-time-settlement-live"],
  "npm run build && node scripts/smoke-modified-time-settlement-live.mjs",
);
assert.equal(
  pkg.scripts["test:governed-note-replace-http"],
  "npm run build && node scripts/test-governed-note-replace-http.mjs",
);
assert.ok(pkg.files.includes("docs/governed-note-replacement.md"));
assert.ok(pkg.files.includes("docs/governed-note-replacement.fr.md"));
const envExample = await text(".env.server.example");
assert.match(envExample, /MCP_OBSIDIAN_NOTE_REPLACE_JOURNAL_PATH=\//);
const changelog = await text("CHANGELOG.md");
const releaseSection = markdownReleaseSection(
  changelog,
  "## [2.6.0] - 2026-08-14",
);
const unreleasedAdded = markdownReleaseSection(changelog, "## [Unreleased]")
  .split(/^### /mu)
  .find((section) => /^Added\r?\n/u.test(section)) ?? "";
for (const tool of tools) {
  assert.ok(
    releaseSection.includes(`\`${tool}\``),
    `2.6.0 changelog section omits ${tool}`,
  );
  assert.ok(
    !unreleasedAdded.includes(`\`${tool}\``),
    `${tool} was introduced in 2.6.0 and must not be listed as newly added`,
  );
}
assert.match(liveCanary, /os\.tmpdir\(\)/);
assert.doesNotMatch(
  liveCanary,
  /path\.join\(process\.cwd\(\), ["']\.tmp["']\)/,
);
assert.match(liveCanary, /Canary recovery directory:/);
assert.match(operations, /operating system temporary root/);
assert.match(operations, /deletes the private run directory/);
assert.match(operations, /abrupt interruption or an unverified\s+restoration/i);
assert.match(operationsFr, /racine temporaire du système/);
assert.match(operationsFr, /supprime le dossier privé/);
assert.match(
  operationsFr,
  /interruption brutale ou une\s+restauration non vérifiée/i,
);
assert.doesNotMatch(operations, /proof under `\.tmp\/`/);
assert.doesNotMatch(operationsFr, /preuve JSON expurgée sous `\.tmp\/`/);

const recoveryAnnouncement = liveCanary.indexOf("Canary recovery directory:");
const backupWrite = liveCanary.indexOf("writeFileSync(backupPath");
const directCas = liveCanary.indexOf("await proveDirectBridgeCasConflict()");
const firstMutation = liveCanary.indexOf(
  "const nominal = await planApplyStatus",
);
const restorationVerified = liveCanary.indexOf("restored = true;");
const evidenceWrite = liveCanary.indexOf("writeFileSync(evidenceFile");
assert.ok(recoveryAnnouncement >= 0 && recoveryAnnouncement < backupWrite);
assert.ok(backupWrite >= 0 && backupWrite < directCas);
assert.ok(directCas >= 0 && directCas < firstMutation);
assert.ok(restorationVerified >= 0 && restorationVerified < evidenceWrite);
assert.match(liveCanary, /if \(restored\) \{[\s\S]*rmSync\(tempRoot/);
assert.match(liveCanary, /else if \(backupWritten\) \{[\s\S]*retained at/);
assert.match(
  liveCanary,
  /failed before the first mutation; no note recovery is required/,
);
assert.match(
  adr,
  /Every connection that negotiates WAL must install its busy policy/,
);
assert.match(adr, /fresh per-attempt identifier/);
assert.match(adr, /loses because it observed stale durable state/);
assert.match(adr, /must never escape as[\s\S]*internal tool error/);
assert.match(
  adr,
  /earlier\s+attempt is uncertain[\s\S]*neither the sealed before nor after/,
);
assert.match(contract, /busy policy is installed before WAL negotiation/);
assert.match(contract, /each recovery gets a new attempt fence/);
assert.match(contract, /terminal receipts remain replayable[\s\S]*read-only/i);
assert.match(contract, /revalidates it again immediately before every/i);
assert.match(contract, /leading UTF-8 BOM is supported in the current note[\s\S]*?Keep the leading BOM returned by the read/i);
assert.match(contract, /LF, CRLF, and mixed LF\/CRLF remain supported/i);
assert.match(contractFr, /politique de contention SQLite est installée avant/);
assert.match(
  contractFr,
  /chaque recovery\s+reçoit un nouveau fence de tentative/,
);
assert.match(contractFr, /reçus terminaux stables restent rejouables/i);
assert.match(contractFr, /juste avant chaque tentative de/i);
assert.match(contractFr, /note courante peut commencer par un BOM UTF-8[\s\S]*?Garder le BOM initial renvoyé par la lecture/i);
assert.match(contractFr, /LF, CRLF et le mélange LF\/CRLF restent supportés/i);
assert.match(contract, /loser of the conditional `planned → applying`/i);
assert.match(contractFr, /perdant de la transition conditionnelle/i);
assert.match(contract, /empty Markdown note as valid content/i);
assert.match(contractFr, /note Markdown vide comme[\s\S]*contenu valide/i);
assert.match(contract, /subsequent CAS[\s\S]*remains `outcome_unknown`/i);
assert.match(contractFr, /conflit CAS suivant reste `outcome_unknown`/i);
assert.match(contract, /Bounded modified-time settlement/i);
assert.match(contract, /does\s+not weaken pre-effect CAS/i);
assert.match(contract, /exactly one additional top-level frontmatter line/i);
assert.match(contract, /sealed backend identity and logical target/i);
assert.match(contract, /byte-identical to the sealed after content/i);
assert.match(contract, /at-most-five-minute/i);
assert.match(contractFr, /Settlement borné de la date de modification/i);
assert.match(contractFr, /n.affaiblit pas le CAS/i);
assert.match(contractFr, /une seule ligne\s+top-level du frontmatter/i);
assert.match(
  contractFr,
  /identité backend et de la cible logique[\s\S]*scellées/i,
);
assert.match(contractFr, /byte-identical au contenu after scellé/i);
assert.match(contractFr, /cinq minutes maximum/i);
assert.match(adr, /never weaken the admission or pre-effect CAS/i);
assert.match(adr, /same sealed backend identity and logical target/i);
assert.match(adr, /never\s+ignores a field\s+globally/i);
assert.match(bridgeReadme, /Version 0\.3\.0/i);
assert.match(bridgeReadme, /Frontmatter Date Manager/i);
assert.match(bridgeReadme, /Update Time/i);
assert.match(
  bridgeReadme,
  /comma-delimited\s+`MCP_PROTECTED_FRONTMATTER_KEYS`/i,
);
assert.match(bridgeReadme, /128 JavaScript string code units/i);
assert.match(bridgeReadme, /source-stable plain YAML property names/i);
assert.match(bridgeReadme, /creation, modification\s+and last-viewed/i);
assert.match(bridgeReadme, /Last-viewed is\s+protected only/i);
assert.match(bridgeReadme, /bounded observation delay/i);
assert.match(
  contract,
  /adds\s+those names to its structural protection automatically/i,
);
assert.match(contract, /creation property must already exist/i);
assert.match(contract, /Last-viewed is protected but never settled/i);
assert.match(contract, /delay-less legacy settlement advertisement/i);
assert.match(contract, /legacy receipt[\s\S]*remains\s+`outcome_unknown`/i);
assert.match(contract, /starts that durable window only after the\s+CAS call/i);
assert.match(
  contract,
  /`status` or\s+`recover` observer cannot terminalize either the sealed hash or an early\s+timestamp settlement/i,
);
assert.match(adr, /observation delay starts at the durable post-dispatch/i);
assert.match(contractFr, /ajoute automatiquement ces noms à sa protection/i);
assert.match(contractFr, /dernière vue est protégée mais jamais admise/i);
assert.match(contractFr, /annonce legacy sans délai/i);
assert.match(contractFr, /reçu legacy[\s\S]*reste\s+`outcome_unknown`/i);
assert.match(
  contractFr,
  /observateur `status` ou `recover` concurrent ne peut terminaliser/i,
);
assert.match(contract, /never advertises[\s\S]*contains a comma/i);
assert.match(contractFr, /n.annonce[\s\S]*contient une virgule/i);
assert.match(contract, /128 JavaScript string code units/i);
assert.doesNotMatch(contract, /128-byte/i);
assert.match(contract, /quoted forms such as `#modified`/i);
assert.match(
  contract,
  /reports the affected plugin and\s+role[\s\S]*rejects planning before CAS/i,
);
assert.match(contractFr, /128 unités de code de chaîne JavaScript/i);
assert.match(contractFr, /formes quotées comme\s+`#modified`/i);
assert.match(
  contractFr,
  /annonce\s+le plugin et le rôle concernés[\s\S]*refuse le planning avant CAS/i,
);
assert.match(security, /Supported date plugins do not weaken that CAS/i);
assert.match(
  securityFr,
  /plugins de date pris en charge[\s\S]*n.affaiblissent pas ce CAS/i,
);
assert.match(operations, /lost-response canary/i);
assert.match(operations, /additional body or frontmatter change/i);
assert.match(operations, /unsupported configuration and rejected before CAS/i);
assert.match(operationsFr, /canary à réponse perdue/i);
assert.match(
  operationsFr,
  /dérive supplémentaire du[\s\S]*corps ou du frontmatter/i,
);
assert.match(
  operationsFr,
  /configuration non supportée et refusé\s+avant CAS/i,
);
assert.match(operations, /smoke:modified-time-settlement-live/);
assert.match(operationsFr, /smoke:modified-time-settlement-live/);
assert.match(operations, /byte-exact canary refuses before mutation/i);
assert.match(
  operationsFr,
  /restauration octet pour octet refuse avant mutation/i,
);
assert.match(
  operations,
  /the two\s+gates deliberately prove separate contracts/i,
);
assert.match(
  operationsFr,
  /deux gates prouvent volontairement\s+deux contrats distincts/i,
);
assert.match(liveCanary, /assertAtomicNoteCanaryDateIsolation\(status\)/);
assert.match(
  frontmatterLiveCanary,
  /assertByteExactCanaryDateIsolation\([\s\S]*byte-exact governed-frontmatter canary/u,
);
assert.match(frontmatterLiveCanary, /cleanupStage/u);
assert.match(
  modifiedTimeCanaryHelpers,
  /requires active modified-time integrations to be disabled before mutation/,
);
assert.match(
  modifiedTimeLiveCanary,
  /supportsModifiedTimeSettlementBridgeVersion\(status\.plugin\.version\)/,
);
assert.match(modifiedTimeLiveCanary, /os\.tmpdir\(\)/);
assert.match(modifiedTimeLiveCanary, /dropNextCasResponse/);
assert.match(modifiedTimeLiveCanary, /dropNextReconciliationRead/);
assert.match(modifiedTimeLiveCanary, /applyWithResponse/);
assert.match(modifiedTimeLiveCanary, /result\.outcome, "committed"/);
assert.match(modifiedTimeLiveCanary, /waitForNextRepresentableTimestamp/);
assert.match(modifiedTimeLiveCanary, /originalModifiedTimePropertyPresent/u);
assert.match(modifiedTimeCanaryHelpers, /\[,\\r\\n:\]/);
assert.match(modifiedTimeCanaryHelpers, /\\p\{L\}.*\\p\{M\}.*\\p\{N\}/);
assert.match(modifiedTimeCanaryHelpers, /representableTickMs/);
assert.match(modifiedTimeCanaryHelpers, /60_000/);
assert.match(
  pkg.scripts["check:atomic-write"],
  /test-modified-time-canary-helpers/,
);
assert.match(modifiedTimeLiveCanary, /positiveStatus\.outcome, "committed"/);
assert.match(
  modifiedTimeLiveCanary,
  /negativeStatus\.outcome, "outcome_unknown"/,
);
assert.match(modifiedTimeLiveCanary, /finalRead\.sha256, originalSha256/);
assert.ok(
  modifiedTimeLiveCanary.indexOf("const finalRead = await atomicRead();") <
    modifiedTimeLiveCanary.indexOf("restored = true;"),
  "restoration authority must follow the final post-plugin hash read",
);
assert.doesNotMatch(
  modifiedTimeLiveCanary,
  /path\.join\(process\.cwd\(\), ["']\.tmp["']\)/,
);
assert.match(modifiedTimeLiveCanary, /process\.on\("SIGINT", handleSigint\)/);
assert.match(modifiedTimeLiveCanary, /process\.on\("SIGTERM", handleSigterm\)/);
assert.match(modifiedTimeLiveCanary, /function cleanupOnce\(\)/);
assert.match(modifiedTimeLiveCanary, /function trackMutation\(promise/);
assert.match(modifiedTimeLiveCanary, /quiesceActiveMutation/);
assert.match(
  modifiedTimeLiveCanary,
  /mutationQuiesced = await quiesceActiveMutation\(\);[\s\S]*await client\.close/,
);
assert.match(
  modifiedTimeLiveCanary,
  /mutationQuiesced &&[\s\S]*originalContent !== undefined/,
);
assert.match(
  modifiedTimeLiveCanary,
  /status\.backend\.bindingFingerprint !== originalBindingFingerprint/,
);
assert.match(
  modifiedTimeLiveCanary,
  /current\.sha256,[\s\S]*originalContent,[\s\S]*originalBindingFingerprint/,
);
assert.match(
  modifiedTimeLiveCanary,
  /finally \{[\s\S]*await cleanupOnce\(\);[\s\S]*process\.off\("SIGINT"/,
);
assert.match(operations, /SELF_SIGNAL=SIGTERM_DURING_POSITIVE_APPLY/);
assert.match(operationsFr, /SELF_SIGNAL=SIGTERM_DURING_POSITIVE_APPLY/);
assert.match(
  modifiedTimeLiveCanary,
  /signalDuringPositiveApply[\s\S]*request\.socket\.destroy\(\);[\s\S]*process\.emit\("SIGTERM"/,
);

await access("scripts/test-governed-note-replace-mcp.mjs");
await access("scripts/test-governed-note-replace-http.mjs");
await access("scripts/smoke-atomic-note-mcp-live.mjs");
await access("scripts/smoke-modified-time-settlement-live.mjs");
await access("scripts/modified-time-canary-helpers.mjs");
await access("scripts/test-modified-time-canary-helpers.mjs");
assert.match(
  liveCanary,
  /transientLogsParent[\s\S]*process\.cwd\(\)[\s\S]*["']logs["'][\s\S]*mkdtempSync/,
);
assert.match(liveCanary, /renameSync\(logsPath, retainedLogsPath\)/);
assert.match(liveCanary, /Canary transient runtime logs:/);
assert.match(liveCanary, /runtimeLogsPath: logsPath/);
assert.match(
  liveCanary,
  /backupMetadata\.runtimeLogsPath = retainedLogsPath[\s\S]*writeFileSync\([\s\S]*backupMetadataPath/,
);
assert.ok(
  liveCanary.indexOf("Canary transient runtime logs:") <
    liveCanary.indexOf("new StdioClientTransport"),
  "the transient log path must be observable before the canary connects",
);
assert.doesNotMatch(
  liveCanary,
  /const logsPath = path\.join\(tempRoot, ["']logs["']\)/,
);

console.log("PASS: governed atomic note replacement documentation is coherent");
