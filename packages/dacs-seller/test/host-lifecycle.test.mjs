import { onWindowDeployment } from './helpers/order-deployment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, {chmodSync} from 'node:fs';
import {Server,createServer} from 'node:http';
import {connect} from 'node:net';
import {once} from 'node:events';
import {mkdtemp,rm,chmod,access,writeFile,symlink,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import Database from 'better-sqlite3';
import * as core from '@kynesyslabs/dacs';
import {commitmentFixture,paymentEvidenceFor,withoutPaymentEvidence} from './helpers/commitment-fixture.mjs';
import {privateModule} from './helpers/private-module.mjs';
import {hostAuthority,testWalletSession} from './helpers/kit-wallet-session.mjs';
import {seller,buyer,NOW,fixtureRecord,RECEIPT_FEE_CEILINGS} from './helpers/protocol-fixture.mjs';
import {contributionVerifier} from '../src/dacs/purchase-protocol.mjs';
import {startSellerHost} from '../src/host.mjs';
import {KIT_TP1_VET_MODE,EXPECTED_KIT_VET_MODE} from './helpers/seller-vet-mode.mjs';
import {provingNoIntent} from './helpers/host-context-client.mjs';
import {signedBuyerClient} from './helpers/signed-buyer-driver.mjs';
import {DACS_SELLER_DISCOVERY_PATH,DACS_SELLER_HTTP_HEADER} from '@kynesyslabs/dacs/wire';
import {FIXTURE_ENDPOINT,wireAuthentication,wireBuyer} from './helpers/wire-buyer.mjs';
import {LISTING_AUTHORITY,fetchAsHost,proxyListener} from './helpers/listener-host.mjs';
import {PROCESS_LEASE_ID,PROCESS_NAMESPACE} from '../src/dacs/process-lease.mjs';
const defer=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};
async function fixture(t,{wrap=agent=>agent,publicEndpoint=FIXTURE_ENDPOINT}={}){
 const f=await commitmentFixture(t,{vetMode:KIT_TP1_VET_MODE,publicEndpoint}),dataDirectory=await mkdtemp(join(tmpdir(),'TEST-host-lifecycle-'));
 // `vetMode` is an agent option: the host fixes it and takes no such option.
 const {durableDirectory,commitOnSignature,nativeArtifactAnchor,...config}=f.config;delete config.vetMode;
 delete config.challengeLedger; // the host builds its own ledger
 const api=await privateModule(new URL('../src/host.mjs',import.meta.url),['setTestWrapper','setTestKeepAliveTimeout','setTestReadbackTimeout','lastArtifactView'],source=>source.replace('const artifact = boundedArtifactReads(artifactAnchor,','const artifact = captureArtifactView(boundedArtifactReads, artifactAnchor,').replace('const KIT_JOURNAL_LEASE_MS =', 'let testView=null; function lastArtifactView(){return testView;} function captureArtifactView(read,anchor,limits){const artifact=read(anchor,limits);testView=artifact.anchor;return artifact;}\nlet testWrapper=agent=>agent; function setTestWrapper(value){const wrapped=new WeakMap();testWrapper=agent=>{if(!wrapped.has(agent))wrapped.set(agent,value(agent));return wrapped.get(agent);};}\nconst KIT_JOURNAL_LEASE_MS =').replace('now, agent, requireDelegation:','now, agent: testWrapper(agent), requireDelegation:').replace('createSellerHttpHandler(agent,','createSellerHttpHandler(testWrapper(agent),').replace('const TIMEOUTS =','let testKeepAliveTimeout=5000; function setTestKeepAliveTimeout(value){testKeepAliveTimeout=Number(value);}\nlet testReadbackTimeout=15000; function setTestReadbackTimeout(value){testReadbackTimeout=Number(value);}\nconst TIMEOUTS =').replace('keepAliveTimeout: TIMEOUTS.keepAliveTimeout','keepAliveTimeout: testKeepAliveTimeout').replace('timeoutMs: TIMEOUTS.requestTimeout','timeoutMs: testReadbackTimeout'));
 // Every start is in the factory form: a `dataDirectory` in `changes` goes to the top level, every other member into the factory's result,
 // which opens the wallet-session port and the payment-evidence journal under the lease.
 api.setTestWrapper(wrap);const options={...withoutPaymentEvidence(config),artifactAnchor:nativeArtifactAnchor,listener:proxyListener()},hosts=[];
 const optionsFor=({dataDirectory:directory=dataDirectory,...changes}={})=>({dataDirectory:directory,buildCapabilities:async lease=>({...options,...paymentEvidenceFor(lease),...hostAuthority(),...changes})});
 const start=async(changes={})=>{const h=await onWindowDeployment(api.startSellerHost, optionsFor(changes));hosts.push(h);return h;};
 t.after(async()=>{await chmod(dataDirectory,0o700);for(const h of hosts)await h.close().catch(()=>{});await rm(dataDirectory,{recursive:true,force:true});});
 const client=(host,request)=>signedBuyerClient({url:host.url,authentication:wireAuthentication({buyer:{claim:buyer.claim,sign:buyer.signBytes},seller:{claim:seller.claim,sign:seller.signBytes},listingPin:host.listingPin,clock:()=>NOW},()=>request.proposal.plan.agreementHash),timeoutMs:60000,fetchImpl:fetchAsHost()});
 return{...f,start,options,dataDirectory,client,setKeepAliveTimeout:api.setTestKeepAliveTimeout,setReadbackTimeout:api.setTestReadbackTimeout,artifactView:api.lastArtifactView};
}
async function anchorAgreement(f,request,answer){
 const agreement=await core.finalizeFixedPriceAgreementContributions(request.proposal.plan,[request.proposal.buyerContribution,answer.contribution],contributionVerifier);
 f.controls.agreement=fixtureRecord(core.fixedPriceAgreementLogicalAddress(agreement.jobId),agreement,buyer);
}
test('host owns its lock while an authenticated HTTP request drains, then reopens and replays retained contribution',async t=>{
 const entered=defer(),release=defer();let block=true;t.after(()=>release.resolve());
 const f=await fixture(t,{wrap:agent=>({...agent,receiveProposal:async request=>{if(block){entered.resolve();await release.promise;}return agent.receiveProposal(request);}})}),host=await f.start();
 await assert.rejects(f.start(),e=>e.code==='seller_state_locked');
 const request=await f.proposal(host),pending=f.client(host,request).propose(request);await entered.promise;
 let closed=false;const closing=host.close().then(()=>{closed=true;});await new Promise(resolve=>setImmediate(resolve));assert.equal(closed,false);await assert.rejects(f.start(),e=>e.code==='seller_state_locked');
 release.resolve();const answer=await pending;assert.equal(answer.disposition,'complete');await closing;block=false;
 const reopened=await f.start();assert.deepEqual((await f.client(reopened,request).propose(request)).contribution,answer.contribution);await reopened.close();
});
test('host close reports filesystem lock-release failure after attempting cleanup',async t=>{
 const f=await fixture(t),host=await f.start();await chmod(f.dataDirectory,0o500);
 try{await assert.rejects(host.close(),error=>error instanceof AggregateError&&error.errors.some(e=>e.code==='EACCES'));}
 finally{await chmod(f.dataDirectory,0o700);}
 await access(join(f.dataDirectory,'seller-state.lock'));await assert.rejects(f.start(),e=>e.code==='seller_state_locked');
});

test('startup failure remains the original cause when cleanup also fails',async t=>{
 let directory;const original=new Error('TEST startup handler failure');
 const f=await fixture(t,{wrap:()=>{chmodSync(directory,0o500);throw original;}});directory=f.dataDirectory;
 try{
  await assert.rejects(f.start(),error=>{
   assert.equal(error.code,'host_start_unsettled','the start is reported unsettled');
   assert.equal(error.cause,original,'the original startup error stays the cause');
   assert.ok(error.errors.some(e=>e.code==='EACCES'),'the lock release failure is reported');
   assert.deepEqual(error.pending,['state-lock'],'the state lock is what stays held');
   assert.equal(Object.hasOwn(original,'cleanupError'),false,'the startup error is not changed');
   return true;
  });
 }finally{await chmod(directory,0o700);}
});

test('a frozen startup failure is kept as the aggregate cause when cleanup also fails',async t=>{
 let directory;const original=Object.freeze(new Error('TEST frozen startup cause'));
 const f=await fixture(t,{wrap:()=>{chmodSync(directory,0o500);throw original;}});directory=f.dataDirectory;
 try{
  await assert.rejects(f.start(),error=>{
   assert.ok(error instanceof AggregateError,'the frozen cause is carried by an aggregate error');
   assert.equal(error.code,'host_start_unsettled');
   assert.equal(error.cause,original,'the original startup error stays the cause');
   assert.ok(error.errors.some(e=>e.code==='EACCES'),'the cleanup failure is reported');
   assert.deepEqual(error.pending,['state-lock']);
   return true;
  });
 }finally{await chmod(directory,0o700);}
});

test('the host still refuses a native artifact capability without its readbacks',async t=>{
 const f=await fixture(t);const {readRetained:_removed,...anchor}=f.native;
 await assert.rejects(f.start({artifactAnchor:anchor}),/native demo artifact capability is incomplete/);
 const host=await f.start();await host.close();
});

test('close waits for an accepted native artifact readback before releasing state',async t=>{
 const entered=defer(),releaseRead=defer();let block=true,closedAt=false,afterClose=0;
 const f=await fixture(t),native=f.native;
 const artifactAnchor=Object.freeze({...native,readRetained:async input=>{
  if(block&&input.artifactKind==='FinalityCommitmentRecord'){entered.resolve();await releaseRead.promise;if(closedAt)afterClose++;}
  return native.readRetained(input);
 }});
 const host=await f.start({artifactAnchor}),request=await f.proposal(host),client=f.client(host,request);
 const answer=await client.propose(request);assert.equal(answer.disposition,'complete');
 await anchorAgreement(f,request,answer);
 const pending=client.commit(request.transportIdentity.jobId).then(()=> 'answered',error=>error.code??error.name);
 await entered.promise;
 let closed=false;const closing=host.close().then(()=>{closed=true;closedAt=true;});
 try{
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(closed,false,'close retains ownership while the underlying readback still runs');
  await assert.rejects(f.start(),e=>e.code==='seller_state_locked');
 }finally{block=false;releaseRead.resolve();}
 await closing;
 assert.equal(afterClose,0,'a late readback never writes after ownership transfers');
 assert.equal(await pending,'answered','the accepted readback outcome answers the request instead of becoming an uncertain shutdown');
 const reopened=await f.start(),recovered=f.client(reopened,request);
 assert.equal((await recovered.commit(request.transportIdentity.jobId)).status,'committed','the commitment completed before shutdown stays committed after restart');
 assert.equal((await recovered.commit(request.transportIdentity.jobId)).status,'committed','an authenticated retry recovers the same commitment');
 await reopened.close();
});

test('a readback past its deadline answers uncertain and close still releases state',async t=>{
 const f=await fixture(t),native=f.native;let aborted=0;
 // The deadline is a host setting; shorten it so a readback that cannot finish
 // inside it is exercised without waiting the production fifteen seconds.
 f.setReadbackTimeout(400);
 const artifactAnchor=Object.freeze({...native,readRetained:async(input,options)=>{
  if(input.artifactKind==='FinalityCommitmentRecord'){
   await new Promise((resolve,reject)=>{
    const onAbort=()=>{aborted++;reject(new Error('TEST readback aborted'));};
    if(options?.signal?.aborted){onAbort();return;}
    options?.signal?.addEventListener('abort',onAbort,{once:true});
   });
  }
  return native.readRetained(input);
 }});
 const host=await f.start({artifactAnchor}),request=await f.proposal(host),client=f.client(host,request);
 const answer=await client.propose(request);assert.equal(answer.disposition,'complete');
 await anchorAgreement(f,request,answer);
 const outcome=await client.commit(request.transportIdentity.jobId).then(()=> 'answered',error=>`${error.name}/${error.code}`);
 assert.match(outcome,/SellerUnavailableError\/seller_unavailable/,'a readback that cannot finish inside its deadline answers uncertain');
 const closeOutcome=await Promise.race([
  host.close().then(()=> 'closed'),
  new Promise(resolve=>setTimeout(()=>resolve('still-open'),10000)),
 ]);
 assert.equal(closeOutcome,'closed','close does not wait for a readback past its deadline');
 assert.ok(aborted>=1,'shutdown stops the underlying readback once the request has drained');
 const reopened=await f.start({artifactAnchor:native});
 assert.ok(reopened.url,'the state lock is released after the deadline');
 await reopened.close();
});

test('host close destroys a connection that never finishes its request headers',async t=>{
 const f=await fixture(t),host=await f.start();
 const socket=connect({host:'127.0.0.1',port:Number(new URL(host.url).port)});
 try{
  await once(socket,'connect');
  // A buyer may open a connection and send a partial request line; no request
  // is dispatched, so nothing of it can be drained.
  socket.write(`POST /dacs/v1/commitments HTTP/1.1\r\nHost: ${LISTING_AUTHORITY}\r\nContent-Type: application/json\r\n`);
  await new Promise(resolve=>setImmediate(resolve));
  let guard;
  const outcome=await Promise.race([
   host.close().then(()=> 'closed'),
   new Promise(resolve=>{guard=setTimeout(()=>resolve('still-open'),10000);}),
  ]);
  clearTimeout(guard);
  assert.equal(outcome,'closed','a connection with no dispatched request cannot hold close');
 }finally{socket.destroy();}
});

test('a class-instance wallet-session authority whose context() reads its own private field answers a signed proposal, state read and commitment, each signed and verified by the buyer',async t=>{
 const f=await fixture(t),{walletSession}=testWalletSession(),receivers=[];
 class OperatorAuthority{#inner=walletSession.authority;context(){receivers.push(this);return this.#inner.context();}authorityRpc(body,options){return this.#inner.authorityRpc(body,options);}connectionGeneration(){return this.#inner.connectionGeneration();}}
 const authority=new OperatorAuthority(),host=await f.start({walletSession:{...walletSession,authority}}),request=await f.proposal(host),client=f.client(host,request);
 const reads=[receivers.length];
 const answer=await client.propose(request);assert.equal(answer.disposition,'complete');reads.push(receivers.length);
 assert.equal(typeof await client.agreementState(request.transportIdentity),'object');reads.push(receivers.length);
 await anchorAgreement(f,request,answer);
 assert.equal((await client.commit(request.transportIdentity.jobId)).status,'committed');reads.push(receivers.length);
 for(let i=1;i<reads.length;i++)assert.ok(reads[i]-reads[i-1]>=2,`request ${i} read the connection again`);
 assert.ok(receivers.every(receiver=>receiver===authority),'every read ran on the authority');
});
test('wrapped native artifact readbacks keep their capability receiver',async t=>{
 const f=await fixture(t),native=f.native;
 const artifactAnchor={...native,reads:0,verifies:0,
  async readRetained(input){this.reads++;return native.readRetained(input);},
  async verifyReceipt(input){this.verifies++;return native.verifyReceipt(input);}};
 const host=await f.start({artifactAnchor}),request=await f.proposal(host),client=f.client(host,request);
 const answer=await client.propose(request);assert.equal(answer.disposition,'complete');
 await anchorAgreement(f,request,answer);
 assert.equal((await client.commit(request.transportIdentity.jobId)).status,'committed');
 assert.ok(artifactAnchor.reads>=1,'readRetained ran with its capability as receiver');
 assert.ok(artifactAnchor.verifies>=1,'verifyReceipt ran with its capability as receiver');
 await host.close();
});

test('wrapped native artifact publish keeps its capability receiver',async t=>{
 const f=await fixture(t),native=f.native;
 const artifactAnchor={...native,published:0,async publish(input){this.published++;return native.publish(input);}};
 const host=await f.start({artifactAnchor}),request=await f.proposal(host),client=f.client(host,request);
 const answer=await client.propose(request);assert.equal(answer.disposition,'complete');
 await anchorAgreement(f,request,answer);
 assert.equal((await client.commit(request.transportIdentity.jobId)).status,'committed');
 assert.equal(artifactAnchor.published,1,'publish ran with its capability as receiver');
 await host.close();
});

test('host forwards capability metadata getters with the capability as receiver',async t=>{
 const f=await fixture(t),native=f.native;
 const artifactAnchor=new class{
  #inner=native;
  get writer(){return this.#inner.writer;}
  get source(){return this.#inner.source;}
  readRetained(input){return this.#inner.readRetained(input);}
  verifyReceipt(input){return this.#inner.verifyReceipt(input);}
  publish(input){return this.#inner.publish(input);}
 }();
 const host=await f.start({artifactAnchor}),request=await f.proposal(host),client=f.client(host,request);
 const answer=await client.propose(request);assert.equal(answer.disposition,'complete');
 await anchorAgreement(f,request,answer);
 assert.equal((await client.commit(request.transportIdentity.jobId)).status,'committed');
 await host.close();
});

test('a capability whose metadata getters and methods read class private fields starts through the factory form and is read through the host\'s wrapped view: startup does not throw, and each getter and method, those the host replaces and those it forwards, runs with the capability itself as receiver',async t=>{
 const f=await fixture(t),native=f.native,receivers=[],sentinel={status:'TEST-private-field'};
 class PrivateCapability{
  #writer=native.writer;#source=native.source;#answer=sentinel;#label='TEST-label';
  get writer(){receivers.push(['writer',this]);return this.#writer;}
  get source(){receivers.push(['source',this]);return this.#source;}
  get label(){receivers.push(['label',this]);return this.#label;}
  async readRetained(){receivers.push(['readRetained',this]);return this.#answer;}
  async verifyReceipt(){receivers.push(['verifyReceipt',this]);return this.#answer;}
  async publish(){receivers.push(['publish',this]);return this.#answer;}
  describe(){receivers.push(['describe',this]);return this.#label;}
 }
 const artifactAnchor=new PrivateCapability(),host=await f.start({artifactAnchor}),view=f.artifactView();
 receivers.length=0;
 assert.deepEqual([view.writer,view.source,view.label],[native.writer,native.source,'TEST-label'],'the getters read the capability\'s private fields');
 assert.equal(view.describe(),'TEST-label','a method the host does not replace reads its private field');
 assert.equal(await view.readRetained({}),sentinel,'the replaced readRetained reaches the capability');
 assert.equal(await view.verifyReceipt({}),sentinel,'the replaced verifyReceipt reaches the capability');
 assert.equal(await view.publish({}),sentinel,'the replaced publish reaches the capability');
 assert.deepEqual(receivers.map(([name])=>name),['writer','source','label','describe','readRetained','verifyReceipt','publish']);
 assert.ok(receivers.every(([,receiver])=>receiver===artifactAnchor),'every member ran with the capability as receiver');
 await host.close();
});

test('host issues no session challenge once close has begun',async t=>{
 const entered=defer(),release=defer();
 const f=await fixture(t,{wrap:agent=>({...agent,receiveProposal:async request=>{entered.resolve();await release.promise;return agent.receiveProposal(request);}})}),host=await f.start();
 const request=await f.proposal(host),pending=f.client(host,request).propose(request).catch(error=>error);
 await entered.promise;
 const closing=host.close();
 try{
  const {hostBuyer}=await import('./helpers/host-context-client.mjs');
  // The listener still serves while a dispatched request holds the serving window open, and answers a new challenge with a signed refusal.
  const jobId=request.transportIdentity.jobId,challenges=()=>{
   const db=new Database(join(f.dataDirectory,'transport','transport.sqlite'),{readonly:true});
   try{return db.prepare('SELECT count(*) AS n FROM kit_challenges').get().n;}finally{db.close();}
  };
  const before=challenges(),answer=await (await hostBuyer(host,f.config.listing,{jobId})).challenge();
  assert.deepEqual([answer.status,answer.signed,answer.body.error],[503,true,'seller_not_ready'],answer.text);
  assert.equal(challenges(),before,'no challenge was issued after close began');
 }finally{release.resolve();}
 await pending;await closing;
});

test('a request that arrives after a deadline close began is refused 503 without reaching the handler, and every later close() gets the first outcome',async t=>{
 const entered=defer(),release=defer();let proposals=0;
 const f=await fixture(t,{wrap:agent=>({...agent,receiveProposal:async request=>{proposals++;entered.resolve();await release.promise;return agent.receiveProposal(request);}})}),host=await f.start();
 const requests=[],emit=Server.prototype.emit;
 t.mock.method(Server.prototype,'emit',function recorded(name,...args){if(name==='request')requests.push(args);return emit.call(this,name,...args);});
 const request=await f.proposal(host),pending=f.client(host,request).propose(request).catch(error=>error);
 try{
  await entered.promise;
  const [first,...later]=[host.close({deadlineMs:60000}),host.close({deadlineMs:1}),host.close()];
  // The listener still holds the connection of the dispatched request; its server hands a request that comes now to the closed gate.
  const [incoming,response]=requests.at(-1),refused={head:null,ended:false};
  incoming.socket.server.emit('request',{...incoming,url:'/dacs/v1/agreements/proposals'},{writeHead:(status,headers)=>{refused.head=[status,headers];},end:body=>{refused.ended=body===undefined;}});
  assert.deepEqual(refused,{head:[503,{connection:'close'}],ended:true});
  assert.equal(response.headersSent,false,'the dispatched request is still unanswered');
  release.resolve();await pending;
  assert.deepEqual(await first,{settled:true});
  assert.deepEqual(await Promise.all(later),[{settled:true},undefined]);
  assert.equal(proposals,1);
 }finally{release.resolve();}
});

test('while close waits for a dispatched request, a request whose body is still arriving is answered, and a connection with an incomplete header or no bytes is ended',async t=>{
 const entered=defer(),release=defer();
 const f=await fixture(t,{wrap:agent=>({...agent,receiveProposal:async request=>{entered.resolve();await release.promise;return agent.receiveProposal(request);}})}),host=await f.start();
 const port=Number(new URL(host.url).port),body='{"transportIdentity":{}}';
 const head=`POST /dacs/v1/agreements/state HTTP/1.1\r\nHost: ${LISTING_AUTHORITY}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`;
 const arriving=connect({host:'127.0.0.1',port}),halfHeader=connect({host:'127.0.0.1',port}),silent=connect({host:'127.0.0.1',port}),chunks=[];
 // The server's own `request` event marks the moment it parsed the arriving request's complete header.
 const headerParsed=defer(),emit=Server.prototype.emit;
 t.mock.method(Server.prototype,'emit',function recorded(name,...args){if(name==='request')headerParsed.resolve();return emit.call(this,name,...args);});
 arriving.on('data',chunk=>chunks.push(chunk));
 for(const socket of [arriving,halfHeader,silent])socket.on('error',()=>{});
 try{
  await Promise.all([arriving,halfHeader,silent].map(socket=>once(socket,'connect')));
  arriving.write(head+body.slice(0,5));
  halfHeader.write(`POST /dacs/v1/agreements/state HTTP/1.1\r\nHost: ${LISTING_AUTHORITY}\r\n`);
  await headerParsed.promise;
  const request=await f.proposal(host),pending=f.client(host,request).propose(request).catch(error=>error);
  await entered.promise;
  const closing=host.close();
  await Promise.all([once(halfHeader,'close'),once(silent,'close')]);
  assert.equal(arriving.destroyed,false,'a request whose header was complete when close began keeps its connection');
  arriving.write(body.slice(5));
  const deadline=Date.now()+5000;
  while(!Buffer.concat(chunks).toString().includes('\r\n\r\n')&&!arriving.destroyed&&Date.now()<deadline)await new Promise(resolve=>setImmediate(resolve));
  assert.match(Buffer.concat(chunks).toString(),/^HTTP\/1\.1 \d{3} /,'a request whose last bytes arrive after close began is answered during the window');
  release.resolve();
  await pending;await closing;
 }finally{release.resolve();for(const socket of [arriving,halfHeader,silent])socket.destroy();}
});

test('host close closes an idle keep-alive connection instead of waiting for its expiry',async t=>{
 const f=await fixture(t);
 // With expiry disabled, close() can only finish if it actively closes the
 // idle connection; the guard below is a hang guard, not a latency assertion.
 f.setKeepAliveTimeout(0);
 const host=await f.start();
 const socket=connect({host:'127.0.0.1',port:Number(new URL(host.url).port)});
 try{
  await once(socket,'connect');
  // A refusal before any effect is answered without `connection: close`, so
  // the server keeps this connection alive after the response.
  const body='{"transportIdentity":{}}';
  socket.write(`POST /dacs/v1/agreements/state HTTP/1.1\r\nHost: ${LISTING_AUTHORITY}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: keep-alive\r\n\r\n${body}`);
  const [answer]=await once(socket,'data');
  assert.match(String(answer),/^HTTP\/1\.1 4\d\d /);
  assert.doesNotMatch(String(answer),/connection: close/i);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(socket.destroyed,false,'the connection is a live idle keep-alive connection');
  let guard;
  const outcome=await Promise.race([
   host.close().then(()=> 'closed'),
   new Promise(resolve=>{guard=setTimeout(()=>resolve('still-open'),10000);}),
  ]);
  clearTimeout(guard);
  assert.equal(outcome,'closed','close closes the idle connection rather than waiting for keep-alive expiry');
 }finally{socket.destroy();}
});

test('a listen failure releases the state lock and everything opened before it',async t=>{
 const f=await fixture(t),blocker=createServer();
 await new Promise(resolve=>blocker.listen({host:'127.0.0.1',port:0,exclusive:true},resolve));
 const port=blocker.address().port;
 try{await assert.rejects(f.start({listener:proxyListener({port})}),error=>error.code==='listener_unavailable'&&error.reason==='address-in-use'&&error.cause.code==='EADDRINUSE');}
 finally{await new Promise(resolve=>blocker.close(resolve));}
 const host=await f.start();await host.close();
});

test('host reports both literal loopback URLs',async t=>{
 const f=await fixture(t);
 const v4=await f.start();assert.match(v4.url,/^http:\/\/127\.0\.0\.1:\d+$/);await v4.close();
 const v6=await f.start({listener:proxyListener({host:'::1'})});assert.match(v6.url,/^http:\/\/\[::1\]:\d+$/);await v6.close();
});

test('host makes newly created seller, transport and journal directories durable before listening',async t=>{
 const f=await fixture(t),handle=await fs.promises.open(f.dataDirectory,'r'),proto=Object.getPrototypeOf(handle),original=proto.sync,synced=[];
 await handle.close();
 try{
  proto.sync=async function(){try{synced.push(fs.realpathSync(`/proc/self/fd/${this.fd}`));}catch{}return original.call(this);};
  const host=await f.start();
  assert.ok(synced.includes(join(f.dataDirectory,'transport')),'the new transport directory entry is synced');
  assert.ok(synced.includes(f.dataDirectory),'the new seller, transport and wire-journal directory entries are synced in dataDirectory');
  await host.close();
 }finally{proto.sync=original;}
});

const lockOwner=(lease,pid,namespace)=>`${pid}:${lease}:${Date.now()}:${randomUUID()}${namespace?`:${namespace.ns}.${namespace.boot}.${namespace.start}`:''}`;
// A holder on a boot that is not this one: nothing in this process can prove it is running.
const goneHolderOwner=()=>lockOwner(randomUUID(),4242,{ns:'1',boot:randomUUID(),start:'1'});
const liveHolderOwner=()=>lockOwner(PROCESS_LEASE_ID,process.pid,PROCESS_NAMESPACE);
const plantLock=(dataDirectory,job,owner)=>{
 const db=new Database(join(dataDirectory,'seller','seller-state.sqlite'));
 try{db.prepare('INSERT INTO seller_locks VALUES (?,?,?)').run(job,owner,Number(owner.split(':')[0]));}finally{db.close();}
};
async function stderrOf(work){
 const original=process.stderr.write,lines=[];
 process.stderr.write=chunk=>{lines.push(String(chunk));return true;};
 try{await work();}finally{process.stderr.write=original;}
 return lines;
}

test('host releases the job lock of a holder that is gone before serving and logs one line for it, while a live holder keeps its job busy',async t=>{
 const refusals=[];
 const f=await fixture(t,{wrap:agent=>({...agent,receiveProposal:async request=>{
  try{return await agent.receiveProposal(request);}catch(error){refusals.push([request.transportIdentity.jobId,error.code]);throw error;}
 }})});
 await (await f.start()).close();
 const goneJob=core.generateCanonicalJobId(),liveJob=core.generateCanonicalJobId();
 plantLock(f.dataDirectory,goneJob,goneHolderOwner());plantLock(f.dataDirectory,liveJob,liveHolderOwner());
 let host;const lines=await stderrOf(async()=>{host=await f.start();});
 const released=lines.filter(line=>line.startsWith('seller-state: released'));
 assert.equal(released.length,1);assert.ok(released[0].includes(goneJob));assert.ok(!released[0].includes(liveJob));
 const gone=await f.proposal(host,goneJob);assert.equal((await f.client(host,gone).propose(gone)).disposition,'complete');
 const live=await f.proposal(host,liveJob);
 await assert.rejects(f.client(host,live).propose(live),{name:'SellerUnavailableError'});
 assert.deepEqual(refusals,[[liveJob,'seller_state_busy']]);
});

// What a refused start may leave in its data directory: the state lock's own holders entry and the factory's journal, never state of the host's own.
const hostOwnEntries=entries=>entries.filter(name=>!['holders','TEST-payment-evidence.sqlite'].includes(name));
test('host refuses malformed top-level options before the lock, and malformed capabilities before any state of its own, releasing the lock',async t=>{
 const root=await mkdtemp(join(tmpdir(),'TEST-host-options-')),dataDirectory=await mkdtemp(join(root,'state-'));
 const loose=await mkdtemp(join(tmpdir(),'TEST-host-loose-'));await chmod(loose,0o755);
 const link=join(root,'link');await symlink(dataDirectory,link);
 const file=join(root,'regular');await writeFile(file,'TEST');
 // The data directory's mode must be exactly 0700: owner-only modes without full owner access refuse too.
 const notExactly0700=await Promise.all([0o500,0o600,0o710].map(async mode=>{const directory=await mkdtemp(join(root,'mode-'));await chmod(directory,mode);return [mode,directory];}));
 t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(loose,{recursive:true,force:true});});
 const base=()=>({signer:{claim:seller.claim,sign:()=>{},integritySigner:{claim:seller.claim,sign:()=>{}},readOnlyAnswerSigner:async()=>{}},listing:{seller:{publicEndpoint:FIXTURE_ENDPOINT}},listener:proxyListener(),buyerAccess:{},agreementAnchor:{},artifactAnchor:{},deliverableProducer(){},nativePaymentEvidence:{},reconcilePaymentEvidence(){},demDeliveryContext:{},nativeDemDelivery:{},railAuthority:{},sessionAdmission:{},readCommitmentReceipt:async()=>'valid',receiptFeeCeilings:RECEIPT_FEE_CEILINGS,...hostAuthority()});
 let factoryCalls=0;
 const factory=(result=base())=>async()=>{factoryCalls++;return result;};
 const topLevel=[
  ['non-object',null,{code:'host_capability_factory_required'}],
  ['array options',[],{code:'host_capability_factory_required'}],
  ['a capability beside the factory',{dataDirectory,buildCapabilities:factory(),listener:proxyListener()},{code:'host_capability_factory_required'}],
  ['relative dataDirectory',{dataDirectory:'relative/state',buildCapabilities:factory()},/absolute path/],
  ['non-private dataDirectory',{dataDirectory:loose,buildCapabilities:factory()},/existing private \(mode 0700\) directory/],
  ['symbolic link dataDirectory',{dataDirectory:link,buildCapabilities:factory()},/existing private \(mode 0700\) directory/],
  ['regular file dataDirectory',{dataDirectory:file,buildCapabilities:factory()},/existing private \(mode 0700\) directory/],
  ...notExactly0700.map(([mode,directory])=>[`dataDirectory with mode ${mode.toString(8)}`,{dataDirectory:directory,buildCapabilities:factory()},/existing private \(mode 0700\) directory/]),
 ];
 for(const [label,options,expected] of topLevel)await assert.rejects(startSellerHost(options),expected,label);
 assert.deepEqual([factoryCalls,await readdir(dataDirectory)],[0,[]],'no factory ran and nothing was opened before the lock');
 const capabilities=[
  ['a result that is not an object',null,/must resolve the host capabilities object/],
  ['a result carrying dataDirectory',{...base(),dataDirectory},/must not carry dataDirectory/],
  ['unknown option',{...base(),extra:true},/unknown seller host option: extra/],
  ['missing required',(()=>{const value=base();delete value.agreementAnchor;return value;})(),/requires agreementAnchor/],
  ['observeDemosTransfer is not a function',{...base(),observeDemosTransfer:5},/must be functions/],
  ['now is not a function',{...base(),now:5},/must be functions/],
  ['mismatched payment evidence pair',{...base(),nativePaymentEvidence:{anchorEvidence:()=>{}}},/payment-evidence anchor and reconcilePaymentEvidence/],
 ];
 for(const [label,result,expected] of capabilities){
  await assert.rejects(startSellerHost({dataDirectory,buildCapabilities:factory(result)}),expected,label);
  assert.deepEqual(hostOwnEntries(await readdir(dataDirectory)),[],`${label}: the lock was released and no state of the host's own was opened`);
 }
 assert.equal(factoryCalls,capabilities.length,'each refused result came from one factory call under the lock');
});
test('a host started with a TP-1 G3 orchestrator DEM context takes a W proposal',async t=>{
 assert.equal(KIT_TP1_VET_MODE,EXPECTED_KIT_VET_MODE);
 const f=await fixture(t),host=await f.start(),request=await f.proposal(host);
 assert.equal((await f.client(host,request).propose(request)).disposition,'complete');
});
test('the host refuses a counterparty DEM context with its own vet_mode_mismatch before it opens any state of its own, and releases the lock',async t=>{
 const f=await fixture(t);
 await assert.rejects(f.start({demDeliveryContext:f.capability(undefined)}),{name:'TypeError',code:'vet_mode_mismatch',message:new RegExp(`the seller host runs in the ${EXPECTED_KIT_VET_MODE.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')} Vet mode`)});
 assert.deepEqual(hostOwnEntries(await readdir(f.dataDirectory)),[]);
});
test('mode-like environment variables and a request member leave the host in the kit Vet mode',async t=>{
 const names=['VET_MODE','DACS_VET_MODE','KIT_TP1_VET_MODE','DACS_SELLER_VET_MODE'],saved=names.map(name=>[name,process.env[name]]);
 t.after(()=>{for(const [name,value] of saved){if(value===undefined)delete process.env[name];else process.env[name]=value;}});
 for(const name of names)process.env[name]='counterparty';
 const f=await fixture(t),host=await f.start(),request=await f.proposal(host);
 const withMember={...request,vetMode:'counterparty'},withProposalMember={...request,proposal:{...request.proposal,vetMode:'counterparty'}};
 for(const sent of [withMember,withProposalMember,request])assert.equal((await f.client(host,sent).propose(sent)).disposition,'complete');
});
test('a Listing member naming another Vet mode leaves the host in the kit Vet mode',async t=>{
 const f=await fixture(t),draft={...f.listing};
 delete draft.signature;
 const listing=await core.signComponentArtifact({...draft,vetMode:'counterparty'},core.ARTIFACT_SEPARATORS.Listing,{signer:seller.claim,algorithm:'ed25519',sign:seller.signBytes});
 // An agent in another mode than the host's kit DEM context cannot be created, so a started host is in the kit mode.
 await f.start({listing});
});
test('the host refuses a post-observation callback that is not a function with a TypeError after the state lock and before any state of its own, and releases the lock',async t=>{
 const f=await fixture(t);
 for(const value of ['x',{},0]){
  await assert.rejects(f.start({afterPaymentObservation:value}),{name:'TypeError',message:'afterPaymentObservation must be a function'},`refuses ${JSON.stringify(value)}`);
  assert.deepEqual(hostOwnEntries(await readdir(f.dataDirectory)),[]);
 }
 for(const value of [null,undefined,async()=>{}])await (await f.start({afterPaymentObservation:value})).close();
});
test('no host option selects or changes the kit Vet mode',async t=>{
 const f=await fixture(t);
 for(const mode of ['counterparty',KIT_TP1_VET_MODE,undefined])await assert.rejects(f.start({vetMode:mode}),/unknown seller host option: vetMode/);
 await assert.rejects(access(join(f.dataDirectory,'seller-state.lock')),{code:'ENOENT'});
});
const discoveryOf=async host=>{const response=await fetchAsHost()(`${host.url}${DACS_SELLER_DISCOVERY_PATH}`);return{status:response.status,bytes:Buffer.from(await response.arrayBuffer())};};
test('a started host serves its signed discovery document over HTTP, which the buyer\'s endpoint proof accepts',async t=>{
 const f=await fixture(t,{publicEndpoint:FIXTURE_ENDPOINT}),host=await f.start();
 const buyerWire=await wireBuyer({buyer:{claim:buyer.claim,sign:buyer.signBytes},seller:{claim:seller.claim,sign:seller.signBytes},listingPin:host.listingPin,clock:()=>NOW});
 const served=await discoveryOf(host);
 assert.equal(served.status,200);
 const proof=await buyerWire.verifyDiscovery(served.bytes);
 assert.deepEqual({endpoint:proof.payload.publicEndpoint,ready:proof.ready},{endpoint:FIXTURE_ENDPOINT,ready:true});
});
test('a host does not start for a Listing that names no HTTPS origin, so it never answers discovery for one',async t=>{
 const endpoint='https://seller.example/agent',f=await fixture(t,{publicEndpoint:endpoint});
 await assert.rejects(f.start({listener:proxyListener({publicOrigin:endpoint})}),{name:'TypeError',code:'listener_origin_mismatch'});
 await assert.rejects(access(join(f.dataDirectory,'seller-state.lock')),{code:'ENOENT'});
});
test('a request parked on a cooperative native readback is aborted by close({ deadlineMs }), answered uncertain and signed, and after one restart its authenticated retry is held out by the wire lease and then reconciled, with no second effect and the lock released at close',async t=>{
 const parked=defer(),path='/dacs/v1/commitments';let park=true,aborted=0,publishes=0;
 const f=await fixture(t),native=provingNoIntent(f.native);
 const artifactAnchor=Object.freeze({...native,publish:async(...args)=>{publishes++;return native.publish(...args);},readRetained:async(input,options)=>{
  if(park&&input.artifactKind==='FinalityCommitmentRecord'){
   parked.resolve();
   await new Promise(resolve=>{if(options.signal.aborted)resolve();else options.signal.addEventListener('abort',resolve,{once:true});});
   aborted++;throw new Error('TEST the readback was stopped');
  }
  return native.readRetained(input,options);
 }});
 const host=await f.start({artifactAnchor}),request=await f.proposal(host),jobId=request.transportIdentity.jobId,body={jobId},text=JSON.stringify(body);
 await anchorAgreement(f,request,await f.client(host,request).propose(request));
 let skew=0;
 const auth=wireAuthentication({buyer:{claim:buyer.claim,sign:buyer.signBytes},seller:{claim:seller.claim,sign:seller.signBytes},listingPin:host.listingPin,clock:()=>NOW+skew},()=>request.proposal.plan.agreementHash),fetchHost=fetchAsHost();
 // Each call is a new signed request of the same operation: the buyer's retry.
 const send=async h=>{
  const signed=await auth.request(path,body,text),response=await fetchHost(`${new URL(h.url).origin}${path}`,{method:'POST',headers:{accept:'application/json','content-type':'application/json',[DACS_SELLER_HTTP_HEADER]:signed.header},body:text});
  return{status:response.status,signed:response.headers.has(DACS_SELLER_HTTP_HEADER),error:JSON.parse(await response.text()).error};
 };
 const pending=send(host);
 await parked.promise;
 assert.deepEqual(await host.close({deadlineMs:60000}),{settled:true},'close aborts the parked readback and settles before its deadline');
 assert.equal(aborted,1,'the readback was told to stop through the host signal');
 assert.deepEqual(await pending,{status:503,signed:true,error:'operation_uncertain'},'the aborted request is answered uncertain, signed');
 await assert.rejects(access(join(f.dataDirectory,'seller-state.lock')),{code:'ENOENT'});
 park=false;
 const restarted=await f.start();
 assert.deepEqual(await send(restarted),{status:503,signed:true,error:'seller_effect_pending'},'while the wire lease is open the retry is held out');
 f.advance(300000);skew+=300000;
 assert.deepEqual(await send(restarted),{status:503,signed:true,error:'operation_uncertain'},'once it lapsed the retry is reconciled, and the aborted effect is still not established');
 assert.equal(publishes,0,'no CREATE was published by the retries');
});
