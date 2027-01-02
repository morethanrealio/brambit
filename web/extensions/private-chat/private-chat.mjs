// Private chat: conversations nobody but the person can read, not even this
// server. Off until the installation has a Venice key (VENICE_API_KEY) and the
// person turns it on in Settings.
//
// The browser encrypts each message to a sealed machine (an enclave, where not
// even the provider sees the memory) that runs the model, after checking the
// machine's signed evidence by itself (public/private-chat/session.js). What is
// here is only what the browser cannot do alone:
//  - the evidence, and the Intel and NVIDIA documents that prove it. They come
//    through here because those services do not answer other sites' pages, and so
//    the person's address does not reach them. What Intel and NVIDIA sign is
//    checked in the browser; the exception is the list of NVIDIA's own public keys,
//    which is worth as much as the page's code: both come from this server.
//  - the sealed message, forwarded byte for byte with the installation's key, and
//    its sealed reply. Nothing of it is stored or logged, only who spent how much.
//
// Anything that needs to read the conversation does not exist here: memory,
// tools, search, files, other channels. The history stays in the browser's tab.
import { randomUUID } from 'node:crypto';
import { SEGUE } from '../../routes.mjs';
import { costOf, registerPrices } from '../../pricing.mjs';

// US$ per 1M tokens, Venice's GET /api/v1/models, 2026-12-31.
const PRICES = {
  'e2ee-deepseek-v4-1-flash-1017-abliterated': { in: 0.1875, cachedIn: 0.00375, out: 0.75 },
  'e2ee-deepseek-v4-1-flash-1017': { in: 0.30, cachedIn: 0.006, out: 1.20 },
};
const DEFAULT_MODEL = 'e2ee-deepseek-v4-1-flash-1017-abliterated';
const VENICE = 'https://api.venice.ai/api/v1';
const INTEL = 'https://api.trustedservices.intel.com';
const INTEL_ROOT_CRL = 'https://certificates.trustedservices.intel.com/IntelSGXRootCA.der';
const NVIDIA = 'https://nras.attestation.nvidia.com';

const MAX_MESSAGE = 1024 * 1024;      // sealed request, in hex
const MAX_EVIDENCE = 4 * 1024 * 1024; // any evidence document, and the GPU report sent to NVIDIA
const MAX_REPLY = 32 * 1024 * 1024;
const MAX_IN_FLIGHT = 2;              // messages of one person at a time
const EVIDENCE_TIMEOUT_MS = 30_000;
const REPLY_TIMEOUT_MS = 5 * 60_000;

// Exactly the Intel documents the check asks for, and the headers that carry the
// certificates they are signed with.
const INTEL_PATHS = [
  [/^\/sgx\/certification\/v4\/pckcrl$/, { ca: /^(processor|platform)$/, encoding: /^der$/ }],
  [/^\/tdx\/certification\/v4\/tcb$/, { fmspc: /^[0-9a-f]{12}$/i, update: /^(standard|early)$/ }],
  [/^\/tdx\/certification\/v4\/qe\/identity$/, { update: /^(standard|early)$/ }],
];
const INTEL_HEADERS = ['content-type', 'sgx-pck-crl-issuer-chain', 'tcb-info-issuer-chain', 'sgx-tcb-info-issuer-chain', 'sgx-enclave-identity-issuer-chain'];

export function veniceConfig({ key = process.env.VENICE_API_KEY, model = process.env.PRIVATE_CHAT_MODEL } = {}) {
  return key ? { key, model: String(model || '').trim() || DEFAULT_MODEL } : null;
}

export const privateChatSchema = (S) => `
  CREATE TABLE IF NOT EXISTS ${S}.private_chat_users (
    user_id uuid PRIMARY KEY REFERENCES ${S}.users(id) ON DELETE CASCADE,
    enabled boolean NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  );`;

export function createPrivateChatStore({ pool, S }) {
  return {
    async enabled(userId) {
      return !!(await pool.query(`SELECT enabled FROM ${S}.private_chat_users WHERE user_id = $1`, [userId])).rows[0]?.enabled;
    },
    async setEnabled(userId, enabled) {
      await pool.query(`INSERT INTO ${S}.private_chat_users (user_id, enabled) VALUES ($1, $2)
        ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`, [userId, enabled]);
    },
  };
}

const hex = (length) => new RegExp(`^[0-9a-f]{${length}}$`, 'i');
const isKey = (v) => typeof v === 'string' && hex(64).test(v);

// The outer request: the three fields of the protocol and nothing else, so text
// left open by mistake in the browser is refused here instead of sent.
export function isSealedRequest(raw) {
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { return false; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (Object.keys(body).some((k) => !['model', 'encrypted_request', 'stream'].includes(k))) return false;
  return typeof body.model === 'string' && /^[\w./:-]{1,200}$/.test(body.model) && body.stream === true
    && typeof body.encrypted_request === 'string' && body.encrypted_request.length % 2 === 0 && /^[0-9a-f]{656,}$/i.test(body.encrypted_request);
}

// What the message spent. The provider's count travels outside the seal; if it
// does not come, an estimate from the sizes: about 4 bytes per token going in (two
// hex digits per byte), one token per event coming out.
export function createUsageMeter(requestBytes) {
  const decoder = new TextDecoder();
  let pending = '', events = 0, usage = null;
  const line = (l) => {
    if (!l.startsWith('data:')) return;
    let event;
    try { event = JSON.parse(l.slice(5)); } catch { return; }
    if (typeof event?.encrypted_event === 'string') events++;
    if (event?.usage && typeof event.usage === 'object') usage = event.usage;
  };
  return {
    add(chunk) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      lines.forEach(line);
    },
    read(model) {
      if (pending) { line(pending); pending = ''; }
      const count = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
      const reported = !!usage && count(usage.prompt_tokens) > 0;
      if (!reported && !events) return null; // nothing was generated
      const input = reported ? count(usage.prompt_tokens) : Math.ceil(requestBytes / 8);
      const out = reported ? count(usage.completion_tokens) : events;
      const cached = reported ? Math.min(input, count(usage.prompt_tokens_details?.cached_tokens)) : 0;
      return { reported, usage: { model, in: input, cached, out, total: input + out } };
    },
  };
}

// A body up to `max` bytes, or null past it.
async function readUpTo(stream, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// deps: store; send, fail, tooManyRequests, getCreditStatus and recordUsages from
// the server; config() = { key, model } or null; fetch and log for the tests.
export function registerPrivateChat(rotas, { store, send, fail, tooManyRequests, getCreditStatus, recordUsages, config = veniceConfig, fetch = (...a) => globalThis.fetch(...a), log = console.log }) {
  registerPrices(PRICES);
  const inFlight = new Map();

  // The person, if they may use the private chat now; otherwise answers and returns null.
  async function member(req, res, ctx) {
    const user = await ctx.currentUser();
    if (!user) { send(res, 401, { error: 'server.not_logged_in' }); return null; }
    const venice = config();
    if (!venice || !(await store.enabled(user.id))) { send(res, 403, { error: 'server.private_chat_off' }); return null; }
    return { user, venice };
  }

  rotas.registrar('GET', '/api/private-chat', async (req, res, url, ctx) => {
    const user = await ctx.currentUser();
    if (!user) return send(res, 401, { error: 'server.not_logged_in' });
    const available = !!config();
    return send(res, 200, { available, enabled: available && await store.enabled(user.id) });
  });

  rotas.registrar('POST', '/api/private-chat', async (req, res, url, ctx) => {
    const user = await ctx.currentUser();
    if (!user) return send(res, 401, { error: 'server.not_logged_in' });
    const raw = await readUpTo(req, 1024);
    let enabled;
    try { enabled = JSON.parse(raw.toString('utf8')).enabled; } catch { /* answered below */ }
    if (typeof enabled !== 'boolean') return send(res, 400, { error: 'server.private_chat_bad_request' });
    if (enabled && !config()) return send(res, 403, { error: 'server.private_chat_off' });
    await store.setEnabled(user.id, enabled);
    return send(res, 200, { available: !!config(), enabled });
  });

  // One evidence document, as it came. `as` turns the bytes into what the check reads.
  async function document(res, address, { init = {}, headers = ['content-type'], as = (b) => b, what }) {
    let response, body;
    try {
      response = await fetch(address, { ...init, redirect: 'error', signal: AbortSignal.timeout(EVIDENCE_TIMEOUT_MS) });
      body = response.ok ? await readUpTo(response.body, MAX_EVIDENCE) : null;
    } catch (e) { return fail(res, 502, 'server.private_chat_evidence_unavailable', e); }
    if (!body) return fail(res, 502, 'server.private_chat_evidence_unavailable', `${what}: HTTP ${response.status}`);
    const out = { 'cache-control': 'no-store' };
    for (const h of headers) if (response.headers.get(h)) out[h] = response.headers.get(h);
    res.writeHead(200, out);
    return res.end(as(body));
  }

  rotas.registrar('GET', '/api/private-chat/evidence', async (req, res, url, ctx) => {
    const who = await member(req, res, ctx);
    if (!who) return undefined;
    // Venice allows 10 of these a minute from one address, and ours is one for everybody.
    if (tooManyRequests(req, res, 'private-chat-evidence', 6, 60_000)) return undefined;
    const nonce = url.searchParams.get('nonce') || '';
    if (!isKey(nonce)) return send(res, 400, { error: 'server.private_chat_bad_request' });
    const query = new URLSearchParams({ model: who.venice.model, nonce, signing_algo: 'ed25519' });
    return document(res, `${VENICE}/tee/attestation/near/4?${query}`, { what: 'attestation' });
  });

  rotas.usar(async (req, res, url, ctx) => {
    const path = url.pathname.match(/^\/api\/private-chat\/evidence(\/.+)$/)?.[1];
    if (!path) return SEGUE;
    const who = await member(req, res, ctx);
    if (!who) return undefined;
    if (tooManyRequests(req, res, 'private-chat-documents', 120, 60_000)) return undefined;
    if (req.method === 'POST' && path === '/nvidia') {
      const body = await readUpTo(req, MAX_EVIDENCE);
      if (!body) return send(res, 413, { error: 'server.private_chat_bad_request' });
      return document(res, `${NVIDIA}/v3/attest/gpu`, { what: 'nvidia', init: { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body } });
    }
    if (req.method === 'GET' && path === '/nvidia-keys') return document(res, `${NVIDIA}/.well-known/jwks.json`, { what: 'nvidia-keys' });
    if (req.method === 'GET' && path.startsWith('/intel/')) {
      const intelPath = path.slice('/intel'.length);
      // Intel's own address answers this one in DER; a mirror, which is what we are, in hex.
      if (intelPath === '/sgx/certification/v4/rootcacrl') return document(res, INTEL_ROOT_CRL, { what: 'intel', headers: [], as: (b) => b.toString('hex') });
      const params = INTEL_PATHS.find(([re]) => re.test(intelPath))?.[1];
      if (params && [...url.searchParams].every(([k, v]) => params[k]?.test(v))) return document(res, INTEL + intelPath + url.search, { what: 'intel', headers: INTEL_HEADERS });
    }
    return send(res, 404, { error: 'server.private_chat_bad_request' });
  });

  rotas.registrar('POST', '/api/private-chat/message', async (req, res, url, ctx) => {
    const who = await member(req, res, ctx);
    if (!who) return undefined;
    const { user, venice } = who;
    const clientKey = req.headers['x-client-key'], modelKey = req.headers['x-model-key'];
    const body = await readUpTo(req, MAX_MESSAGE);
    if (!body) return send(res, 413, { error: 'server.private_chat_too_long' });
    if (!isKey(clientKey) || !isKey(modelKey) || !isSealedRequest(body)) return send(res, 400, { error: 'server.private_chat_bad_request' });
    const credit = await getCreditStatus(user.id);
    if (!(credit && credit.over === false)) return send(res, 402, { error: 'server.private_chat_no_credit' });
    const running = inFlight.get(user.id) || 0;
    if (running >= MAX_IN_FLIGHT) return send(res, 429, { error: 'server.private_chat_one_at_a_time' });
    inFlight.set(user.id, running + 1);

    const upstream = new AbortController();
    const leave = () => upstream.abort();
    res.on('close', leave);
    const meter = createUsageMeter(body.length);
    try {
      let response;
      try {
        response = await fetch(`${VENICE}/chat/completions`, {
          method: 'POST', body, redirect: 'error',
          signal: AbortSignal.any([upstream.signal, AbortSignal.timeout(REPLY_TIMEOUT_MS)]),
          headers: {
            authorization: `Bearer ${venice.key}`, 'content-type': 'application/json',
            'x-venice-model-id': venice.model, 'x-venice-tee-e2ee-version': 'near-v4', 'x-venice-tee-signing-algo': 'ed25519',
            'x-venice-tee-client-pub-key': clientKey, 'x-venice-tee-model-pub-key': modelKey,
          },
        });
      } catch (e) {
        if (upstream.signal.aborted) return undefined;
        return fail(res, 502, 'server.private_chat_provider_down', e);
      }
      if (!response.ok) {
        // 421: the machine changed its key; the browser checks it again and seals again.
        // It goes on as 409 because browsers resend a 421 by themselves, unchanged.
        const code = JSON.parse((await readUpTo(response.body, 64 * 1024).catch(() => null))?.toString('utf8') || 'null')?.error?.code;
        if (response.status === 421) return send(res, 409, { error: 'server.private_chat_provider_down' });
        return fail(res, 502, 'server.private_chat_provider_down', `HTTP ${response.status}${/^[\w.-]{1,80}$/.test(code ?? '') ? ` ${code}` : ''}`);
      }
      res.writeHead(200, { 'content-type': response.headers.get('content-type') || 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      let size = 0;
      try {
        for await (const chunk of response.body) {
          if ((size += chunk.length) > MAX_REPLY) throw Error('reply over the size limit');
          meter.add(chunk);
          if (!res.write(chunk)) await new Promise((resolve) => { res.once('drain', resolve); res.once('close', resolve); });
        }
        res.end();
      } catch (e) {
        // Cut short: the browser notices that the sealed end never came.
        if (!upstream.signal.aborted) console.error('[private-chat] reply interrupted:', e?.message ?? e);
        res.destroy();
      }
      return undefined;
    } finally {
      res.off('close', leave);
      if (inFlight.get(user.id) > 1) inFlight.set(user.id, inFlight.get(user.id) - 1); else inFlight.delete(user.id);
      const spent = meter.read(venice.model);
      if (spent) {
        log(`[private-chat] usage ${spent.reported ? 'reported' : 'estimated'} in=${spent.usage.in} cached=${spent.usage.cached} out=${spent.usage.out} usd=${costOf(spent.usage)}`);
        await recordUsages([spent.usage], { userId: user.id, turnId: randomUUID(), kind: 'private' });
      }
    }
  });
}
