import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

const PRIVATE_FILE_MODE=0o600;
const TEMPORARY_SUFFIX_BYTES=6;
// A final symbolic link fails the open (ELOOP), and a FIFO opens without waiting for a writer.
const BOUNDED_READ_FLAGS=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK;

/**
 * Reads at most `maxBytes + 1` bytes of the regular file at `path`, so a caller's parser that admits `maxBytes` refuses a
 * larger file. A symbolic link at `path` fails the open with ELOOP. Throws a TypeError with `code: 'listing_stage_not_regular'`
 * for anything that is not a regular file, and rethrows every filesystem error unchanged.
 */
export async function readFileUpTo(path,maxBytes){
  const handle=await open(path,BOUNDED_READ_FLAGS);
  try{
    if(!(await handle.stat()).isFile())throw Object.assign(new TypeError(`${path} is not a regular file`),{code:'listing_stage_not_regular'});
    const buffer=Buffer.alloc(maxBytes+1);
    let length=0;
    for(let bytesRead=1;bytesRead>0&&length<buffer.length;length+=bytesRead)({bytesRead}=await handle.read(buffer,length,buffer.length-length,length));
    return buffer.subarray(0,length);
  }finally{await handle.close();}
}

// A failed open or sync is rethrown with the path in its message, the original error as `cause` and its `code`.
function syncError(path,cause){return Object.assign(new Error(`cannot sync ${path}: ${cause?.message??cause}`,{cause}),{code:cause?.code});}

async function syncPath(path){
  try{const handle=await open(path,'r');try{await handle.sync();}finally{await handle.close();}}
  catch(cause){throw syncError(path,cause);}
}

/** Flushes a file written through `handle` to disk. Throws an error naming `path`, with the original as `cause`, if the sync fails. */
async function syncHandle(handle,path){
  try{await handle.sync();}
  catch(cause){throw syncError(path,cause);}
}

/** Flushes the entries of a directory to disk. Throws an error naming the directory, with the original as `cause`, if it cannot be opened or synced. */
export const syncDirectory=syncPath;

/** Flushes the contents of an existing file to disk without changing it. Throws an error naming the file, with the original as `cause`, if it cannot be opened or synced. */
export const syncFile=syncPath;

/**
 * The sync steps durable publishing takes: `file(handle, path)` for a file written through `handle`,
 * `directory(path)` for the entries of a directory. A caller may pass its own to observe or fail them.
 */
export const DURABLE_SYNC=Object.freeze({file:syncHandle,directory:syncDirectory});

const temporaryName=(path)=>`${path}.${process.pid}.${randomBytes(TEMPORARY_SUFFIX_BYTES).toString('hex')}.tmp`;

// Writes `text` to the new file `temporary`, exactly mode 0600, and syncs it.
async function writeTemporary(temporary,text,sync){
  const handle=await open(temporary,'wx',PRIVATE_FILE_MODE);
  try{await handle.chmod(PRIVATE_FILE_MODE);await handle.writeFile(text,{encoding:'utf8'});await sync.file(handle,temporary);}finally{await handle.close();}
}

/**
 * Replaces the file at `path`, or creates it, so that a reader sees the whole old text or the whole new `text` and never a part.
 * The text goes to a synced temporary file next to `path`, exactly mode 0600, which is renamed over it, and the directory is
 * synced before this returns. For a file with one writer. Any error is thrown; the temporary file is removed in every case
 * except a crash, which leaves it unpublished and never read.
 */
export async function replaceFile(path,text,sync=DURABLE_SYNC){
  const temporary=temporaryName(path);
  try{await writeTemporary(temporary,text,sync);await rename(temporary,path);}
  catch(error){await unlink(temporary).catch(()=>{});throw error;}
  await sync.directory(dirname(path));
}

/**
 * Writes `text` to a new file at `path`, exactly mode 0600 whatever the umask, so that the file is there whole or not at all.
 * The text goes to a synced temporary file next to `path`, which is linked into place (a link
 * never replaces a file, so an existing mnemonic or secret is never overwritten), and the
 * directory is synced before this returns. Each sync goes through `sync` (DURABLE_SYNC by default).
 * Returns true when the file was published, false when a file already exists at `path`
 * (left unchanged). Any other error is thrown; the temporary file is removed in every case
 * except a crash, which leaves it unpublished and never read.
 */
export async function publishFileExclusive(path,text,sync=DURABLE_SYNC){
  const temporary=temporaryName(path);
  let published=false;
  try{
    await writeTemporary(temporary,text,sync);
    try{await link(temporary,path);published=true;}
    catch(error){if(error?.code!=='EEXIST')throw error;}
  }finally{await unlink(temporary).catch(()=>{});}
  if(published)await sync.directory(dirname(path));
  return published;
}
