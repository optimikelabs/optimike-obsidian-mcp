import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
const root=await mkdtemp(path.join(os.tmpdir(),'semantic-source-coalescing-')),source=path.join(root,'source'),db=path.join(root,'cache.sqlite');await mkdir(source);
process.env.OBSIDIAN_RUNTIME_MODE='headless-readonly';process.env.OBSIDIAN_VAULT=source;process.env.OBSIDIAN_SHARED_CACHE_DB_PATH=db;process.env.MCP_LOG_LEVEL='error';process.env.SEMANTIC_SEARCH_PREWARM='false';
const {SemanticCacheService}=await import('../dist/services/semanticCache.js');
await writeFile(path.join(source,'vectors.json'),JSON.stringify([{path:'Test.md',embedding:[0.1,0.3]}]),'utf8');
const service=new SemanticCacheService(source,db,60000);
const fixtureRead = (notePath, vec) => ({
 items: [{ id: notePath, notePath, vec }],
 readiness: { vectorCount: 1, dominantDimension: vec.length },
});
try{
 const reads=[service.loadSource(0,'s')],first=service.pendingSource;
 for(let i=0;i<7;i++){reads.push(service.loadSource(0,'s'));assert.equal(service.pendingSource,first,'same generation shares one actual source read');}
 const items=await Promise.all(reads);assert.ok(items.every(x=>x===items[0]));assert.equal(service.pendingSource,null,'successful in-flight state is released');assert.equal(service.getStats().manifest,null,'source reads alone never persist');
 let resolveOld;const oldPromise=new Promise(r=>resolveOld=r);service.pendingSource={generation:0,signature:'s',promise:oldPromise};service.forceRefresh();
 const fresh=await service.loadSource(1,'s');assert.deepEqual(Array.from(fresh.items[0].vec),[0.1,0.3]);resolveOld(fixtureRead('Wrong.md',[1]));assert.equal(service.getStats().manifest,null);
 const invalid=[service.loadSource(2,'s')];const prior=service.pendingSource;invalid.push(service.loadSource(2,'s'));assert.equal(service.pendingSource,prior);await Promise.all(invalid);
 // Both roles enter through source scans. Verify their shared reader and publication contracts.
 for(const order of ['query-first','probe-first']){
  service.db.prepare('DELETE FROM semantic_manifest').run();service.db.prepare('DELETE FROM semantic_vectors').run();service.forceRefresh();let calls=0,starts=0;
  const load=service.loadSource.bind(service);service.loadSource=(...args)=>{calls++;const before=service.pendingSource;const result=load(...args);if(service.pendingSource!==before)starts++;return result;};
  const query=()=>service.getSnapshot(),probe=()=>service.probeReadiness();await Promise.all(order==='query-first'?[query(),probe()]:[probe(),query()]);
  assert.equal(calls,order==='query-first'?1:2,'a probe joins an in-flight query snapshot; a query joins an in-flight probe read');assert.equal(starts,1,'probe and query share one read in '+order);assert.equal(service.getStats().manifest.vectorCount,1);service.loadSource=load;
 }
 service.db.prepare('DELETE FROM semantic_manifest').run();service.forceRefresh();
 const oldGeneration=service.refreshGeneration,actualLoad=service.loadSource.bind(service);let releaseOld,entered=0,enteredBoth;
 const gate=new Promise(r=>releaseOld=r),both=new Promise(r=>enteredBoth=r);
 service.loadSource=async (generation,...rest)=>{if(generation===oldGeneration){if(++entered===1)enteredBoth();await gate;return fixtureRead('Stale.md',[1]);}return actualLoad(generation,...rest);};
 const inFlight=[service.getSnapshot(),service.probeReadiness()];await both;
 await writeFile(path.join(source,'vectors.json'),JSON.stringify([{path:'Fresh.md',embedding:[0.9,0.1]}]),'utf8');service.forceRefresh();releaseOld();
 const [refreshed,observed]=await Promise.all(inFlight);assert.equal(refreshed.items[0].notePath,'Fresh.md');assert.deepEqual(refreshed.items[0].vec,[0.9,0.1]);assert.equal(observed.dominantDimension,2);assert.equal(service.getStats().manifest.vectorCount,1);service.loadSource=actualLoad;
 service.forceRefresh();await writeFile(path.join(source,'vectors.json'),'[]','utf8');service.db.prepare('DELETE FROM semantic_manifest').run();
 const failures=await Promise.allSettled([service.getSnapshot(),service.probeReadiness()]);assert.ok(failures.every(x=>x.status==='rejected'),'empty authoritative source cannot become ready');assert.equal(service.pendingSource,null);assert.equal(service.readiness,null);
 service.db.prepare('DELETE FROM semantic_manifest').run();service.db.prepare('DELETE FROM semantic_vectors').run();service.forceRefresh();
 await writeFile(path.join(source,'vectors.json'),JSON.stringify([{path:'After.md',embedding:[0.7,0.3]},{path:'Second.md',embedding:[0.2,0.8]}]),'utf8');
 {let releaseOld;const oldRead=new Promise(r=>releaseOld=r);
  // A probe read of the same generation that observed older files (another signature).
  service.pendingSource={generation:service.refreshGeneration,signature:'older-files',promise:oldRead};
  const query=service.getSnapshot();await new Promise(r=>setTimeout(r,20));releaseOld(fixtureRead('Before.md',[0.5,0.5]));
  const snapshot=await query;
  assert.deepEqual(snapshot.items.map(x=>x.notePath).sort(),['After.md','Second.md'],'a query that observed newer files never joins an older read');
  service.forceRefresh();assert.deepEqual((await service.getSnapshot()).items.map(x=>x.notePath).sort(),['After.md','Second.md'],'the persisted snapshot matches the files of its signature');}

 // Invalidation while the SQLite writer is waiting must never commit the old
 // source signature. The next generation may publish once the lock is free.
 const committedSignature = service.getStats().manifest.sourceSignature;
 await writeFile(path.join(source, "vectors.json"),
   JSON.stringify([{ path: "Superseded.md", embedding: [0.2, 0.8] }]), "utf8");
 service.forceRefresh();
 const writingGeneration = service.refreshGeneration;
 const writeStarted = Promise.withResolvers();
 const persistSnapshot = service.persistSnapshot.bind(service);
 service.persistSnapshot = async (...args) => {
   const pending = persistSnapshot(...args);
   if (args[2] !== writingGeneration) return pending;
   writeStarted.resolve();
   const result = await pending;
   assert.equal(service.getStats().manifest.sourceSignature, committedSignature,
     "the invalidated worker must not publish its derived cache");
   return result;
 };
 service.db.exec("BEGIN IMMEDIATE");
 let revalidated;
 try {
   revalidated = service.getSnapshot();
   await writeStarted.promise;
   await writeFile(path.join(source, "vectors.json"),
     JSON.stringify([{ path: "Latest.md", embedding: [0.3, 0.7] }]), "utf8");
   service.forceRefresh();
 } finally {
   service.db.exec("ROLLBACK");
 }
 const newSnapshot = await revalidated;
 assert.deepEqual(newSnapshot.items.map((item) => item.notePath), ["Latest.md"]);
 assert.equal(service.getStats().manifest.sourceSignature, newSnapshot.sourceSignature);
 service.persistSnapshot = persistSnapshot;
 console.log('PASS source coalescing: one source read for both orders, generation isolation, no independent probe writes, failure cleanup');
}finally{service.db.close();await rm(root,{recursive:true,force:true});}
