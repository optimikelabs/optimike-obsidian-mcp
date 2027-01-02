import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ObsidianNoteReplaceJournal } from "../dist/services/operations/obsidianNoteReplaceJournal.js";
import { BaseErrorCode, McpError } from "../dist/types-global/errors.js";
import { hermeticApiKey } from "./test-support/hermetic-api-key.mjs";
// The adapter loads the configuration when imported (live mode needs a key): a hermetic key for that import only.
const restoreApiKey = hermeticApiKey("fdm-completion-test-only");
const { ObsidianNoteReplaceOperationAdapter, markAtomicWritePreDispatchError } = await import("../dist/services/operations/obsidianNoteReplaceOperationAdapter.js");
const { UnsettledOperationObserver } = await import("../dist/services/operations/unsettledOperationObserver.js");
restoreApiKey();
function sha256(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}
class FakeAtomicWriteBackend {
  bindingFingerprint = sha256("fixture-vault-instance");
  path = "Fixture/Note.md";
  reportedPath = undefined;
  content = "before";
  replaceCalls = 0;
  failBeforeWriteOnce = false;
  rejectBeforeWriteOnce = false;
  loseResponseAfterWriteOnce = false;
  afterStatus = undefined;
  afterRead = undefined;
  beforeWrite = undefined;
  afterWriteBeforeReturn = undefined;
  settlement = undefined;
  protection = undefined;

  defaultProtection() {
    return {
      contractVersion: 1,
      frontmatterDateProperties: {
        integrations: (
          this.settlement?.modifiedTimeFrontmatter.integrations ?? []
        ).map((integration) => ({
          pluginId: integration.pluginId,
          modifiedPropertyName: integration.propertyName,
        })),
      },
    };
  }

  async status() {
    const response = {
      ok: true,
      contractVersion: 1,
      plugin: { id: "obsidian-atomic-write-bridge", version: "0.2.0" },
      backend: {
        kind: "obsidian-vault-process",
        bindingFingerprint: this.bindingFingerprint,
        atomicCas: true,
        writeEnabled: true,
      },
      limits: { markdownOnly: true },
      ...(this.settlement ? { settlement: this.settlement } : {}),
      protection: this.protection ?? this.defaultProtection(),
    };
    if (this.afterStatus) {
      const afterStatus = this.afterStatus;
      this.afterStatus = undefined;
      await afterStatus();
    }
    return response;
  }

  async read(payload) {
    assert.equal(payload.path, this.path);
    const response = {
      ok: true,
      contractVersion: 1,
      path: this.reportedPath ?? this.path,
      content: this.content,
      sha256: sha256(this.content),
      size: Buffer.byteLength(this.content, "utf8"),
      bindingFingerprint: this.bindingFingerprint,
    };
    if (this.afterRead) {
      const afterRead = this.afterRead;
      this.afterRead = undefined;
      await afterRead();
    }
    return response;
  }

  async replace(payload) {
    this.replaceCalls += 1;
    if (this.rejectBeforeWriteOnce) {
      this.rejectBeforeWriteOnce = false;
      throw new McpError(
        BaseErrorCode.FORBIDDEN,
        "Atomic note writes are disabled in the bridge settings.",
      );
    }
    if (payload.bindingFingerprint !== this.bindingFingerprint) {
      throw new McpError(BaseErrorCode.CONFLICT, "Fixture binding conflict.");
    }
    if (this.failBeforeWriteOnce) {
      this.failBeforeWriteOnce = false;
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Fixture lost the request before the write.",
      );
    }
    if (this.beforeWrite) {
      const beforeWrite = this.beforeWrite;
      this.beforeWrite = undefined;
      await beforeWrite();
    }
    const beforeSha256 = sha256(this.content);
    if (beforeSha256 !== payload.expectedSha256) {
      throw new McpError(BaseErrorCode.CONFLICT, "Fixture hash conflict.");
    }
    this.content = payload.nextContent;
    const afterSha256 = sha256(this.content);
    const size = Buffer.byteLength(this.content, "utf8");
    if (this.afterWriteBeforeReturn) {
      await this.afterWriteBeforeReturn();
      this.afterWriteBeforeReturn = undefined;
    }
    if (this.loseResponseAfterWriteOnce) {
      this.loseResponseAfterWriteOnce = false;
      throw new McpError(
        BaseErrorCode.SERVICE_UNAVAILABLE,
        "Fixture lost the response after the write.",
      );
    }
    return {
      ok: true,
      contractVersion: 1,
      path: this.path,
      beforeSha256,
      afterSha256,
      size,
      bindingFingerprint: this.bindingFingerprint,
    };
  }
}

const root = mkdtempSync(path.join(os.tmpdir(), "optimike-deferred-"));
const journals = [];
let count = 0;
function fixture() {
  let now = Date.parse("2026-10-08T10:00:00Z");
  const backend = new FakeAtomicWriteBackend();
  backend.readCalls = 0;
  const read = backend.read.bind(backend);
  backend.read = async (...args) => {
    backend.readCalls++;
    return read(...args);
  };
  backend.content = "---\nmodification: 2026-10-08T09:00\n---\navant é\n";
  backend.settlement = {
    contractVersion: 1,
    modifiedTimeFrontmatter: {
      integrations: [
        {
          pluginId: "frontmatter-date-manager",
          propertyName: "modification",
          settlementObservationDelayMs: 37250,
        },
      ],
      utcOffsetMinutes: 0,
    },
  };
  const db = path.join(root, `${++count}.sqlite`);
  const options = {
    now: () => now,
    sleep: async () => {
      throw new Error("deferred must never sleep");
    },
  };
  let journal = new ObsidianNoteReplaceJournal(db, {
    now: options.now,
    executionLeaseMs: 120000,
  });
  journals.push(journal);
  let adapter = new ObsidianNoteReplaceOperationAdapter(
    backend,
    journal,
    undefined,
    options,
  );
  return {
    backend,
    get journal() {
      return journal;
    },
    get adapter() {
      return adapter;
    },
    advance: (ms) => {
      now += ms;
    },
    now: () => now,
    restart() {
      journal.close();
      journal = new ObsidianNoteReplaceJournal(db, {
        now: options.now,
        executionLeaseMs: 120000,
      });
      journals.push(journal);
      adapter = new ObsidianNoteReplaceOperationAdapter(
        backend,
        journal,
        undefined,
        options,
      );
    },
    async plan() {
      return adapter.plan({
        path: backend.path,
        nextContent: backend.content.replace("avant", "après"),
        idempotencyKey: "test",
      });
    },
  };
}
try {
  for (const scenario of ['complete','date','pending','wrong-token','wrong-path','wrong-binding','drift','probe-fails','restart']) {
    const f=fixture(), token='12345678-1234-4234-8234-123456789012';
    const originalReplace=f.backend.replace.bind(f.backend), originalRead=f.backend.read.bind(f.backend);
    f.backend.replace=async p=>({...await originalReplace(p),completionToken:token});
    const p=await f.plan();const applied=await f.adapter.apply(p.planRef,'test','deferred');assert.equal(applied.phase,'applying');
    f.advance(2100); if(scenario==='restart')f.restart();
    f.backend.read=async p=>{
      if(p.completionToken && scenario==='probe-fails')throw new Error('offline');
      const out=await originalRead(p);
      if(p.completionToken && true)out.completion={contractVersion:1,kind:'fdm-completion-v1',token:scenario==='wrong-token'?'87654321-1234-4234-8234-123456789012':token,epoch:'aaaaaaaa-1234-4234-8234-123456789012',generation:1,state:scenario==='pending'?'pending':'complete'};
      if(scenario==='wrong-path')out.path='Wrong.md';if(scenario==='wrong-binding')out.bindingFingerprint=sha256('other');return out;
    };
    if(scenario==='date')f.backend.content=f.backend.content.replace('2026-10-08T09:00','2026-10-08T10:00');
    if(scenario==='drift')f.backend.content+='unauthorized';
    const status=await f.adapter.status(p.planRef);
    if(['complete','date','restart'].includes(scenario)){
      assert.equal(status.outcome,'committed',scenario);assert.equal(status.afterProof.details.sha256,sha256(f.backend.content));
      assert.equal(status.afterProof.details.completionKind,'fdm-completion-v1');
      f.restart();assert.equal((await f.adapter.status(p.planRef)).afterProof.details.completionKind,'fdm-completion-v1');
      const replay=await f.adapter.apply(p.planRef,'test','deferred');assert.equal(replay.outcome,'committed');
    }else if(scenario==='drift')assert.equal(status.outcome,'outcome_unknown');
    else assert.equal(status.phase,'applying',scenario);
    if(scenario==='pending'){f.advance(40000);assert.equal((await f.adapter.status(p.planRef)).phase,'applying','Known pending effect after original delay');const sealed=f.backend.content;
      // After the token lifetime the note itself decides: a drift stays unknown, the sealed bytes settle it, in that order.
      f.advance(300000);f.backend.content=sealed+'unauthorized';
      for(let i=0;i<2;i++)assert.equal((await f.adapter.status(p.planRef)).outcome,'outcome_unknown');
      f.backend.content=sealed;assert.equal((await f.adapter.status(p.planRef)).outcome,'committed');}
    assert.equal(f.backend.replaceCalls,1);
    assert.ok(!JSON.stringify(status).includes(token),'Private token/epoch must not leak (epoch is evidence, token must differ)');
  }
  // An add-on older than this server is named, while the note waits, once it is settled without a proof, and with one.
  for (const [epoch, outdated] of [['aaaaaaaa-1234-4234-8234-123456789012', true], ['aaaaaaaa-1234-8002-8234-123456789012', true], ['aaaaaaaa-1234-8003-8234-123456789012', false], ['aaaaaaaa-1234-8010-8234-123456789012', false]]) {
    const f = fixture(), token = '12345678-1234-4234-8234-123456789012';
    let state = 'pending';
    const originalReplace = f.backend.replace.bind(f.backend), originalRead = f.backend.read.bind(f.backend);
    f.backend.replace = async p => ({...await originalReplace(p), completionToken: token});
    f.backend.read = async p => ({...await originalRead(p), ...(p.completionToken ? {completion: {contractVersion: 1, kind: 'fdm-completion-v1', token, epoch, generation: 1, state}} : {})});
    const p = await f.plan();
    assert.equal(p.postflight.completionAddOn, undefined);
    await f.adapter.apply(p.planRef, 'test', 'deferred');
    const named = async () => (await f.adapter.status(p.planRef)).postflight.completionAddOn?.state;
    assert.equal(await named(), outdated ? 'outdated' : undefined, epoch);
    if (epoch.includes('-4234-8234')) f.advance(300000); else state = 'complete';
    const settled = await f.adapter.status(p.planRef);
    assert.equal(settled.outcome, 'committed');
    assert.equal(settled.postflight.completionAddOn?.state, outdated ? 'outdated' : undefined, epoch);
  }
  for (const scenario of ['blocking-complete', 'blocking-date', 'blocking-pending', 'blocking-expired-token', 'blocking-probe-fails', 'blocking-drift', 'blocking-replay', 'blocking-concurrent-status', 'blocking-owner-interrupted']) {
    const f = fixture(), token = '12345678-1234-4234-8234-123456789012';
    const start = f.now(), originalReplace = f.backend.replace.bind(f.backend), originalRead = f.backend.read.bind(f.backend);
    f.backend.replace = async p => ({...await originalReplace(p), completionToken: token});
    f.backend.read = async p => {
      if (p.completionToken && scenario === 'blocking-probe-fails') throw new Error('offline');
      const out = await originalRead(p);
      if (p.completionToken && scenario !== 'blocking-expired-token') out.completion = {
        contractVersion: 1, kind: 'fdm-completion-v1', token,
        epoch: 'aaaaaaaa-1234-4234-8234-123456789012', generation: 1,
        state: scenario === 'blocking-pending' || f.now() - start < 750 ? 'pending' : 'complete',
      };
      return out;
    };
    const sleeps = [];
    f.adapter.options.sleep = async ms => {
      sleeps.push(ms); assert.ok(ms > 0 && ms <= 250); f.advance(ms);
      if (f.now() - start === 750) {
        if (scenario === 'blocking-date') f.backend.content = f.backend.content.replace('2026-10-08T09:00','2026-10-08T10:00');
        if (scenario === 'blocking-drift') f.backend.content += 'unauthorized';
        if (scenario === 'blocking-concurrent-status') await f.adapter.status(p.planRef);
        if (scenario === 'blocking-owner-interrupted') f.journal.transition(p.operationId, ['applying'], 'outcome_unknown', 'fixture interruption', f.journal.get(p.operationId).executionOwner.attemptId);
      }
    };
    const p = await f.plan();
    if (scenario === 'blocking-replay') {
      await f.adapter.apply(p.planRef, 'test', 'deferred'); f.restart();
      f.adapter.options.sleep = async ms => { sleeps.push(ms); f.advance(ms); };
    }
    const applied = await f.adapter.apply(p.planRef, 'test', 'verified');
    if (['blocking-pending','blocking-probe-fails'].includes(scenario)) {
      assert.equal(applied.phase, 'applying'); assert.equal(f.now() - start, 37250);
      f.advance(300000); assert.equal((await f.adapter.status(p.planRef)).outcome, 'committed');
    } else if (scenario === 'blocking-drift' || scenario === 'blocking-owner-interrupted') {
      assert.equal(applied.outcome, 'outcome_unknown'); assert.equal(f.now() - start, 750);
    } else {
      assert.equal(applied.outcome, 'committed');
      assert.equal(f.now() - start, scenario === 'blocking-expired-token' ? 37250 : 750);
      assert.equal(applied.afterProof.details.completionKind, scenario === 'blocking-expired-token' ? undefined : 'fdm-completion-v1');
      assert.equal((await f.adapter.apply(p.planRef, 'test', 'verified')).outcome, 'committed');
    }
    assert.equal(f.backend.replaceCalls, 1, scenario); assert.ok(sleeps.length);
  }
  const observe = (f, probe = () => f.backend.status()) => new UnsettledOperationObserver(f.journal, probe, new Map([["obsidian.note.replace", {
    binding: status => status.backend.bindingFingerprint,
    reconcile: async id => (await f.adapter.observeUnattended(`obsidian-note-replace:v1:${id}`)).conclusive,
  }]]));
  const lost = f => { f.backend.loseResponseAfterWriteOnce = true; };
  const raced = f => { f.backend.beforeWrite = () => { f.backend.content += "edited meanwhile"; }; };
  for (const [state, prepare] of [["outcome_unknown", lost], ["applying", () => {}], ["applying", raced]]) {
    for (const switched of ["before the pass", "between the probe and the read"]) {
      // Another vault answers on the same port and has a note at the same path: the row waits for its own vault.
      const f = fixture(); prepare(f);
      const p = await f.plan(), own = f.backend.bindingFingerprint, name = `${state}, vault switched ${switched}`;
      await f.adapter.apply(p.planRef, "test", "deferred");
      const before = f.journal.get(p.operationId), sealed = f.backend.content;
      assert.equal(before.status, state, name); assert.ok(before.nextContent);
      f.advance(400_000);
      const other = () => { f.backend.bindingFingerprint = sha256("another vault"); f.backend.content = "someone else's note"; };
      if (switched === "before the pass") other(); else f.backend.afterStatus = other;
      const observer = observe(f);
      for (let pass = 0; pass < 2; pass++) { await observer.pass(); assert.deepEqual(f.journal.get(p.operationId), before, name); }
      f.backend.bindingFingerprint = own; f.backend.content = sealed;
      assert.equal(await observer.pass(), 1, `${name}: its own vault is back`);
      assert.equal(f.journal.get(p.operationId).status, prepare === raced ? "conflict" : "committed", name);
      assert.equal(f.backend.replaceCalls, 1);
    }
  }
  {
    // Neither a pass before the sealed delay nor a failed read uses up the one look an uncertain row gets.
    const f = fixture(); lost(f);
    const p = await f.plan(), read = f.backend.read, observer = observe(f);
    await f.adapter.apply(p.planRef, "test", "deferred");
    f.advance(10_000); assert.equal(await observer.pass(), 1);
    assert.equal(f.journal.get(p.operationId).status, "outcome_unknown", "too early to decide");
    f.advance(27_250); f.backend.read = async () => { throw new Error("offline"); };
    assert.equal(await observer.pass(), 1);
    f.backend.read = read; assert.equal(await observer.pass(), 1);
    assert.equal(f.journal.get(p.operationId).status, "committed"); assert.equal(f.backend.replaceCalls, 1);
  }
  for (const end of ["drifted", "deleted"]) {
    const f = fixture(); lost(f);
    const p = await f.plan(), observer = observe(f);
    await f.adapter.apply(p.planRef, "test", "deferred"); f.advance(37_250);
    if (end === "drifted") f.backend.content += "written by the user";
    else f.backend.read = async () => { throw new McpError(BaseErrorCode.NOT_FOUND, "Fixture note absent."); };
    assert.equal(await observer.pass(), 1); assert.equal(await observer.pass(), 0, `${end}: read once, then left alone`);
    assert.equal(f.journal.get(p.operationId).status, "outcome_unknown");
  }
  {
    // A write made while a long history is worked through is read at every pass until its sealed delay is over: its
    // proof expires after five minutes. The history, unreadable here, still gets the rest of every pass.
    const rows = Array.from({ length: 300 }, (_, i) => ({ operationId: `old-${i}`, status: "outcome_unknown", updatedAt: "2026-01-01" }));
    const reads = [], recent = { operationId: "recent", status: "applying", updatedAt: "2026-02-01" };
    const observer = new UnsettledOperationObserver({
      listUnsettledOperations: () => rows,
      get: operationId => ({ operationId, status: "applying", settlementDeferred: true, bindingFingerprint: "vault" }),
    }, async () => "vault", new Map([["obsidian.note.replace", { binding: status => status,
      reconcile: async id => { reads.push(id); if (id === "recent") return false; throw new Error("unreadable"); } }]]));
    await observer.pass(); rows.unshift(recent);
    for (let pass = 1; pass <= 3; pass++) {
      await observer.pass();
      assert.equal(reads.filter(id => id === "recent").length, pass, "a recent write never waits behind the history");
    }
    for (let pass = 0; pass < 60; pass++) await observer.pass();
    assert.equal(new Set(reads).size, 301, "every row of the history is read in turn");
    assert.equal(reads.length, 64 * 10, "the number of reads in one pass stays bounded");
  }
  {
    // Servers started together do not all read the history at the same moment; the spread is bounded.
    const real = globalThis.setTimeout, delays = [];
    globalThis.setTimeout = (_run, ms) => { delays.push(ms); return real(() => {}, 0); };
    try {
      for (const random of [0, 0.5, 0.999999]) {
        const observer = new UnsettledOperationObserver({}, async () => {}, new Map(), { intervalMs: 30_000, random: () => random });
        observer.start(); observer.start(); observer.stop();
      }
    } finally { globalThis.setTimeout = real; }
    assert.deepEqual(delays, [30_000, 90_000, 149_999]);
  }
  console.log('PASS FDM completion: deferred and blocking proofs, bounded pending, restart/replay, concurrent status, date/drift, invalid signals and legacy fallback');
} finally { for(const journal of journals)journal.close();rmSync(root,{recursive:true,force:true}); }
