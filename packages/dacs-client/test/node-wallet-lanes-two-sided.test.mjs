import { timeForPayment } from './helpers/payment-time.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { rmSync } from 'node:fs';
import { runFreshChild } from './helpers/fresh-node-child.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { api, finalization, world, mnemonicBytes, setPurchaseAdmission, T0 } from './helpers/tp1-node-fixture.mjs';
import { causeChain } from './helpers/node-wallet-signing-spy.mjs';

test("a confirmation the node never answered is asked again for the same request, also after a restart, and an accepted answer then sends once", async t => {
const w=await world(t); w.node.mode='confirm-lost'; const first=await w.send(); assert.equal(first.error.code,'upstream_unavailable',JSON.stringify(first)); assert.equal(w.node.broadcasts.length,0);
await w.restart(); await timeForPayment(w.journal(), w.request.params[0]); w.node.mode='accept'; const sent=await w.send(); assert.equal(sent.success,true,JSON.stringify(sent)); assert.equal(w.node.broadcasts.length,1);
});

async function crashAndRestart(t, cut) {
 const source=`
 import {writeFileSync} from 'node:fs';
 import {world} from ${JSON.stringify(new URL('./helpers/tp1-node-fixture.mjs',import.meta.url).href)};
 import {nativeWalletLaneKey} from ${JSON.stringify(new URL('../src/wallet/effect-history.mjs',import.meta.url).href)};
 const cut=process.argv[2];
 const w=await world({after(){}},{journalWrap:journal=>({...journal,put:async(key,value)=>{
  if(key.startsWith('devnet/native-transfer/')&&value.stage==='broadcast-started'){
   if(cut==='after-hash-intent')await journal.put(key,value);
   else await journal.put(nativeWalletLaneKey(value.networkBinding,value.signedTransaction.content.from),value);
   process.kill(process.pid,'SIGKILL');
  }
  return journal.put(key,value);
 }})});
 writeFileSync('result.json',JSON.stringify({path:w.path,request:w.request}));
 await w.send();
 `;
 const child=runFreshChild(t,source,[cut]);assert.equal(child.status,null);assert.ok(child.result?.path,child.stderr);
 const {path,request}=child.result;t.after(()=>rmSync(dirname(path),{recursive:true,force:true}));
 const journal=openDurableWalletJournal({path,mode:'open'});t.after(()=>journal.close());
 const before=(await journal.entries()).find(([key])=>key.startsWith('devnet/native-wallet/'))[1];
 assert.equal(before.stage,'broadcast-started');
 const intents=(await journal.entries()).filter(([key])=>key.startsWith('devnet/native-transfer/'));
 assert.equal(intents.length,cut==='after-hash-intent'?1:0);
 const calls=[];const owner=api.createNodeTransportOwner({endpoint:'https://rpc.example.invalid/',transportAuthority:'vector-authority',fetchImpl:async(url,init)=>{
  const body=JSON.parse(init.body);calls.push(body); const message=body.params[0].message;
  if(message==='getBlockByNumber')return new Response(JSON.stringify({result:200,response:{number:0,status:'confirmed',hash:binding.profile.chainIdentity},require_reply:false,extra:null}),{headers:{'content-type':'application/json'}});
  if(message==='getTransactionStatus')return new Response(JSON.stringify({result:200,response:{state:'unknown'},require_reply:false,extra:null}),{headers:{'content-type':'application/json'}});
  return new Response(JSON.stringify({result:400,response:'error',require_reply:false,extra:null}),{headers:{'content-type':'application/json'}});
 }});t.after(()=>owner.close());
 const {binding}=await bindFixture({local:owner.currentLocal()});setPurchaseAdmission('testnet-tp1');t.after(()=>setPurchaseAdmission('held'));
 const session=await api.createNodeWalletSession({owner,journal,admission:{binding,currentLocal:owner.currentLocal},key:mnemonicBytes(),clock:{now:()=>T0},approve:async()=>true,...finalization});t.after(()=>session.close());
 assert.equal(calls.length,0,'restart alone sends nothing');
 const read=await session.wallet.request({method:'readNativeTransfer',params:[{hash:before.hash}]});assert.equal(read.success,true,JSON.stringify(read));assert.equal(read.data.noResend,true,JSON.stringify(read));
 const result=await session.wallet.request(request);assert.equal(result.error.code,'outcome_unknown');
 assert.ok(calls.every(body=>body.method==='nodeCall'));
 assert.deepEqual((await journal.entries()).find(([key])=>key.startsWith('devnet/native-wallet/'))[1].signedTransaction,before.signedTransaction);
}

test('restart after each confirmation classification preserves refusal versus unknown', async t => {
for(const [mode,code] of [['confirm-refuse','confirm_rejected'],['confirm-lost','upstream_unavailable']]) {
  const w=await world(t); w.node.mode=mode; const first=await w.send(); assert.equal(first.error.code,code,JSON.stringify(first));
  await w.restart(); assert.equal(w.node.broadcasts.length,0,'a restart sends nothing by itself');
  await timeForPayment(w.journal(), w.request.params[0]);
  const again=await w.send(); assert.equal(again.error.code,code,'the class is recomputed from the node answer, never advanced to a send'); assert.equal(w.node.broadcasts.length,0);
}
});
