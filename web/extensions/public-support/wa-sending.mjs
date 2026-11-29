// What a campaign (wa-campaigns.mjs) and an automation (wa-automations.mjs) share: the
// rules for a template that leaves for someone who did not write first. They are here
// once so that neither can send what the other would hold back.
//
//  - who asked the assistant to stop or was blocked by the owner gets nothing;
//  - WA_BROADCAST_LIVE=on is what lets a message reach anyone but the assistant's test
//    contacts (public-support-test-contacts.mjs). Without it (the default, for a
//    development copy that holds real numbers) every other number is only simulated;
//  - Meta's answer is read one way: refused for the account, the template or the pace
//    (the next number would be refused as well), refused for this number, or not known;
//  - an extra number (wa-numbers.mjs) sends only the templates of its own account, and a
//    message never leaves through another number than the one it was given.
//
// Nothing is stored here: the caller keeps its own queue and settles its own rows.
import { waPhoneVariants } from '../../wa-phone.mjs';
import { chaveDoContato } from './public-support.mjs';
import { testPhones } from './public-support-test-contacts.mjs';

const SEND_TIMEOUT_MS = 60_000;
// Meta's error codes that are about the account, the template or the pace, not about
// the number the message was going to: the next number would be refused as well.
const ACCOUNT_CODES = new Set([0, 3, 4, 10, 190, 368, 80007, 130429, 130497, 131005, 131016, 131031, 131042, 131045, 131048, 131057,
  132000, 132001, 132005, 132007, 132012, 132015, 132016, 133010]);
const accountCode = (code) => ACCOUNT_CODES.has(code) || (code >= 200 && code <= 299);
// What is shown of an error of Meta's: its text without the path of the call, and with
// any long run of digits (a number, an account) covered.
const detailOf = (e) => String(e?.message ?? e ?? '').replace(/^wa [^:]*:\s*/, '').replace(/\d{8,}/g, '•••').slice(0, 300);

export const broadcastLive = (value = process.env.WA_BROADCAST_LIVE) => String(value ?? '').trim().toLowerCase() === 'on';

// send(to, {name, lang, params}, from) → what Meta answered (sendWhatsAppTemplate,
// whatsapp.mjs), from = {phoneId, token} of an extra number or null; live() =
// broadcastLive; numbers = createWaNumbers() (without it, everything leaves through the
// installation's number); account() = the WhatsApp Business account the templates are of.
export function createWaSending(pool, { S = 'mtr_harness', send, live = broadcastLive, numbers = null, account = () => process.env.WA_BUSINESS_ACCOUNT_ID,
  sendTimeoutMs = SEND_TIMEOUT_MS } = {}) {
  // The blind indexes a number may be stored under: its two spellings (wa-phone.mjs).
  const keysOf = (phones) => [...new Set(phones.flatMap((p) => waPhoneVariants(p)).map((p) => chaveDoContato('whatsapp', p)))];
  const testKeys = async (agentId) => keysOf(await testPhones(pool, S, agentId));

  // The extra numbers a template may leave through: the assistant's, without the ones
  // registered under another account than the templates'.
  async function senders(agentId) {
    if (!numbers) return [];
    const own = String(account() ?? '').trim();
    return (await numbers.list(agentId)).filter((n) => !n.accountId || n.accountId === own);
  }

  return {
    keysOf, testKeys, senders,
    live: () => !!live(),

    // → {from: the number, or null for the installation's} or {error}.
    async chosen(agentId, numberId) {
      if (!numberId) return { from: null };
      const all = numbers ? await numbers.list(agentId) : [];
      const from = all.find((n) => n.id === numberId);
      if (!from) return { error: 'number_invalid' };
      return (await senders(agentId)).some((n) => n.id === numberId) ? { from } : { error: 'number_account' };
    },

    // The extra number a queue leaves through, by its id at Meta → what send takes as
    // `from`, or null when it is no longer registered. The numbers are kept in memory:
    // asked again before the answer is no.
    async sender(phoneId, agentId) {
      let from = numbers?.sender(phoneId, agentId) ?? null;
      if (!from && numbers) { await numbers.load(); from = numbers.sender(phoneId, agentId); }
      return from ?? null;
    },

    // → 'stopped' or 'blocked' when the person must get nothing, else null.
    async held(agentId, keys) {
      const { rows: [k] } = await pool.query(`SELECT coalesce(bool_or(bloqueado_em IS NOT NULL), false) AS blocked, coalesce(bool_or(parado_em IS NOT NULL), false) AS stopped
        FROM ${S}.public_contacts WHERE agent_id = $1 AND canal = 'whatsapp' AND chave = ANY($2::text[])`, [agentId, keys]);
      return k.stopped ? 'stopped' : k.blocked ? 'blocked' : null;
    },

    // Whether a real message may leave for this number. queueLive = what the queue was
    // created with; turning WA_BROADCAST_LIVE off holds back a queue that is running.
    async reaches(agentId, keys, queueLive) {
      return !!(queueLive && live()) || (await testKeys(agentId)).some((key) => keys.includes(key));
    },

    // Sends one template → {outcome: 'sent', wamid, waKey} (waKey = the blind index of
    // the number as Meta spells it), {outcome: 'refused', detail} (certainly not sent,
    // and the next one would not be either), {outcome: 'failed', code, detail} (refused
    // for this number) or {outcome: 'unknown', detail} (it may have been sent).
    async deliver(phone, template, from) {
      let answer, timer;
      try {
        answer = await Promise.race([
          send(phone, template, from),
          new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('no answer from Meta in time')), sendTimeoutMs); timer.unref?.(); }),
        ]);
      } catch (e) {
        const code = Number.isInteger(e?.code) ? e.code : null, detail = detailOf(e);
        if (e?.status === 429 || (e?.definitive && code != null && accountCode(code))) return { outcome: 'refused', detail };
        if (e?.definitive && code != null) return { outcome: 'failed', code, detail };
        return { outcome: 'unknown', detail };
      } finally { clearTimeout(timer); }
      const wamid = typeof answer?.messages?.[0]?.id === 'string' ? answer.messages[0].id : null;
      if (!wamid) return { outcome: 'unknown', detail: null };
      const waId = String(answer?.contacts?.[0]?.wa_id ?? '').replace(/\D/g, '');
      return { outcome: 'sent', wamid, waKey: chaveDoContato('whatsapp', waId || phone) };
    },
  };
}
