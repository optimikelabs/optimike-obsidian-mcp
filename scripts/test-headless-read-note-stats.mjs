import './test-support/isolated-state.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const vault = await mkdtemp(join(tmpdir(), 'optimike-note-stat-test-'));
const fdm = join(vault, '.obsidian', 'plugins', 'frontmatter-date-manager');
const file = join(vault, 'Note.md');
const modified = new Date('2025-05-05T05:05:05.000Z');
const body = '---\ncreated: 2023-01-02T03:04\nupdated: 2023-11-30T01:02\n---\n# Test #visible\n';

async function writeNote(fileName, content) {
  const filePath = join(vault, fileName);
  await writeFile(filePath, content);
  await utimes(filePath, modified, modified);
}

async function withServer(mode, setting, run) {
  const { OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE: _parentFlag, ...parentEnv } = process.env;
  const client = new Client({ name: 'headless-note-stats', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    stderr: 'pipe',
    env: {
      ...parentEnv,
      ...(setting === undefined ? {} : { OBSIDIAN_HEADLESS_NOTE_STAT_PROVENANCE: setting }),
      MCP_TRANSPORT_TYPE: 'stdio',
      MCP_TOOL_PROFILE: 'standard',
      MCP_WRITE_MODE: 'readonly',
      MCP_LOG_LEVEL: 'error',
      OBSIDIAN_RUNTIME_MODE: mode,
      OBSIDIAN_ENABLE_CACHE: 'true',
      OBSIDIAN_CACHE_SOURCE: 'filesystem',
      OBSIDIAN_SHARED_CACHE_DB_PATH: join(vault, mode + '-cache.sqlite'),
      OBSIDIAN_VAULT: vault,
      OBSIDIAN_BASE_URL: 'http://127.0.0.1:1',
      OBSIDIAN_API_KEY: 'test-loopback',
      OPTIMIKE_VAULT_TIMEZONE: 'Europe/Paris',
      TZ: 'Europe/Paris',
    },
  });
  transport.stderr?.resume();
  try {
    await client.connect(transport);
    await run(async (filePath, options = { format: 'json' }) => {
      const result = await client.callTool({ name: 'obsidian_read_note', arguments: { filePath, ...options } });
      assert.equal(result.isError, false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    });
  } finally {
    await client.close();
  }
}

test('filesystem note stats are unchanged by default and qualify only opted-in headless reads', async () => {
  try {
    await mkdir(fdm, { recursive: true });
    await writeFile(join(vault, '.obsidian', 'community-plugins.json'), '["frontmatter-date-manager"]');
    await writeFile(join(fdm, 'data.json'), JSON.stringify({
      headerCreated: 'created', headerUpdated: 'updated', enableCreateTime: true,
      timezone: 'Europe/Paris', filterRules: 'Excluded*.md',
    }));
    await writeNote('Note.md', body);
    await writeNote('Spaced.md', '---\n: unnamed\nkey: 2\n---   \n# Body #visible\n');
    await writeNote('Repeated.md', '---\ncreated: 2024-10-27T02:30\n---\n');
    await writeNote('Seconds.md', '---\ncreated: 2023-01-02T03:04:45\n---\n');
    await writeNote('Excluded.md', body);
    const disk = await stat(file);
    let baseline;
    await withServer('headless-readonly', undefined, async read => {
      baseline = await read('Note.md');
      assert.equal(baseline.content.stat.ctime, Math.round(disk.ctimeMs));
      assert.equal(baseline.content.stat.mtime, modified.getTime());
      assert.equal(Object.hasOwn(baseline, 'statProvenance'), false);
    });
    await withServer('headless-readonly', 'false', async read => {
      assert.deepEqual(await read('Note.md'), baseline);
    });
    await withServer('hybrid', 'true', async read => {
      assert.deepEqual(await read('Note.md'), baseline);
    });
    await withServer('headless-readonly', 'true', async read => {
      const result = await read('Note.md');
      assert.equal(result.content.content, body);
      assert.equal(result.content.frontmatter.updated, '2023-11-30T01:02');
      assert.equal(result.content.stat.mtime, modified.getTime());
      assert.equal(result.content.stat.ctime, Math.round(disk.birthtimeMs > 0 ? disk.birthtimeMs : disk.ctimeMs));
      assert.equal(result.stats.createdTime, '03:04:00 AM | 01-02-2023');
      assert.equal(result.stats.modifiedTime, '07:05:05 AM | 05-05-2025');
      assert.deepEqual(result.statProvenance, {
        source: 'filesystem',
        ctime: {
          source: disk.birthtimeMs > 0 ? 'filesystem-reported-birthtime' : 'filesystem-change-time',
          reliability: 'local-only',
        },
        createdTime: { source: 'frontmatter', reliability: 'recorded', property: 'created', precision: 'minute' },
        modifiedTime: { source: 'filesystem', reliability: 'observed' },
      });
      const markdown = await read('Note.md', { format: 'markdown', includeStat: true });
      assert.equal(markdown.content, body);
      assert.deepEqual(markdown.stats, result.stats);
      assert.deepEqual(markdown.statProvenance, result.statProvenance);
      assert.deepEqual(await read('Note.md', { format: 'markdown' }), { content: body, sha256: result.sha256 });

      const spaced = await read('Spaced.md');
      assert.deepEqual(spaced.content.frontmatter, { key: 2 });
      assert.deepEqual(spaced.content.tags, ['visible']);
      assert.equal(spaced.stats.createdTime, 'N/A');
      assert.equal(spaced.statProvenance.createdTime.reason, 'property_missing_or_invalid');
      assert.equal((await read('Seconds.md')).statProvenance.createdTime.precision, 'second');
      assert.equal((await read('Repeated.md')).statProvenance.createdTime.reason, 'ambiguous_local_time');
      assert.equal((await read('Excluded.md')).statProvenance.createdTime.reason, 'note_not_managed');
    });
  } finally {
    await rm(vault, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});
