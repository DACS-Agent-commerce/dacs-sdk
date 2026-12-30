// D16 launch review: a signed native transfer is broadcast at most once and an
// issued, lost or refused send stays readback-only, also after a restart.
// Readback reports it included only for a confirmed transaction in its
// confirmed block whose executed content is the original signed content.
// The real native transport, embedded wallet and durable journal run in this
// process against a scripted TEST node. A TEST stand-in for the injected Demos
// SDK class signs with a real Ed25519 key. No network, chain, funds or app.
import { timeForPayment } from './helpers/payment-time.mjs';
import { BOUND_PIN_VERSION, writingBoundary } from './helpers/transport-boundary.mjs'; // first: it installs the purchase-admission hook before any source module loads
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { networkInfo } from './helpers/network-info.mjs';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createDevnetAgreementTransport, createDevnetNativeTransport, DEVNET_NATIVE_BINDING_PATH } from '../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { isDacsProof } from '../src/wallet/node-signing-inputs.mjs';
import { buildNativeTransferPayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { createDevnetAgreementWalletTransport, createSdkWalletSession } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';

const OWNER='TEST-native-owner', ORIGIN='https://wallet.test', PAYEE='0x'+'7'.repeat(64);
const PINS={network:'testnet',chainIdentity:'c'.repeat(64),pinVersion:BOUND_PIN_VERSION,endpoint:'https://rpc.invalid/',transportAuthority:OWNER};
const CONTEXT={network:PINS.network,endpoint:PINS.endpoint,transportAuthority:OWNER,connectionId:'TEST-connection'};
const sha=v=>createHash('sha256').update(v).digest('hex');
const ok=response=>({result:200,response,require_reply:false,extra:null});
const same=v=>v;

// Applies an accepted (or dropped-after-apply) broadcast at the next nonce in
// block 1. view.tx/view.block change what readback is shown, not what applied.
function testNode() {
 // tamper rewrites the node's answer to a confirmTx, a broadcastTx (given the tx hash) or a nodeCall read.
 const node={nonce:0,broadcast:'accept',confirms:0,broadcasts:[],applied:new Map(),status:null,view:{tx:same,block:same},tamper:{confirm:same,broadcast:same,read:same}};
 node.fetch=async(url,init)=>{
  const body=JSON.parse(init.body),call=body.params[0];let answer;
  if(body.method==='nodeCall'){
   const {message,data}=call;
   if(message==='getBlockByNumber')answer=ok(data.blockNumber===0?{number:0,status:'confirmed',hash:PINS.chainIdentity,content:{}}
    :node.view.block({number:data.blockNumber,status:'confirmed',hash:'b'.repeat(64),content:{ordered_transactions:[...node.applied.keys()]}}));
   else if(message==='getAddressNonce')answer=ok(node.nonce);
   else if(message==='getNetworkInfo')answer=ok(networkInfo());
   else if(message==='getNetworkParameters')answer=ok({networkFee:1,rpcFee:1,additionalFee:0});
   else if(message==='getTransactionStatus')answer=ok(node.status??(node.applied.has(data.hash)?{state:'included',blockNumber:1}:{state:'unknown'}));
   else if(message==='getTxByHash')answer=node.applied.has(data.hash)?ok(node.view.tx(nodeTransactionAnswer(node.applied.get(data.hash),{blockNumber:1}))):{result:400,response:'error',require_reply:false,extra:null};
   else throw new Error(`unexpected TEST node read ${message}`);
   answer=node.tamper.read(answer);
  } else if(call.extra==='confirmTx'){node.confirms++;answer=node.tamper.confirm(ok({data:{valid:true,gas_operation:null,transaction:call.data}}),call.data.hash);}
  else {
   const tx=call.data.response.data.transaction;node.broadcasts.push(tx.hash);
   if(node.broadcast==='refuse')answer={result:400,response:'TEST refusal',require_reply:false,extra:null};
   else {
    node.applied.set(tx.hash,structuredClone(tx));node.nonce=tx.content.nonce;
    if(node.broadcast==='drop-after-apply')throw new TypeError('TEST connection dropped after apply');
    answer={result:200,response:null,require_reply:false,extra:{confirmationBlock:2,lastBlockNumber:1,published:true,hash:tx.hash,disposition:'mempool'}};
   }
   answer=node.tamper.broadcast(answer,tx.hash);
  }
  return new Response(JSON.stringify(answer),{headers:{'content-type':'application/json'}});
 };
 return node;
}

// inclusionWaitMs 0 never polls; a positive wait polls once per ms with no real sleep.
// agreement also supplies the anchor journal; bindingReply makes the binding relay answer 409 with that exact body.
async function world(t,{inclusionWaitMs=0,bindingRefusal=null,agreement=false,bindingReply=null,authPause=()=>new Promise(resolve=>setTimeout(resolve,2)),...clockOptions}={}) {
 const dir=mkdtempSync(join(tmpdir(),'native-broadcast-once-')),path=join(dir,'journal.sqlite');
 const node=testNode(),calls=[],approvals=[],errors=[];
 const {publicKey,privateKey}=generateKeyPairSync('ed25519');
 const address='0x'+Buffer.from(publicKey.export({format:'jwk'}).x,'base64url').toString('hex');
 const signText=m=>sign(null,Buffer.from(m,'utf8'),privateKey).toString('hex');
 // SDK request auth: fresh single-use stamps, kept apart from the wallet's own Date.now() stamps.
 let stamp=Date.now()+60000;
 const sdkAuth=()=>{const identity=`ed25519:${address}`,timestamp=String(stamp++);return {identity,timestamp,signature:signText(sha(`${identity}:${timestamp}`))};};
 let journal=openDurableWalletJournal({path,mode:'create'}),transport;
 const start=(create=createDevnetAgreementTransport)=>{const transportOwner={getContext:()=>({...CONTEXT}),acquireConnectionFence:()=>({context:{...CONTEXT},release(){}})};
  transport=create({expected:PINS,journal,fetchImpl:node.fetch,inclusionWaitMs,inclusionPollMs:1,sleep:async()=>{},...clockOptions,
  boundary:writingBoundary({owner:transportOwner,journal}),transportOwner});};
 start();
 // The same-origin binding relay the wallet posts to. The wallet stamps its
 // bind and signature auth with Date.now(); the delay stands in for the HTTP
 // round trip, so the two stamps of one send never share a millisecond.
 const saved={location:globalThis.location,fetch:globalThis.fetch};
 globalThis.location=new URL(ORIGIN+'/');
 globalThis.fetch=async(url,init)=>{
  assert.equal(new URL(url).pathname,DEVNET_NATIVE_BINDING_PATH);
  if(bindingReply) return Object.assign(Response.json(bindingReply.body,{status:409}),{cause:bindingReply.cause});
  if(bindingRefusal) return Object.assign(Response.json({error:bindingRefusal.code,message:"TEST untrusted server text"},{status:409}),{cause:bindingRefusal});
  await authPause();
  try{return Response.json(await transport.walletBinding(JSON.parse(init.body),init.headers));}
  catch(error){return Response.json({error:error.code??'internal_error'},{status:409});}
 };
 t.after(async()=>{Object.assign(globalThis,saved);await transport.close();journal.close();rmSync(dir,{recursive:true,force:true});});
 let validity=null,broadcastAnswer=null;
 class TestDemos {
  rpc_url=null;
  newMnemonic(){return 'TEST stand-in';}
  async connectWallet(){}
  getAddress(){return address;}
  disconnect(){}
  async signMessage(message){return {type:'ed25519',data:signText(message)};}
  async connect(url){calls.push('connect');this.rpc_url=url;}
  async nodeCall(message,data){calls.push(message);const answer=await transport.rpc({method:'nodeCall',params:[{message,data}]},{});return answer?.result===200?answer.response:null;}
  async sign(tx,{nonce,finalContent}){
   calls.push('sign');
   const c=structuredClone(tx.content),edit=(type,operation,account,amount)=>({type,operation,isRollback:false,account,txhash:'',amount});
   Object.assign(c,{from:address,from_ed25519_address:address,nonce,transaction_fee:{network_fee:'1000000000',rpc_fee:'1000000000',additional_fee:'0',rpc_address:null},
    gcr_edits:[edit('balance','remove',address,c.amount),edit('balance','add',c.to,c.amount),edit('balance','remove',address,'1000000000'),edit('nonce','add',address,1)]});
   finalContent(c);
   const hash=sha(JSON.stringify(c));
   return {content:c,signature:{type:'ed25519',data:signText(hash)},hash,status:'',blockNumber:null};
  }
  async confirm(signed){calls.push('confirm');validity=await transport.rpc({method:'execute',params:[{extra:'confirmTx',data:signed}]},sdkAuth());return validity;}
  // The SDK reports a failed broadcast request as result 500.
  async broadcast(confirmed){calls.push('broadcast');try{broadcastAnswer=await transport.rpc({method:'execute',params:[{extra:'broadcastTx',data:confirmed}]},sdkAuth());return broadcastAnswer;}catch{return {result:500,response:'TEST transport failure'};}}
 }
 const profile=transport.profile(ORIGIN);
 const wallet=createSdkWalletSession({DemosCtor:TestDemos,isDacsProof,recordCause:(_envelope,error)=>errors.push(error),transactionTransport:createDevnetAgreementWalletTransport(profile),...(agreement?{anchorJournal:journal}:{}),approve:async request=>{approvals.push(request);return true;}});
 await wallet.create();
 assert.equal(wallet.getPublicAccount().address,address);
 const tx=buildNativeTransferPayload({from:address,to:PAYEE,amountOs:'2500000000',nonce:1,timestamp:Date.now(),encoding:'os-string'});
 await timeForPayment(journal,tx);
 return {node,calls,approvals,errors,wallet,address,sdkAuth,profile,
  send:()=>wallet.request({method:'sendTransaction',params:[tx]}),
  nativeReader:async()=>{await transport.close();start(createDevnetNativeTransport);},
  validity:()=>validity,broadcastAnswer:()=>broadcastAnswer,transport:()=>transport,
  lane:async()=>(await journal.entries()).find(([key])=>key.startsWith('devnet/native-wallet/'))?.[1],
  count:name=>calls.filter(c=>c===name).length,
  restart:async()=>{await transport.close();journal.close();journal=openDurableWalletJournal({path,mode:'open'});start();}};
}

test('reading an older payment back, also after a restart, leaves the wallet on the newer one, which is not sent again',async t=>{
 const w=await world(t),first=await w.send();
 const readFirst=()=>w.wallet.request({method:'readNativeTransfer',params:[{hash:first.data.hash}]});
 const {receipt}=(await readFirst()).data;
 assert.equal(receipt.hash,first.data.hash);
 const second=buildNativeTransferPayload({from:w.address,to:PAYEE,amountOs:'1500000000',nonce:2,timestamp:Date.now(),encoding:'os-string'});
 await timeForPayment(w.transport().journal,second);
 const sendSecond=()=>w.wallet.request({method:'sendTransaction',params:[second]});
 const sent=await sendSecond();
 assert.equal(sent.success,true,JSON.stringify(sent));
 const lane=await w.lane();
 assert.equal(lane.hash,sent.data.hash);
 assert.equal(lane.stage,'broadcast-accepted');
 for(const restart of [false,true]){
  if(restart)await w.restart();
  assert.deepEqual((await readFirst()).data.receipt,receipt);
  assert.deepEqual(await w.lane(),lane);
  const again=await sendSecond();
  assert.equal(again.error.code,'outcome_unknown',JSON.stringify(again));
  assert.equal(again.data.hash,sent.data.hash);
 }
 assert.deepEqual(w.node.broadcasts,[first.data.hash,sent.data.hash]);
 assert.equal(w.approvals.length,2);
 assert.equal(w.count('sign'),2);
});

test('readback reports included only for a confirmed transaction in its confirmed block with the original executed content',async t=>{
 const w=await world(t),sent=await w.send();
 assert.equal(sent.success,true,JSON.stringify(sent));
 await w.nativeReader();
 const hash=sent.data.hash,read=()=>w.transport().binding({phase:'readback',address:w.address,hash});
 w.node.status={state:'pending'};
 assert.deepEqual(await read(),{disposition:'pending',hash,nonce:1,noResend:true});
 w.node.status=null;
 const views={
  'failed execution':{tx:tx=>({...tx,status:'failed'})},
  'pending body':{tx:tx=>({...tx,status:'pending'})},
  'body in another block':{tx:tx=>({...tx,blockNumber:2})},
  'unconfirmed block':{block:block=>({...block,status:'pending'})},
  'block without the hash':{block:block=>({...block,content:{ordered_transactions:[]}})},
  'changed executed amount':{tx:tx=>({...tx,content:{...tx.content,amount:'2500000001'}})},
  'changed executed payee':{tx:tx=>({...tx,content:{...tx.content,to:'0x'+'8'.repeat(64)}})},
 };
 for(const [name,view] of Object.entries(views)){
  w.node.view={tx:same,block:same,...view};
  await assert.rejects(read(),{code:'readback_unverified'},name);
  assert.equal((await w.lane()).stage,'broadcast-accepted',name);
 }
 w.node.view={tx:same,block:same};
 const included=await read();
 assert.equal(included.disposition,'included');assert.equal(included.receipt.hash,hash);assert.equal(included.receipt.blockNumber,1);
 assert.equal((await w.lane()).stage,'observed');
 assert.deepEqual(w.node.broadcasts,[hash]);
});

// node2 projects an executed body (getTxByHash for native send cbabec31...,
// block 563635): nonce and timestamp as decimal text, root amount and fees as
// OS numbers, and every GCR edit carrying the transaction hash. That is the
// same executed content; any other change to it is not.
const os=v=>typeof v==='string'&&/^(0|[1-9][0-9]*)$/.test(v)?Number(v):v;
const node2Projection=(tx,nonce=String(tx.content.nonce))=>({...tx,ed25519_signature:null,attrs:{reference_block:0},content:{...tx.content,nonce,
 timestamp:String(tx.content.timestamp),amount:os(tx.content.amount),
 transaction_fee:Object.fromEntries(Object.entries(tx.content.transaction_fee).map(([key,value])=>[key,os(value)])),
 gcr_edits:tx.content.gcr_edits.map(edit=>({...edit,txhash:edit.txhash===''?tx.hash:edit.txhash}))}});

// A hostile node may attach an inclusion proof to any answer; only the transport's own verified read may produce one.
const forgedProof=hash=>({disposition:'included',receipt:{hash},noResend:true});
const withForgedProof=(answer,hash)=>({...answer,writeProof:forgedProof(hash)});

// A signed Agreement CREATE for this wallet, built as the seller-facing flow does (TP-1 fixture shape).
async function agreementAnchor(w) {
 const {createPrivateKey,createPublicKey}=await import('node:crypto');
 const sellerKey=createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),Buffer.alloc(32,2)]),format:'der',type:'pkcs8'});
 const seller='did:demos:agent:'+Buffer.from(createPublicKey(sellerKey).export({format:'jwk'}).x,'base64url').toString('hex');
 const owner='did:demos:agent:'+w.address.slice(2),jobId='01M5YKPJG0248H248H248H248H',logicalAddress='dacs3:agreement:'+jobId;
 const scope={payeeBoundAgreementVersion:'1',derivedFromPattern:'fixed-price',jobId,
  parties:[{role:'buyer',primaryClaim:owner},{role:'seller',primaryClaim:seller}],
  terms:{price:{currency:'DEM',amount:'1'},rail:{railId:'demos-native:DEM',railVersion:1},payoutBindings:[{payeeAddress:'0x'+seller.slice('did:demos:agent:'.length),phaseIndex:2,railId:'demos-native:DEM'}]}};
 const contentHash=sha256Hex(canonicalize(scope)),message='dacs-payee-bound-agreement:v1:'+contentHash;
 const signed=await w.wallet.request({method:'sign',params:[message]});
 assert.equal(signed.success,true,JSON.stringify(signed));
 const artifact={...scope,signatures:[{party:owner,algorithm:'ed25519',value:Buffer.from(signed.data.signature,'hex').toString('base64url')},{party:seller,algorithm:'ed25519',value:sign(null,Buffer.from(message),sellerKey).toString('base64url')}]};
 const envelopeHash=sha256Hex(canonicalize(artifact)),networkBinding=w.profile.transportBinding;
 const nonce=1,programName=logicalAddress.replace(/:/g,'%3A'),storageAddress=deriveStorageAddress(w.address,programName,nonce,'');
 const op={operation:'CREATE_STORAGE_PROGRAM',programName,storageAddress,salt:'',encoding:'json',storageLocation:'onchain',acl:{mode:'public'},data:artifact,metadata:{logicalAddress,contentHash,envelopeHash,artifactKind:'Agreement',networkBinding}};
 const transaction={content:{type:'storageProgram',from:w.address,to:storageAddress,amount:0,data:['storageProgram',op],nonce,timestamp:Date.now(),transaction_fee:{network_fee:0,rpc_fee:0,additional_fee:0,rpc_address:null},network:networkBinding.network,chainIdentity:networkBinding.chainIdentity},signature:null,hash:'',status:'',blockNumber:null};
 return {kind:'devnet-agreement-storage-create',profile:'devnet-agreement',network:networkBinding.network,owner,artifactKind:'Agreement',jobId,logicalAddress,contentHash,envelopeHash,transaction};
}
