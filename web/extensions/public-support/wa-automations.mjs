// Automations for the panel's WhatsApp item (wa-panel.mjs): a rule sends one approved
// template (wa-templates.mjs), by itself, to each person a trigger says is due.
//
// The core knows no trigger. A plugin offers them with two hooks: waAutomationTriggers
// names the ones an assistant has, and waAutomationDue answers, when asked, who is due
// for one of them now, each person with an `event`: a short text that names what
// happened to them (the day of a purchase, an order number). A person gets the message
// once per event, whatever the hook answers the next days: the queue's key is the
// assistant, the trigger, the number and the event, and its rows outlive the rule, so
// deleting a rule and creating it again writes to nobody twice.
//
// A rule has an hour of the day. Once a day, from that hour on, the worker asks the
// trigger who is due and queues them in the order it gave; then it sends a message a second, only in the
// hours a business may write to someone (SEND_FROM_HOUR to SEND_UNTIL_HOUR, the
// installation's time zone). A row that waited more than EXPIRE_DAYS is dropped, not
// sent late. A trigger that answers more than DUE_MAX people at once pauses the rule
// with nothing queued: that is a list for a campaign, or a trigger gone wrong.
//
// The sending follows the campaign's rules (wa-sending.mjs): who asked to stop gets
// nothing; without WA_BROADCAST_LIVE=on only the assistant's test contacts get a real
// message and every other number is recorded as `simulated`; the row is marked
// `sending` BEFORE Meta is called and an outcome that is not known is never sent again;
// a settled row keeps no number and no name. A rule pauses by itself for the reasons a
// campaign does, for a person to look and resume or delete.
import { randomUUID } from 'node:crypto';
import { encMaybe, decMaybe } from '../../vault.mjs';
import { defaultTimezone } from '../../locale.mjs';
import { chaveDoContato } from './public-support.mjs';
import { templateVariables, renderTemplate } from './wa-templates.mjs';
import { normalizePhone } from './wa-lists.mjs';
import { readVariables, campaignValues, NOTE_DAYS } from './wa-campaigns.mjs';
import { createWaSending, broadcastLive } from './wa-sending.mjs';

export const AUTOMATION_COLLECT_MS = 10 * 60_000;
export const TRIGGERS_MAX = 10;
export const DUE_MAX = 2000;
export const SEND_FROM_HOUR = 8;   // the first hour a message may leave in
export const SEND_UNTIL_HOUR = 21; // and the hour it may no longer
export const EXPIRE_DAYS = 3;
export const REPORT_DAYS = 30;
const EVENT_MAX = 40, NAME_MAX = 80;
const HOOK_TIMEOUT_MS = 60_000;
const STALE_MS = 5 * 60_000;
const FAILURES_IN_A_ROW = 5;
const CHECK_EVERY = 10, CHECK_LAST = 20, CHECK_FAILED = 10;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRIGGER_ID = /^[a-z][a-z0-9-]{0,39}$/;

// Inside esquemaDoAtendimento, after the templates and the campaigns. One rule per
// trigger and assistant. wa_number = the id of the extra number it leaves through (null
// = the installation's). last_run_on = the day (installation's time zone) the trigger
// was last asked with an answer; last_found = how many people it named then.
export const waAutomationsSchema = (S) => `
 CREATE TABLE IF NOT EXISTS ${S}.public_wa_automations (
   id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
   agent_id uuid NOT NULL REFERENCES ${S}.public_agents(agent_id) ON DELETE CASCADE,
   trigger_id text NOT NULL,
   trigger_label text NOT NULL,
   template_id uuid REFERENCES ${S}.public_wa_templates(id) ON DELETE SET NULL,
   template_name text NOT NULL,
   template_language text NOT NULL,
   template_body text NOT NULL,
   variables jsonb NOT NULL DEFAULT '[]',
   hour smallint NOT NULL CHECK (hour >= 0 AND hour <= 23),
   status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
   pause_reason text,
   pause_detail text,
   live boolean NOT NULL DEFAULT false,
   wa_number text,
   number_label text,
   created_by uuid REFERENCES ${S}.users(id) ON DELETE SET NULL,
   created_by_name text,
   created_at timestamptz NOT NULL DEFAULT now(),
   resumed_at timestamptz,
   last_run_on date,
   last_run_at timestamptz,
   last_found integer,
   last_error text);
 CREATE UNIQUE INDEX IF NOT EXISTS public_wa_automations_trigger_idx ON ${S}.public_wa_automations(agent_id, trigger_id);
 CREATE TABLE IF NOT EXISTS ${S}.public_wa_automation_messages (
   agent_id uuid NOT NULL REFERENCES ${S}.public_agents(agent_id) ON DELETE CASCADE,
   trigger_id text NOT NULL,
   phone_key text NOT NULL,
   event text NOT NULL,
   automation_id uuid REFERENCES ${S}.public_wa_automations(id) ON DELETE SET NULL,
   position integer NOT NULL DEFAULT 0,
   phone text,
   name text,
   status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','failed','skipped','simulated','unknown')),
   reason text,
   wamid text,
   wa_key text,
   error_code integer,
   error_title text,
   queued_at timestamptz NOT NULL DEFAULT now(),
   claimed_at timestamptz,
   sent_at timestamptz,
   PRIMARY KEY (agent_id, trigger_id, phone_key, event));
 CREATE INDEX IF NOT EXISTS public_wa_automation_messages_queue_idx ON ${S}.public_wa_automation_messages(automation_id, queued_at, position) WHERE status = 'queued';
 CREATE INDEX IF NOT EXISTS public_wa_automation_messages_rule_idx ON ${S}.public_wa_automation_messages(automation_id, queued_at);
 CREATE INDEX IF NOT EXISTS public_wa_automation_messages_phone_idx ON ${S}.public_wa_automation_messages(phone_key) WHERE status = 'sent';
 CREATE INDEX IF NOT EXISTS public_wa_automation_messages_sending_idx ON ${S}.public_wa_automation_messages(claimed_at) WHERE status = 'sending';
 CREATE INDEX IF NOT EXISTS public_wa_automation_messages_wa_idx ON ${S}.public_wa_automation_messages(wa_key) WHERE wa_key IS NOT NULL;
`;

const oneLine = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim().slice(0, max) : '');

// What the form sent → {automation: {trigger, templateId, numberId, variables, hour}} or
// {error}. variables as a campaign's (readVariables); hour = the hour of the day the
// trigger is asked from, inside the hours a message may leave in.
export function readAutomation(b = {}) {
  if (!TRIGGER_ID.test(String(b.trigger ?? ''))) return { error: 'trigger_invalid' };
  if (!UUID.test(String(b.templateId ?? ''))) return { error: 'template_invalid' };
  const numberId = b.numberId == null || b.numberId === '' ? null : b.numberId;
  if (numberId && !UUID.test(String(numberId))) return { error: 'number_invalid' };
  const variables = readVariables(b.variables);
  if (!variables) return { error: 'variables_invalid' };
  if (!Number.isInteger(b.hour) || b.hour < SEND_FROM_HOUR || b.hour >= SEND_UNTIL_HOUR) return { error: 'hour_invalid' };
  return { automation: { trigger: b.trigger, templateId: b.templateId, numberId, variables, hour: b.hour } };
}

// The day and the hour it is in a time zone → {day: 'YYYY-MM-DD', hour: 0..23}.
export function clockIn(timezone, at = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(at).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}

const COLUMNS = `id, agent_id, trigger_id, trigger_label, template_name, template_language, template_body, variables, hour, status, pause_reason, pause_detail,
  live, wa_number, number_label, created_by_name, created_at, resumed_at, last_run_at, last_found, last_error`;
const iso = (d) => (d ? new Date(d).toISOString() : null);
const view = (r) => ({ id: r.id, trigger: r.trigger_id, triggerLabel: r.trigger_label, templateName: r.template_name, language: r.template_language, body: r.template_body,
  variables: r.variables ?? [], hour: r.hour, numberLabel: r.number_label ?? null, status: r.status, pauseReason: r.pause_reason ?? null, pauseDetail: r.pause_detail ?? null,
  live: !!r.live, createdBy: r.created_by_name ?? null, createdAt: iso(r.created_at), lastRunAt: iso(r.last_run_at), lastFound: r.last_found ?? null, lastError: r.last_error ?? null });
const NO_COUNTS = { queued: 0, sent: 0, delivered: 0, read: 0, replied: 0, failed: 0, skipped: 0, simulated: 0, unknown: 0 };

// templates = createWaTemplates(); hooks = {triggers, due} = the plugin's
// waAutomationTriggers({agentId, language}) → [{id, label}] and waAutomationDue({agentId,
// trigger}) → [{phone, name?, event}] (phone with its country code; may be async);
// send, enabled, agentOfNumber, live, numbers and account as createWaCampaigns takes
// them; now() and timezone() are the clock.
export function createWaAutomations(pool, { S = 'mtr_harness', templates, hooks = {}, send, enabled = () => true, agentOfNumber = () => null, live = broadcastLive,
  numbers = null, account = () => process.env.WA_BUSINESS_ACCOUNT_ID, log = console, sendTimeoutMs = undefined, hookTimeoutMs = HOOK_TIMEOUT_MS,
  now = () => new Date(), timezone = defaultTimezone } = {}) {
  const M = `${S}.public_wa_automation_messages`, A = `${S}.public_wa_automations`;
  const sending = createWaSending(pool, { S, send, live, numbers, account, ...(sendTimeoutMs === undefined ? {} : { sendTimeoutMs }) });
  const { keysOf } = sending;
  // Per rule, since the process started or the rule was resumed.
  const streak = new Map(), sentCount = new Map();
  let busy = false, collecting = false;

  async function triggers(agentId, language) {
    if (typeof hooks.triggers !== 'function' || typeof hooks.due !== 'function') return [];
    let raw;
    try { raw = await hooks.triggers({ agentId, language }); }
    catch (e) { log.error?.('[wa-automations] triggers:', e?.message ?? e); return []; }
    const out = [];
    for (const t of Array.isArray(raw) ? raw : []) {
      if (TRIGGER_ID.test(String(t?.id ?? '')) && oneLine(t.label, 60) && !out.some((o) => o.id === t.id)) out.push({ id: t.id, label: oneLine(t.label, 60) });
    }
    return out.slice(0, TRIGGERS_MAX);
  }

  // Who the trigger says is due now → [{phone, name, event}], one per number and event,
  // without what is not a number or has no event. Throws when the trigger fails.
  async function dueNow(agentId, trigger) {
    if (typeof hooks.due !== 'function') throw new Error('no trigger hook');
    let timer;
    const raw = await Promise.race([
      Promise.resolve().then(() => hooks.due({ agentId, trigger })),
      new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('the trigger did not answer in time')), hookTimeoutMs); timer.unref?.(); }),
    ]).finally(() => clearTimeout(timer));
    if (!Array.isArray(raw)) throw new Error('the trigger gave no list');
    const seen = new Set(), out = [];
    for (const p of raw) {
      const phone = normalizePhone(p?.phone), event = oneLine(p?.event, EVENT_MAX + 1);
      if (!phone || !event || event.length > EVENT_MAX) continue;
      const marks = keysOf([phone]).map((key) => `${key} ${event}`);
      if (marks.some((mark) => seen.has(mark))) continue;
      for (const mark of marks) seen.add(mark);
      out.push({ phone, name: oneLine(p?.name, NAME_MAX) || null, event });
    }
    return out;
  }

  async function pause(id, reason, detail = null) {
    const { rowCount } = await pool.query(`UPDATE ${A} SET status = 'paused', pause_reason = $2, pause_detail = $3 WHERE id = $1 AND status = 'active'`, [id, reason, detail]);
    if (rowCount) log.warn?.(`[wa-automations] automation ${id} paused: ${reason}${detail ? ` (${detail})` : ''}`);
  }

  // Settles a row: its outcome, and its number and name erased.
  const settle = (a, m, status, { reason = null, wamid = null, waKey = null, code = null, title = null } = {}) => pool.query(
    `UPDATE ${M} SET status = $5, reason = $6, wamid = $7, wa_key = $8, error_code = $9, error_title = $10, phone = NULL, name = NULL,
       sent_at = CASE WHEN $5 = 'sent' THEN now() ELSE NULL END
     WHERE agent_id = $1 AND trigger_id = $2 AND phone_key = $3 AND event = $4`, [a.agent_id, a.trigger_id, m.phone_key, m.event, status, reason, wamid, waKey, code, title]);
  const requeue = (a, m) => pool.query(`UPDATE ${M} SET status = 'queued', claimed_at = NULL WHERE agent_id = $1 AND trigger_id = $2 AND phone_key = $3 AND event = $4`,
    [a.agent_id, a.trigger_id, m.phone_key, m.event]);

  // As a campaign's: most of the last messages Meta took and then could not deliver.
  async function checkDelivery(a) {
    const { rows: [r] } = await pool.query(
      `SELECT count(*) FILTER (WHERE s.status = 'failed')::int AS failed FROM (
         SELECT wamid FROM ${M} WHERE automation_id = $1 AND status = 'sent' AND sent_at > $2 ORDER BY sent_at DESC LIMIT ${CHECK_LAST}) m
       JOIN ${S}.wa_message_status s ON s.wamid = m.wamid`, [a.id, a.resumed_at ?? a.created_at]);
    if (r.failed >= CHECK_FAILED) await pause(a.id, 'delivery_failures');
  }

  // Asks the rule's trigger and queues who is new. `day` = today, kept so the rule asks
  // once a day; a trigger that fails is asked again on the next round.
  async function gather(a, day) {
    let people;
    try { people = await dueNow(a.agent_id, a.trigger_id); }
    catch (e) {
      log.error?.(`[wa-automations] trigger ${a.trigger_id}:`, e?.message ?? e);
      await pool.query(`UPDATE ${A} SET last_run_at = now(), last_error = $2 WHERE id = $1`, [a.id, String(e?.message ?? e).replace(/\d{8,}/g, '•••').slice(0, 300)]);
      return;
    }
    if (people.length > DUE_MAX) {
      await pool.query(`UPDATE ${A} SET last_run_at = now(), last_found = $2, last_error = NULL WHERE id = $1`, [a.id, people.length]);
      await pause(a.id, 'too_many', String(people.length));
      return;
    }
    // Left out: who already has a row for this event, under either spelling of the number.
    const rows = people.map((p) => ({ ...p, key: chaveDoContato('whatsapp', p.phone), keys: keysOf([p.phone]) }));
    const { rows: had } = rows.length ? await pool.query(`SELECT phone_key, event FROM ${M} WHERE agent_id = $1 AND trigger_id = $2 AND phone_key = ANY($3::text[]) AND event = ANY($4::text[])`,
      [a.agent_id, a.trigger_id, [...new Set(rows.flatMap((r) => r.keys))], [...new Set(rows.map((r) => r.event))]]) : { rows: [] };
    const known = new Set(had.map((r) => `${r.phone_key} ${r.event}`));
    const fresh = rows.filter((r) => !r.keys.some((key) => known.has(`${key} ${r.event}`)));
    if (fresh.length) {
      await pool.query(
        `INSERT INTO ${M} (agent_id, trigger_id, phone_key, event, automation_id, position, phone, name)
         SELECT $1::uuid, $2::text, x.phone_key, x.event, a.id, x.position, x.phone, x.name
         FROM unnest($4::text[], $5::text[], $6::text[], $7::text[]) WITH ORDINALITY AS x(phone_key, event, phone, name, position), ${A} a WHERE a.id = $3::uuid AND a.status = 'active'
         ON CONFLICT DO NOTHING`,
        [a.agent_id, a.trigger_id, a.id, fresh.map((r) => r.key), fresh.map((r) => r.event), fresh.map((r) => encMaybe(r.phone)), fresh.map((r) => (r.name ? encMaybe(r.name) : null))]);
    }
    await pool.query(`UPDATE ${A} SET last_run_on = $2::date, last_run_at = now(), last_found = $3, last_error = NULL WHERE id = $1`, [a.id, day, people.length]);
  }

  // One row of the rule: claimed, decided and settled. → false when nothing is waiting.
  async function step(a) {
    const { rows: [m] } = await pool.query(
      `UPDATE ${M} SET status = 'sending', claimed_at = now()
       WHERE (agent_id, trigger_id, phone_key, event) = (SELECT agent_id, trigger_id, phone_key, event FROM ${M}
           WHERE automation_id = $1 AND status = 'queued' AND queued_at > now() - interval '${EXPIRE_DAYS} days' ORDER BY queued_at, position LIMIT 1 FOR UPDATE SKIP LOCKED)
         AND EXISTS (SELECT 1 FROM ${A} WHERE id = $1 AND status = 'active')
       RETURNING phone_key, event, phone, name`, [a.id]);
    if (!m) return false;
    let from = null;
    if (a.wa_number) {
      from = await sending.sender(a.wa_number, a.agent_id);
      if (!from) { await requeue(a, m); await pause(a.id, 'number_gone', a.number_label); return true; }
    }
    let phone, name;
    try { phone = decMaybe(m.phone); name = m.name ? decMaybe(m.name) : null; }
    catch (e) { log.error?.('[wa-automations] a number could not be read:', e?.message ?? e); }
    if (!phone) { await settle(a, m, 'failed', { reason: 'unreadable' }); return true; }
    const keys = keysOf([phone]);
    const held = await sending.held(a.agent_id, keys);
    if (held) { await settle(a, m, 'skipped', { reason: held }); return true; }
    const { rows: [twin] } = await pool.query(`SELECT 1 FROM ${M} WHERE agent_id = $1 AND trigger_id = $2 AND event = $3 AND phone_key = ANY($4::text[]) AND phone_key <> $5
      AND status IN ('sending','sent','simulated','unknown') LIMIT 1`, [a.agent_id, a.trigger_id, m.event, keys, m.phone_key]);
    if (twin) { await settle(a, m, 'skipped', { reason: 'repeated' }); return true; }
    if (!(await sending.reaches(a.agent_id, keys, a.live))) { await settle(a, m, 'simulated'); return true; }

    const r = await sending.deliver(phone, { name: a.template_name, lang: a.template_language, params: campaignValues(a.variables ?? [], name) }, from);
    if (r.outcome === 'refused') {
      // Certainly not sent, and the next one would not be either: back to the queue.
      await requeue(a, m);
      await pause(a.id, 'refused', r.detail);
      return true;
    }
    if (r.outcome === 'failed') {
      await settle(a, m, 'failed', { reason: 'refused', code: r.code, title: r.detail });
      const n = (streak.get(a.id) ?? 0) + 1;
      streak.set(a.id, n);
      if (n >= FAILURES_IN_A_ROW) await pause(a.id, 'failures', r.detail);
      return true;
    }
    if (r.outcome !== 'sent') {
      await settle(a, m, 'unknown');
      await pause(a.id, 'uncertain', r.detail);
      return true;
    }
    await settle(a, m, 'sent', { wamid: r.wamid, waKey: r.waKey });
    streak.delete(a.id);
    const n = (sentCount.get(a.id) ?? 0) + 1;
    sentCount.set(a.id, n);
    if (n % CHECK_EVERY === 0) await checkDelivery(a);
    return true;
  }

  // A row left as `sending` has an outcome nobody knows: it is not sent again.
  async function sweep() {
    const { rows: stale } = await pool.query(`UPDATE ${M} SET status = 'unknown', phone = NULL, name = NULL
      WHERE status = 'sending' AND claimed_at < now() - $1 * interval '1 millisecond' RETURNING automation_id`, [STALE_MS]);
    for (const id of new Set(stale.map((r) => r.automation_id).filter(Boolean))) await pause(id, 'uncertain');
  }

  // One round of the sender: a row of each active rule of the number's assistant, in
  // the hours a message may leave in.
  async function tick() {
    if (busy || !enabled()) return;
    const agentId = agentOfNumber();
    if (!agentId) return;
    busy = true;
    try {
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ${A} WHERE agent_id = $1 AND status = 'active' ORDER BY created_at`, [agentId]);
      if (!rows.length) return;
      await sweep();
      const { hour } = clockIn(timezone(), now());
      if (hour < SEND_FROM_HOUR || hour >= SEND_UNTIL_HOUR) return;
      for (const a of rows) await step(a);
    } catch (e) { log.error?.('[wa-automations] worker:', e?.message ?? e); }
    finally { busy = false; }
  }

  // One round of the collector: what waited too long is dropped, and each active rule
  // whose hour has come and that was not answered today asks its trigger.
  async function collect() {
    if (collecting || !enabled()) return;
    const agentId = agentOfNumber();
    if (!agentId) return;
    collecting = true;
    try {
      await sweep();
      await pool.query(`UPDATE ${M} SET status = 'skipped', reason = 'expired', phone = NULL, name = NULL
        WHERE agent_id = $1 AND status = 'queued' AND queued_at <= now() - interval '${EXPIRE_DAYS} days'`, [agentId]);
      const { day, hour } = clockIn(timezone(), now());
      if (hour < SEND_FROM_HOUR || hour >= SEND_UNTIL_HOUR) return;
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ${A} WHERE agent_id = $1 AND status = 'active' AND hour <= $2 AND (last_run_on IS NULL OR last_run_on < $3::date)
        ORDER BY created_at`, [agentId, hour, day]);
      for (const a of rows) await gather(a, day);
    } catch (e) { log.error?.('[wa-automations] collector:', e?.message ?? e); }
    finally { collecting = false; }
  }

  const counts = async (agentId, ids) => {
    const { rows } = ids.length ? await pool.query(
      `SELECT m.automation_id AS id,
         count(*) FILTER (WHERE m.status IN ('queued','sending'))::int AS queued,
         count(*) FILTER (WHERE m.status = 'sent' AND s.status IS DISTINCT FROM 'failed')::int AS sent,
         count(*) FILTER (WHERE m.status = 'sent' AND s.status IN ('delivered','read'))::int AS delivered,
         count(*) FILTER (WHERE m.status = 'sent' AND s.status = 'read')::int AS read,
         count(*) FILTER (WHERE m.status = 'failed' OR (m.status = 'sent' AND s.status = 'failed'))::int AS failed,
         count(*) FILTER (WHERE m.status = 'skipped')::int AS skipped,
         count(*) FILTER (WHERE m.status = 'simulated')::int AS simulated,
         count(*) FILTER (WHERE m.status = 'unknown')::int AS unknown,
         count(*) FILTER (WHERE m.status = 'sent' AND EXISTS (SELECT 1 FROM ${S}.public_contacts k JOIN ${S}.public_messages g ON g.contact_id = k.id
           WHERE k.agent_id = $2 AND k.canal = 'whatsapp' AND k.chave IN (m.wa_key, m.phone_key) AND g.role = 'user' AND g.criado_em > m.sent_at))::int AS replied
       FROM ${M} m LEFT JOIN ${S}.wa_message_status s ON s.wamid = m.wamid
       WHERE m.automation_id = ANY($1::uuid[]) AND m.queued_at > now() - interval '${REPORT_DAYS} days' GROUP BY 1`, [ids, agentId]) : { rows: [] };
    return new Map(rows.map(({ id, ...n }) => [id, n]));
  };

  return {
    tick, collect, triggers,
    live: sending.live,

    // The assistant's rules, oldest first, each with what became of its messages in the
    // last REPORT_DAYS days: every one is in exactly one of queued, sent, failed,
    // skipped, simulated and unknown; delivered, read and replied are parts of sent.
    async list(agentId) {
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ${A} WHERE agent_id = $1 ORDER BY created_at, id`, [agentId]);
      const by = await counts(agentId, rows.map((r) => r.id));
      return rows.map((r) => ({ ...view(r), report: { ...NO_COUNTS, ...by.get(r.id) } }));
    },

    // What the form shows before a rule is created → {due, test} (how many people the
    // trigger names now, and how many of them are test contacts) or {error}.
    async due(agentId, trigger, language) {
      if (!(await triggers(agentId, language)).some((t) => t.id === trigger)) return { error: 'trigger_invalid' };
      let people;
      try { people = await dueNow(agentId, trigger); }
      catch (e) { log.error?.(`[wa-automations] trigger ${trigger}:`, e?.message ?? e); return { error: 'trigger_failed' }; }
      const test = new Set(await sending.testKeys(agentId));
      return { due: people.length, test: people.filter((p) => keysOf([p.phone]).some((key) => test.has(key))).length };
    },

    // f = what readAutomation gave; by = {id, name} of who creates it. The rule is
    // active at once and first asks its trigger when its hour comes. → {automation} or {error}.
    async create(agentId, f, by, language) {
      const trigger = (await triggers(agentId, language)).find((t) => t.id === f.trigger);
      if (!trigger) return { error: 'trigger_invalid' };
      const template = (await templates.list(agentId)).find((t) => t.id === f.templateId);
      if (!template) return { error: 'template_invalid' };
      if (template.status !== 'APPROVED') return { error: 'template_not_approved' };
      if (f.variables.length !== templateVariables(template.body).length) return { error: 'variables_invalid' };
      const { from, error } = await sending.chosen(agentId, f.numberId);
      if (error) return { error };
      const { rows: [r] } = await pool.query(
        `INSERT INTO ${A} (id, agent_id, trigger_id, trigger_label, template_id, template_name, template_language, template_body, variables, hour, live, wa_number, number_label,
           created_by, created_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15) ON CONFLICT (agent_id, trigger_id) DO NOTHING RETURNING ${COLUMNS}`,
        [randomUUID(), agentId, trigger.id, trigger.label, template.id, template.name, template.language, template.body, JSON.stringify(f.variables), f.hour, sending.live(),
          from?.phoneId ?? null, from?.label ?? null, by?.id ?? null, by?.name ?? null]);
      return r ? { automation: { ...view(r), report: { ...NO_COUNTS } } } : { error: 'trigger_taken' };
    },

    // → true when the rule was active.
    async pause(agentId, id) {
      const { rowCount } = await pool.query(`UPDATE ${A} SET status = 'paused', pause_reason = 'manual', pause_detail = NULL WHERE agent_id = $1 AND id = $2 AND status = 'active'`, [agentId, id]);
      return !!rowCount;
    },

    // → true when the rule was paused. What stopped it is counted again from here; who
    // became due while it was paused and no longer is gets nothing.
    async resume(agentId, id) {
      const { rowCount } = await pool.query(`UPDATE ${A} SET status = 'active', pause_reason = NULL, pause_detail = NULL, resumed_at = now()
        WHERE agent_id = $1 AND id = $2 AND status = 'paused'`, [agentId, id]);
      streak.delete(id); sentCount.delete(id);
      return !!rowCount;
    },

    // Deletes a rule: who was still waiting gets nothing, and every row stays (without
    // number or name) so that a rule created again for the trigger repeats nobody.
    // → true when there was one.
    async remove(agentId, id) {
      await pool.query(`UPDATE ${M} SET status = 'skipped', reason = 'cancelled', phone = NULL, name = NULL WHERE agent_id = $1 AND automation_id = $2 AND status = 'queued'`, [agentId, id]);
      const { rowCount } = await pool.query(`DELETE FROM ${A} WHERE agent_id = $1 AND id = $2`, [agentId, id]);
      streak.delete(id); sentCount.delete(id);
      return !!rowCount;
    },

    // {id} of a rule of the assistant's, or null.
    async get(agentId, id) {
      const { rows: [r] } = await pool.query(`SELECT id FROM ${A} WHERE agent_id = $1 AND id = $2`, [agentId, id]);
      return r ?? null;
    },

    // For the assistant, when this number writes: the automatic message it got in the
    // last NOTE_DAYS days (it is not in the conversation's history) → {sentAt, text}, or
    // null. A rule that was deleted leaves no note.
    async lastNote(agentId, phone) {
      const digits = String(phone ?? '').replace(/\D/g, '');
      if (!digits) return null;
      const { rows: [r] } = await pool.query(
        `SELECT a.template_body, a.variables, m.sent_at FROM ${M} m JOIN ${A} a ON a.id = m.automation_id
         WHERE m.agent_id = $1 AND m.status = 'sent' AND m.sent_at > now() - interval '${NOTE_DAYS} days' AND (m.wa_key = ANY($2::text[]) OR m.phone_key = ANY($2::text[]))
         ORDER BY m.sent_at DESC LIMIT 1`, [agentId, keysOf([digits])]);
      if (!r) return null;
      const text = renderTemplate(r.template_body, (r.variables ?? []).map((v) => (v.kind === 'first_name' ? '[first name]' : v.value)));
      return { sentAt: new Date(r.sent_at), text: `On ${new Date(r.sent_at).toISOString().slice(0, 10)} this business sent this contact an automatic message on WhatsApp. It is not in the history below. Its text, with [first name] where the person's name went:\n"""\n${text}\n"""\nIf the contact is answering it, carry on from it as the one who sent it; do not send it again.` };
    },
  };
}
