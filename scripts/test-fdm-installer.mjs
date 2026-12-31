import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { runFdmInstaller, buildFdmCompletionPatch } from './install-fdm-completion.mjs';

// The installer refuses linked directories, and the temporary directory of macOS is one.
const temporary = () => mkdtempSync(path.join(realpathSync(os.tmpdir()), 'fdm-installer-'));

test('installer refuses unsupported FDM assets without modifying files or creating backups', () => {
  const temp = temporary();
  try {
    const vault = path.join(temp, 'vault'), dir = path.join(vault, '.obsidian/plugins/frontmatter-date-manager');
    mkdirSync(dir, { recursive: true });
    const main = path.join(dir, 'main.js'), manifest = path.join(dir, 'manifest.json'), data = path.join(dir, 'data.json');
    writeFileSync(main, 'unsupported fixture'); writeFileSync(data, '{"enabled":true}');
    // Every other version, and the public 1.6.0 file, is refused with the reason why nothing has to be installed.
    for (const version of ['1.2.1', '1.7.0']) {
      writeFileSync(manifest, JSON.stringify({ version }));
      assert.throws(() => runFdmInstaller(['plan', '--vault', vault]), /^AssertionError.*: Only the audited FDM 1\.6\.0 build.*optional.*checked the same way, only later/);
    }
    writeFileSync(manifest, '{"version":"1.6.0"}');
    const before = [main, manifest, data].map(file => readFileSync(file));
    for (const command of ['plan', 'install']) {
      assert.throws(() => runFdmInstaller([command, '--vault', vault, '--backup-root', path.join(temp, 'backups'), '--apply', '--confirm-obsidian-closed']), /Unknown FDM build.*optional.*checked the same way, only later/);
    }
    assert.deepEqual([main, manifest, data].map(file => readFileSync(file)), before);
    assert.deepEqual(readdirSync(temp), ['vault']);
    assert.throws(() => buildFdmCompletionPatch(Buffer.from('tampered')), /Unknown FDM build/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test('installer requires explicit scope and rejects ambiguous or incomplete CLI inputs', () => {
  for (const args of [[], ['install'], ['plan', '--vault'], ['plan', '--unknown'], ['plan', '--vault', 'a', '--vault', 'b']]) {
    assert.throws(() => runFdmInstaller(args), assert.AssertionError);
  }
  assert.throws(() => runFdmInstaller(['rollback', '--receipt', 'not-read-without-apply']), /Rollback requires/);
});

test('installer replaces an earlier add-on without its receipt, and gives back what it found when it fails', () => {
  const temp = temporary(), sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  try {
    const vault = path.join(temp, 'vault'), dir = path.join(vault, '.obsidian/plugins/frontmatter-date-manager'), backups = path.join(temp, 'backups');
    mkdirSync(dir, { recursive: true });
    const main = path.join(dir, 'main.js'), data = path.join(dir, 'data.json');
    writeFileSync(path.join(dir, 'manifest.json'), '{"version":"1.6.0"}');
    const original = Buffer.from(['class Plugin {', '  async onload() {', '    await this.loadSettings();', '    this.setupOnEditHandler();', '  }', '  onModify(file) {',
      '        const timer = setTimeout(() => {', '        }, MODIFY_DEBOUNCE_MS);', '        this.modifyTimers.set(file.path, timer);', '  }', '}', '// été', ''].join('\r\n'));
    const audited = { originalSha256: sha256(original) }, signal = readFileSync(new URL('../plugins/fdm-settlement/signal.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const addOn = change => buildFdmCompletionPatch(original, { ...audited, signal: change(signal.replace('export function', 'function')) });
    const second = addOn(text => text.replace(/^  const version = 3;\n/mu, '').replace(' version, epoch,', ' epoch,'));
    const install = (test = {}) => runFdmInstaller(['install', '--vault', vault, '--backup-root', backups, '--apply', '--confirm-obsidian-closed'], { ...audited, ...test });
    const plan = () => runFdmInstaller(['plan', '--vault', vault], audited);

    // The settings changed since the first installation, whose receipt is gone.
    writeFileSync(main, second); writeFileSync(data, '{"changed":true}');
    assert.deepEqual([plan().state, plan().replacesAddOnVersion, plan().addOnVersion], ['planned', 2, 3]);
    assert.ok(readFileSync(main).equals(second)); assert.deepEqual(readdirSync(temp), ['vault']);

    // Every failure after the write gives back the add-on that was there, and says so.
    for (const afterWrite of [() => { throw new Error('disk'); }, () => writeFileSync(data, '{"changed":"again"}')]) {
      assert.throws(() => install({ afterWrite }), /main\.js is back to its previous state/);
      assert.ok(readFileSync(main).equals(second));
    }
    // A file replaced by another program meanwhile is left as found.
    assert.throws(() => install({ afterWrite: () => writeFileSync(main, 'other') }), /left as found/);
    assert.equal(readFileSync(main, 'utf8'), 'other');
    writeFileSync(main, second);

    // An installation cut between its receipt and main.js, or one that failed, is undone with its receipt; another file is not.
    const undo = receipt => runFdmInstaller(['rollback', '--receipt', receipt, '--apply', '--confirm-obsidian-closed'], audited);
    const cut = () => {
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', `const [url, args, test] = JSON.parse(process.argv[1]);
        console.error = line => { process.stdout.write(line); process.exit(9); };
        (await import(url)).runFdmInstaller(args, test);`,
      JSON.stringify([new URL('./install-fdm-completion.mjs', import.meta.url), ['install', '--vault', vault, '--backup-root', backups, '--apply', '--confirm-obsidian-closed'], audited])], { encoding: 'utf8' });
      assert.equal(child.status, 9, child.stderr); return child.stdout.split('receipt: ')[1].trim();
    };
    const fail = () => { try { install({ afterWrite: () => { throw new Error('disk'); } }); } catch (error) { return error.message.split('Receipt: ')[1]; } };
    for (const [stop, state] of [[cut, 'applying'], [fail, 'restored']]) for (const found of [second, original]) {
      writeFileSync(main, found);
      const receipt = stop();
      assert.equal(JSON.parse(readFileSync(receipt, 'utf8')).state, state); assert.ok(readFileSync(main).equals(found));
      writeFileSync(main, 'other'); assert.throws(() => undo(receipt), /Concurrent asset change/); assert.equal(readFileSync(main, 'utf8'), 'other');
      writeFileSync(main, found);
      assert.equal(undo(receipt).state, 'rolled_back'); assert.ok(readFileSync(main).equals(original));
    }
    writeFileSync(main, second);

    const done = install(), folder = path.dirname(done.receipt);
    assert.equal(done.state, 'committed'); assert.equal(done.replacesAddOnVersion, 2);
    assert.ok(readFileSync(main).equals(addOn(text => text)));
    assert.ok(readFileSync(path.join(folder, 'main.previous.js')).equals(second)); assert.ok(readFileSync(path.join(folder, 'main.before.js')).equals(original));
    const kept = readdirSync(backups).length;

    // A killed installation left its temporary copy. The next one removes it, and nothing that only looks like it; plan removes nothing.
    const uuid = 'aaaaaaaa-1234-4234-8234-123456789012', leftover = `main.js.optimike-${uuid}`;
    const others = [`${leftover}.bak`, 'main.js.optimike-notes', `data.json.optimike-${uuid}`, `my-${leftover}`, 'main.js.optimike-aaaaaaaa-1234-1234-8234-123456789012'];
    const folderNamedAlike = 'main.js.optimike-bbbbbbbb-1234-4234-8234-123456789012';
    for (const name of [leftover, ...others]) writeFileSync(path.join(dir, name), 'x');
    mkdirSync(path.join(dir, folderNamedAlike));
    const present = () => readdirSync(dir).filter(name => name.includes('optimike')).sort();
    plan(); assert.ok(present().includes(leftover));
    assert.equal(install().state, 'current'); assert.equal(readdirSync(backups).length, kept);
    assert.deepEqual(present(), [...others, folderNamedAlike].sort());
    writeFileSync(path.join(dir, leftover), 'x');
    // A rollback writes main.js only: settings changed since the installation neither stop it nor change. Another manifest does.
    const rollback = () => undo(done.receipt);
    const manifest = path.join(dir, 'manifest.json'), settings = '{"changed":"since the installation"}', installed = readFileSync(main);
    writeFileSync(manifest, '{"version":"1.6.0","name":"other"}');
    assert.throws(rollback, /Manifest drift/); assert.ok(readFileSync(main).equals(installed));
    writeFileSync(manifest, '{"version":"1.6.0"}'); writeFileSync(data, settings);
    assert.equal(rollback().state, 'rolled_back');
    assert.equal(readFileSync(data, 'utf8'), settings);
    assert.ok(readFileSync(main).equals(original));
    assert.deepEqual(present(), [...others, folderNamedAlike].sort());

    // A newer add-on, or any other change to the file, is refused before a backup is made.
    for (const [bytes, reason] of [[addOn(text => text.replace('const version = 3;', 'const version = 4;')), /newer than this package/],
      [Buffer.concat([Buffer.from('// mine\r\n'), second]), /Unknown FDM build/]]) {
      writeFileSync(main, bytes);
      assert.throws(() => install(), reason);
      assert.ok(readFileSync(main).equals(bytes)); assert.equal(readdirSync(backups).length, kept);
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
