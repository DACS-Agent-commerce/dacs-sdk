import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openDurableWalletJournal} from '@kynesyslabs/dacs-client/wallet/durable-journal';
import {anchorFixture,signSdkCreate} from './helpers/anchor-isolated-fixture.mjs';
import {readbackFixture} from './helpers/sr2-readback-fixture.mjs';
import {seller,JOB,protocolFixture} from './helpers/protocol-fixture.mjs';
import {fixtureListing} from './fixtures/listings.mjs';
import {canonicalize,contentHash} from '@kynesyslabs/dacs';
import {createDevnetPurchasedReportProducer} from '../src/devnet-demo/deliverable.mjs';
async function world(kind='Listing',options={},journal){
 const f=await anchorFixture({artifactKinds:[kind],journal});
 f.source.binding=async()=>({disposition:'included'});f.source.observeBinding=async()=>({});
 f.controls.request=async request=>{const signed=await signSdkCreate(request.transaction,options);const backend=readbackFixture({signedTransaction:signed,observedAt:1800000000000});for(const edit of backend.state.tx.content.gcr_edits)edit.txhash=options.storedEditHash==='empty'?'':signed.hash;Object.assign(f.controls.reader,backend.adapter);await f.journal.put('demo/wallet/sdk',{stage:'broadcast-started',hash:signed.hash,signedTransaction:signed});return {success:true,data:{hash:signed.hash}};};return f;
}
function listing(extra){const pipeline=fixtureListing(seller).pipeline;pipeline[2].parameters.extra=extra;return {logicalAddress:'dacs1:listing:fixture-report:1',artifact:fixtureListing(seller,{pipeline}),artifactKind:'Listing'};}
for(const [name,extra,accepted] of [ ['list control',Array(3969).fill(0),true],['list edge',Array(3970).fill(0),false],['list max',Array(4096).fill(0),false],... [21,22,24].map(depth=>{let extra=0;for(let i=0;i<depth;i++)extra={nested:extra};return ['depth '+depth,extra,depth===21];})])test('SDK-shaped admission '+name,async()=>{
 const f=await world(),input=listing(extra);
 if(accepted){const result=await f.open().publish(input);assert.equal(result.status,'present');assert.equal(await f.open().verifyReceipt({...input,receipt:result.receipt,signedProjection:result.signedProjection,fresh:true}),'valid');}
 else{for(let run=0;run<2;run++)await assert.rejects(f.open().publish(input),{code:'invalid'});assert.equal(f.captured.length,0);assert.equal(f.journal.rows.size,0);assert.equal(await f.open().hasIntent(input.logicalAddress),false);assert.equal((await f.open().publish(listing(0))).status,'present');}
});
