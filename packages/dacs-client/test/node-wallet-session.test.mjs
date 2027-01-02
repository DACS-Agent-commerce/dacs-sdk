import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { ed25519Verify, publicKeyFromRaw, signedBytes } from '@kynesyslabs/dacs/crypto';
import { purchaseApprovalChallengeText } from '../src/host/purchase-challenges.mjs';
import { runFreshChild } from './helpers/fresh-node-child.mjs';
import { api, finalization, world, mnemonicBytes, setPurchaseAdmission } from './helpers/tp1-node-fixture.mjs';
import { causeChain, spiedWorld } from './helpers/node-wallet-signing-spy.mjs';
import { finalizedWorld } from './helpers/finalized-node-world.mjs';
import { ownNetwork } from './helpers/own-network.mjs';
import { claimForAddress } from '../src/signatures.mjs';
import { boundJournalId } from '../src/wallet/journal-identity.mjs';
const refusal = code => error => error.code === code || error.message === code;

test('a fresh wallet connection identifies only its own buyer and durable journal', async t => {
  const first = await finalizedWorld(t);
  const { binding, wallet } = await first.build();
  const buyer = claimForAddress(wallet.getPublicAccount().address);
  const id = boundJournalId(binding, first.journal, buyer);
  assert.equal(id, first.journal.journalId);
  const reopened = await first.restart();
  const current = reopened.session.binding;
  assert.notEqual(current.local.connectionId, binding.local.connectionId);
  assert.equal(boundJournalId(current, reopened.journal, buyer), id);
  assert.equal(boundJournalId(current, reopened.journal, 'another-buyer'), null);
  assert.equal(boundJournalId(binding, reopened.journal, buyer), null);
  assert.equal(boundJournalId({ ...current }, reopened.journal, buyer), null);
  const other = await finalizedWorld(t);
  assert.equal(boundJournalId(current, other.journal, buyer), null);
});

test("admitted through the test seam, a native send signs once, confirms once and broadcasts once on the scripted TP-1 node", async t => {
const w = await world(t);const {Demos}=await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();const original=Demos.prototype.sign;let signs=0;t.mock.method(Demos.prototype,'sign',function(...args){signs++;return Reflect.apply(original,this,args);}); const result = await w.send();assert.equal(signs,1); assert.equal(result.success, true, JSON.stringify(result)); assert.equal(w.node.confirms.length, 1); assert.equal(w.node.broadcasts.length, 1); assert.deepEqual(w.node.confirms[0], w.node.broadcasts[0]);
});

test("with window, document and location absent, the public factory builds both profile helpers and the session from one fixed descriptor origin, and no request is addressed to that origin", async t => {
const w = await world(t); const {createDevnetNativeWalletTransport,createDevnetAgreementWalletTransport}=await import('../src/public/portal/embedded-wallet/sdk-provider.mjs'); const relayOrigin='https://node-wallet.invalid'; const descriptor={network:'demos-testnet',rpcUrl:relayOrigin+'/portal/api/devnet-native-wallet-rpc',bindingUrl:relayOrigin+'/portal/api/devnet-native-wallet-binding'}; assert.ok(createDevnetNativeWalletTransport({...descriptor,profile:'devnet-native'},{relayOrigin})); assert.ok(createDevnetAgreementWalletTransport({...descriptor,profile:'devnet-agreement',transportBinding:w.session.wallet.getWriteProfile().transportBinding},{relayOrigin})); for (const key of ['window','document','location']) assert.equal(typeof globalThis[key], 'undefined'); assert.ok(w.session.wallet.getWriteProfile()); const sent = await w.send(); assert.equal(sent.success, true, JSON.stringify(sent)); assert.ok(w.node.calls.every(row => row.url === w.owner.local.endpoint && row.redirect === 'error'));
});

const heightReadError = new Error('test height read interrupted');
for (const [name, reply, accepted] of [
  ['accepts a successful reply', { result: 200, response: 1, require_reply: false, extra: null }, true],
  ['accepts height zero', { result: 200, response: 0 }, true],
  ['refuses a failed status', { result: 500, response: 1 }, false],
  ['refuses a different numeric status', { result: 201, response: 1 }, false],
  ['refuses a missing status', { response: 1 }, false],
  ['refuses a string status', { result: '200', response: 1 }, false],
  ['preserves a transport failure', heightReadError, false],
]) {
  const readsHeight = async (t, reply, options) => {
    const { Demos } = await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();
    // Run the real SDK sign path up to the key operation, without a private key or signature.
    const sign = t.mock.fn(() => assert.fail('unexpected signature'));
    let sdk;
    t.mock.method(Demos.prototype, 'connectWallet', function () {
      sdk = this;
      const identity = { publicKey: new Uint8Array(32).fill(1) };
      this.crypto = { ed25519KeyPair: identity, getIdentity: async () => identity, sign };
    });
    const w = await world(t, options);
    await sdk.connect('https://node-wallet.invalid/portal/api/devnet-native-wallet-rpc');
    let reads = 0;
    w.node.intercept = ({ body }) => {
      if (body?.method !== 'nodeCall' || body.params[0].message !== 'getLastBlockNumber') return null;
      reads++;
      if (reply === heightReadError) throw heightReadError;
      return Response.json(reply);
    };
    const stop = new Error('test stopped before signing');
    const finalContent = t.mock.fn(() => { throw stop; });
    const pending = sdk.sign(w.request.params[0], { nonce: 1, finalContent });
    if (accepted) {
      await assert.rejects(pending, error => error.cause === stop);
      assert.equal(finalContent.mock.calls[0].arguments[0].reference_block, reply.response);
    } else {
      await assert.rejects(pending, error => {
        assert.equal(error.code, 'node_wallet_rpc_failed');
        assert.equal(error.stage, 'dispatched_no_ack');
        if (reply === heightReadError) assert.ok(causeChain(error).includes(heightReadError));
        else assert.equal(error.cause.code, 'node_wallet_rpc_invalid');
        return true;
      });
      assert.equal(finalContent.mock.callCount(), 0);
    }
    assert.equal(reads, 1);
    assert.equal(sign.mock.callCount(), 0);
    assert.equal(w.node.calls.some(row => row.body?.method === 'execute'), false);
  };
  test('final height read ' + name + ' before signing', t => readsHeight(t, reply));
  test('final height read ' + name + ' before signing under a network profile', async t => {
    const own = await ownNetwork(t);
    // A profile takes a successful answer only with all members of a node reply.
    await own.run(() => readsHeight(t, accepted ? { require_reply: false, extra: null, ...reply } : reply, { own }));
  });
}

test("with relayOrigin absent, readTransport, both profile helpers and the anchor plan still compare with globalThis.location", async () => {
const source = readFileSync(new URL('../src/public/portal/embedded-wallet/sdk-provider.mjs', import.meta.url), 'utf8').replace(/^export /gm, '');
const origin = 'https://browser.example.invalid';
const context = { URL, TextEncoder, location: { origin } };
runInNewContext(source + `; globalThis.check = () => {
 const profile = { profile: DEVNET_NATIVE_TRANSPORT_PROFILE, network: 'testnet', rpcUrl: location.origin + '/portal/api/devnet-native-wallet-rpc', bindingUrl: location.origin + '/portal/api/devnet-native-wallet-binding' };
 const transportBinding={source:'devnet-agreement-transport/v1',bindingVersion:'dacs-demos-network-binding/v1',bindingId:'a'.repeat(64),network:'testnet',chainIdentity:'b'.repeat(64),pinVersion:'TEST-origin',endpoint:'https://rpc.example.invalid/',transportAuthority:'vector-authority'};
 const agreement={...profile,profile:DEVNET_AGREEMENT_TRANSPORT_PROFILE,transportBinding};
 const wallet=createSdkWalletSession({DemosCtor:class {},transactionTransport:agreement});
 return readTransport(profile).rpcUrl === createDevnetNativeWalletTransport(profile).rpcUrl && createDevnetAgreementWalletTransport(agreement).rpcUrl===profile.rpcUrl && wallet.getWriteProfile().profile===DEVNET_AGREEMENT_TRANSPORT_PROFILE && readTransport({...profile, rpcUrl:'https://other.invalid/portal/api/devnet-native-wallet-rpc'}) === null;
}; globalThis.anchorCheck=async(origin)=>{const transport={rpcUrl:origin+'/portal/api/devnet-native-wallet-rpc'}; try{await devnetAgreementAnchorPlan({},'',transport);}catch(error){return error.code;}};`, context);
assert.equal(context.check(), true);assert.equal(await context.anchorCheck(origin),'invalid_params');assert.equal(await context.anchorCheck('https://other.invalid'),'unsupported');
assert.match(source, /devnetAgreementAnchorPlan\(request, address, transport, relayOrigin/);
});
const agreementDescriptor=(relayOrigin,endpoint)=>({profile:'devnet-agreement',network:'testnet',rpcUrl:relayOrigin+'/portal/api/devnet-native-wallet-rpc',bindingUrl:relayOrigin+'/portal/api/devnet-native-wallet-binding',transportBinding:{source:'devnet-agreement-transport/v1',bindingVersion:'dacs-demos-network-binding/v1',bindingId:'a'.repeat(64),network:'testnet',chainIdentity:'b'.repeat(64),pinVersion:'TEST-origin',endpoint,transportAuthority:'vector-authority'}});
test("an Agreement transport binding is accepted only with an https root, with no credentials, path, query or fragment, as its endpoint", async () => {
const {createDevnetAgreementWalletTransport}=await import('../src/public/portal/embedded-wallet/sdk-provider.mjs'); const relayOrigin='https://node-wallet.invalid';
const descriptor=endpoint=>agreementDescriptor(relayOrigin,endpoint);
assert.ok(createDevnetAgreementWalletTransport(descriptor('https://rpc.example.invalid/'),{relayOrigin}));
for(const endpoint of ['https://rpc.example.invalid/rpc?token=x','https://rpc.example.invalid/rpc','https://rpc.example.invalid/?q=1','https://rpc.example.invalid/?','https://rpc.example.invalid/#f','https://rpc.example.invalid/#','https://user:pass@rpc.example.invalid/','https://@rpc.example.invalid/','https://rpc.example.invalid\\rpc/','https://rpc.example.invalid','https://',' https://rpc.example.invalid/','http://rpc.example.invalid/','http://RPC.example.invalid/',42,null]) assert.throws(()=>createDevnetAgreementWalletTransport(descriptor(endpoint),{relayOrigin}),{code:'held_for_review'},String(endpoint));
});
test("an Agreement transport binding accepts an https root whose host has capital letters and keeps the endpoint as written", async () => {
const {createDevnetAgreementWalletTransport}=await import('../src/public/portal/embedded-wallet/sdk-provider.mjs'); const relayOrigin='https://node-wallet.invalid';
for(const endpoint of ['https://RPC.Example.invalid/','https://rpc.example.INVALID/']){const transport=createDevnetAgreementWalletTransport(agreementDescriptor(relayOrigin,endpoint),{relayOrigin});assert.equal(transport.transportBinding.endpoint,endpoint);}
});

test("held, every write request rejects profile_not_admitted with signer 0 and node calls 0", async t => {
const w = await world(t, {held:true});const {Demos}=await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();let signs=0;for(const name of ['sign','signMessage'])t.mock.method(Demos.prototype,name,async()=>{signs++;throw new Error('TEST-held-signer-called');}); for (const method of ['sendTransaction','sign','signMessage','signTransaction','registerIdentity','getWeb2IdentityProofPayload','anchorAgreement']) { const pending = w.session.wallet.request(method==='sendTransaction'?w.request:{method,params:method==='sign'?['TEST-held']:[]}); assert.ok(pending instanceof Promise); await assert.rejects(pending, refusal('profile_not_admitted')); } assert.equal(w.node.calls.length, 0); assert.equal((await w.journal().entries()).length, 0);assert.equal(signs,0);
});

test("held, getPublicAccount, getWriteProfile, isLocked and lock keep their signatures", async t => {
const w = await world(t, {held:true}); assert.equal(typeof w.session.wallet.getPublicAccount().address, 'string'); assert.equal(typeof w.session.wallet.getWriteProfile(), 'object'); assert.equal(w.session.wallet.isLocked(), false); assert.equal(w.session.wallet.lock(), undefined); assert.equal(w.session.wallet.isLocked(), true);
});

test("construction without admission throws admission_required, imports no demosdk and opens no journal", async t => {
const key = mnemonicBytes(); await assert.rejects(api.createNodeWalletSession({key}), refusal('admission_required')); assert.ok(key.every(v => v === 0));
const child=runFreshChild(t,`
 import {writeFileSync} from 'node:fs';import {registerHooks} from 'node:module';
 const api=await import(${JSON.stringify(new URL('../src/wallet/node-wallet-session.mjs',import.meta.url).href)});
 let imports=0,opens=0;registerHooks({resolve(specifier,context,next){if(/demosdk|demos-loader|demos-quiet-hooks/.test(specifier))imports++;return next(specifier,context);}});
 const key=new Uint8Array(JSON.parse(process.argv[2])),journal={get(){opens++;},put(){opens++;},entries(){opens++;},withWalletLock(){opens++;}};
 try{await api.createNodeWalletSession({key,journal});}catch(error){writeFileSync('result.json',JSON.stringify({code:error.message,imports,opens,zero:key.every(v=>v===0)}));}
`,[JSON.stringify([...mnemonicBytes()])]);
assert.equal(child.status,0,child.stderr);assert.deepEqual(child.result,{code:'admission_required',imports:0,opens:0,zero:true});

});

test("options carrying profile, record, identityRecord or actionsAdmitted throw admission_input_untrusted", async t => {
const w = await world(t); for (const name of ['profile','record','identityRecord','actionsAdmitted']) { const key=mnemonicBytes(); await assert.rejects(api.createNodeWalletSession({admission:w.admission,key,[name]:{}}), refusal('admission_input_untrusted')); assert.ok(key.every(v=>v===0)); } assert.equal(w.node.calls.length,0);
});

test("runtime floor refuses v22.22.1 and v24.14.0 before any file opens and admits v22.22.2 and v24.15.0", async t => {
const original = Object.getOwnPropertyDescriptor(process,'version'); t.after(()=>Object.defineProperty(process,'version',original));
const w = await world(t); for (const version of ['v22.22.1','v24.14.0','v22.22.2','v24.15.0']) {
 Object.defineProperty(process,'version',{value:version,configurable:true}); const key=mnemonicBytes();
 const construction = api.createNodeWalletSession({admission:w.admission,owner:w.owner,journal:w.journal(),approve:async()=>true,clock:w.clock,key,...finalization});
 if(version==='v22.22.1'||version==='v24.14.0')await assert.rejects(construction,refusal('runtime_unsupported'));
 else { const session=await construction;assert.equal(session.wallet.isLocked(),false);await session.close(); }
 assert.ok(key.every(v=>v===0)); }
});

test("a copied binding, another connectionId or a throwing currentLocal refuses before signing", async t => {
const w=await world(t); const { wallet }=w.session;
const current=w.admission.currentLocal; w.admission.currentLocal=()=>{throw new Error('TEST-local');};
// Use a fresh wallet wrapper so the constructor captures each hostile admission.
for(const admission of [{binding:structuredClone(w.admission.binding),currentLocal:current},{binding:w.admission.binding,currentLocal:()=>({...current(),connectionId:'TEST-other'})},{binding:w.admission.binding,currentLocal:w.admission.currentLocal}]) {
 const s=await api.createNodeWalletSession({admission,owner:w.owner,journal:w.journal(),key:mnemonicBytes(),approve:async()=>true,clock:w.clock,...finalization});
 await assert.rejects(s.wallet.request(w.request),refusal('profile_not_admitted')); s.wallet.lock(); }
assert.equal(w.node.confirms.length,0); assert.equal(wallet.isLocked(),false);
});

test("authority reader stalls past 10,000 ms or rejects E; the refusal keeps its cause and signer calls are 0", async t => {
const w=await world(t); const failure=new Error('TEST-reader'); w.authority.state.failure=failure;
await assert.rejects(w.send(),error=>error.cause===failure); w.authority.state.failure=null;
t.mock.timers.enable({apis:['setTimeout']}); w.authority.state.gate=()=>new Promise(()=>{});
const pending=w.send(); await new Promise(setImmediate); t.mock.timers.tick(10000);
await assert.rejects(pending,error=>error.cause?.code==='tp1_authority_timeout'); assert.equal(w.node.calls.length,0);
});

test("hold flips or currentLocal changes at a barrier inside the binding check; signer 0", async t => {
for (const change of ['hold', 'local']) {
 let current;
 const w = await world(t, {ownerWrap: owner => { current = owner.currentLocal(); return {...owner,currentLocal:()=>current}; }});
 let resolve; w.authority.state.gate=()=>new Promise(r=>{resolve=r;});
 const pending=w.send(); await new Promise(setImmediate);
 if(change==='hold')setPurchaseAdmission('held'); else current={...current,connectionId:'TEST-changed'};
 resolve(); await assert.rejects(pending,refusal('profile_not_admitted')); assert.equal(w.node.calls.length,0);
}
});

test("the key bytes are zero-filled after import and on every construction failure", async t => {
const w=await world(t), copies=[], keyLength=mnemonicBytes().length;
const copy=Uint8Array.from;
t.mock.method(Uint8Array,'from',function(value,...args){const result=Reflect.apply(copy,this,[value,...args]);if(value instanceof Uint8Array && value.length===keyLength)copies.push(result);return result;});
const key=mnemonicBytes(); const s=await api.createNodeWalletSession({admission:w.admission,owner:w.owner,journal:w.journal(),key,approve:async()=>true,clock:w.clock,...finalization});
assert.ok(key.every(v=>v===0)); s.wallet.lock(); t.after(()=>s.close());
// The pins and the route are checked before the key is copied. The last of these fails right after the copy.
for(const options of [{},{admission:w.admission,owner:{}},{admission:w.admission,owner:w.owner,journal:w.journal(),clock:w.clock,...finalization,qualify(){}}]){const key=mnemonicBytes();await assert.rejects(api.createNodeWalletSession({...options,key}));assert.ok(key.every(v=>v===0));}
const {Demos}=await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();
const failure=new Error('TEST-connect-import-failed');t.mock.method(Demos.prototype,'connectWallet',async()=>{throw failure;});
const failedKey=mnemonicBytes();await assert.rejects(api.createNodeWalletSession({admission:w.admission,owner:w.owner,journal:w.journal(),key:failedKey,clock:w.clock,...finalization}),error=>error===failure);
assert.ok(failedKey.every(v=>v===0));assert.ok(copies.length>=3);for(const bytes of copies)assert.ok(bytes.every(v=>v===0));
});

test("an invalid mnemonic refuses invalid_mnemonic before connectWallet is called and every key byte copy is zero-filled", async t => {
const w=await world(t);const {Demos}=await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();let connects=0;t.mock.method(Demos.prototype,'connectWallet',async()=>{connects++;throw new Error('TEST-invalid-connect');}); for (const key of [new TextEncoder().encode('TEST invalid mnemonic'),Uint8Array.of(255)]) { await assert.rejects(api.createNodeWalletSession({admission:w.admission,owner:w.owner,journal:w.journal(),key,clock:w.clock,...finalization}),refusal('invalid_mnemonic')); assert.ok(key.every(v=>v===0)); assert.equal(w.node.calls.length,0);assert.equal(connects,0); }
});

test("an http endpoint, an endpoint with a path or credentials, or a non-canonical origin is refused by the owner", async () => {
for(const endpoint of ['http://rpc.invalid/','https://rpc.invalid/path','https://user:pass@rpc.invalid/','https://RPC.invalid/','https://rpc.invalid','https://rpc.invalid/?q=1']) assert.throws(()=>api.createNodeTransportOwner({endpoint,transportAuthority:'vector-authority',fetchImpl:()=>{}}));
});

test('owner fences queue, release once and reject waiters after close; fetch stays at the bound origin', async () => {
 const calls=[]; const owner=api.createNodeTransportOwner({endpoint:'https://rpc.example.invalid/',transportAuthority:'vector-authority',fetchImpl:(url,init)=>calls.push({url,init})});
 const first=await owner.acquireConnectionFence({address:'TEST-first'}); let acquired=false;
 const second=owner.acquireConnectionFence({address:'TEST-second'}).then(lease=>{acquired=true;return lease;});
 await new Promise(setImmediate); assert.equal(acquired,false); first.release(); first.release(); const lease=await second;
 assert.deepEqual(lease.context,owner.getContext()); owner.fetchImpl(owner.local.endpoint,{redirect:'follow'});assert.equal(calls[0].init.redirect,'error');
 assert.throws(()=>owner.fetchImpl('https://other.invalid/',{}),refusal('transport_mismatch')); for(const transportAuthority of ['', 'vector-authority\n', 'x'.repeat(161)]) assert.throws(()=>api.createNodeTransportOwner({endpoint:owner.local.endpoint,transportAuthority}),refusal('transport_mismatch')); const third=owner.acquireConnectionFence(); owner.close();
 await assert.rejects(third,refusal('transport_closed')); assert.throws(()=>owner.currentLocal(),refusal('transport_closed')); lease.release();
});
test('walletFactory stays synchronous, shares the identity and hold, and uses the selected anchor journal', async t => {
 const w=await world(t);const selected=[];const journal={...w.journal(),get:async k=>{selected.push(k);return w.journal().get(k);}};
 const wallet=w.session.walletFactory({anchorJournal:journal});assert.equal(wallet instanceof Promise,false);assert.deepEqual(wallet.getPublicAccount(),w.session.wallet.getPublicAccount());
 const {agreementRequest}=await import('./helpers/tp1-node-fixture.mjs');w.node.mode='drop';await wallet.request(await agreementRequest(w));assert.ok(selected.length>0);const reads=selected.length;
 setPurchaseAdmission('held');await assert.rejects(wallet.request(w.request),refusal('profile_not_admitted'));assert.equal(selected.length,reads);
 wallet.lock();assert.equal(w.session.wallet.isLocked(),true);
});

test('a failed SDK load zeroes key before any wallet or journal is constructed', async t => {
 const key=mnemonicBytes(),phrase=new TextDecoder().decode(key),serialized=JSON.stringify([...key]);
 const child=runFreshChild(t,`
  import {writeFileSync} from 'node:fs';
  import {registerHooks} from 'node:module';
  const api=await import(${JSON.stringify(new URL('../src/wallet/node-wallet-session.mjs',import.meta.url).href)});
  const {LOCAL,bindFixture}=await import(${JSON.stringify(new URL('./fixtures/tp1-authority-reader.mjs',import.meta.url).href)});
  const key=new Uint8Array(JSON.parse(process.argv[2]));let opens=0;
  // The pins and the route are checked before the SDK is loaded, so the owner and its binding are real.
  const owner=api.createNodeTransportOwner({endpoint:LOCAL.endpoint,transportAuthority:LOCAL.transportAuthority,fetchImpl(){opens++;throw new Error('TEST-no-request');}});
  const {binding}=await bindFixture({local:owner.currentLocal()});
  const failure=new Error('TEST-load-refused');
  registerHooks({resolve(specifier,context,next){if(specifier==='@kynesyslabs/demosdk/websdk')throw failure;return next(specifier,context);}});
  const journal={get(){opens++;},put(){opens++;},withWalletLock(){opens++;},entries(){opens++;}};
  try{await api.createNodeWalletSession({admission:{binding,currentLocal:owner.currentLocal},owner,journal,key});}
  catch(error){writeFileSync('result.json',JSON.stringify({same:error===failure,zero:key.every(v=>v===0),opens}));}
 `,[serialized]);
 assert.equal(child.status,0,child.stderr);assert.equal(child.stdout,'');
 // Node may print its own warnings on stderr; only key material or the load error must never appear there.
 for(const secret of [phrase,serialized,serialized.slice(1,-1),'TEST-load-refused'])assert.equal(child.stderr.includes(secret),false,'the child stderr carries key material or the load error');
 assert.deepEqual(child.result,{same:true,zero:true,opens:0});
});

test('construction snapshots admission and the consumed key before its first await and for later wallet views', async t => {
 const w=await world(t),key=mnemonicBytes(),replacement=mnemonicBytes();
 const options={admission:w.admission,owner:w.owner,journal:w.journal(),key,approve:async()=>true,clock:w.clock,...finalization};
 const pending=api.createNodeWalletSession(options);options.key=replacement;
 options.admission={binding:structuredClone(w.admission.binding),currentLocal:w.admission.currentLocal};
 const session=await pending;t.after(()=>session.close());assert.ok(key.every(value=>value===0));
 const wallet=session.walletFactory({anchorJournal:w.journal()});
 assert.equal((await wallet.request({method:'sign',params:['TEST-snapshot']})).success,true);
 assert.ok(replacement.some(value=>value!==0),'the replacement buffer was not consumed');replacement.fill(0);
});

const TRANSACTION_SHAPED_HASH = 'ab'.repeat(32);
const generalSign = (w, message) => w.session.wallet.request({ method: 'sign', params: [message] });

test('purchase hosts with reserved prefixes reach approval and sign the exact challenge', async t => {
  const approvals = [];
  const w = await world(t, { sessionOptions: { approve: request => { approvals.push(request.message); return true; } } });
  const address = w.session.wallet.getPublicAccount().address;
  const key = publicKeyFromRaw(Buffer.from(address.slice(2), 'hex'));
  for (const origin of ['https://dacs-buyer.example', 'https://demos-web2:8080', 'https://l2ps-im:3000', 'https://l2ps-settlement:9000']) {
    const message = purchaseApprovalChallengeText({
      origin, purpose: 'approve-purchase', address, binding: { account: `local:${address}` },
      nonce: 'n', issuedAt: new Date(0).toISOString(), expiresAt: new Date(60000).toISOString(),
    });
    const result = await generalSign(w, message);
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(approvals.splice(0), [message]);
    assert.equal(message.split('\n')[0], `${origin} requests a DACS wallet signature`);
    assert.ok(ed25519Verify(Buffer.from(message), Buffer.from(result.data.signature, 'hex'), key));
  }
});

test('the wallet signs the approved Agreement, VerifyResult and bundle presentation bytes exactly', async t => {
  const approvals = [];
  const w = await world(t, { sessionOptions: { approve: request => { approvals.push(request.message); return true; } } });
  const address = w.session.wallet.getPublicAccount().address;
  const key = publicKeyFromRaw(Buffer.from(address.slice(2), 'hex'));
  for (const domain of ['dacs-agreement:v1:', 'dacs-verifyresult:v1:', 'dacs-bundle-presentation:v1:']) {
    const bytes = signedBytes(domain, 'ab'.repeat(32));
    const message = Buffer.from(bytes).toString('utf8');
    const result = await generalSign(w, message);
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(approvals.splice(0), [message]);
    assert.ok(ed25519Verify(bytes, Buffer.from(result.data.signature, 'hex'), key));
  }
});

test('Agreement signing requires approval and respects a stop before the signer runs', async t => {
  let stopped = false;
  const approvals = [];
  const w = await spiedWorld(t, { sessionOptions: {
    approve({ message }) {
      approvals.push(message);
      if (approvals.length === 1) return false;
      stopped = true;
      return true;
    },
    stopped: () => stopped,
  } });
  const message = 'dacs-agreement:v1:' + 'ab'.repeat(32);
  const declined = await generalSign(w, message);
  assert.equal(declined.error?.code, 'user_rejected');
  assert.equal(declined.data, null);
  const halted = await generalSign(w, message);
  assert.equal(halted.data, null);
  assert.ok(causeChain(w.session.internalCauseOf(halted)).some(error => error.code === 'writes_stopped'));
  assert.deepEqual(approvals, [message, message]);
  assert.deepEqual(w.innerSigns, []);
});

test('unsupported DACS domains and malformed Agreement or VerifyResult messages never reach approval', async t => {
  const approvals = [];
  const w = await spiedWorld(t, { sessionOptions: { approve: request => { approvals.push(request.message); return true; } } });
  const hash = 'a'.repeat(64);
  for (const message of [
    'dacs-unknown:v1:' + hash, 'dacs-verifyresult:v1:' + hash.slice(1),
    'dacs-agreement:v2:' + hash, 'dacs-agreement:v1:' + hash.slice(1),
    'dacs-agreement:v1:' + hash.toUpperCase(), 'dacs-agreement:v1:' + hash + '\n',
  ]) {
    const result = await generalSign(w, message);
    assert.equal(result.error?.code, 'unsupported');
    assert.equal(result.data, null);
  }
  assert.deepEqual(approvals, []);
  assert.deepEqual(w.innerSigns, []);
});

test('the refusal of a write without a transport names the method and no Demos SDK version', async () => {
  const { createSdkWalletSession } = await import('../src/public/portal/embedded-wallet/sdk-provider.mjs');
  const { error } = await createSdkWalletSession({ DemosCtor: class {} }).request({ method: 'sendTransaction', params: [] });
  assert.equal(error.code, 'not_configured');
  assert.match(error.message, /^sendTransaction is not available in the embedded wallet: the Demos SDK sends it/);
  assert.doesNotMatch(error.message, /\d+\.\d+/);
});

test('a parameterless Web2 proof is unsupported even with an identities provider and never reaches approval', async () => {
  const { createSdkWalletSession } = await import('../src/public/portal/embedded-wallet/sdk-provider.mjs');
  const { Demos, validateMnemonic } = await (await import('../src/wallet/node-demos-loading.mjs')).loadNodeDemos();
  const calls = [];
  const wallet = createSdkWalletSession({
    DemosCtor: Demos, validateMnemonic,
    IdentitiesCtor: class { createWeb2ProofPayload() { calls.push('proof'); } },
    approve: request => { calls.push(request.method); return true; },
  });
  await wallet.importMnemonic(new TextDecoder().decode(mnemonicBytes()));
  const result = await wallet.request({ method: 'getWeb2IdentityProofPayload', params: [] });
  wallet.lock();
  assert.equal(result.error?.code, 'unsupported');
  assert.deepEqual(calls, []);
});

const assertMismatch = result => { assert.equal(result.success, false, JSON.stringify(result)); assert.equal(result.error.code, 'payload_mismatch'); };

test('admitted, a general sign request for the hash of a sent transaction is refused payload_mismatch and returns no signature', async t => {
  const w = await world(t);
  assert.equal((await w.send()).success, true);
  const sent = w.node.broadcasts[0];
  const result = await generalSign(w, sent.hash);
  assertMismatch(result);
  assert.equal(result.data, null);
});

test('admitted, a general sign request for a bare 64-hex string is refused payload_mismatch', async t => {
  assertMismatch(await generalSign(await world(t), TRANSACTION_SHAPED_HASH));
});

test('admitted, a general sign request for a domain-prefixed transaction hash is refused payload_mismatch', async t => {
  assertMismatch(await generalSign(await world(t), `demos-tx:v1:7:${TRANSACTION_SHAPED_HASH}`));
});

test('admitted, a general sign request for ordinary text still returns an ed25519 signature', async t => {
  const result = await generalSign(await world(t), 'hello from the host');
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data.type, 'ed25519');
  assert.match(result.data.signature, /^[0-9a-f]{128}$/);
});

test('admitted, authenticated node requests are still signed after the sign guard', async t => {
  const w = await world(t);
  assert.equal((await w.send()).success, true);
  const authenticated = w.node.calls.filter(call => call.headers.signature);
  assert.ok(authenticated.length > 0, 'the send makes authenticated node calls');
  for (const call of authenticated) assert.match(call.headers.signature, /^(?:0x)?[0-9a-f]{128}$/);
});
