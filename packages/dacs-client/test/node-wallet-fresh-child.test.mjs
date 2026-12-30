import test from 'node:test';
import { paymentPairWriter } from './helpers/payment-pair-writer.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { childOwnStderr, runFreshChild } from './helpers/fresh-node-child.mjs';
import { mnemonicBytes, networkInfo, scriptedNode } from './helpers/tp1-node-fixture.mjs';
const names = ["a fresh child with no NODE_OPTIONS, loaders or helper imports constructs the source node-wallet entry, imports a generated valid mnemonic, completes an offline native-send and storage-CREATE control, and writes nothing to stdout or stderr, also when preparation fails or answers malformed", "a fresh child speaking a JSON-RPC line protocol on stdout answers a request, makes an offline native send, then answers a second request; every stdout line parses as a frame"];
const fixture = readFileSync(new URL('./helpers/tp1-node-fixture.mjs',import.meta.url),'utf8');
// The child's node by name: each function's own source text, scriptedNode and the networkInfo it calls.
const nodeSource = [networkInfo,scriptedNode].map(String).join('\n');
const recordedReads = readFileSync(new URL('./helpers/tp1-node-recorded-reads.json',import.meta.url),'utf8');
const agreementSource = fixture.slice(fixture.indexOf('export async function agreementRequest')).replace('export ','').replace("'../../src/dacs/wallet-transactions.mjs'",JSON.stringify(new URL('../src/dacs/wallet-transactions.mjs',import.meta.url).href));
const source = `
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { installPurchaseAdmissionHook,loadAdmissionDouble } from ${JSON.stringify(new URL('./helpers/purchase-admission-hook.mjs',import.meta.url).href)};
import { nodeHistoryPage,nodeStorageAnswer,nodeTransactionAnswer } from ${JSON.stringify(new URL('../../../test/helpers/node-transaction-answer.mjs',import.meta.url).href)};
installPurchaseAdmissionHook(); (await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
const api=await import(${JSON.stringify(new URL('../src/wallet/node-wallet-session.mjs',import.meta.url).href)});
const { bindTp1Profile,TP1_APPROVED_IDENTITY_RECORD }=await import(${JSON.stringify(import.meta.resolve('@kynesyslabs/dacs/wire'))});

const {buildNativeTransferPayload}=await import(${JSON.stringify(new URL('../src/dacs/wallet-transactions.mjs',import.meta.url).href)});
const T0=1793102400000,ok=response=>({result:200,response,require_reply:false,extra:null});
const recordedReads=${recordedReads};
${nodeSource}
${agreementSource.replaceAll("'@kynesyslabs/dacs'",JSON.stringify(import.meta.resolve('@kynesyslabs/dacs')))}
const node=scriptedNode(),owner=api.createNodeTransportOwner({endpoint:'https://rpc.example.invalid/',transportAuthority:'vector-authority',fetchImpl:node.fetch});
const binding=await bindTp1Profile({record:TP1_APPROVED_IDENTITY_RECORD,local:owner.local,readAuthority:async scope=>({local:scope.local,chainIdentity:TP1_APPROVED_IDENTITY_RECORD.chainIdentity,provenance:'TEST-child',sessionId:scope.sessionId,participants:[]})});
const { nativeWalletLaneKey } = await import(${JSON.stringify(new URL('../src/wallet/effect-history-public.mjs',import.meta.url).href)});
const records = new Map();
const put = async (key, value) => {
  // The initial intent and its wallet lane are saved together before the transport is called.
  if (value?.stage === 'broadcast-started' && key === 'devnet/native-transfer/' + value.hash
      && value.closing === undefined && value.storageWriteResends === undefined && !(value.storageWriteTries?.count > 0)) {
    assert.equal(value.signedTransaction.hash, value.hash);
    records.set(nativeWalletLaneKey(value.networkBinding, value.signedTransaction.content.from), structuredClone(value));
  }
  records.set(key, structuredClone(value));
};
const journal={get:async k=>records.get(k)??null,put,entries:async()=>[...records],withWalletLock:async(k,work)=>work(),
  withOwnedOrAcquiredLane:async(lane,work)=>work(),appendUnderLock:async(lane,k,v)=>records.set(k,structuredClone(v)),close(){}};
const session=await api.createNodeWalletSession({admission:{binding,currentLocal:owner.currentLocal},owner,journal,key:new Uint8Array(JSON.parse(process.argv[2])),approve:async()=>true,clock:{now:()=>T0},stopped:async()=>false,feeCeilingOs:'50000000000'});
const address=session.wallet.getPublicAccount().address;
if(process.argv[3]==='frames')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:address})+'\\n');
const payment={method:'sendTransaction',params:[buildNativeTransferPayload({from:address,to:'0x'+'2'.repeat(64),amountOs:'2500000000',nonce:1,timestamp:T0,encoding:'os-string'})]};
const before=[node.calls.length,records.size];
const refused=await session.wallet.request(payment);
assert.equal(refused.error?.code,'journal_error');
assert.deepEqual([node.calls.length,records.size],before);
journal.putPaymentPair=(${paymentPairWriter})(records,nativeWalletLaneKey,null);
const send=await session.wallet.request(payment);
assert.equal(send.success,true,JSON.stringify(send));
// Resolve the native lane by authenticated readback before the second effect.
const receipt=await session.wallet.request({method:'readNativeTransfer',params:[{hash:node.broadcasts[0].hash}]});
assert.equal(receipt.data.disposition,'included',JSON.stringify(receipt));
const request=await agreementRequest({session,node});node.mode='drop';await session.wallet.request(request);assert.equal(node.broadcasts.length,2);
for(const malformed of [true,false]){node.intercept=async()=>{if(!malformed)throw new Error('TEST-preparation-failure');return new Response(JSON.stringify(ok(null)),{headers:{'content-type':'application/json'}});};const failed=await session.wallet.request(request);assert.equal(failed.success,false);}
if(process.argv[3]==='frames')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:2,result:true})+'\\n');
writeFileSync('result.json',JSON.stringify({broadcasts:node.broadcasts.length,globals:['window','document','location'].map(k=>typeof globalThis[k])}));
await session.close();journal.close();
`;
for (let i=0;i<names.length;i++) test(names[i],t=>{
 const child=runFreshChild(t,source,[JSON.stringify([...mnemonicBytes()]),i?'frames':'silent']);
 assert.equal(child.status,0,child.stderr);assert.equal(childOwnStderr(child.stderr),'');
 assert.deepEqual(child.result,{broadcasts:2,globals:['undefined','undefined','undefined']});
 if(i)assert.deepEqual(child.stdout.trim().split('\n').map(line=>JSON.parse(line).id),[1,2]);else assert.equal(child.stdout,'');
});
test('a fresh child stays silent when the parent has NODE_USE_ENV_PROXY and a proxy set',t=>{
 const names=['NODE_USE_ENV_PROXY','HTTPS_PROXY'],saved=names.map(name=>process.env[name]);
 t.after(()=>names.forEach((name,i)=>{if(saved[i]===undefined)delete process.env[name];else process.env[name]=saved[i];}));
 Object.assign(process.env,{NODE_USE_ENV_PROXY:'1',HTTPS_PROXY:'http://127.0.0.1:9'});
 const child=runFreshChild(t,"import { writeFileSync } from 'node:fs';writeFileSync('result.json',JSON.stringify(typeof fetch));");
 assert.equal(child.status,0,child.stderr);assert.equal(child.result,'function');
 assert.equal(child.stdout+child.stderr,'');
});
test('the child stderr check forgives only the Node Ed25519 experimental warning and its hint',()=>{
 const warning='(node:2853) ExperimentalWarning: The Ed25519 Web Crypto API algorithm is an experimental feature and might change at any time\n';
 const hint='(Use `node --trace-warnings ...` to show where the warning was created)\n';
 assert.equal(childOwnStderr(warning+hint),'');
 assert.equal(childOwnStderr(warning),'');
 assert.equal(childOwnStderr(warning+hint+'TEST-child-output\n'),'TEST-child-output\n');
 assert.equal(childOwnStderr('(node:1) ExperimentalWarning: Another feature is experimental\n'+hint),'(node:1) ExperimentalWarning: Another feature is experimental\n');
 assert.equal(childOwnStderr('TEST-child-output '+warning),'TEST-child-output '+warning);
});
