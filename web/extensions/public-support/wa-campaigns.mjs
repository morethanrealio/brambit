// Campaigns for the panel's WhatsApp item (wa-panel.mjs): one approved template
// (wa-templates.mjs) sent to one list (wa-lists.mjs), a message a second, with a report
// of what became of each one.
//
// A campaign leaves through the installation's number or, when the form says so, through
// one of the assistant's extra numbers (wa-numbers.mjs); replies come back to the number
// it left through. The templates are the installation's account's, so an extra number
// registered under another account is not offered.
//
// A campaign copies the list when it is created, so the list may be deleted afterwards.
// Each number is a row of its queue; the worker takes one row at a time and marks it
// `sending` BEFORE it calls Meta, so a number never gets the same campaign twice: a row
// whose outcome is not known (the process died, the network failed) becomes `unknown`
// and is not sent again. Once a row is settled its number and name are erased: what
// stays is the blind index, which is enough for the report.
//
// Who is left out, decided when the row's turn comes: who asked the assistant to stop
// or was blocked by the owner (public_contacts), and a number already taken by another
// row of the campaign under its other spelling (wa-phone.mjs).
//
// WA_BROADCAST_LIVE=on is what lets a campaign reach the list. Without it (the default,
// for a development copy that holds real numbers) a campaign sends only to the
// assistant's test contacts (public-support-test-contacts.mjs) and records every other
// number as `simulated`. Turning it off also holds back a campaign that is running.
//
// What stops a campaign by itself (paused, for a person to look and resume or cancel):
// Meta refusing the account, the template or the pace; an outcome that is not known;
// several refusals in a row; too many messages failing after Meta took them; the extra
// number it leaves through no longer being registered (never sent through another).
import { randomUUID } from 'node:crypto';
import { decMaybe } from '../../vault.mjs';
import { waPhoneVariants } from '../../wa-phone.mjs';
import { chaveDoContato } from './public-support.mjs';
import { templateVariables, renderTemplate, TEMPLATE_EXAMPLE_MAX } from './wa-templates.mjs';
import { testPhones } from './public-support-test-contacts.mjs';

export const CAMPAIGN_NAME_MAX = 80;
export const CAMPAIGNS_MAX = 500; // per assistant
export const CAMPAIGNS_LISTED = 50;
export const CAMPAIGN_TICK_MS = 1000; // one message a second per campaign
export const NOTE_DAYS = 7;
const SEND_TIMEOUT_MS = 60_000;
const STALE_MS = 5 * 60_000;
const FAILURES_IN_A_ROW = 5;
const CHECK_EVERY = 10, CHECK_LAST = 20, CHECK_FAILED = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = ['first_name', 'text'];
const TITLES = new Set(['dr', 'dra', 'sr', 'sra', 'srta', 'mr', 'mrs', 'ms', 'miss', 'prof']);
// Meta's error codes that are about the account, the template or the pace, not about
// the number the message was going to: the next number would be refused as well.
const ACCOUNT_CODES = new Set([0, 3, 4, 10, 190, 368, 80007, 130429, 130497, 131005, 131016, 131031, 131042, 131045, 131048, 131057,
  132000, 132001, 132005, 132007, 132012, 132015, 132016, 133010]);
const accountCode = (code) => ACCOUNT_CODES.has(code) || (code >= 200 && code <= 299);

export const broadcastLive = (value = process.env.WA_BROADCAST_LIVE) => String(value ?? '').trim().toLowerCase() === 'on';

// Inside esquemaDoAtendimento, after the templates and the lists. One campaign at a
// time per assistant (running or paused). wa_number = the id of the extra number it
// leaves through (null = the installation's), number_label = that number's name then.
export const waCampaignsSchema = (S) => `
 CREATE TABLE IF NOT EXISTS ${S}.public_wa_campaigns (
   id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
   agent_id uuid NOT NULL REFERENCES ${S}.public_agents(agent_id) ON DELETE CASCADE,
   name text NOT NULL,
   template_id uuid REFERENCES ${S}.public_wa_templates(id) ON DELETE SET NULL,
   list_id uuid REFERENCES ${S}.public_wa_lists(id) ON DELETE SET NULL,
   template_name text NOT NULL,
   template_language text NOT NULL,
   template_body text NOT NULL,
   list_name text NOT NULL,
   variables jsonb NOT NULL DEFAULT '[]',
   status text NOT NULL DEFAULT 'running' CHECK (status IN ('running','paused','done','cancelled')),
   pause_reason text,
   pause_detail text,
   total integer NOT NULL DEFAULT 0,
   live boolean NOT NULL DEFAULT false,
   created_by uuid REFERENCES ${S}.users(id) ON DELETE SET NULL,
   created_by_name text,
   created_at timestamptz NOT NULL DEFAULT now(),
   resumed_at timestamptz,
   finished_at timestamptz);
 ALTER TABLE ${S}.public_wa_campaigns ADD COLUMN IF NOT EXISTS wa_number text;
 ALTER TABLE ${S}.public_wa_campaigns ADD COLUMN IF NOT EXISTS number_label text;
 CREATE UNIQUE INDEX IF NOT EXISTS public_wa_campaigns_name_idx ON ${S}.public_wa_campaigns(agent_id, lower(name));
 CREATE UNIQUE INDEX IF NOT EXISTS public_wa_campaigns_active_idx ON ${S}.public_wa_campaigns(agent_id) WHERE status IN ('running','paused');
 CREATE TABLE IF NOT EXISTS ${S}.public_wa_campaign_messages (
   campaign_id uuid NOT NULL REFERENCES ${S}.public_wa_campaigns(id) ON DELETE CASCADE,
   phone_key text NOT NULL,
   position integer NOT NULL,
   phone text,
   name text,
   status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','failed','skipped','simulated','unknown')),
   reason text,
   wamid text,
   wa_key text,
   error_code integer,
   error_title text,
   claimed_at timestamptz,
   sent_at timestamptz,
   PRIMARY KEY (campaign_id, phone_key));
 CREATE INDEX IF NOT EXISTS public_wa_campaign_messages_queue_idx ON ${S}.public_wa_campaign_messages(campaign_id, position) WHERE status = 'queued';
 CREATE INDEX IF NOT EXISTS public_wa_campaign_messages_phone_idx ON ${S}.public_wa_campaign_messages(phone_key) WHERE status = 'sent';
 CREATE INDEX IF NOT EXISTS public_wa_campaign_messages_sending_idx ON ${S}.public_wa_campaign_messages(claimed_at) WHERE status = 'sending';
 CREATE INDEX IF NOT EXISTS public_wa_campaign_messages_wa_idx ON ${S}.public_wa_campaign_messages(wa_key) WHERE wa_key IS NOT NULL;
`;

const oneLine = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

// How a message greets someone: the first word of the name the list has, when it reads
// as a given name (letters only, not a title); a name all in capitals or all in small
// letters gets a capital initial. null = use the fallback.
export function firstName(name) {
  const word = String(name ?? '').trim().split(/\s+/)[0] ?? '';
  if (!/^\p{L}[\p{L}'’-]{1,29}$/u.test(word) || TITLES.has(word.toLowerCase())) return null;
  return word === word.toUpperCase() || word === word.toLowerCase() ? word[0].toUpperCase() + word.slice(1).toLowerCase() : word;
}

// What the form sent → {campaign: {name, templateId, listId, numberId, variables}} or
// {error}. numberId = the extra number it leaves through (null = the installation's).
// variables = one per variable of the template's body, in order ({{1}} first): {kind:
// 'first_name', value} takes the person's first name, or `value` when the list has none
// for them; {kind: 'text', value} is the same text for everyone.
export function readCampaign(b = {}) {
  const name = oneLine(b.name, CAMPAIGN_NAME_MAX + 1);
  if (!name || name.length > CAMPAIGN_NAME_MAX) return { error: 'name_invalid' };
  if (!UUID.test(String(b.templateId ?? ''))) return { error: 'template_invalid' };
  if (!UUID.test(String(b.listId ?? ''))) return { error: 'list_invalid' };
  const numberId = b.numberId == null || b.numberId === '' ? null : b.numberId;
  if (numberId && !UUID.test(String(numberId))) return { error: 'number_invalid' };
  const variables = (Array.isArray(b.variables) ? b.variables : []).map((v) => ({ kind: v?.kind, value: oneLine(v?.value, TEMPLATE_EXAMPLE_MAX + 1) }));
  if (variables.some((v) => !KINDS.includes(v.kind) || !v.value || v.value.length > TEMPLATE_EXAMPLE_MAX)) return { error: 'variables_invalid' };
  return { campaign: { name, templateId: b.templateId, listId: b.listId, numberId, variables } };
}

// The value of each variable for one person, in the body's order ({{1}} first).
export const campaignValues = (variables, name) => variables.map((v) => (v.kind === 'first_name' ? firstName(name) ?? v.value : v.value));

const COLUMNS = `id, agent_id, name, template_name, template_language, template_body, list_name, variables, status, pause_reason, pause_detail,
  total, live, wa_number, number_label, created_by_name, created_at, resumed_at, finished_at`;
const iso = (d) => (d ? new Date(d).toISOString() : null);
const view = (r) => ({ id: r.id, name: r.name, templateName: r.template_name, language: r.template_language, body: r.template_body, listName: r.list_name,
  numberLabel: r.number_label ?? null, variables: r.variables ?? [], status: r.status, pauseReason: r.pause_reason ?? null, pauseDetail: r.pause_detail ?? null, total: r.total, live: !!r.live,
  createdBy: r.created_by_name ?? null, createdAt: iso(r.created_at), finishedAt: iso(r.finished_at) });
// What is shown of an error of Meta's: its text without the path of the call, and with
// any long run of digits (a number, an account) covered.
const detailOf = (e) => String(e?.message ?? e ?? '').replace(/^wa [^:]*:\s*/, '').replace(/\d{8,}/g, '•••').slice(0, 300);

// templates = createWaTemplates(), lists = createWaLists(); send(to, {name, lang, params},
// from) → what Meta answered (sendWhatsAppTemplate, whatsapp.mjs), from = {phoneId, token}
// of an extra number or null; enabled() = the channel is on; agentOfNumber() = the
// assistant that answers the number (only its campaigns run); live() = broadcastLive;
// numbers = createWaNumbers() (without it, every campaign is the installation's
// number's); account() = the WhatsApp Business account the templates are of.
export function createWaCampaigns(pool, { S = 'mtr_harness', templates, lists, send, enabled = () => true, agentOfNumber = () => null, live = broadcastLive,
  numbers = null, account = () => process.env.WA_BUSINESS_ACCOUNT_ID, log = console, sendTimeoutMs = SEND_TIMEOUT_MS } = {}) {
  const M = `${S}.public_wa_campaign_messages`, C = `${S}.public_wa_campaigns`;
  const keysOf = (phones) => [...new Set(phones.flatMap((p) => waPhoneVariants(p)).map((p) => chaveDoContato('whatsapp', p)))];
  // Per campaign, since the process started or the campaign was resumed.
  const streak = new Map(), sentCount = new Map();
  let busy = false;

  const testKeys = async (agentId) => keysOf(await testPhones(pool, S, agentId));

  // The extra numbers a campaign may leave through: the assistant's, without the ones
  // registered under another account than the templates'.
  async function senders(agentId) {
    if (!numbers) return [];
    const own = String(account() ?? '').trim();
    return (await numbers.list(agentId)).filter((n) => !n.accountId || n.accountId === own);
  }
  // → {from: the number, or null for the installation's} or {error}.
  async function chosen(agentId, numberId) {
    if (!numberId) return { from: null };
    const all = numbers ? await numbers.list(agentId) : [];
    const from = all.find((n) => n.id === numberId);
    if (!from) return { error: 'number_invalid' };
    return (await senders(agentId)).some((n) => n.id === numberId) ? { from } : { error: 'number_account' };
  }

  async function pause(id, reason, detail = null) {
    const { rowCount } = await pool.query(`UPDATE ${C} SET status = 'paused', pause_reason = $2, pause_detail = $3 WHERE id = $1 AND status = 'running'`, [id, reason, detail]);
    if (rowCount) log.warn?.(`[wa-campaigns] campaign ${id} paused: ${reason}${detail ? ` (${detail})` : ''}`);
  }

  // Settles a row: its outcome, and its number and name erased.
  const settle = (campaignId, phoneKey, status, { reason = null, wamid = null, waKey = null, code = null, title = null } = {}) => pool.query(
    `UPDATE ${M} SET status = $3, reason = $4, wamid = $5, wa_key = $6, error_code = $7, error_title = $8, phone = NULL, name = NULL,
       sent_at = CASE WHEN $3 = 'sent' THEN now() ELSE NULL END
     WHERE campaign_id = $1 AND phone_key = $2`, [campaignId, phoneKey, status, reason, wamid, waKey, code, title]);

  // Messages Meta took and then could not deliver (the status webhook, wa_message_status):
  // when most of the last ones failed, going on would only burn the number's standing.
  async function checkDelivery(c) {
    const { rows: [r] } = await pool.query(
      `SELECT count(*) FILTER (WHERE s.status = 'failed')::int AS failed FROM (
         SELECT wamid FROM ${M} WHERE campaign_id = $1 AND status = 'sent' AND sent_at > $2 ORDER BY sent_at DESC LIMIT ${CHECK_LAST}) m
       JOIN ${S}.wa_message_status s ON s.wamid = m.wamid`, [c.id, c.resumed_at ?? c.created_at]);
    if (r.failed >= CHECK_FAILED) await pause(c.id, 'delivery_failures');
  }

  // One row of the campaign: claimed, decided and settled. → false when the queue is empty.
  async function step(c) {
    const { rows: [m] } = await pool.query(
      `UPDATE ${M} SET status = 'sending', claimed_at = now()
       WHERE (campaign_id, phone_key) = (SELECT campaign_id, phone_key FROM ${M} WHERE campaign_id = $1 AND status = 'queued' ORDER BY position LIMIT 1 FOR UPDATE SKIP LOCKED)
         AND EXISTS (SELECT 1 FROM ${C} WHERE id = $1 AND status = 'running')
       RETURNING phone_key, phone, name`, [c.id]);
    if (!m) {
      await pool.query(`UPDATE ${C} SET status = 'done', finished_at = now() WHERE id = $1 AND status = 'running'
        AND NOT EXISTS (SELECT 1 FROM ${M} WHERE campaign_id = $1 AND status IN ('queued','sending'))`, [c.id]);
      return false;
    }
    let from = null;
    if (c.wa_number) {
      from = numbers?.sender(c.wa_number, c.agent_id) ?? null;
      // The numbers are kept in memory: asked again before the campaign is held for it.
      if (!from && numbers) { await numbers.load(); from = numbers.sender(c.wa_number, c.agent_id); }
      if (!from) {
        await pool.query(`UPDATE ${M} SET status = 'queued', claimed_at = NULL WHERE campaign_id = $1 AND phone_key = $2`, [c.id, m.phone_key]);
        await pause(c.id, 'number_gone', c.number_label);
        return true;
      }
    }
    let phone, name;
    try { phone = decMaybe(m.phone); name = m.name ? decMaybe(m.name) : null; }
    catch (e) { log.error?.('[wa-campaigns] a number could not be read:', e?.message ?? e); }
    if (!phone) { await settle(c.id, m.phone_key, 'failed', { reason: 'unreadable' }); return true; }
    const keys = keysOf([phone]);
    const { rows: [k] } = await pool.query(`SELECT coalesce(bool_or(bloqueado_em IS NOT NULL), false) AS blocked, coalesce(bool_or(parado_em IS NOT NULL), false) AS stopped
      FROM ${S}.public_contacts WHERE agent_id = $1 AND canal = 'whatsapp' AND chave = ANY($2::text[])`, [c.agent_id, keys]);
    if (k.stopped || k.blocked) { await settle(c.id, m.phone_key, 'skipped', { reason: k.stopped ? 'stopped' : 'blocked' }); return true; }
    const { rows: [twin] } = await pool.query(`SELECT 1 FROM ${M} WHERE campaign_id = $1 AND phone_key = ANY($2::text[]) AND phone_key <> $3
      AND status IN ('sending','sent','simulated','unknown') LIMIT 1`, [c.id, keys, m.phone_key]);
    if (twin) { await settle(c.id, m.phone_key, 'skipped', { reason: 'repeated' }); return true; }
    if (!(c.live && live()) && !(await testKeys(c.agent_id)).some((key) => keys.includes(key))) { await settle(c.id, m.phone_key, 'simulated'); return true; }

    let answer, timer;
    try {
      answer = await Promise.race([
        send(phone, { name: c.template_name, lang: c.template_language, params: campaignValues(c.variables ?? [], name) }, from),
        new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('no answer from Meta in time')), sendTimeoutMs); timer.unref?.(); }),
      ]);
    } catch (e) {
      const code = Number.isInteger(e?.code) ? e.code : null, detail = detailOf(e);
      if (e?.status === 429 || (e?.definitive && code != null && accountCode(code))) {
        // Certainly not sent, and the next one would not be either: back to the queue.
        await pool.query(`UPDATE ${M} SET status = 'queued', claimed_at = NULL WHERE campaign_id = $1 AND phone_key = $2`, [c.id, m.phone_key]);
        await pause(c.id, 'refused', detail);
      } else if (e?.definitive && code != null) {
        await settle(c.id, m.phone_key, 'failed', { reason: 'refused', code, title: detail });
        const n = (streak.get(c.id) ?? 0) + 1;
        streak.set(c.id, n);
        if (n >= FAILURES_IN_A_ROW) await pause(c.id, 'failures', detail);
      } else {
        await settle(c.id, m.phone_key, 'unknown');
        await pause(c.id, 'uncertain', detail);
      }
      return true;
    } finally { clearTimeout(timer); }
    const wamid = typeof answer?.messages?.[0]?.id === 'string' ? answer.messages[0].id : null;
    if (!wamid) {
      await settle(c.id, m.phone_key, 'unknown');
      await pause(c.id, 'uncertain');
      return true;
    }
    const waId = String(answer?.contacts?.[0]?.wa_id ?? '').replace(/\D/g, '');
    await settle(c.id, m.phone_key, 'sent', { wamid, waKey: chaveDoContato('whatsapp', waId || phone) });
    streak.delete(c.id);
    const n = (sentCount.get(c.id) ?? 0) + 1;
    sentCount.set(c.id, n);
    if (n % CHECK_EVERY === 0) await checkDelivery(c);
    return true;
  }

  // One round of the worker: a row of each running campaign of the number's assistant.
  async function tick() {
    if (busy || !enabled()) return;
    const agentId = agentOfNumber();
    if (!agentId) return;
    busy = true;
    try {
      const { rows: stale } = await pool.query(`UPDATE ${M} SET status = 'unknown', phone = NULL, name = NULL
        WHERE status = 'sending' AND claimed_at < now() - $1 * interval '1 millisecond' RETURNING campaign_id`, [STALE_MS]);
      for (const id of new Set(stale.map((r) => r.campaign_id))) await pause(id, 'uncertain');
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ${C} WHERE agent_id = $1 AND status = 'running' ORDER BY created_at`, [agentId]);
      for (const c of rows) await step(c);
    } catch (e) { log.error?.('[wa-campaigns] worker:', e?.message ?? e); }
    finally { busy = false; }
  }

  // How many of the list's numbers are test contacts, and how many asked to stop or
  // were blocked (as of now; who is left out is decided again when each one's turn comes).
  async function audience(agentId, listId) {
    const { rows: held } = await pool.query(`SELECT endereco FROM ${S}.public_contacts
      WHERE agent_id = $1 AND canal = 'whatsapp' AND (parado_em IS NOT NULL OR bloqueado_em IS NOT NULL) LIMIT 20000`, [agentId]);
    const stopKeys = keysOf(held.map((r) => { try { return decMaybe(r.endereco); } catch { return ''; } }).filter(Boolean));
    const { rows: [n] } = await pool.query(`SELECT count(*) FILTER (WHERE phone_key = ANY($2::text[]))::int AS test, count(*) FILTER (WHERE phone_key = ANY($3::text[]))::int AS stopped,
      count(name)::int AS named FROM ${S}.public_wa_list_members WHERE list_id = $1`, [listId, await testKeys(agentId), stopKeys]);
    return n;
  }

  // The template and the list a campaign would use → {template, list} or {error}.
  // The template's status is the one Meta gives now (templates.list asks when it is old).
  async function parts(agentId, templateId, listId) {
    const template = (await templates.list(agentId)).find((t) => t.id === templateId);
    if (!template) return { error: 'template_invalid' };
    if (template.status !== 'APPROVED') return { error: 'template_not_approved' };
    const got = await lists.get(agentId, listId);
    if (!got || !got.list.total) return { error: 'list_invalid' };
    return { template, list: got.list };
  }

  const counts = async (ids) => {
    const { rows } = ids.length ? await pool.query(`SELECT campaign_id, status, count(*)::int AS n FROM ${M} WHERE campaign_id = ANY($1::uuid[]) GROUP BY 1, 2`, [ids]) : { rows: [] };
    const by = new Map(ids.map((id) => [id, { left: 0, handled: 0 }]));
    for (const r of rows) by.get(r.campaign_id)[r.status === 'queued' || r.status === 'sending' ? 'left' : 'handled'] += r.n;
    return by;
  };

  return {
    tick,
    live: () => !!live(),

    // What the form offers as the number a campaign leaves through → {numbers: [{id,
    // label}], sources: {[list source]: number id}}: the extra numbers that can send the
    // templates and, of the list sources that were given one, which.
    async senders(agentId) {
      const list = await senders(agentId);
      const given = list.length ? await numbers.sources(agentId) : {};
      return { numbers: list.map((n) => ({ id: n.id, label: n.label })), sources: Object.fromEntries(Object.entries(given).filter(([, id]) => list.some((n) => n.id === id))) };
    },

    // What the review shows before a campaign is created → {template, list, number,
    // live, test, stopped, named} or {error}. number = the extra number it would leave
    // through ({id, label}), null for the installation's.
    async preview(agentId, templateId, listId, numberId = null) {
      const p = await parts(agentId, templateId, listId);
      if (p.error) return p;
      const { from, error } = await chosen(agentId, numberId);
      if (error) return { error };
      const n = await audience(agentId, listId);
      return { template: { id: p.template.id, name: p.template.name, language: p.template.language, body: p.template.body, footer: p.template.footer,
        variables: templateVariables(p.template.body).sort((a, z) => a - z) }, list: { id: p.list.id, name: p.list.name, total: p.list.total },
        number: from ? { id: from.id, label: from.label } : null, live: !!live(), test: n.test, stopped: n.stopped, named: n.named };
    },

    // f = what readCampaign gave; by = {id, name} of who creates it. The campaign starts
    // at once. → {campaign} or {error}.
    async create(agentId, f, by) {
      const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM ${C} WHERE agent_id = $1`, [agentId]);
      if (n >= CAMPAIGNS_MAX) return { error: 'too_many' };
      const p = await parts(agentId, f.templateId, f.listId);
      if (p.error) return p;
      if (f.variables.length !== templateVariables(p.template.body).length) return { error: 'variables_invalid' };
      const { from, error } = await chosen(agentId, f.numberId);
      if (error) return { error };
      const id = randomUUID();
      const { rowCount } = await pool.query(
        `WITH c AS (
           INSERT INTO ${C} (id, agent_id, name, template_id, list_id, template_name, template_language, template_body, list_name, variables, total, live, created_by, created_by_name,
             wa_number, number_label)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15,$16) ON CONFLICT DO NOTHING RETURNING id)
         INSERT INTO ${M} (campaign_id, phone_key, position, phone, name)
         SELECT c.id, m.phone_key, m.position, m.phone, m.name FROM c, ${S}.public_wa_list_members m WHERE m.list_id = $5`,
        [id, agentId, f.name, p.template.id, p.list.id, p.template.name, p.template.language, p.template.body, p.list.name, JSON.stringify(f.variables), p.list.total, !!live(),
          by?.id ?? null, by?.name ?? null, from?.phoneId ?? null, from?.label ?? null]);
      if (!rowCount) {
        // Nothing queued: the list was emptied meanwhile, the name is taken, or the
        // assistant already has a campaign under way.
        const { rowCount: made } = await pool.query(`DELETE FROM ${C} WHERE id = $1`, [id]);
        if (made) return { error: 'list_invalid' };
        const { rows: [same] } = await pool.query(`SELECT 1 FROM ${C} WHERE agent_id = $1 AND lower(name) = lower($2)`, [agentId, f.name]);
        return { error: same ? 'name_taken' : 'campaign_active' };
      }
      const { rows: [r] } = await pool.query(`UPDATE ${C} SET total = $2 WHERE id = $1 RETURNING ${COLUMNS}`, [id, rowCount]);
      return { campaign: view(r) };
    },

    // The assistant's campaigns, newest first, each with how far it went.
    async list(agentId) {
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ${C} WHERE agent_id = $1 ORDER BY created_at DESC, id LIMIT ${CAMPAIGNS_LISTED}`, [agentId]);
      const by = await counts(rows.map((r) => r.id));
      return rows.map((r) => ({ ...view(r), ...by.get(r.id) }));
    },

    // One campaign with its report → {campaign, report} or null. In the report every
    // number is in exactly one of queued, sent, failed, skipped, simulated and unknown;
    // delivered, read and replied are parts of sent. `failed` joins what Meta refused at
    // once and what it took and could not deliver.
    async get(agentId, id) {
      const { rows: [c] } = await pool.query(`SELECT ${COLUMNS} FROM ${C} WHERE agent_id = $1 AND id = $2`, [agentId, id]);
      if (!c) return null;
      const { rows: [r] } = await pool.query(
        `SELECT count(*) FILTER (WHERE m.status IN ('queued','sending'))::int AS queued,
           count(*) FILTER (WHERE m.status = 'sent' AND s.status IS DISTINCT FROM 'failed')::int AS sent,
           count(*) FILTER (WHERE m.status = 'sent' AND s.status IN ('delivered','read'))::int AS delivered,
           count(*) FILTER (WHERE m.status = 'sent' AND s.status = 'read')::int AS read,
           count(*) FILTER (WHERE m.status = 'failed' OR (m.status = 'sent' AND s.status = 'failed'))::int AS failed,
           count(*) FILTER (WHERE m.status = 'skipped')::int AS skipped,
           count(*) FILTER (WHERE m.status = 'skipped' AND m.reason = 'stopped')::int AS stopped,
           count(*) FILTER (WHERE m.status = 'skipped' AND m.reason = 'blocked')::int AS blocked,
           count(*) FILTER (WHERE m.status = 'skipped' AND m.reason = 'repeated')::int AS repeated,
           count(*) FILTER (WHERE m.status = 'skipped' AND m.reason = 'cancelled')::int AS cancelled,
           count(*) FILTER (WHERE m.status = 'simulated')::int AS simulated,
           count(*) FILTER (WHERE m.status = 'unknown')::int AS unknown,
           count(*) FILTER (WHERE m.status = 'sent' AND EXISTS (SELECT 1 FROM ${S}.public_contacts k JOIN ${S}.public_messages g ON g.contact_id = k.id
             WHERE k.agent_id = $2 AND k.canal = 'whatsapp' AND k.chave IN (m.wa_key, m.phone_key) AND g.role = 'user' AND g.criado_em > m.sent_at))::int AS replied
         FROM ${M} m LEFT JOIN ${S}.wa_message_status s ON s.wamid = m.wamid WHERE m.campaign_id = $1`, [c.id, agentId]);
      const { rows: reasons } = await pool.query(
        `SELECT coalesce(s.error_code, m.error_code) AS code, max(coalesce(s.error_title, m.error_title)) AS title, count(*)::int AS n
         FROM ${M} m LEFT JOIN ${S}.wa_message_status s ON s.wamid = m.wamid AND s.status = 'failed'
         WHERE m.campaign_id = $1 AND (m.status = 'failed' OR (m.status = 'sent' AND s.wamid IS NOT NULL))
         GROUP BY 1 ORDER BY n DESC, code LIMIT 10`, [c.id]);
      return { campaign: view(c), report: { total: c.total, ...r, reasons: reasons.map((x) => ({ code: x.code, title: x.title ? String(x.title).slice(0, 300) : null, count: x.n })) } };
    },

    // → true when the campaign was running.
    async pause(agentId, id) {
      const { rowCount } = await pool.query(`UPDATE ${C} SET status = 'paused', pause_reason = 'manual', pause_detail = NULL WHERE agent_id = $1 AND id = $2 AND status = 'running'`, [agentId, id]);
      return !!rowCount;
    },

    // → true when the campaign was paused. What stopped it is counted again from here.
    async resume(agentId, id) {
      const { rowCount } = await pool.query(`UPDATE ${C} SET status = 'running', pause_reason = NULL, pause_detail = NULL, resumed_at = now()
        WHERE agent_id = $1 AND id = $2 AND status = 'paused'`, [agentId, id]);
      streak.delete(id); sentCount.delete(id);
      return !!rowCount;
    },

    // Ends a campaign that is running or paused: who was still in the queue is left out
    // for good. → true when there was one to end.
    async cancel(agentId, id) {
      const { rowCount } = await pool.query(`UPDATE ${C} SET status = 'cancelled', finished_at = now() WHERE agent_id = $1 AND id = $2 AND status IN ('running','paused')`, [agentId, id]);
      if (!rowCount) return false;
      await pool.query(`UPDATE ${M} SET status = 'skipped', reason = 'cancelled', phone = NULL, name = NULL WHERE campaign_id = $1 AND status = 'queued'`, [id]);
      return true;
    },

    // For the assistant, when this number writes: the campaign message it got in the
    // last NOTE_DAYS days (a campaign is not in the conversation's history), or null.
    async note(agentId, phone) {
      const digits = String(phone ?? '').replace(/\D/g, '');
      if (!digits) return null;
      const { rows: [r] } = await pool.query(
        `SELECT c.template_body, c.variables, m.sent_at FROM ${M} m JOIN ${C} c ON c.id = m.campaign_id
         WHERE c.agent_id = $1 AND m.status = 'sent' AND m.sent_at > now() - interval '${NOTE_DAYS} days' AND (m.wa_key = ANY($2::text[]) OR m.phone_key = ANY($2::text[]))
         ORDER BY m.sent_at DESC LIMIT 1`, [agentId, keysOf([digits])]);
      if (!r) return null;
      const text = renderTemplate(r.template_body, (r.variables ?? []).map((v) => (v.kind === 'first_name' ? '[first name]' : v.value)));
      return `On ${new Date(r.sent_at).toISOString().slice(0, 10)} this business sent this contact a campaign message on WhatsApp, from this same number. It is not in the history below. Its text, with [first name] where the person's name went:\n"""\n${text}\n"""\nIf the contact is answering it, carry on from it as the one who sent it; do not send it again.`;
    },
  };
}
