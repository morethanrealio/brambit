// The private chat's protocol, with no screen: checks the sealed machine that runs
// the model, encrypts each message to it and decrypts the reply, all in the
// browser. The server only relays what goes through here, already encrypted.
//
// The protocol is Venice's near-v4 (docs.venice.ai, "Migrate E2EE from v1"):
//  1. evidence: the machines' signed reports for a nonce made up here;
//  2. each report is checked here against Intel's and NVIDIA's signatures, and
//     brings the public key that only that machine can open;
//  3. the whole request (every message and parameter) is sealed to that key, and
//     the reply comes back sealed to a key that exists only for that request.
// Any check that fails stops before a message leaves the browser.
//
// What this does not prove: which weights the machine loaded (the provider says so
// itself), and this page's own code, which comes from the server.
const ALGORITHM = 'ed25519';
const TCB = ['UpToDate'];
// Evidence is good for this long; a key the machine changed before that comes back
// as 409 and is checked again.
const EVIDENCE_TTL_MS = 60 * 60_000;
const ENDPOINT = '/v1/chat/completions';
const MAX_REPLY_TOKENS = 16_000; // the model's thinking counts too

export class PrivateChatError extends Error {
  // code: 'evidence' (the machine could not be proven), 'network', 'server' (the
  // server refused; `text` is its message for the person), 'reply' (it cannot be
  // opened or came cut short).
  constructor(code, { text = '', status = 0, cause } = {}) {
    super(`${code}${status ? ` ${status}` : ''}${text ? `: ${text}` : ''}`, { cause });
    this.code = code; this.text = text; this.status = status;
  }
}

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const compose = (tcbInfo) => (typeof tcbInfo === 'string' ? JSON.parse(tcbInfo) : tcbInfo).app_compose;

export function createPrivateSession({ sdk, base, fetch = globalThis.fetch.bind(globalThis), now = () => Date.now() }) {
  const verifiers = {
    cpu: { intel: sdk.createDefaultIntelCpuVerifier({ pccsUrl: `${base}/evidence/intel` }) },
    gpu: { nvidia: sdk.createDefaultNvidiaGpuVerifier({ nrasUrl: `${base}/evidence/nvidia`, jwksUrl: `${base}/evidence/nvidia-keys` }) },
  };
  let proven = null; // { upstreamModel, publicKey, machines, at }
  let checking = null;

  async function call(path, options) {
    try { return await fetch(base + path, { credentials: 'same-origin', ...options }); }
    catch (cause) {
      if (options?.signal?.aborted) throw cause;
      throw new PrivateChatError('network', { cause });
    }
  }
  async function refused(response) {
    const body = await response.json().catch(() => null);
    return new PrivateChatError('server', { status: response.status, text: typeof body?.error === 'string' ? body.error : '' });
  }

  async function check() {
    const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
    const response = await call(`/evidence?nonce=${nonce}`);
    if (!response.ok) throw await refused(response);
    try {
      const report = await response.json();
      if (report.verified !== true || report.protocol !== 'near-v4' || report.nonce !== nonce) throw Error('the report is not an answer to this request');
      if (typeof report.upstream_model !== 'string' || !report.upstream_model) throw Error('the report names no model');
      if (!Array.isArray(report.model_attestations) || !report.model_attestations.length) throw Error('the report has no model machine');
      const common = (m) => ({
        appCompose: compose(m.info.tcb_info), eventLog: m.event_log, intelQuote: m.intel_quote, nonce: m.request_nonce,
        signer: { signingAddress: m.signing_address, signingAlgo: m.signing_algo },
        ...(m.report_data ? { reportedQuoteData: m.report_data } : {}),
      });
      const policy = { acceptedTcbStatuses: TCB }, clientBinding = { nonce };
      const gateway = report.gateway_attestation;
      await sdk.verifyGatewayAttestation({
        attestation: { ...common(gateway), ...(gateway.tls_cert_fingerprint ? { spkiFingerprint: gateway.tls_cert_fingerprint } : {}) },
        clientBinding, policy, verifiers,
      });
      const machines = await Promise.all(report.model_attestations.map((m) => sdk.verifyModelAttestation({
        attestation: {
          ...common(m),
          ...(m.signing_public_key ? { signingPublicKey: m.signing_public_key } : {}),
          ...(m.nvidia_payload ? { nvidiaPayload: m.nvidia_payload } : {}),
        },
        clientBinding, policy: { ...policy, gpuEvidence: 'required' }, verifiers,
      })));
      // The key has to come from the VERIFIED result, never from the report.
      const publicKey = machines[0].signingPublicKey;
      if (!publicKey || machines[0].signer.signingAlgo !== ALGORITHM) throw Error('the machine brought no key for this algorithm');
      return { upstreamModel: report.upstream_model, publicKey, machines: machines.length, at: now() };
    } catch (cause) { throw new PrivateChatError('evidence', { cause }); }
  }

  // The machine, proven now or less than an hour ago. Simultaneous calls share one check.
  async function verify({ fresh = false } = {}) {
    if (fresh) proven = null;
    if (proven && now() - proven.at < EVIDENCE_TTL_MS) return proven;
    checking ??= check().finally(() => { checking = null; });
    proven = await checking;
    return proven;
  }

  async function post(messages, signal) {
    const machine = await verify();
    const sealed = await sdk.prepareE2eeV4Request({
      endpointPath: ENDPOINT,
      modelKey: { publicKey: machine.publicKey, signingAlgo: ALGORITHM },
      // The address is never called: the SDK only binds the path.
      request: new Request(`https://sealed.invalid${ENDPOINT}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: machine.upstreamModel, messages, max_tokens: MAX_REPLY_TOKENS, stream: true, stream_options: { include_usage: true } }),
      }),
    });
    const response = await call('/message', {
      method: 'POST', signal, body: await sealed.request.arrayBuffer(),
      headers: {
        'content-type': 'application/json',
        'x-client-key': sealed.request.headers.get('x-client-pub-key'),
        'x-model-key': sealed.request.headers.get('x-model-pub-key'),
      },
    });
    return { response, open: sealed.decryptResponse };
  }

  // messages: [{role, content}]. onText gets the whole reply so far. Returns
  // { text, cut }: cut = the model stopped at its length limit.
  async function send(messages, { onText = () => {}, signal } = {}) {
    let { response, open } = await post(messages, signal);
    if (response.status === 409) { // the machine changed its key: prove it again and seal again, once
      await verify({ fresh: true });
      ({ response, open } = await post(messages, signal));
    }
    if (!response.ok) throw await refused(response);
    let text = '', cut = false, ended = false;
    try {
      const clear = await open(response);
      for await (const event of sseEvents(clear.body)) {
        if (event === '[DONE]') { ended = true; continue; }
        const choice = JSON.parse(event).choices?.[0];
        if (choice?.finish_reason === 'length') cut = true;
        if (typeof choice?.delta?.content === 'string' && choice.delta.content) { text += choice.delta.content; onText(text); }
      }
      if (!ended) throw Error('the stream ended early');
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw new PrivateChatError('reply', { cause });
    }
    return { text, cut };
  }

  return { verify, send };
}

// The `data:` of each event of a text/event-stream body.
export async function* sseEvents(body) {
  const reader = body.getReader(), decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const events = pending.split(/\r?\n\r?\n/);
      pending = done ? '' : events.pop();
      for (const e of events) {
        const data = e.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
        if (data) yield data;
      }
      if (done) return;
    }
  } finally { reader.cancel().catch(() => {}); }
}
