import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installPackedPair } from './helpers/packed-install.mjs';
import { paymentPairWriter } from './helpers/payment-pair-writer.mjs';
import { childOwnStderr, runFreshChild } from './helpers/fresh-node-child.mjs';
import { networkInfo, scriptedNode } from './helpers/tp1-node-fixture.mjs';

let installed;
const cleanups = [];
test.after(() => { for (const cleanup of cleanups) cleanup(); });
test.before(() => { installed = installPackedPair({ after: cleanup => cleanups.push(cleanup) }, { installedDependencyGraph: true }); });

test('in a fresh child in the consumer directory, the packed node-wallet entry constructs a wallet from a generated valid mnemonic, completes an offline native-send control and writes nothing to stdout or stderr', t => {
  const { app } = installed;
  for (const name of ['purchase-admission-hook.mjs', 'purchase-admission-double.mjs']) cpSync(new URL('./helpers/' + name, import.meta.url), join(app, name));
  cpSync(new URL('../../../test/helpers/node-transaction-answer.mjs', import.meta.url), join(app, 'node-transaction-answer.mjs'));
  // The child's node by name: each function's own source text, scriptedNode and the networkInfo it calls.
  const nodeSource = [networkInfo, scriptedNode].map(String).join('\n');
  const recordedReads = readFileSync(new URL('./helpers/tp1-node-recorded-reads.json', import.meta.url), 'utf8');
  const child = runFreshChild(t, `
    import assert from 'node:assert/strict';
    import {writeFileSync} from 'node:fs';
    import {randomBytes} from 'node:crypto';
    import {entropyToMnemonic} from '@scure/bip39';
    import {wordlist} from '@scure/bip39/wordlists/english.js';
    import {installPurchaseAdmissionHook,loadAdmissionDouble} from './purchase-admission-hook.mjs';
    import {nodeHistoryPage,nodeStorageAnswer,nodeTransactionAnswer} from './node-transaction-answer.mjs';
    installPurchaseAdmissionHook(); (await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
    const api = await import('@kynesyslabs/dacs-client/node-wallet');
    const {bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD} = await import('@kynesyslabs/dacs/wire');
    const T0=1793102400000, ok=response=>({result:200,response,require_reply:false,extra:null});
    const recordedReads=${recordedReads};
    ${nodeSource}
    const node=scriptedNode(), owner=api.createNodeTransportOwner({endpoint:'https://rpc.example.invalid/',transportAuthority:'vector-authority',fetchImpl:node.fetch});
    const binding=await bindTp1Profile({record:TP1_APPROVED_IDENTITY_RECORD,local:owner.local,readAuthority:async scope=>({local:scope.local,chainIdentity:TP1_APPROVED_IDENTITY_RECORD.chainIdentity,provenance:'TEST-packed-authority',sessionId:scope.sessionId,participants:[]})});
    const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
    const rows = new Map();
    const put = async (key, value) => {
      // The initial intent and its wallet lane are saved together before the transport is called.
      if (value?.stage === 'broadcast-started' && key === 'devnet/native-transfer/' + value.hash
          && value.closing === undefined && value.storageWriteResends === undefined && !(value.storageWriteTries?.count > 0)) {
        assert.equal(value.signedTransaction.hash, value.hash);
        rows.set(nativeWalletLaneKey(value.networkBinding, value.signedTransaction.content.from), structuredClone(value));
      }
      rows.set(key, structuredClone(value));
    };
    const journal={get:async k=>rows.get(k)??null,put,putPaymentPair:(${paymentPairWriter})(rows,nativeWalletLaneKey,null),entries:async()=>[...rows],withWalletLock:async(k,work)=>work(),
      withOwnedOrAcquiredLane:async(k,work)=>work(),appendUnderLock:async(k,key,v)=>{if(rows.has(key))throw Object.assign(new Error('exists'),{code:'journal-key-exists'});rows.set(key,structuredClone(v));}};
    const key=new TextEncoder().encode(entropyToMnemonic(randomBytes(32),wordlist));
    const options={admission:{binding,currentLocal:owner.currentLocal},owner,journal,approve:async()=>true,clock:{now:()=>T0},stopped:async()=>false,feeCeilingOs:'50000000000'};
    const bootstrap=await api.createNodeWalletSession({...options,key});
    assert.ok(key.every(byte=>byte===0));
    await bootstrap.close();
    const {Demos}=await import('@kynesyslabs/demosdk/websdk');
    const session=await api.createNodeWalletSession({...options,key:new TextEncoder().encode(new Demos().newMnemonic())});
    const from=session.wallet.getPublicAccount().address;
    const to='0x'+'2'.repeat(64), amount='2500000000';
    const content={type:'native',from,to,amount,data:['native',{nativeOperation:'send',args:[to,amount]}],nonce:1,timestamp:T0,transaction_fee:{network_fee:'0',rpc_fee:'0',additional_fee:'0',rpc_address:null}};
    // Same public unsigned payload as a host's native-send handoff.
    const payload={content,signature:null,hash:'',status:'',blockNumber:null};
    const entry=import.meta.resolve('@kynesyslabs/dacs-client/node-wallet');
    const {setPaymentTime}=await import(new URL('./payment-time.mjs',entry));
    const {nativePayloadDigest}=await import(new URL('./payload-helpers.mjs',entry));
    setPaymentTime(journal,from,await nativePayloadDigest(content),()=>30000);
    const answer=await session.wallet.request({method:'sendTransaction',params:[payload]});
    assert.equal(answer.success,true,JSON.stringify(answer));
    assert.equal(node.broadcasts.length,1);
    await session.close(); owner.close();
    writeFileSync('result.json',JSON.stringify({broadcasts:node.broadcasts.length}));
  `, [], { directory: app });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '');
  assert.equal(childOwnStderr(child.stderr), '');
  assert.deepEqual(child.result, { broadcasts: 1 });
});
