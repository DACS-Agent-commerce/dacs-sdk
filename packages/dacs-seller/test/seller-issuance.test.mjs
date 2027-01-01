import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync,rmSync } from 'node:fs';
import { mkdir,mkdtemp,readFile,rm,stat,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSellerIssuanceJournals } from '../src/devnet-demo/seller-issuance.mjs';
import { parsePolicyLedger,SELLER_ISSUANCE_JOURNALS,SELLER_LEDGER_HEADER_FORMAT } from '../src/devnet-demo/operator-approval.mjs';
import { acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { T0 } from './helpers/d5-policy-fixtures.mjs';
import { JOB } from './helpers/protocol-fixture.mjs';

// An in-memory durable wallet journal opener with the opener contract
// ({path,mode,expectedJournalId} -> {journalId,close}).
function journalOpener(){
 const ids=new Map();
 return ({path,mode,expectedJournalId})=>{
  if(mode==='create'){if(ids.has(path))throw new Error('TEST journal exists');ids.set(path,(ids.size+1).toString(16).padStart(32,'0'));}
  else if(!ids.has(path)||(expectedJournalId!==undefined&&ids.get(path)!==expectedJournalId))throw new Error('TEST journal refused');
  return{journalId:ids.get(path),close(){}};
 };
}
async function stateDirectory(t){const root=await mkdtemp(join(tmpdir(),'TEST-seller-issuance-'));t.after(()=>rm(root,{recursive:true,force:true}));return root;}
// One operator start and close: the journals it opened close, then the state lock is released.
async function start(directory,openJournal){
 const opened=[],journals=await openSellerIssuanceJournals({directory,openJournal,opened,now:()=>T0});
 for(const close of opened.reverse())close();
 return journals;
}
const ledgerPath=(directory)=>join(directory,'evidence','seller-approvals.jsonl');
const legacyRow=`${JSON.stringify({format:'dacs-node2-operator-approval-evidence/v1',decision:'rejected',approvalHash:'a'.repeat(64)})}`;
const firstLine=async(directory)=>JSON.parse((await readFile(ledgerPath(directory),'utf8')).split('\n')[0]);

test('journal opening refuses without a durable wallet journal opener before touching the state',async t=>{
 const directory=await stateDirectory(t);
 await assert.rejects(openSellerIssuanceJournals({directory,now:()=>T0}),TypeError);
 await assert.rejects(readFile(ledgerPath(directory)),{code:'ENOENT'});
});

test('a first start binds new journals under a ledger that starts with its header',async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener();
 const journals=await start(directory,openJournal);
 assert.equal(journals.length,3);assert.equal((await firstLine(directory)).format,SELLER_LEDGER_HEADER_FORMAT);
 assert.equal((await start(directory,openJournal)).length,3);
});

// Binding an existing ledger puts the header first, so the ledger still reads and every later start opens.
for(const [label,existing] of [
 ['a headerless ledger',`${legacyRow}\n`],
 ['a headerless ledger whose last line has no newline',legacyRow],
])test(`binding ${label} keeps its rows after the header and starts again`,async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener();
 await mkdir(join(directory,'evidence'),{recursive:true,mode:0o700});await writeFile(ledgerPath(directory),existing,{mode:0o600});
 await start(directory,openJournal);
 const text=await readFile(ledgerPath(directory),'utf8');
 assert.equal((await firstLine(directory)).format,SELLER_LEDGER_HEADER_FORMAT);assert.equal(text.split('\n')[1],legacyRow);assert(text.endsWith('\n'));
 assert.doesNotThrow(()=>parsePolicyLedger(text));
 assert.equal((await start(directory,openJournal)).length,3);
});

// Every ledger write a start makes waits for the ledger's writer lock: while another process holds it
// mid-transaction, the start refuses and the ledger keeps its exact bytes (no line appended meanwhile is lost).
for(const [label,existing] of [
 ['a headerless ledger it would rewrite',async()=>`${legacyRow}\n`],
 ['a bound ledger with a torn header it would rewrite',async(directory,openJournal)=>{await start(directory,openJournal);return `${legacyRow}\n${(await readFile(ledgerPath(directory),'utf8')).slice(0,60)}`;}],
 ['a bound ledger whose header lacks the newline it would append',async(directory,openJournal)=>{await start(directory,openJournal);return (await readFile(ledgerPath(directory),'utf8')).trimEnd();}],
])test(`a start refuses ${label} while another writer holds the ledger lock`,async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener(),ledger=await existing(directory,openJournal);
 await mkdir(join(directory,'evidence'),{recursive:true,mode:0o700});await writeFile(ledgerPath(directory),ledger,{mode:0o600});
 await mkdir(`${ledgerPath(directory)}.policy-lock`,{recursive:true,mode:0o700});
 const writer=await acquireSellerStateLock(`${ledgerPath(directory)}.policy-lock`,{now:()=>T0});
 await assert.rejects(start(directory,openJournal),{code:'seller_state_locked'});
 assert.equal(await readFile(ledgerPath(directory),'utf8'),ledger);
 writer.release();assert.equal((await start(directory,openJournal)).length,3);
 assert.equal(parsePolicyLedger(await readFile(ledgerPath(directory),'utf8')).header.format,SELLER_LEDGER_HEADER_FORMAT);
});

test('a torn header cut from a bound ledger is written whole before its rows and starts again',async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener();
 await start(directory,openJournal);
 const header=(await readFile(ledgerPath(directory),'utf8')).split('\n')[0];
 await writeFile(ledgerPath(directory),`${legacyRow}\n${header.slice(0,60)}`);
 await start(directory,openJournal);
 assert.equal((await readFile(ledgerPath(directory),'utf8')),`${header}\n${legacyRow}\n`);
 assert.equal((await start(directory,openJournal)).length,3);
});

for(const ending of ['\n',''])test(`a whole header appended after other rows ${ending?'with':'without'} its newline is moved to the top and starts again`,async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener();
 await start(directory,openJournal);
 const header=(await readFile(ledgerPath(directory),'utf8')).split('\n')[0];
 await writeFile(ledgerPath(directory),`${legacyRow}\n${header}${ending}`);
 await start(directory,openJournal);
 assert.equal(await readFile(ledgerPath(directory),'utf8'),`${header}\n${legacyRow}\n`);
 assert.equal((await start(directory,openJournal)).length,3);
});

test('a header after other rows is not moved when it names other journals, is repeated or is not the last line',async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener();
 await start(directory,openJournal);
 const header=(await readFile(ledgerPath(directory),'utf8')).split('\n')[0],other=JSON.parse(header);
 other.journals=Object.fromEntries(Object.keys(other.journals).map(name=>[name,'f'.repeat(32)]));
 for(const [ledger,refusal] of [
  [`${legacyRow}\n${JSON.stringify(other)}\n`,/names other issuance journals/],
  [`${header}\n${legacyRow}\n${header}\n`,/malformed or repeated/],
  [`${legacyRow}\n${header}\n${legacyRow}\n`,/cannot be read/],
  // The last line only starts like a header; the valid one is the first line.
  [`${header}\n${legacyRow}\n${header.slice(0,-1)}\n`,/cannot be read/],
  [`${header}\n${header.slice(0,-1)}\n`,/cannot be read/],
 ]){
  await writeFile(ledgerPath(directory),ledger);
  await assert.rejects(start(directory,openJournal),refusal);
  assert.equal(await readFile(ledgerPath(directory),'utf8'),ledger);
 }
});

// A first start stopped between creating a journal's file and writing to it.
test('an empty journal file is created again while no binding exists, by the shipped journal opener too',async t=>{
 const {openDurableWalletJournal}=await import('@kynesyslabs/dacs-client/wallet/durable-journal');
 for(const openJournal of [journalOpener(),openDurableWalletJournal])for(const name of SELLER_ISSUANCE_JOURNALS){
  const directory=await stateDirectory(t);
  await writeFile(join(directory,name),'',{mode:0o600});
  assert.equal((await start(directory,openJournal)).length,3);
  assert.equal((await start(directory,openJournal)).length,3);
 }
});

test('an empty journal file is kept and refused once a binding exists, whole or cut short, and a written one always',async t=>{
 const {openDurableWalletJournal}=await import('@kynesyslabs/dacs-client/wallet/durable-journal'),[name]=SELLER_ISSUANCE_JOURNALS;
 for(const state of ['bound','binding cut short','written']){
  const directory=await stateDirectory(t),path=join(directory,name),binding=join(directory,'evidence','seller-issuance-journals.json');
  if(state!=='written')await start(directory,openDurableWalletJournal);
  // The binding is written before the ledger, so a cut binding has no ledger yet.
  if(state==='binding cut short'){await writeFile(binding,'');await rm(ledgerPath(directory));}
  await writeFile(path,state==='written'?'TEST':'');await rm(`${path}-wal`,{force:true});
  const {ino}=await stat(path);
  await assert.rejects(start(directory,openDurableWalletJournal),new RegExp(`seller issuance journal ${name} refused`),state);
  assert.equal((await stat(path)).ino,ino,`${state}: the file is not replaced`);
 }
});

// A power loss mid-append leaves the ledger's last context line unterminated and not complete JSON.
const contextHold=JSON.stringify({format:'dacs-node2-seller-context-admission/v1',event:'hold',holdId:'TEST hold',jobId:JOB,effect:'a'.repeat(64),writes:1,totalOs:'4',recordedAt:300});
const tornContextHold=contextHold.slice(0,contextHold.length-12);
const boundLedgerWithTail=async(directory,openJournal,tail)=>{
 await start(directory,openJournal);
 const kept=`${await readFile(ledgerPath(directory),'utf8')}${contextHold}\n`;
 await writeFile(ledgerPath(directory),`${kept}${tail}`);
 return kept;
};

test('a start cuts a torn context line from the bound ledger and keeps the rows before it',async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener();
 const kept=await boundLedgerWithTail(directory,openJournal,tornContextHold);
 assert.equal((await start(directory,openJournal)).length,3);
 assert.equal(await readFile(ledgerPath(directory),'utf8'),kept);
 assert.equal(parsePolicyLedger(kept).rows.length,1);
});

test('a start refuses a bound ledger with a torn context line while another writer holds the ledger lock',async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener();
 const kept=await boundLedgerWithTail(directory,openJournal,tornContextHold);
 await mkdir(`${ledgerPath(directory)}.policy-lock`,{recursive:true,mode:0o700});
 const writer=await acquireSellerStateLock(`${ledgerPath(directory)}.policy-lock`,{now:()=>T0});
 await assert.rejects(start(directory,openJournal),{code:'seller_state_locked'});
 assert.equal(await readFile(ledgerPath(directory),'utf8'),`${kept}${tornContextHold}`);
 writer.release();assert.equal((await start(directory,openJournal)).length,3);
 assert.equal(await readFile(ledgerPath(directory),'utf8'),kept);
});

test('a start still refuses a bound ledger whose tail is only the first 16 bytes of a line and keeps it unchanged',async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener();
 const tail='{"format":"dacs-';
 const kept=await boundLedgerWithTail(directory,openJournal,tail);
 await assert.rejects(start(directory,openJournal),/ledger/i);
 assert.equal(await readFile(ledgerPath(directory),'utf8'),`${kept}${tail}`);
});

test('a start still refuses a bound ledger whose last line is torn but not a context line',async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener();
 const tail='{"format":"not-a-seller-line","event":';
 const kept=await boundLedgerWithTail(directory,openJournal,tail);
 await assert.rejects(start(directory,openJournal),/ledger/i);
 assert.equal(await readFile(ledgerPath(directory),'utf8'),`${kept}${tail}`);
});

test('an async journal opener refuses the first start and saves no binding',async t=>{
 const directory=await stateDirectory(t),asyncOpener=journalOpener();
 await assert.rejects(start(directory,async(request)=>asyncOpener(request)),/journal opener must return/);
 await assert.rejects(readFile(join(directory,'evidence','seller-issuance-journals.json')),{code:'ENOENT'});
 assert.equal((await start(directory,journalOpener())).length,3);
});

for(const [label,journalId] of [['a non-hex id','journal-0'],['an uppercase hex id','A'.repeat(32)]])
test(`an opener returning ${label} refuses the first start, closes it and saves no binding`,async t=>{
 const directory=await stateDirectory(t),closed=[];
 await assert.rejects(start(directory,({path})=>({journalId,close(){closed.push(path);}})),/journalId must be 32 lowercase hex/);
 assert.equal(closed.length,1);
 await assert.rejects(readFile(join(directory,'evidence','seller-issuance-journals.json')),{code:'ENOENT'});
 assert.equal((await start(directory,journalOpener())).length,3);
});

test('an opener that ignores expectedJournalId and returns another journal refuses the start and closes it',async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener();
 await start(directory,openJournal);
 const closed=[];
 const swapping=({path})=>({journalId:'f'.repeat(32),close(){closed.push(path);}});
 await assert.rejects(start(directory,swapping),/does not match the bound journal/);
 assert.equal(closed.length,1);
 assert.equal((await start(directory,openJournal)).length,3);
});

test('a start that fails throws its own error when its state lock cannot be released either',async t=>{
 const directory=await stateDirectory(t),openJournal=journalOpener();await start(directory,openJournal);
 // The journal opener fails after replacing the lock file with a directory, which the release cannot read.
 const failing=()=>{rmSync(join(directory,'seller-state.lock'));mkdirSync(join(directory,'seller-state.lock'));throw new Error('TEST journal opener failed');};
 await assert.rejects(openSellerIssuanceJournals({directory,openJournal:failing,opened:[],now:()=>T0}),/TEST journal opener failed/);
});
