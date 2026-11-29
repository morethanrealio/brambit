// Extra WhatsApp numbers for public support (the panel's WhatsApp item, wa-panel.mjs).
// The installation's own number stays where it was, in the environment
// (WA_PHONE_NUMBER_ID), and is not a row here: with no row, nothing changes. A row is
// one more number of the same Meta app, answered by one public assistant: whoever
// writes to it talks to that assistant, account or not, and the reply leaves through
// the number that was written to (whatsapp.mjs, withWaNumber).
//
// A number may belong to another WhatsApp Business account, with a token of its own,
// stored encrypted and never read back by the screen; without one the installation's
// token (WA_TOKEN) is used. Before a number is kept, Meta is asked for it with the
// token it will use, so a wrong id or a token that does not reach it is refused here.
//
// A list source (wa-lists.mjs: what a plugin lists people from) may be given one of the
// numbers: campaigns to a list of that source then leave through it unless the form
// says otherwise (wa-campaigns.mjs). Several sources may share a number; a source with
// none is the installation's.
//
// The channel asks on every inbound message, so the rows are kept in memory: read at
// boot, after every change and every REFRESH_MS (another process may have changed them).
import { encMaybe, decMaybe } from '../../vault.mjs';

const GRAPH = 'https://graph.facebook.com/v21.0';
export const NUMBERS_MAX = 20; // per assistant
export const NUMBER_LABEL_MAX = 40;
export const NUMBERS_REFRESH_MS = 60_000;
const META_ID = /^\d{5,30}$/;
const TOKEN = /^[\x21-\x7e]{20,1000}$/;
const SOURCE_ID = /^[a-z][a-z0-9-]{0,39}$/; // as wa-lists.mjs

// Inside esquemaDoAtendimento, after public_agents. Which of them a contact last wrote
// to is public_contacts.wa_number (public-support.mjs). public_wa_number_sources = the
// number of a list source; no row = the installation's.
export const waNumbersSchema = (S) => `
 CREATE TABLE IF NOT EXISTS ${S}.public_wa_numbers (
   id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
   agent_id uuid NOT NULL REFERENCES ${S}.public_agents(agent_id) ON DELETE CASCADE,
   phone_id text NOT NULL UNIQUE,
   account_id text,
   label text NOT NULL,
   display text,
   verified_name text,
   token_enc text,
   created_by uuid REFERENCES ${S}.users(id) ON DELETE SET NULL,
   created_by_name text,
   created_at timestamptz NOT NULL DEFAULT now());
 CREATE UNIQUE INDEX IF NOT EXISTS public_wa_numbers_label_idx ON ${S}.public_wa_numbers(agent_id, lower(label));
 CREATE TABLE IF NOT EXISTS ${S}.public_wa_number_sources (
   agent_id uuid NOT NULL REFERENCES ${S}.public_agents(agent_id) ON DELETE CASCADE,
   source text NOT NULL,
   number_id uuid NOT NULL REFERENCES ${S}.public_wa_numbers(id) ON DELETE CASCADE,
   PRIMARY KEY (agent_id, source));
`;

const oneLine = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

// What the panel sent → { number: { label, phoneId, accountId, token } } or { error }.
// label = the name people here give the number (a store, a person's chip).
export function readNumber(b) {
  const label = oneLine(b?.label);
  if (!label || label.length > NUMBER_LABEL_MAX) return { error: 'label_invalid' };
  const phoneId = oneLine(b?.phoneId);
  if (!META_ID.test(phoneId)) return { error: 'phone_id_invalid' };
  const accountId = oneLine(b?.accountId) || null;
  if (accountId && !META_ID.test(accountId)) return { error: 'account_invalid' };
  const token = typeof b?.token === 'string' && b.token.trim() ? b.token.trim() : null;
  if (token && !TOKEN.test(token)) return { error: 'token_invalid' };
  return { number: { label, phoneId, accountId, token } };
}

// Meta's side: reads a number with the token it will be used with. A refusal (wrong id,
// a token that does not reach the number) throws an error with `refused` = Meta's
// explanation; anything else (network, a 5xx) throws without it.
export function createMetaNumbers({ fetch = globalThis.fetch, token = () => process.env.WA_TOKEN } = {}) {
  return {
    // → { display, verifiedName } as Meta shows the number.
    async read(phoneId, ownToken = null) {
      const r = await fetch(`${GRAPH}/${encodeURIComponent(phoneId)}?fields=display_phone_number,verified_name`, { headers: { authorization: `Bearer ${ownToken || token()}` } });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j?.display_phone_number) return { display: String(j.display_phone_number).slice(0, 40), verifiedName: j.verified_name ? String(j.verified_name).slice(0, 200) : null };
      const e = j?.error ?? {};
      const refused = r.ok || (r.status >= 400 && r.status < 500 && r.status !== 429);
      throw Object.assign(new Error(`wa numbers: ${e.message || 'HTTP ' + r.status}${e.fbtrace_id ? ` [fbtrace ${e.fbtrace_id}]` : ''}`),
        { status: r.status, ...(refused ? { refused: e.error_user_msg || e.message || '' } : {}) });
    },
  };
}

const view = (r) => ({ id: r.id, label: r.label, phoneId: r.phone_id, accountId: r.account_id, display: r.display, verifiedName: r.verified_name,
  ownToken: !!r.token_enc, createdBy: r.created_by_name, createdAt: r.created_at });
const COLUMNS = 'id, agent_id, phone_id, account_id, label, display, verified_name, token_enc, created_by_name, created_at';

// ownNumber() = the installation's number id, which is never a row; meta =
// createMetaNumbers(); refreshMs = 0 leaves the timer off (the tests).
export function createWaNumbers(pool, { S = 'mtr_harness', meta = createMetaNumbers(), ownNumber = () => process.env.WA_PHONE_NUMBER_ID, log = console, refreshMs = NUMBERS_REFRESH_MS } = {}) {
  let byPhone = new Map();
  // A row whose token can't be read is left out: sending through it would use the wrong token.
  async function load() {
    const { rows } = await pool.query(`SELECT phone_id, agent_id, token_enc FROM ${S}.public_wa_numbers`);
    const next = new Map();
    for (const r of rows) {
      try { next.set(r.phone_id, { phoneId: r.phone_id, agentId: r.agent_id, token: decMaybe(r.token_enc) ?? null }); }
      catch (e) { log.error?.('[wa-numbers] a number\'s token could not be read; the number is off:', e?.message ?? e); }
    }
    byPhone = next;
  }
  // 42P01: the very first boot asks before the table exists; the next round finds it.
  const refresh = () => load().catch((e) => { if (e?.code !== '42P01') log.error?.('[wa-numbers] load:', e?.message ?? e); });
  if (refreshMs > 0) { refresh(); setInterval(refresh, refreshMs).unref?.(); }
  const known = (phoneId) => (phoneId && phoneId !== ownNumber() ? byPhone.get(String(phoneId)) ?? null : null);

  return {
    load,
    // In memory, for the channel: the registered ids; the assistant that answers one;
    // { phoneId, token } to send through one (of that assistant only, when one is given).
    ids: () => [...byPhone.keys()].filter((id) => id !== ownNumber()),
    agentOf: (phoneId) => known(phoneId)?.agentId ?? null,
    sender(phoneId, agentId = null) {
      const n = known(phoneId);
      return n && (!agentId || n.agentId === agentId) ? { phoneId: n.phoneId, token: n.token } : null;
    },

    async list(agentId) {
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ${S}.public_wa_numbers WHERE agent_id = $1 ORDER BY created_at, id`, [agentId]);
      return rows.map(view);
    },

    // n = what readNumber gave; by = {id, name} of who registers it.
    // → { number } or { error, detail? }.
    async create(agentId, n, by) {
      if (n.phoneId === ownNumber()) return { error: 'own_number' };
      const { rows: [{ total }] } = await pool.query(`SELECT count(*)::int AS total FROM ${S}.public_wa_numbers WHERE agent_id = $1`, [agentId]);
      if (total >= NUMBERS_MAX) return { error: 'too_many' };
      const { rows: [taken] } = await pool.query(
        `SELECT (phone_id = $2) AS number FROM ${S}.public_wa_numbers WHERE phone_id = $2 OR (agent_id = $1 AND lower(label) = lower($3)) ORDER BY 1 DESC LIMIT 1`, [agentId, n.phoneId, n.label]);
      if (taken) return { error: taken.number ? 'number_taken' : 'label_taken' };
      let seen;
      try { seen = await meta.read(n.phoneId, n.token); }
      catch (e) {
        if (e?.refused == null) throw e;
        return { error: 'meta_refused', detail: e.refused };
      }
      const { rows: [r] } = await pool.query(
        `INSERT INTO ${S}.public_wa_numbers (agent_id, phone_id, account_id, label, display, verified_name, token_enc, created_by, created_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
        [agentId, n.phoneId, n.accountId, n.label, seen.display, seen.verifiedName, encMaybe(n.token), by?.id ?? null, by?.name ?? null]);
      if (!r) return { error: 'number_taken' };
      await load();
      return { number: view(r) };
    },

    // The number stops being answered here; nothing changes at Meta.
    // → false when the assistant has no such number.
    async remove(agentId, id) {
      const { rows } = await pool.query(`DELETE FROM ${S}.public_wa_numbers WHERE agent_id = $1 AND id = $2 RETURNING id`, [agentId, id]);
      if (rows.length) await load();
      return rows.length > 0;
    },

    // The number of each list source that has one → { [source]: number id }.
    async sources(agentId) {
      const { rows } = await pool.query(`SELECT source, number_id FROM ${S}.public_wa_number_sources WHERE agent_id = $1`, [agentId]);
      return Object.fromEntries(rows.map((r) => [r.source, r.number_id]));
    },

    // Gives a list source one of the assistant's numbers, or, with null, takes it back
    // to the installation's. → false when the source is not an id or the assistant has
    // no such number.
    async setSource(agentId, source, numberId) {
      if (!SOURCE_ID.test(String(source ?? ''))) return false;
      if (numberId == null) {
        await pool.query(`DELETE FROM ${S}.public_wa_number_sources WHERE agent_id = $1 AND source = $2`, [agentId, source]);
        return true;
      }
      const { rowCount } = await pool.query(
        `INSERT INTO ${S}.public_wa_number_sources (agent_id, source, number_id)
         SELECT agent_id, $2, id FROM ${S}.public_wa_numbers WHERE agent_id = $1 AND id = $3
         ON CONFLICT (agent_id, source) DO UPDATE SET number_id = EXCLUDED.number_id`, [agentId, source, numberId]);
      return rowCount > 0;
    },
  };
}
