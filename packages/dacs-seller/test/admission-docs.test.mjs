import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync}from'node:child_process';
import {existsSync,mkdtempSync,readFileSync,realpathSync,rmSync}from'node:fs';
import {tmpdir}from'node:os';
import {join}from'node:path';
import {staleSetupReason}from'../../../scripts/prepare-seller-consumer.mjs';
import {networkTrapLogs,networkTrapNodeOptions}from'./helpers/network-trap-log.mjs';
const readme=()=>readFileSync(new URL('../README.md',import.meta.url),'utf8');
const INSTALLED_RUN_TIMEOUT_MS=120000;
test("SOURCES.md names the CLI's port source and states its deltas",()=>{
 const text=readFileSync(new URL('../SOURCES.md',import.meta.url),'utf8');
 assert.match(text,/d6f0e16/);assert.match(text,/http-mcp\/src\/devnet-demo\/operator\.mjs/);
 assert.match(text,/121[–-]149/);assert.match(text,/155[–-]165/);assert.match(text,/adapted port/);
 assert.match(text,/closed.*seller\.json/);assert.match(text,/canonical.*director/i);
});
test('source-only quickstart uses modules available before package activation',async()=>{
 if(existsSync(new URL('../package.json',import.meta.url)))return;
 const text=readme();assert.doesNotMatch(text,/from ['"]@kynesyslabs\/dacs-seller['"]/);assert.doesNotMatch(text,/workspace package is marked `private`/);assert.match(text,/\.\/src\/index\.mjs/);assert.equal(typeof(await import('../src/index.mjs')).startSellerHost,'function');assert.equal(typeof(await import('../src/devnet-demo/buyer-access.mjs')).createOperatorBuyerAccess,'function');
});
test('documented seller checks use the actual direct Node runner and explain incomplete validation',()=>{
 const text=readFileSync(new URL('../ADMISSION.md',import.meta.url),'utf8');assert.match(text,/node --experimental-vm-modules --test --test-concurrency=1 packages\/dacs-seller\/test\/\*\.test\.mjs/);assert.match(text,/npm test[\s\S]{0,150}(TypeScript|Vitest)/);assert.match(text,/blocked[\s\S]{0,300}supersession/i);
});
test('directory and minimum-runtime claims match the portable immediate-directory implementation',()=>{
 const engines=JSON.parse(readFileSync(new URL('../../../package.json',import.meta.url),'utf8')).engines.node;
 const text=readme();assert.doesNotMatch(text,/check every ancestor|22\.13 or later \(`node:sqlite`\)/);assert.match(text,/immediate (store )?directories/);assert.ok(text.includes(`Node.js \`${engines}\``),engines);
});

test('the installed listing publish command refuses with the operation guard code before inspecting an unavailable data directory',t=>{
 const consumer=process.env.DACS_SELLER_SMOKE_DIR;
 assert.ok(consumer,'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
 const app=realpathSync(consumer);assert.equal(staleSetupReason(app),null,'setup must provision these exact sources, lock and runtime');
 const work=realpathSync(mkdtempSync(join(tmpdir(),'TEST-publish-guard-')));t.after(()=>rmSync(work,{recursive:true,force:true}));
 // Its parent does not exist, so any command that inspects the directory first refuses seller_data_directory_unavailable.
 const dataDirectory=join(work,'absent-parent','seller');
 const run=words=>{const child=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',join(app,'node_modules','.bin','dacs-seller'),...words,'--data-dir',dataDirectory],
  {cwd:app,encoding:'utf8',timeout:INSTALLED_RUN_TIMEOUT_MS,env:{PATH:process.env.PATH,TMPDIR:work,NODE_OPTIONS:networkTrapNodeOptions(work)}});return{status:child.status,stdout:child.stdout,stderr:child.stderr,pid:child.pid};};
 const publish=run(['listing','publish']);
 assert.deepEqual({status:publish.status,stdout:publish.stdout,stderr:publish.stderr},{status:1,stdout:'',stderr:'{"code":"kit_operation_guard_off"}\n'});
 assert.deepEqual(networkTrapLogs(work).map(log=>({pid:log.pid,calls:log.calls})),[{pid:publish.pid,calls:[]}],'the refused publish made no node read');
 assert.equal(existsSync(join(work,'absent-parent')),false,'the refused publish wrote no stage record');
 const status=run(['status']);
 assert.equal(status.status,1,status.stderr);assert.equal(JSON.parse(status.stderr).code,'seller_data_directory_unavailable');
});

test("ADMISSION.md describes both producer modes, the absent seller session freshness and the exact G3 label",async()=>{const {readFile}=await import('node:fs/promises');const docs=await readFile(new URL('../ADMISSION.md',import.meta.url),'utf8');assert.match(docs,/counterparty/);assert.match(docs,/tp1-g3-orchestrator/);assert.match(docs,/no seller session freshness/);assert.ok(docs.includes('The seller writes and signs both Vet records as orchestrator (known testnet gap G3); the buyer-written Vet arrives in N1.'));});
test('README describes the W rule, finalized receipts and the exact Listing bundle, and carries the exact G3 label',()=>{
 const docs=readme().replace(/\s+/g,' ');
 for(const part of ['TP-1 G3 orchestrator mode (W)','`vetMode`','`tp1-g3-orchestrator`','only a `finalized` receipt counts','must be exactly the Listing\'s, with no fresh presentation','`vet_mode_mismatch`'])assert.ok(docs.includes(part),part);
 assert.ok(readme().includes('"The seller writes and signs both Vet records as orchestrator (known testnet gap G3); the buyer-written Vet arrives in N1."'));
});
