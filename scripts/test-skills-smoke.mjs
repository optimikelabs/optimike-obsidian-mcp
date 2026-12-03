import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { qualifyLocalSkills, verifyResourceBytes, snapshotVaultDocuments } from './smoke-mcp-skills-local.mjs';
import { requireObservedDesktop } from './skills-local-proof.mjs';
import { fixture, token } from './fixtures/mcp-2026/runtime.mjs';

const live = { runtimeMode: 'live', capabilityManifest: { registrationMode: 'live', capabilities:
  ['local-rest', 'vault-read'].map(id => ({ id, available: true, authorized: true, state: 'ready', reasonCode: 'ready' })) } };
requireObservedDesktop(live);
for (const id of ['local-rest', 'vault-read']) {
  for (const patch of [{ available: false }, { authorized: false }, { state: 'degraded' }, { reasonCode: 'cache_fallback' }]) {
    const status = structuredClone(live);
    Object.assign(status.capabilityManifest.capabilities.find(entry => entry.id === id), patch);
    assert.throws(() => requireObservedDesktop(status));
  }
}
assert.throws(() => requireObservedDesktop({ runtimeMode: 'live' }));
const bytes = Buffer.from([0, 255, 10]);
const resource = { uri: 'skill://sample/SKILL.md', size: bytes.length,
  digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
const contents = [{ uri: resource.uri, blob: bytes.toString('base64') }];
assert.equal(verifyResourceBytes(resource, contents), 3);
for (const wrong of [{ ...resource, size: 4 }, { ...resource, digest: 'sha256:' + '0'.repeat(64) }, { ...resource, uri: 'skill://other/SKILL.md' }]) {
  assert.throws(() => verifyResourceBytes(wrong, contents));
}
assert.throws(() => verifyResourceBytes(resource, [{ ...contents[0], blob: 'AP8K ' }]));
assert.throws(() => verifyResourceBytes(resource, [{ ...contents[0], text: 'ambiguous' }]));

const sandbox = await mkdtemp(path.join(os.tmpdir(), 'optimike-skills-smoke-'));
let backend;
try {
  const skillRoot = path.join(sandbox, 'skills');
  await mkdir(path.join(skillRoot, 'sample', 'references'), { recursive: true });
  await writeFile(path.join(skillRoot, 'sample', 'SKILL.md'), '---\nname: sample\ndescription: Local canary fixture\n---\n[Guide](references/guide.md)\n');
  await writeFile(path.join(skillRoot, 'sample', 'references', 'guide.md'), 'Read only.');
  const roots = path.join(sandbox, 'roots.json'); const publications = path.join(sandbox, 'skills.json');
  await writeFile(roots, JSON.stringify({ version: 1, roots: [{ id: 'canary', path: skillRoot, capabilities: ['visible', 'readable'] }] }));
  await writeFile(publications, JSON.stringify({ version: 1, skills: [{ rootId: 'canary', path: 'sample' }] }));
  backend = await fixture({ MCP_EXTERNAL_ROOTS_FILE: roots, MCP_SKILLS_CONFIG_FILE: publications, MCP_HTTP_MAX_SESSIONS: '20' });
  const bearer = await token('readonly-canary');
  const candidate = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const env = { ...backend.env, MCP_SMOKE_EXPECTED_SHA: candidate, MCP_SMOKE_REQUIRE_LIVE: 'false',
    MCP_SMOKE_VAULT: backend.root, MCP_SMOKE_HTTP_URL: backend.base + '/mcp/full',
    MCP_SMOKE_BEARER_TOKEN: bearer, MCP_BACKEND_BEARER_TOKEN: bearer,
    MCP_PROXY_REQUIRE_EXISTING_BACKEND: 'true', MCP_SMOKE_EXPECT_SKILLS: 'skill://canary/sample/SKILL.md' };
  for (const transport of ['http', 'stdio', 'proxy']) {
    const receipt = await qualifyLocalSkills({ ...env, MCP_SMOKE_TRANSPORT: transport });
    assert.equal(receipt.ok, true); assert.equal(receipt.candidateSha, candidate);
    assert.equal(receipt.localGate, 'NOT_EXERCISED', 'hermetic tests must not certify Desktop');
    assert.equal(receipt.mutationCalls, 0); assert.equal(receipt.skills.verified, 1);
    assert.equal(receipt.skills.resources, 2); assert.equal(receipt.sourceAndConfigUnchanged, true);
    assert.equal(receipt.sourceProjection.files, 1);
    assert.ok(!JSON.stringify(receipt).includes(bearer));
    assert.ok(!JSON.stringify(receipt).includes(sandbox));
    assert.ok(!JSON.stringify(receipt).includes(backend.root));
  }
  await assert.rejects(() => qualifyLocalSkills({ ...env, MCP_SMOKE_TRANSPORT: 'http', MCP_SMOKE_REQUIRE_LIVE: 'true' }));
  await assert.rejects(() => qualifyLocalSkills({ ...env, MCP_SMOKE_EXPECTED_SHA: '0'.repeat(40) }));
  const before = await snapshotVaultDocuments(backend.root);
  const sentinel = path.join(backend.root, 'Sentinel.md'); const original = await readFile(sentinel);
  await writeFile(sentinel, 'Changed fixture');
  assert.notDeepEqual(await snapshotVaultDocuments(backend.root), before);
  await writeFile(sentinel, original);
  assert.deepEqual(await snapshotVaultDocuments(backend.root), before);
  await backend.close();
  for (const name of ['masked', 'lost']) {
    await mkdir(path.join(skillRoot, name));
    await writeFile(path.join(skillRoot, name, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Synthetic canary fixture\n---\nRead notes.\n`);
  }
  const sample = { rootId: 'canary', path: 'sample', requiredTools: ['obsidian_read_note'] };
  const masked = { rootId: 'canary', path: 'masked', requiredTools: ['obsidian_list_notes'] };
  const maskedUri = 'skill://canary/masked/SKILL.md';
  const writePublications = (file, skills) => writeFile(file, JSON.stringify({ version: 1, skills }));
  await writePublications(publications, [sample, masked]);

  const allowlist = 'obsidian_read_note,obsidian_runtime_status';
  backend = await fixture({
    MCP_EXTERNAL_ROOTS_FILE: roots, MCP_SKILLS_CONFIG_FILE: publications,
    MCP_TOOL_ALLOWLIST: allowlist, MCP_HTTP_MAX_SESSIONS: '20',
    OBSIDIAN_ENABLE_CACHE: 'false', OBSIDIAN_HEADLESS_DIRECT_READS: 'true',
  });
  const restrictedBearer = await token('restricted-readonly-canary');
  const restricted = { ...backend.env, MCP_SMOKE_EXPECTED_SHA: candidate, MCP_SMOKE_REQUIRE_LIVE: 'false',
    MCP_SMOKE_VAULT: backend.root, MCP_SMOKE_HTTP_URL: backend.base + '/mcp/full',
    MCP_SMOKE_BEARER_TOKEN: restrictedBearer, MCP_BACKEND_BEARER_TOKEN: restrictedBearer,
    MCP_PROXY_REQUIRE_EXISTING_BACKEND: 'true', MCP_SMOKE_EXPECT_SKILLS: env.MCP_SMOKE_EXPECT_SKILLS };
  for (const transport of ['http', 'stdio', 'proxy']) {
    const receipt = await qualifyLocalSkills({
      ...restricted, MCP_SMOKE_TRANSPORT: transport, MCP_TOOL_ALLOWLIST: transport === 'stdio' ? allowlist : '',
    });
    assert.equal(receipt.skills.verified, 1);
    assert.equal(receipt.skills.resources, 2);
    assert.deepEqual(receipt.skills.refused, [{ uri: maskedUri, state: 'refused', reason: 'tool_surface_mismatch' }]);
  }

  const lostConfig = path.join(sandbox, 'lost.json');
  await writePublications(lostConfig, [sample, masked, { ...sample, path: 'lost' }]);
  await assert.rejects(() => qualifyLocalSkills({
    ...restricted, MCP_SMOKE_TRANSPORT: 'http', MCP_SKILLS_CONFIG_FILE: lostConfig,
  }), /wire listing differs from independent local source/u);
  await assert.rejects(() => qualifyLocalSkills({
    ...restricted, MCP_SMOKE_TRANSPORT: 'http', MCP_SMOKE_EXPECT_SKILLS: maskedUri,
  }), /required publication refused/u);
  const nested = { ...masked, path: 'sample/other' };
  const nestedUri = 'skill://canary/sample/other/SKILL.md';
  const nestedDir = path.join(skillRoot, 'sample', 'other');
  await mkdir(nestedDir);
  const nestedSource = '---\nname: other\ndescription: Nested canary fixture\n---\nList notes.\n';
  await writeFile(path.join(nestedDir, 'SKILL.md'), nestedSource);
  const nestedEnv = { ...restricted, MCP_SMOKE_TRANSPORT: 'http' };
  await writePublications(publications, [sample]);
  const parentOnly = await qualifyLocalSkills(nestedEnv);
  assert.equal(parentOnly.skills.resources, 3);
  assert.deepEqual(parentOnly.skills.refused, []);

  // The enclosing manifest authorizes the nested document even when its own
  // Skill lookup is refused, including when the parent is addressable only by URI.
  for (const listed of [true, false]) {
    await writePublications(publications, [{ ...sample, listed }, nested]);
    const receipt = await qualifyLocalSkills(nestedEnv);
    assert.deepEqual(receipt.skills, {
      ...parentOnly.skills,
      refused: [{ uri: nestedUri, state: 'refused', reason: 'tool_surface_mismatch' }],
    });
  }

  await writePublications(publications, [masked]);
  const allMasked = await qualifyLocalSkills({
    ...restricted, MCP_SMOKE_TRANSPORT: 'http', MCP_SMOKE_EXPECT_SKILLS: '',
  });
  assert.equal(allMasked.skills.verified, 0);
  assert.deepEqual(allMasked.skills.refused, [{ uri: maskedUri, state: 'refused', reason: 'tool_surface_mismatch' }]);
  console.log('PASS: reusable local canary over real HTTP/stdio/proxy; digest/source drift, expected masks, genuine publication loss and Desktop evidence');
} finally { await backend?.close(); await rm(sandbox, { recursive: true, force: true }); }
