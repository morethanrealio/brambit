// A stand-in for the sealed machine of the private chat: the other end of the
// near-v4 encryption (@nearai/inference-sdk 0.6.0, src/core/e2ee-v4.ts), written
// with node:crypto so a test can read what a browser sealed and seal the reply.
// It proves nothing about the hardware: the evidence is checked by the SDK.
import crypto from 'node:crypto';

const DER = { private: Buffer.from('302e020100300506032b656e04220420', 'hex'), public: Buffer.from('302a300506032b656e032100', 'hex') };
const dh = (priv, pub) => crypto.diffieHellman({
  privateKey: crypto.createPrivateKey({ key: Buffer.concat([DER.private, priv]), format: 'der', type: 'pkcs8' }),
  publicKey: crypto.createPublicKey({ key: Buffer.concat([DER.public, pub]), format: 'der', type: 'spki' }),
});
const hkdf = (ikm, salt, info) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, 32));

// XChaCha20-Poly1305 over Node's ChaCha20-Poly1305: HChaCha20 derives the subkey.
function subkey(key, nonce) {
  const s = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574,
    ...Array.from({ length: 8 }, (_, i) => key.readUInt32LE(i * 4)), ...Array.from({ length: 4 }, (_, i) => nonce.readUInt32LE(i * 4))]);
  const rot = (v, n) => (v << n) | (v >>> (32 - n));
  const quarter = (a, b, c, d) => {
    s[a] += s[b]; s[d] = rot(s[d] ^ s[a], 16); s[c] += s[d]; s[b] = rot(s[b] ^ s[c], 12);
    s[a] += s[b]; s[d] = rot(s[d] ^ s[a], 8); s[c] += s[d]; s[b] = rot(s[b] ^ s[c], 7);
  };
  for (let i = 0; i < 10; i++) {
    quarter(0, 4, 8, 12); quarter(1, 5, 9, 13); quarter(2, 6, 10, 14); quarter(3, 7, 11, 15);
    quarter(0, 5, 10, 15); quarter(1, 6, 11, 12); quarter(2, 7, 8, 13); quarter(3, 4, 9, 14);
  }
  const out = Buffer.alloc(32);
  [0, 1, 2, 3, 12, 13, 14, 15].forEach((w, i) => out.writeUInt32LE(s[w], i * 4));
  return out;
}
const short = (nonce) => Buffer.concat([Buffer.alloc(4), nonce.subarray(16)]);
function open(key, nonce, sealed, aad) {
  const d = crypto.createDecipheriv('chacha20-poly1305', subkey(key, nonce), short(nonce), { authTagLength: 16 });
  d.setAAD(aad); d.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
}
function close(key, nonce, plain, aad) {
  const c = crypto.createCipheriv('chacha20-poly1305', subkey(key, nonce), short(nonce), { authTagLength: 16 });
  c.setAAD(aad);
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}

function paddedLength(n) {
  const e = Math.floor(Math.log2(n)), z = e - Math.floor(Math.log2(e)) - 1;
  const padme = z > 0 ? Math.ceil(n / 2 ** z) * 2 ** z : n;
  return Math.ceil(Math.max(padme, 64) / 64) * 64;
}

export function createSealedMachine({ endpoint = '/v1/chat/completions' } = {}) {
  const pair = crypto.generateKeyPairSync('ed25519');
  const seed = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
  const secret = crypto.createHash('sha512').update(seed).digest().subarray(0, 32); // the same key as X25519
  const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');

  // raw = the outer JSON; clientKey = hex. → { request, sse(events) }, where sse
  // seals the reply's events and its end as the text/event-stream body.
  function receive(raw, clientKey) {
    const outer = JSON.parse(raw), envelope = Buffer.from(outer.encrypted_request, 'hex'), client = Buffer.from(clientKey, 'hex');
    const stream = outer.stream ? 1 : 0;
    const shared = dh(secret, envelope.subarray(0, 32));
    const frame = open(hkdf(shared, '', 'ed25519_encryption'), envelope.subarray(32, 56), envelope.subarray(56), Buffer.concat([
      Buffer.from('nearai-e2ee-request-v4'), Buffer.from([2]), client, Buffer.from(`\0${endpoint}\0${outer.model}\0`), Buffer.from([stream])]));
    const requestNonce = frame.subarray(9, 25);
    const request = JSON.parse(frame.subarray(29, 29 + frame.readUInt32BE(25)).toString('utf8'));
    const salt = crypto.randomBytes(16);
    const key = hkdf(shared, salt, Buffer.concat([Buffer.from('nearai-e2ee-response-key-v4'), Buffer.from([2]), client, Buffer.from([0]), requestNonce]));
    const seal = (payload, kind, seq, final) => {
      const json = Buffer.from(JSON.stringify(payload)), plain = Buffer.alloc(paddedLength(json.length + 4)), at = Buffer.alloc(8), nonce = crypto.randomBytes(24);
      plain.writeUInt32BE(json.length); json.copy(plain, 4); at.writeBigUInt64BE(BigInt(seq));
      const aad = Buffer.concat([Buffer.from('nearai-e2ee-response-v4'), Buffer.from([2]), client, Buffer.from([0]), requestNonce, Buffer.from([0]), salt,
        Buffer.from(`\0${endpoint}\0`), Buffer.from([stream, 0, kind, 0]), at, Buffer.from([final ? 1 : 0])]);
      return Buffer.concat([salt, nonce, close(key, nonce, plain, aad)]).toString('hex');
    };
    const sse = (events, { usage, end = true } = {}) => [
      ...events.map((e, i) => `data: ${JSON.stringify({ id: e.id, encrypted_event: seal(e, 2, i, false), ...(usage && i === events.length - 1 ? { usage } : {}) })}\n\n`),
      ...(end ? [`data: ${JSON.stringify({ encrypted_end: seal({ chunk_count: events.length }, 3, events.length, true) })}\n\n`, 'data: [DONE]\n\n'] : []),
    ];
    return { request, sse };
  }
  return { publicKey, receive };
}

// The reply "text" as a model's events, one per word.
export function replyEvents(text, finish = 'stop') {
  const id = 'chatcmpl-test', event = (choice) => ({ id, object: 'chat.completion.chunk', created: 1, model: 'test/model', choices: [{ index: 0, delta: {}, finish_reason: null, ...choice }] });
  return [...text.match(/\S+\s*/g).map((content) => event({ delta: { content } })), event({ finish_reason: finish })];
}
