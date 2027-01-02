// Offline test vectors. All keys are synthetic test data. No production randomness here.
import { createHash, createPrivateKey, createPublicKey, sign, verify, webcrypto } from 'node:crypto'
import assert from 'node:assert/strict'
const { subtle } = webcrypto
const utf = s => Buffer.from(s, 'utf8')
const hex = b => Buffer.from(b).toString('hex')
const raw = s => Buffer.from(s, 'hex')
const url = b => Buffer.from(b).toString('base64url')
const unurl = s => Buffer.from(s, 'base64url')
const H = b => createHash('sha256').update(b).digest('hex')
// Only the closed fixture types occur here. Real readers also need raw JSON admission.
function j(x) {
  if (Array.isArray(x)) return '[' + x.map(j).join(',') + ']'
  if (x === null || typeof x !== 'object') return JSON.stringify(x)
  return '{' + Object.keys(x).sort().map(k => JSON.stringify(k) + ':' + j(x[k])).join(',') + '}'
}
const J = x => utf(j(x))
const hash = x => H(J(x))
// The identifier separates the two fixture namespaces, including every test secret.
async function example(id,jobId,middle,minPct,first,agreed,top,amountOs) {
  const fixture = name => H(utf('sheet-three/' + id + '/' + name))
  const seeds = {}
  function key(name, x = false) {
    seeds[name] = fixture(name)
    const oid = x ? '6e' : '70'
    const der = raw('302e020100300506032b65' + oid + '04220420' + seeds[name])
    const priv = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
    const pub = createPublicKey(priv)
    const id = hex(pub.export({ format: 'der', type: 'spki' }).subarray(-32))
    return { priv, pub, id, claim: 'did:demos:agent:' + id, der }
  }
  const B = key('buyer'), S = key('seller'), N = key('node')
  const A = key('buyer-fresh', true), Z = key('seller-fresh', true), K = key('seller-entry', true)
  const algorithm = 'ed25519'
  function signature(k, text) {
    const b = sign(null, utf(text), k.priv)
    assert(verify(null, utf(text), k.pub, b))
    return b
  }
  const trace = {}
  function signed(name, k, tag, body) {
    const digest = hash(body), text = tag + digest
    trace[name] = { digest, text }
    return { ...body, signature: { signatureVersion: '1', signer: k.claim, algorithm, value: url(signature(k, text)) } }
  }
  const t = 1798243200000
  const listingRef = { listingId: 'example-item', version: 3, contentHash: fixture('listing') }
  const buyer = B.claim, seller = S.claim
  const l2psUid = 'dacs-p2-testnet', nodeKey = N.id
  const origin = 'wss://relay.invalid'
  function party(role, primaryClaim, signer) {
    return {role, primaryClaim, bundleHash:fixture(role+'-bundle'), vetRecordRef:{
      anchor:{kind:'storage-program',locator:'dacs2:composite:'+jobId+':'+primaryClaim.replaceAll(':','%3A')},
      contentHash:fixture(role+'-vet'),signer
    }}
  }
  const parties = [party('buyer',buyer,seller),party('seller',seller,buyer)]
  const expiresAt = t + 300000
  const entry = signed('entry',S,'dacs-x-rfq-entry:v1:',{
    entryVersion:'1',jobId,buyer,seller,listingRef,origin,nodeKey,l2psUid,entryKey:K.id,expiresAt
  })
  const context = {contextVersion:'1',entryHash:hash(entry),parties}
  const contextHash = hash(context)
  function opening(role, k, pub, prior) {
    return signed(role+'Open',k,'dacs-x-rfq-open:v1:',{
      openVersion:'1',contextHash,role,fresh:fixture(role+'-random'),lockKey:pub.id,prior
    })
  }
  const buyerOpen = opening('buyer',B,A,null), buyerNonce = hash(buyerOpen)
  const sellerOpen = opening('seller',S,Z,buyerNonce), sellerNonce = hash(sellerOpen)
  const seed = {channelSeedVersion:'1',jobId,listingRef,buyer,seller,buyerNonce,sellerNonce}
  const seedHash = hash(seed), channelId = H('dacs-x-channel-id:v1:' + seedHash)
  const price = amount => ({amount,currency:'DEM'})
  const turnTag = 'dacs-canonical-channel-message:v1:'
  function turn(k, sequence, type, part, name=type, offset=1000*sequence, repliesTo=sequence-1) {
    const m = { canonicalChannelMessageVersion:'1',channelId,sequence,sender:k.claim,sentAt:t+offset,
      type,body:{rfqBodyVersion:'1',...part} }
    if (!['offer','abort'].includes(type)) m.refs = {repliesTo}
    return signed(name,k,turnTag,m)
  }
  const offer = turn(B,1,'offer',{price:price(first)})
  const counter = turn(S,2,'counter',{price:price(agreed)})
  const accept = turn(B,3,'accept',{acceptedSequence:2})
  const reject = turn(S,4,'reject',{reason:'price'},'reject',2000,1)
  const abort = turn(B,101,'abort',{reason:'withdrawn'},'abort',2100)
  const decline = turn(S,103,'abort',{reason:'withdrawn'},'decline',5200)
  const bad = turn(B,7,'offer',{price:price('12')},'bad',1200)
  const invalid = turn(S,bad.sequence+100,'abort',{reason:'invalid-message'},'invalid',2200)
  function receipt(k, m, name=m.type) {
    return signed(name+'Receipt',k,'dacs-channel-receipt:v1:',{channelReceiptVersion:'1',
      channelId,sequence:m.sequence,messageHash:trace[name].digest,receiver:k.claim})
  }
  const messages = [offer,counter,accept,reject,abort,decline,bad,invalid]
  assert.equal(new Set(messages.map(m => m.sequence)).size,messages.length)
  const received = [receipt(S,offer),receipt(B,counter),receipt(S,accept),receipt(B,reject),receipt(S,abort),
    receipt(B,decline,'decline'),receipt(S,bad,'bad'),receipt(B,invalid,'invalid')]
  received.forEach((r,i) => {
    const {signature,...m} = messages[i]
    assert.equal(r.messageHash,hash(m))
    assert.equal(r.sequence,m.sequence)
    assert.equal(r.receiver,r.signature.signer)
    assert.notEqual(r.receiver,signature.signer)
  })
  const generatedAt = t+4000
  const draft = { payeeBoundAgreementVersion:'1',jobId,listingRef,parties,
    derivedFromPattern:'rfq', derivedFromChannel:{subnet:channelId,lastMessageHash:trace.accept.digest},generatedAt,
    terms:{ deliverable:{deliverableType:'storage-program',hash:fixture('deliverable')},
      price:price(agreed),rail:{railId:'demos-native:DEM',railVersion:1}, deadline:generatedAt+3600000,
      payoutBindings:[{railId:'demos-native:DEM',phaseIndex:2,payeeAddress:'0x'+S.id}] } }
  const agreementHash = hash(draft), separator = 'dacs-payee-bound-agreement:v1:'
  const text = separator+agreementHash
  trace.agreement = {digest:agreementHash,text}
  const withHash = (o,k) => ({...o,[k]:hash(o)})
  const plan = withHash({planVersion:'1',draft,agreementHash,separator,signedBytes:[...utf(text)],
    requiredSigners: [{role:'buyer',party:buyer},{role:'seller',party:seller}]},'planHash')
  function contribution(k,role) {
    const party = k.claim
    return withHash({contributionVersion:'1',planHash:plan.planHash,role,party,
      signature:{party,algorithm,value:url(signature(k,text))}}, 'contributionHash')
  }
  const buyerContribution = contribution(B,'buyer'), sellerContribution = contribution(S,'seller')
  const proposal = {...draft,signatures:[buyerContribution.signature]}
  const final = {...draft,signatures:[buyerContribution.signature,sellerContribution.signature]}
  const direct = (kind,agreement) => ({directVersion:'1',channelId,kind,agreement})
  const propose = direct('propose',proposal), complete = direct('complete',final)
  function packet(k,detail) {
    return withHash({packetVersion:'1',jobId,channelId,sender:k.claim,recipient:k===B?seller:buyer,...detail},'packetId')
  }
  const packets = [packet(B,{kind:'turn',message:url(J(offer))}),
    packet(S,{kind:'turn',message:url(J(counter))}),packet(B,{kind:'turn',message:url(J(accept))}),
    packet(B,{kind:'agreement-proposal',plan,buyerContribution}),
    packet(S,{kind:'agreement-contribution',sellerContribution})]
  async function dh(mine,theirs) {
    const a = await subtle.importKey('pkcs8',mine.der,'X25519',false,['deriveBits'])
    const b = await subtle.importKey('raw',raw(theirs.id),'X25519',false,[])
    const z = Buffer.from(await subtle.deriveBits({name:'X25519',public:b},a,256))
    assert(!z.equals(Buffer.alloc(32)))
    return z
  }
  const initial = await dh(A,K), shared = await dh(A,Z)
  assert.deepEqual(initial,await dh(K,A))
  assert.deepEqual(shared,await dh(Z,A))
  const keys = {}
  const used = new Set()
  async function box(name,stage,from,to,object) {
    const ephemeralKey = from===B ? A.id : Z.id
    const secret = stage==='init' ? initial : shared
    const salt = stage==='init' ? contextHash : stage==='reply' ? buyerNonce : channelId
    const info = {lockVersion:'1',contextHash,stage,from:from.id,to:to.id}
    const ikm = await subtle.importKey('raw',secret,'HKDF',false,['deriveBits'])
    const kb = await subtle.deriveBits({name:'HKDF',hash:'SHA-256',salt:raw(salt),info:J(info)},ikm,256)
    keys[stage+'-'+(from===B?'buyer':'seller')] = {salt,info,key:hex(kb)}
    const aes = await subtle.importKey('raw',kb,'AES-GCM',false,['encrypt','decrypt'])
    const iv = raw(fixture(name+'-iv')).subarray(0,12)
    const nonce = url(iv)
    assert(!used.has(hex(kb)+nonce))
    used.add(hex(kb)+nonce)
    const aad = {...info,salt,ephemeralKey,nonce}
    const data = J(object)
    assert(data.length<=16380)
    const padded = Buffer.alloc(16384)
    padded.writeUInt32BE(data.length)
    data.copy(padded,4)
    const params = {name:'AES-GCM',iv,additionalData:J(aad),tagLength:128}
    const encoded = Buffer.from(await subtle.encrypt(params,aes,padded))
    assert.equal(encoded.length,16400)
    const encrypted = {ciphertext:url(encoded),nonce,ephemeralKey}
    assert.equal(encrypted.ciphertext.length,21867)
    const messageHash = H(encoded)
    const recovered = Buffer.from(await subtle.decrypt(params,aes,unurl(encrypted.ciphertext)))
    assert.deepEqual(recovered,padded)
    assert.deepEqual(JSON.parse(recovered.subarray(4,4+recovered.readUInt32BE()).toString()),object)
    assert(recovered.subarray(data.length+4).every(n=>n===0))
    await assert.rejects(subtle.decrypt({...params,additionalData:J({...aad,from:to.id})},aes,encoded))
    const corrupt = Buffer.from(encoded)
    corrupt[0] ^= 1
    await assert.rejects(subtle.decrypt(params,aes,corrupt))
    return {aad,bytes:data.length,zeroBytes:16380-data.length,lengthHex:hex(padded.subarray(0,4)),
      paddedHash:H(padded),messageHash,encrypted}
  }
  const locks = {}
  for (const [name,author,body] of [
    ['buyerOpen',B,buyerOpen],['sellerOpen',S,sellerOpen],['offer',B,offer],['offerReceipt',S,received[0]],
    ['counter',S,counter],['counterReceipt',B,received[1]],['accept',B,accept],['acceptReceipt',S,received[2]],
    ['propose',B,propose],['complete',S,complete],
    ['reject',S,reject],['abort',B,abort],['decline',S,decline],['bad',B,bad],['invalid',S,invalid],
    ['rejectReceipt',B,received[3]],['abortReceipt',S,received[4]],['declineReceipt',B,received[5]],
    ['badReceipt',S,received[6]],['invalidReceipt',B,received[7]]
  ]) {
    const stage = name==='buyerOpen'?'init':name==='sellerOpen'?'reply':'data'
    const stats = await box(name,stage,author,author===B?S:B,body)
    // Reconstruct the other full boxes from the supplied inputs and nonces.
    if (!['offer','complete'].includes(name)) delete stats.encrypted
    locks[name] = stats
  }
  const session = fixture('process'), hello = fixture('challenge').slice(0,32)
  const frame = (type,payload,timestamp,requestId) => ({type,payload,timestamp,...(requestId?{requestId}:{})})
  const prefix = 'l2ps-im:v2:'
  const ownName = '0x'+nodeKey // The node writes its own key with 0x.
  const helloText = prefix+'hello:'+ownName+':'+session+':'+hello
  const registerText = prefix+'register:'+ownName+':'+session+':'+l2psUid+':'+B.id+':'+t
  const historyText = prefix+'history:'+ownName+':'+session+':'+l2psUid+':'+S.id+':'+(t+6000)
  const {messageHash,encrypted} = locks.offer
  const frames = {
    url:origin+'/?hello='+hello,helloText,registerText,historyText,
    hello:frame('hello',{nodeKey:ownName,session,proofDomain:'l2ps-im:v2',signature:{type:algorithm,data:hex(signature(N,helloText))}},t),
    register:frame('register',{publicKey:B.id,l2psUid,proof:hex(signature(B,registerText))},t,'r1'),
    registered:frame('registered',{success:true,publicKey:B.id,l2psUid,onlinePeers:[S.id]},t,'r1'),
    send:frame('send',{to:S.id,encrypted,messageHash},t+1000,'r2'),
    sent:frame('message_sent',{messageHash,l2psStatus:'submitted'},t+1010,'r2'),
    queued:frame('message_queued',{messageHash,status:'queued'},t+1010,'r2'),
    push:frame('message',{from:B.id,encrypted,messageHash,offline:false},t+1010),
    history:frame('history',{peerKey:S.id,limit:32,proof:hex(signature(B,historyText))},t+6000,'r3'),
    page:frame('history_response',{messages:[{id:'row-1',from:B.id,to:S.id,messageHash,encrypted,
      l2psUid,l2psTxHash:null,timestamp:t+1005,status:'delivered'}],hasMore:false},t+6010,'r3'),
    error:frame('error',{code:'RATE_LIMITED',message:'test',retryAfterMs:2000},t+6010,'r3')
  }
  assert(J(frames.send).length<262144)
  // Accepted buyer checkpoint under the proposed count. Time is local.
  const binding = party => Object.fromEntries(Object.entries(party).filter(([field]) => field !== 'role'))
  const rfqSession = {
    rfqSessionVersion:'1',jobId,listingPin:listingRef,channelId,
    buyer:binding(parties[0]),seller:binding(parties[1]),
    pricing:{kind:'negotiable',bandCenter:price(middle),minPct,maxPct:10},
    initiator:'buyer',maxTurns:4,timeoutMs:300000,startedAt:t,awaitingSince:t+3100,
    expectedSender:buyer,lastSequence:3,lastMessageHash:trace.accept.digest,turnCount:2,
    status:'accepted',standingProposal:{rfqProposalVersion:'1',price:counter.body.price,sequence:2,proposer:seller},
    agreed:{...counter.body.price,sequence:3,messageHash:trace.accept.digest}
  }
  assert.equal(entry.entryKey,K.id)
  assert.equal(trace.entry.text,'dacs-x-rfq-entry:v1:'+trace.entry.digest)
  assert.notEqual(trace.entry.digest,context.entryHash)
  const agreementApproval = {generatedAt,agreementHash}
  const handoff = {jobId,agreementHash,price:final.terms.price,
    payee:final.terms.payoutBindings[0].payeeAddress,deadline:final.terms.deadline}
  // Failed first turn as saved by the seller, before its abort is confirmed.
  const badPacket = packet(B,{kind:'turn',message:url(J(bad))})
  const wrongMessage = {sequence:bad.sequence,messageHash:trace.bad.digest,
    message:badPacket.message,packetId:badPacket.packetId}
  const wrong = {priorCount:0,turnCount:1,status:'aborted',transcript:[],wrongMessage,
    inboxPacketIds:[badPacket.packetId],lastSequence:bad.sequence,lastMessageHash:trace.bad.digest,
    highWater:bad.sequence,abort:invalid,numberGiven:invalid.sequence,reason:'invalid-message'}
  assert.equal(wrong.numberGiven,Math.max(wrong.highWater,0)+100)
  assert.equal(wrong.wrongMessage.messageHash,received[6].messageHash)
  assert.equal(invalid.sequence,107)
  assert.equal(context.entryHash,hash(entry))
  assert.deepEqual(final.terms.price,rfqSession.standingProposal.price)
  assert.equal(accept.body.acceptedSequence,rfqSession.standingProposal.sequence)
  assert.equal(rfqSession.agreed.messageHash,final.derivedFromChannel.lastMessageHash)
  for (const box of Object.values(locks)) {
    const saved = box.aad.from === B.id ? buyerOpen : sellerOpen
    assert.equal(box.aad.ephemeralKey,saved.lockKey)
    if (box.encrypted) assert.equal(box.encrypted.ephemeralKey,saved.lockKey)
  }
  const {signatures,...checkUnsigned} = final
  assert.equal(hash(checkUnsigned),agreementApproval.agreementHash)
  for (const [i,k] of [B,S].entries()) {
    assert.equal(signatures[i].party,k.claim)
    assert(verify(null,utf(separator+hash(checkUnsigned)),k.pub,unurl(signatures[i].value)))
  }
  assert.equal(hash(buyerOpen),seed.buyerNonce)
  assert.equal(hash(sellerOpen),seed.sellerNonce)
  assert.equal(H(unurl(frames.send.payload.encrypted.ciphertext)),frames.push.payload.messageHash)
  const [whole,fraction=''] = agreed.split('.')
  assert.equal(BigInt(whole)*1000000000n+BigInt(fraction.padEnd(9,'0')),BigInt(amountOs))
  const prices = {middle,minPct,maxPct:10,lower:id==='rules'?'7':'2',upper:id==='rules'?'11':'2.8',first,agreed,top,amountOs}
  const scale = 10 ** (middle.split('.')[1]?.length ?? 0)
  const center = Number(middle)*scale
  const endpoint = pct => String(Math.floor((center*pct+50)/100)/scale)
  assert.equal(endpoint(100-minPct),prices.lower)
  assert.equal(endpoint(110),prices.upper)
  assert(Number(agreed)<=Number(top) && Number(agreed)!==Number(middle))
  assert(Number(bad.body.price.amount)>Number(prices.upper))
  if (id==='purchase') assert.equal(handoff.price.amount,'2.3')
  return {prices,seeds,entry,context,contextHash,buyerOpen,sellerOpen,seed,seedHash,channelId,trace,
    turns:{offer,counter,accept,reject,abort,decline,bad,invalid},received,plan,buyerContribution,sellerContribution,
    propose,complete,packets,rfqSession,agreementApproval,handoff,wrong,entrySecret:hex(initial),shared:hex(shared),keys,locks,frames}
}
const vectors = {
  note:'Synthetic data only. Listing, deliverable, Vet and bundle hashes are placeholders. The endings are alternatives. No payment is made.',
  rules:await example('rules','01KD9Q0V3M0000000000000001','10',30,'8','9','9.5','9000000000'),
  purchase:await example('purchase','01KD9Q0V3M0000000000000002','2.5',20,'2.1','2.3','2.4','2300000000')
}
console.log(JSON.stringify(vectors,null,2))
