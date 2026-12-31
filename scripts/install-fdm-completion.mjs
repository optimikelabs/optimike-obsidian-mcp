#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync, realpathSync, lstatSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FDM_ORIGINAL_SHA256 = 'ab07d62224b415cba7d978e2e8a87a27dac568842dc7f137a381925fc9f315fb';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const OPTIONAL = ' This add-on is optional: without it, every edit is checked the same way, only later (about 40 seconds with the default settings of FDM).';
const UNKNOWN = 'Unknown FDM build; no patch is permitted.' + OPTIONAL;
function regular(file) { assert.ok(lstatSync(file).isFile() && !lstatSync(file).isSymbolicLink(), 'Expected a regular managed file'); }
function directory(dir) { assert.equal(realpathSync(dir).toLowerCase(), path.resolve(dir).toLowerCase(), 'Linked directories are refused'); }
function assets(vault) {
  vault = path.resolve(vault); directory(vault);
  let dir = vault;
  for (const part of ['.obsidian', 'plugins', 'frontmatter-date-manager']) { dir = path.join(dir, part); directory(dir); }
  const main = path.join(dir, 'main.js'), manifest = path.join(dir, 'manifest.json'), data = path.join(dir, 'data.json');
  regular(main); regular(manifest); if (existsSync(data)) regular(data);
  assert.equal(json(manifest).version, '1.6.0', 'Only the audited FDM 1.6.0 build is supported.' + OPTIONAL);
  return { vault, main, manifest, data, metadata: { manifest: hash(readFileSync(manifest)), data: existsSync(data) ? hash(readFileSync(data)) : null } };
}
const eol = '\r\n';
const edits = [
  ['    await this.loadSettings();' + eol + '    this.setupOnEditHandler();', '    await this.loadSettings();' + eol + '    installFdmSettlementSignal(this);' + eol + '    this.setupOnEditHandler();'],
  ['        }, MODIFY_DEBOUNCE_MS);' + eol + '        this.modifyTimers.set(file.path, timer);', '        }, this.optimikeSettlement?.modifyDebounceMs(file) ?? MODIFY_DEBOUNCE_MS);' + eol + '        this.modifyTimers.set(file.path, timer);'],
];
const signalSource = () => readFileSync(path.join(root, 'plugins/fdm-settlement/signal.mjs'), 'utf8').replace(/\r\n/g, '\n').replace('export function installFdmSettlementSignal', 'function installFdmSettlementSignal');
const signalVersion = signal => Number(/^  const version = (\d+);$/mu.exec(signal)?.[1] ?? /'elysia-fdm-1\.6\.0-v(\d+)'/u.exec(signal)?.[1] ?? 0);
function edit(source, from, to) {
  for (const pair of edits) { assert.equal(source.split(pair[from]).length, 2, 'Audited anchor mismatch'); source = source.replace(pair[from], () => pair[to]); }
  return source;
}
export function buildFdmCompletionPatch(before, { originalSha256 = FDM_ORIGINAL_SHA256, signal = signalSource() } = {}) {
  assert.equal(hash(before), originalSha256, UNKNOWN);
  return Buffer.from(edit(before.toString('utf8'), 0, 1) + '\n' + signal, 'utf8');
}
/** The audited original inside an installed main.js, and the version of the add-on found there. The original is rebuilt by
 * removing the add-on, then proved by its hash: no receipt is needed, and any other change to the file is refused. */
function original(found, originalSha256) {
  if (hash(found) === originalSha256) return { bytes: found, addOnVersion: null };
  const source = found.toString('utf8'), start = source.lastIndexOf('\n// Local, version-fenced extension for the audited FDM 1.6.0 build.');
  assert.ok(start > 0 && edits.every(([, installed]) => source.slice(0, start).split(installed).length === 2), UNKNOWN);
  const bytes = Buffer.from(edit(source.slice(0, start), 1, 0), 'utf8');
  assert.equal(hash(bytes), originalSha256, UNKNOWN);
  return { bytes, addOnVersion: signalVersion(source.slice(start)) };
}
function atomic(file, bytes) {
  const temporary = file + '.optimike-' + randomUUID();
  try { writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 }); renameSync(temporary, file); }
  finally { if (existsSync(temporary)) unlinkSync(temporary); }
}
const TEMPORARY = /^main\.js\.optimike-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
/** A process killed inside `atomic` leaves its temporary copy of main.js. Only regular files with that exact name are removed. */
function removeAbandoned(main) {
  const left = readdirSync(path.dirname(main), { withFileTypes: true }).filter(entry => entry.isFile() && TEMPORARY.test(entry.name));
  for (const entry of left) unlinkSync(path.join(path.dirname(main), entry.name));
}
function saveReceipt(file, receipt) { atomic(file, JSON.stringify(receipt, null, 2) + '\n'); }
/** `test` replaces the audited hash and interrupts an installation; the command line cannot set it. */
export function runFdmInstaller(argv, test = {}) {
  const originalSha256 = test.originalSha256 ?? FDM_ORIGINAL_SHA256;
  const [command, ...args] = argv; assert.ok(['plan', 'install', 'rollback'].includes(command), 'Use plan, install or rollback');
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i]; assert.ok(['--vault', '--backup-root', '--receipt', '--apply', '--confirm-obsidian-closed'].includes(key), 'Unknown option');
    assert.ok(!(key in opts), 'Duplicate option');
    if (['--apply', '--confirm-obsidian-closed'].includes(key)) opts[key] = true;
    else { const value = args[++i]; assert.ok(value && !value.startsWith('--'), 'Missing option value'); opts[key] = value; }
  }
  if (command === 'rollback') {
    assert.ok(opts['--receipt'] && opts['--apply'] && opts['--confirm-obsidian-closed'], 'Rollback requires receipt, apply and closed-vault attestation');
    const receiptFile = path.resolve(opts['--receipt']); regular(receiptFile); const receipt = json(receiptFile);
    assert.equal(receipt.schemaVersion, 1); assert.ok(['applying', 'committed', 'restored', 'rolled_back'].includes(receipt.state), 'Unknown receipt state; refusing rollback');
    const a = assets(receipt.vault);
    // Only main.js is written back. The settings in data.json belong to the user and may have changed since.
    assert.equal(a.metadata.manifest, receipt.metadata.manifest, 'Manifest drift; refusing rollback');
    const backup = path.join(path.dirname(receiptFile), 'main.before.js'); regular(backup); const before = readFileSync(backup);
    assert.equal(hash(before), originalSha256, 'Backup must be the audited original');
    const current = hash(readFileSync(a.main));
    // beforeSha256: a replacement interrupted before its write, or put back after a failure, left the earlier add-on in place.
    assert.ok([receipt.afterSha256, receipt.beforeSha256, originalSha256].includes(current), 'Concurrent asset change; refusing rollback');
    removeAbandoned(a.main);
    if (current !== originalSha256) atomic(a.main, before);
    assert.equal(hash(readFileSync(a.main)), originalSha256); receipt.state = 'rolled_back'; saveReceipt(receiptFile, receipt);
    return { state: receipt.state, receipt: receiptFile };
  }
  assert.ok(opts['--vault'], 'An explicit vault is required'); const a = assets(opts['--vault']);
  const before = readFileSync(a.main), found = original(before, originalSha256), signal = signalSource(), addOnVersion = signalVersion(signal);
  const after = buildFdmCompletionPatch(found.bytes, { originalSha256, signal });
  assert.ok((found.addOnVersion ?? 0) <= addOnVersion, 'The installed add-on is newer than this package; nothing was changed');
  const planned = { state: before.equals(after) ? 'current' : 'planned', plugin: 'frontmatter-date-manager', version: '1.6.0', addOnVersion, replacesAddOnVersion: found.addOnVersion, beforeSha256: hash(before), afterSha256: hash(after), metadataUnchanged: true };
  if (command === 'plan') { assert.ok(!opts['--apply'], 'plan is read-only'); return planned; }
  assert.ok(opts['--apply'] && opts['--confirm-obsidian-closed'] && opts['--backup-root'], 'Install requires apply, closed-vault attestation and an external backup root');
  const backupRoot = path.resolve(opts['--backup-root']); assert.ok(!backupRoot.toLowerCase().startsWith(a.vault.toLowerCase() + path.sep) && backupRoot.toLowerCase() !== a.vault.toLowerCase(), 'Backups must be outside the vault');
  removeAbandoned(a.main);
  if (planned.state === 'current') return planned;
  mkdirSync(backupRoot, { recursive: true }); directory(backupRoot);
  const backupDir = path.join(backupRoot, 'fdm-completion-' + randomUUID()); mkdirSync(backupDir);
  // A rollback always gives back the audited original; an add-on being replaced is kept next to it.
  writeFileSync(path.join(backupDir, 'main.before.js'), found.bytes, { flag: 'wx', mode: 0o600 });
  if (found.addOnVersion !== null) writeFileSync(path.join(backupDir, 'main.previous.js'), before, { flag: 'wx', mode: 0o600 });
  const receiptFile = path.join(backupDir, 'receipt.json'); const receipt = { schemaVersion: 1, ...planned, vault: a.vault, metadata: a.metadata, state: 'applying' };
  saveReceipt(receiptFile, receipt);
  console.error('FDM backup receipt: ' + receiptFile);
  try {
    assert.equal(hash(readFileSync(a.main)), receipt.beforeSha256, 'Concurrent asset change'); assert.deepEqual(assets(a.vault).metadata, a.metadata, 'Metadata drift');
    atomic(a.main, after); test.afterWrite?.();
    assert.equal(hash(readFileSync(a.main)), receipt.afterSha256, 'Concurrent asset change'); assert.deepEqual(assets(a.vault).metadata, a.metadata, 'Metadata drift');
    receipt.state = 'committed'; saveReceipt(receiptFile, receipt);
  } catch (error) {
    // Undo only this installer's own write: a file changed by somebody else stays as it is.
    if (hash(readFileSync(a.main)) === receipt.afterSha256) atomic(a.main, before);
    const restored = hash(readFileSync(a.main)) === receipt.beforeSha256;
    if (restored) { receipt.state = 'restored'; try { saveReceipt(receiptFile, receipt); } catch { /* the restored file matters more */ } }
    throw new assert.AssertionError({ message: `Installation failed (${error instanceof assert.AssertionError ? error.message.split('\n')[0] : 'write error'}); ${restored ? 'main.js is back to its previous state' : 'main.js was changed by another program and left as found'}. Receipt: ${receiptFile}` });
  }
  return { state: receipt.state, receipt: receiptFile, afterSha256: receipt.afterSha256, addOnVersion, replacesAddOnVersion: found.addOnVersion };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(runFdmInstaller(process.argv.slice(2)))); }
  catch (error) { console.error(error instanceof assert.AssertionError ? error.message.split('\n')[0] : 'FDM installation failed; inspect the recorded backup receipt before recovery'); process.exitCode = 1; }
}
