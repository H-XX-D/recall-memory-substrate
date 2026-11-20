import { test } from "node:test";
import assert from "node:assert/strict";
import { SqliteStore } from "./store.js";
import { buildCell } from "./build.js";
import { compileContext } from "./compile.js";

test("fresh standing program is discoverable before its first run", () => {
 const s = new SqliteStore(":memory:");
 try {
 s.put(buildCell({kind:"dec",title:"cobalt release policy",body:"deployment policy",confidence:0.8,topics:["cobalt"]},{key:"policy"}));
 s.put(buildCell({kind:"prg",title:"Observe release changes",body:"standing observer",confidence:0.8,props:{program:{schemaVersion:"recall.program.v1",operation:"watch",target:{topics:["cobalt"]}}}},{key:"observer"}));
 const before=JSON.stringify(s.all());
 const p=compileContext(s,"cobalt release policy",{includeHealth:false});
 assert.ok(p.standingPrograms.some(x=>x.includes("never-run")));
 assert.ok(p.expansionHandles.includes("observer"));
 assert.equal(JSON.stringify(s.all()),before,"discovery must not execute programs or write membership");
 } finally { s.close(); }
});

test("a retrieved program exposes its last execution state", () => {
 const s=new SqliteStore(":memory:");
 try {
 s.put(buildCell({kind:"prg",title:"cobalt release watcher",body:"standing observer",confidence:0.8,props:{program:{schemaVersion:"recall.program.v1",operation:"watch",target:{keys:["missing"]}},lastRun:{createdAt:"2026-09-01T00:00:00.000Z",output:{tripped:true}}}},{key:"observer"}));
 const p=compileContext(s,"cobalt release watcher",{includeHealth:false});
 assert.ok(p.standingPrograms.some(x=>x.includes("tripped")&&x.includes("2026-09-01")));
 } finally {s.close();}
});

test("program discovery isolates identical topic names across federated projects", async () => {
 const { FederatedReadStore } = await import("./federated-store.js");
 const a=new SqliteStore(":memory:"), b=new SqliteStore(":memory:");
 try {
 a.put(buildCell({kind:"dec",title:"cobalt release policy",body:"deployment",topics:["shared"],confidence:0.8},{key:"policy"}));
 b.put(buildCell({kind:"prg",title:"private observer",body:"another project",confidence:0.8,props:{program:{schemaVersion:"recall.program.v1",operation:"watch",target:{topics:["shared"]}}}},{key:"observer"}));
 const s=new FederatedReadStore([{graph:"a",store:a},{graph:"b",store:b}]);
 const p=compileContext(s,"cobalt release policy",{includeHealth:false});
 assert.equal(p.standingPrograms.length,0);
 assert.ok(!p.expansionHandles.includes("b:observer"));
 } finally {a.close();b.close();}
});

test("invalid and inactive programs cannot break or enter discovery", () => {
 const s=new SqliteStore(":memory:");
 try {
 s.put(buildCell({kind:"dec",title:"cobalt release policy",body:"deployment",confidence:0.8},{key:"policy"}));
 s.put(buildCell({kind:"prg",title:"invalid observer",body:"invalid",confidence:0.8,props:{program:{schemaVersion:"bad"}}},{key:"bad"}));
 const old=buildCell({kind:"prg",title:"old observer",body:"inactive",confidence:0.8,props:{program:{schemaVersion:"recall.program.v1",operation:"watch",target:{keys:["policy"]}}}},{key:"old"});
 old.status="superseded";s.put(old);
 assert.equal(compileContext(s,"cobalt release policy",{includeHealth:false}).standingPrograms.length,0);
 } finally {s.close();}
});
