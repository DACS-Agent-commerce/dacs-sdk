import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir,mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { appendApprovalLedgerLine } from '../src/devnet-demo/approval-ledger-append.mjs';
import { spyOnFsync } from './helpers/fsync-spy.mjs';
const CHILD_TIMEOUT_MS=60_000;const fixture=async(t)=>{const dir=await mkdtemp(join(tmpdir(),'TEST-ledger-append-'));t.after(()=>rm(dir,{recursive:true,force:true}));return dir;};
const recordSyncs=(work)=>{
 const spy=spyOnFsync();
 try{work();}finally{spy.restore();}
 return spy.synced;
};

test('ledger appends preserve an unterminated last record',async t=>{
 const path=join(await fixture(t),'ledger');await writeFile(path,JSON.stringify({record:'first'}));
 appendApprovalLedgerLine(path,{record:'second'});
 assert.deepEqual((await readFile(path,'utf8')).trimEnd().split('\n').map(JSON.parse),[{record:'first'},{record:'second'}]);
});

test('an append reads only the last byte of the ledger',async t=>{
 const path=join(await fixture(t),'ledger'),first=`${JSON.stringify({record:'first'})}\n`.repeat(50),readSizes=[],originalReadFile=fs.readFileSync,originalRead=fs.readSync;
 await writeFile(path,first);
 try{
  fs.readFileSync=()=>{throw new Error('TEST the whole ledger was read');};
  fs.readSync=(descriptor,buffer,...rest)=>{readSizes.push(buffer.length);return originalRead(descriptor,buffer,...rest);};
  syncBuiltinESMExports();
  appendApprovalLedgerLine(path,{record:'second'});
 }finally{fs.readFileSync=originalReadFile;fs.readSync=originalRead;syncBuiltinESMExports();}
 assert.deepEqual(readSizes,[1]);
 const lines=(await readFile(path,'utf8')).trimEnd().split('\n').map(JSON.parse);
 assert.equal(lines.length,51);
 assert.deepEqual(lines.at(-1),{record:'second'});
});

test('ledger publication creates one private leaf and syncs the file, the leaf and its entry in the parent',async t=>{
 const dir=await fixture(t),path=join(dir,'leaf','ledger');
 const synced=recordSyncs(()=>appendApprovalLedgerLine(path,{record:'first'}));
 for(const expected of [path,dirname(path),dir])assert(synced.includes(expected),expected);
 assert.equal(fs.statSync(dirname(path)).mode&0o777,0o700);
});

test('a ledger two missing levels deep is refused before any directory is created',async t=>{
 const dir=await fixture(t),path=join(dir,'missing','leaf','ledger');
 assert.throws(()=>appendApprovalLedgerLine(path,{record:'first'}),error=>error.code==='ENOENT');
 assert.equal(fs.existsSync(join(dir,'missing')),false);
});

const syncInChildProcess=`
const [ledgerPath,moduleUrl,spyUrl]=process.argv.slice(1);
const { spyOnFsync }=await import(spyUrl);
const { synced }=spyOnFsync();
const { syncApprovalLedger }=await import(moduleUrl);
syncApprovalLedger(ledgerPath);
console.log(JSON.stringify({pid:process.pid,synced}));
`;

test('a retry in a fresh process syncs the leaf entry a crash left unsynced',async t=>{
 const dir=await fixture(t),path=join(dir,'leaf','ledger');
 await mkdir(dirname(path),{mode:0o700});await writeFile(path,`${JSON.stringify({record:'first'})}\n`);
 const moduleUrl=new URL('../src/devnet-demo/approval-ledger-append.mjs',import.meta.url).href;
 const spyUrl=new URL('./helpers/fsync-spy.mjs',import.meta.url).href;
 const child=spawnSync(process.execPath,['--input-type=module','-e',syncInChildProcess,'--',path,moduleUrl,spyUrl],{encoding:'utf8',timeout:CHILD_TIMEOUT_MS});
 assert.equal(child.status,0,child.error?.message??child.stderr);
 const {pid,synced}=JSON.parse(child.stdout);
 assert.notEqual(pid,process.pid);
 for(const expected of [path,dirname(path),dir])assert(synced.includes(expected),expected);
});

for(const stage of ['file','directory'])test(`ledger ${stage} sync failure is reported and a retry syncs retained publication`,async t=>{
 const dir=await fixture(t),path=join(dir,'leaf','ledger'),original=fs.fsyncSync,cause=new Error(`TEST ${stage} sync failure`);
 try{
  // The directory case fails the ledger's own directory: its parent is synced before the line is written.
  const target=stage==='file'?path:dirname(path);
  fs.fsyncSync=fd=>{if(fs.fstatSync(fd).ino===fs.statSync(target,{throwIfNoEntry:false})?.ino)throw cause;return original(fd);};syncBuiltinESMExports();
  assert.throws(()=>appendApprovalLedgerLine(path,{record:'first'}),error=>error===cause);
 }finally{fs.fsyncSync=original;syncBuiltinESMExports();}
 const synced=recordSyncs(()=>appendApprovalLedgerLine(path,{record:'retry'}));
 assert(synced.includes(dir));
 assert.equal((await readFile(path,'utf8')).trim().split('\n').length,2);
});

test('a parent directory that cannot be synced refuses the append with the ledger as it was',async t=>{
 const dir=await fixture(t),path=join(dir,'leaf','ledger'),first=`${JSON.stringify({record:'first'})}\n`,original=fs.fsyncSync,cause=new Error('TEST parent sync failure');
 await mkdir(dirname(path),{mode:0o700});await writeFile(path,first);
 try{
  fs.fsyncSync=fd=>{if(fs.fstatSync(fd).ino===fs.statSync(dir).ino)throw cause;return original(fd);};syncBuiltinESMExports();
  assert.throws(()=>appendApprovalLedgerLine(path,{record:'second'}),error=>error===cause);
 }finally{fs.fsyncSync=original;syncBuiltinESMExports();}
 assert.equal(await readFile(path,'utf8'),first);
 appendApprovalLedgerLine(path,{record:'second'});
 assert.equal((await readFile(path,'utf8')).trim().split('\n').length,2);
});

test('a failed write is undone to the earlier size and the retry appends the line once',async t=>{
 const path=join(await fixture(t),'ledger'),first=`${JSON.stringify({record:'first'})}\n`,original=fs.writeSync,cause=new Error('TEST write failure');
 await writeFile(path,first);
 try{
  fs.writeSync=(descriptor,buffer,offset)=>{original(descriptor,buffer,offset,5);throw cause;};syncBuiltinESMExports();
  assert.throws(()=>appendApprovalLedgerLine(path,{record:'second'}),error=>error===cause);
 }finally{fs.writeSync=original;syncBuiltinESMExports();}
 assert.equal(await readFile(path,'utf8'),first);
 appendApprovalLedgerLine(path,{record:'second'});
 assert.deepEqual((await readFile(path,'utf8')).trimEnd().split('\n').map(JSON.parse),[{record:'first'},{record:'second'}]);
});
