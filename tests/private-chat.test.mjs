// Private chat (extensions/private-chat): the browser's protocol (session.js, with
// the real SDK file) against a stand-in for the sealed machine, through the real
// relay routes. Only the evidence check is replaced, except where noted.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRotas } from '../web/routes.mjs';
import { createUsageMeter, isSealedRequest, registerPrivateChat } from '../web/extensions/private-chat/private-chat.mjs';
import { createPrivateSession } from '../web/extensions/private-chat/public/private-chat/session.js';
import { createSealedMachine, replyEvents } from '../test-support/sealed-machine.mjs';

globalThis.self ??= globalThis; // the file is built for a browser
const sdk = await import('../web/extensions/private-chat/public/private-chat/near-e2ee-0.6.0.js');
const SECRET = 'the secret is a blue giraffe';
const report = (nonce, machine, extra = {}) => ({
  verified: true, protocol: 'near-v4', nonce, upstream_model: 'test/model',
  gateway_attestation: { info: { tcb_info: '{"app_compose":"x"}' }, request_nonce: nonce, signing_algo: 'ed25519' },
  model_attestations: [{ info: { tcb_info: '{"app_compose":"x"}' }, request_nonce: nonce, signing_algo: 'ed25519', signing_public_key: machine.publicKey }], ...extra,
});

// The relay on a local port, Venice as a function, and a session that talks to it.
async function setup({ venice, evidence = report, enabled = true, over = false, proven = true } = {}) {
  let machine = createSealedMachine();
  const calls = [], usages = [], rotas = createRotas();
  const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  registerPrivateChat(rotas, {
    store: { enabled: async () => enabled }, send, fail: (res, code, error) => send(res, code, { error }), tooManyRequests: () => false,
    getCreditStatus: async () => ({ over }), recordUsages: async (list, dims) => usages.push({ ...list[0], ...dims }),
    config: () => ({ key: 'k', model: 'e2ee-deepseek-v4-1-flash-1017-abliterated' }), log: () => {},
    fetch: async (address, init = {}) => {
      const url = new URL(address);
      if (url.pathname.includes('/tee/attestation/')) { calls.push('evidence'); return Response.json(evidence(url.searchParams.get('nonce'), machine)); }
      const raw = Buffer.from(init.body).toString();
      calls.push({ raw, headers: init.headers });
      return venice({ raw, machine, headers: init.headers, attempt: calls.filter((c) => c.raw).length, renew: () => { machine = createSealedMachine(); } });
    },
  });
  const server = http.createServer((req, res) => rotas.atender(req, res, new URL(req.url, 'http://local'), { currentUser: async () => ({ id: 'u1' }) })).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api/private-chat`;
  const checked = { ...sdk, verifyGatewayAttestation: async () => ({}), verifyModelAttestation: async ({ attestation }) => ({ signer: { signingAlgo: 'ed25519' }, signingPublicKey: attestation.signingPublicKey }) };
  return { session: createPrivateSession({ sdk: proven ? checked : sdk, base }), base, calls, usages, messages: () => calls.filter((c) => c.raw), done: () => { server.close(); server.closeAllConnections(); } };
}
const answer = (text, options) => ({ raw, machine, headers }) => {
  const { request, sse } = machine.receive(raw, headers['x-venice-tee-client-pub-key']);
  assert.equal(request.messages.at(-1).content, SECRET);
  return new Response(sse(replyEvents(text), options).join(''), { headers: { 'content-type': 'text/event-stream' } });
};
const ask = (session, options) => session.send([{ role: 'user', content: SECRET }], options);

test('a message goes sealed, the reply opens in the browser, and the relay records only the spend', async () => {
  const s = await setup({ venice: answer('A purple one, actually', { usage: { prompt_tokens: 40, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 10 } } }) });
  try {
    const seen = [];
    assert.deepEqual(await ask(s.session, { onText: (t) => seen.push(t) }), { text: 'A purple one, actually', cut: false });
    assert.equal(seen[0], 'A ');
    const [{ raw, headers }] = s.messages();
    assert.doesNotMatch(raw, /giraffe|messages/);
    assert.equal(headers.authorization, 'Bearer k');
    const { model, in: input, cached, out, kind, userId } = s.usages[0];
    assert.deepEqual({ model, input, cached, out, kind, userId }, { model: 'e2ee-deepseek-v4-1-flash-1017-abliterated', input: 40, cached: 10, out: 9, kind: 'private', userId: 'u1' });
    await ask(s.session);
    assert.equal(s.calls.filter((c) => c === 'evidence').length, 1, 'the check is reused');
  } finally { s.done(); }
});

test('a machine that changed its key is checked again and the message sealed again, once', async () => {
  const stale = () => Response.json({ error: { code: 'e2ee_attestation_stale' } }, { status: 421 });
  const s = await setup({ venice: (c) => { if (c.attempt > 1) return answer('ok')(c); c.renew(); return stale(); } });
  try {
    assert.equal((await ask(s.session)).text, 'ok');
    const [first, second] = s.messages();
    assert.notEqual(first.headers['x-venice-tee-model-pub-key'], second.headers['x-venice-tee-model-pub-key']);
    assert.notEqual(first.raw, second.raw);
  } finally { s.done(); }
  const never = await setup({ venice: stale });
  try {
    await assert.rejects(ask(never.session), { code: 'server', status: 409 });
    assert.equal(never.messages().length, 2);
  } finally { never.done(); }
});

test('without good evidence nothing is sent', async () => {
  const cases = [
    { proven: false }, // the SDK's own check, on a report with no signatures
    { evidence: (nonce, m) => report(nonce, m, { verified: false }) },
    { evidence: (nonce, m) => report('0'.repeat(64), m) },
    { evidence: (nonce, m) => report(nonce, m, { model_attestations: [] }) },
  ];
  for (const c of cases) {
    const s = await setup({ venice: answer('no'), ...c });
    try { await assert.rejects(ask(s.session), { code: 'evidence' }); assert.equal(s.messages().length, 0); } finally { s.done(); }
  }
});

test('a reply cut short or changed on the way is an error, and what was generated is charged', async () => {
  const cut = await setup({ venice: answer('one two three', { end: false }) });
  try {
    await assert.rejects(ask(cut.session), { code: 'reply' });
    assert.equal(cut.usages[0].out, 4);
  } finally { cut.done(); }
  const changed = await setup({ venice: async (c) => new Response((await answer('one two')(c).text()).replace(/("encrypted_event":"[0-9a-f]{100})(.)/, (m, a, b) => a + (b === '0' ? '1' : '0'))) });
  try { await assert.rejects(ask(changed.session), { code: 'reply' }); } finally { changed.done(); }
});

test('the relay refuses: turned off, no credits, a body that is not sealed', async () => {
  for (const [options, status] of [[{ enabled: false }, 403], [{ over: true }, 402]]) {
    const s = await setup({ venice: answer('no'), ...options });
    try { await assert.rejects(ask(s.session), { code: 'server', status }); assert.equal(s.messages().length, 0); } finally { s.done(); }
  }
  const sealed = { model: 'a/b', encrypted_request: 'ab'.repeat(400), stream: true };
  const is = (o) => isSealedRequest(Buffer.from(JSON.stringify(o)));
  assert.equal(is(sealed), true);
  for (const bad of [{ ...sealed, messages: [] }, { ...sealed, encrypted_request: SECRET.repeat(40) }, { ...sealed, stream: false }, []]) assert.equal(is(bad), false);
});

test('evidence documents: only the addresses the check uses go out', async () => {
  const out = [], rotas = createRotas();
  registerPrivateChat(rotas, { store: { enabled: async () => true }, send: (res, code) => { res.code = code; }, fail: () => {}, tooManyRequests: () => false, config: () => ({ key: 'k', model: 'm' }),
    fetch: async (address) => { out.push(address); return new Response('\x01\x02', { headers: { 'tcb-info-issuer-chain': 'chain', 'set-cookie': 'x' } }); } });
  const get = async (path) => {
    const res = { writeHead(code, headers) { Object.assign(this, { code, headers }); }, end(body) { this.body = body; } };
    await rotas.atender({ method: 'GET', headers: {} }, res, new URL(`http://local/api/private-chat/evidence${path}`), { currentUser: async () => ({ id: 'u1' }) });
    return res;
  };
  assert.deepEqual((await get('/intel/tdx/certification/v4/tcb?fmspc=B0C06F000000')).headers, { 'cache-control': 'no-store', 'content-type': 'text/plain;charset=UTF-8', 'tcb-info-issuer-chain': 'chain' });
  assert.equal((await get('/intel/sgx/certification/v4/rootcacrl')).body, '0102');
  assert.deepEqual(out, ['https://api.trustedservices.intel.com/tdx/certification/v4/tcb?fmspc=B0C06F000000', 'https://certificates.trustedservices.intel.com/IntelSGXRootCA.der']);
  for (const bad of ['/intel/sgx/certification/v4/pckcert', '/intel/tdx/certification/v4/tcb?fmspc=../x', '/intel/tdx/certification/v4/tcb?fmspc=B0C06F000000&x=1', '/other']) assert.equal((await get(bad)).code, 404, bad);
  assert.equal(out.length, 2);
});

test('usage meter: estimates when the provider does not say, and charges nothing for nothing', () => {
  const meter = createUsageMeter(8000);
  assert.equal(meter.read('m'), null);
  meter.add(Buffer.from('data: {"encrypted_ev')); meter.add(Buffer.from('ent":"ab"}\n\ndata: [DONE]\n\n'));
  assert.deepEqual(meter.read('m'), { reported: false, usage: { model: 'm', in: 1000, cached: 0, out: 1, total: 1001 } });
});
