// Recipient lists for the panel's WhatsApp item (wa-panel.mjs): who a campaign goes to.
// A list is a snapshot, made once and never updated: from a spreadsheet of numbers the
// owner uploads (CSV or plain text, one number per line) or from a source the plugin
// offers (its CRM, say), picked by segment. Numbers and names are personal data: they
// are stored encrypted, each with a blind index (the one of public_contacts.chave, so a
// campaign can tell who asked to stop), and the screen only ever gets counts and a few
// masked numbers. Deleting a list deletes its numbers and keeps its row.
//
// The plugin's side, three hooks of the public support ones (public-support.mjs):
//   waListSources({agentId, language}) → [{id, label, segments: [{id, label, count?}], filters?}]
//    filters narrow who the segments picked take; each one is optional on the form, and
//    those filled in apply together:
//      {id, label, kind: 'options', options: [{id, label, count?}]}  value: [option id], any of them
//      {id, label, kind: 'number', min?, max?}                       value: a whole number
//      {id, label, kind: 'dates'}                                    value: {from, to} (YYYY-MM-DD)
//   waListRecipients({agentId, source, segments: [id], filters: {id: value}}) → [{phone, name?}]
//   waListCount({agentId, source, segments: [id], filters: {id: value}}) → {total?, segments?: {id: n},
//    options?: {filterId: {optionId: n}}}: how many people the form's choices take now, while
//    the owner fills it in (optional; without it the form shows the sources' counts). segments
//    may be empty. Each count follows the other choices: a segment's, the filters filled in; an
//    option's, the segments picked and the other filters. Only the screen asks, many times, so
//    it answers from what the plugin already has in memory.
//   waListPhone({agentId, value}) → the number as international digits, or null when it
//    is not one: how a number is written in the plugin's market (without the country
//    code, say). Without it a number must come with the country code. It is called once
//    per cell of an uploaded file, so it answers at once (not a promise).
import { encMaybe, decMaybe } from '../../vault.mjs';
import { chaveDoContato } from './public-support.mjs';

export const LIST_NAME_MAX = 80;
export const LISTS_MAX = 200; // per assistant, deleted ones aside
export const LIST_MEMBERS_MAX = 50000;
export const LIST_ROWS_MAX = 200000;
export const LIST_SAMPLE = 10;
export const LIST_PAGE = 50; // people per page of a list opened whole
export const MEMBER_NAME_MAX = 80;
export const LIST_SOURCES_MAX = 10;
export const LIST_SEGMENTS_MAX = 50;
export const LIST_FILTERS_MAX = 8;
export const LIST_FILTER_OPTIONS_MAX = 1000; // the form searches a long one
export const LIST_FILTER_NUMBER_MAX = 100000;
export const UPLOAD = 'upload';
const SOURCE_ID = /^[a-z][a-z0-9-]{0,39}$/;
const PHONE = /^\+?[\d\s().-]+$/;
const PHONE_HEADER = /^(phone|telephone|mobile|cell|whatsapp|number|telefone|celular|fone|numero|número|telefono|teléfono|movil|móvil|tel|cel)\b/i;
const NAME_HEADER = /^(name|first name|full name|nome|nombre|client|cliente|contact|contato|contacto)\b/i;
const HALF_MADE_MS = 10 * 60_000;
const BATCH = 1000;

// Inside esquemaDoAtendimento, after public_agents. A list is seen only once every
// number is in (ready); one left half made by a crash is removed by the next create.
export const waListsSchema = (S) => `
 CREATE TABLE IF NOT EXISTS ${S}.public_wa_lists (
   id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
   agent_id uuid NOT NULL REFERENCES ${S}.public_agents(agent_id) ON DELETE CASCADE,
   name text NOT NULL,
   source text NOT NULL,
   source_label text,
   total integer NOT NULL DEFAULT 0,
   invalid integer NOT NULL DEFAULT 0,
   repeated integer NOT NULL DEFAULT 0,
   ready boolean NOT NULL DEFAULT false,
   created_by uuid REFERENCES ${S}.users(id) ON DELETE SET NULL,
   created_by_name text,
   created_at timestamptz NOT NULL DEFAULT now(),
   deleted_at timestamptz);
 CREATE UNIQUE INDEX IF NOT EXISTS public_wa_lists_name_idx ON ${S}.public_wa_lists(agent_id, lower(name)) WHERE deleted_at IS NULL;
 CREATE TABLE IF NOT EXISTS ${S}.public_wa_list_members (
   list_id uuid NOT NULL REFERENCES ${S}.public_wa_lists(id) ON DELETE CASCADE,
   phone_key text NOT NULL,
   position integer NOT NULL,
   phone text NOT NULL,
   name text,
   PRIMARY KEY (list_id, phone_key));
`;

const text = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim().slice(0, max) : '');

// A number written with its country code ("+55 (11) 98765-4321", "5511987654321",
// "0055...") as its 8 to 15 digits; null when it is not a phone number.
export function normalizePhone(v) {
  const s = typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
  if (!s || s.length > 40 || !PHONE.test(s)) return null;
  let d = s.replace(/\D/g, '');
  if (!s.startsWith('+') && d.startsWith('00')) d = d.slice(2);
  return d.length >= 8 && d.length <= 15 ? d : null;
}

// What the screen may show of a number: its first four digits and its last two.
export const maskPhone = (digits) => { const d = String(digits ?? ''); return d.length < 8 ? '•'.repeat(d.length) : `${d.slice(0, 4)}${'•'.repeat(d.length - 6)}${d.slice(-2)}`; };

// A spreadsheet saved as text → its rows of cells. The separator (comma, semicolon or
// tab) is the one the first line with any uses most; quotes as in CSV. Past
// LIST_ROWS_MAX rows the rest is left out.
export function parseTable(raw) {
  const s = String(raw ?? '').replace(/^﻿/, '');
  const first = s.split(/\r?\n/).find((l) => /[,;\t]/.test(l)) ?? '';
  const sep = [',', ';', '\t'].map((c) => [c, first.split(c).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cell = '', quoted = false;
  const endRow = () => { row.push(cell); cell = ''; if (row.some((c) => c.trim())) rows.push(row); row = []; };
  for (let i = 0; i < s.length && rows.length < LIST_ROWS_MAX; i++) {
    const c = s[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (s[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && !cell.trim()) { quoted = true; cell = ''; }
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n') endRow();
    else if (c !== '\r') cell += c;
  }
  if (rows.length < LIST_ROWS_MAX && (cell.trim() || row.length)) endRow();
  return rows;
}

// One recipient per number, in the order they came. A number that comes again counts as
// repeated; when it comes with another name, no name is kept (it may be another person).
function gather(pairs) {
  const byPhone = new Map();
  let invalid = 0, repeated = 0;
  for (const [phone, rawName] of pairs) {
    if (!phone) { invalid++; continue; }
    const name = text(rawName, MEMBER_NAME_MAX) || null, seen = byPhone.get(phone);
    if (!seen) { byPhone.set(phone, { phone, name }); continue; }
    repeated++;
    if (seen.name && (name ?? '').toLowerCase() !== seen.name.toLowerCase()) seen.name = null;
  }
  return { entries: [...byPhone.values()], invalid, repeated };
}

// The rows of an uploaded table → {entries: [{phone, name}], invalid, repeated}. The
// numbers' column is the one a header names (phone, mobile, WhatsApp...) or, without
// one, the column with the most numbers; names come only from a column a header names.
// phoneOf reads a cell as a number (international digits) or null.
export function readRows(rows, phoneOf = normalizePhone) {
  if (!rows.length) return { entries: [], invalid: 0, repeated: 0 };
  const header = rows[0].some((c) => c.trim()) && !rows[0].some((c) => phoneOf(c)) ? rows[0].map((c) => c.trim()) : null;
  const data = header ? rows.slice(1) : rows;
  let phoneAt = header ? header.findIndex((h) => PHONE_HEADER.test(h)) : -1;
  if (phoneAt < 0) {
    const hits = [];
    for (const r of data.slice(0, 200)) r.forEach((c, i) => { if (phoneOf(c)) hits[i] = (hits[i] ?? 0) + 1; });
    phoneAt = hits.reduce((best, n, i) => ((n ?? 0) > (hits[best] ?? 0) ? i : best), 0);
  }
  const nameAt = header ? header.findIndex((h, i) => i !== phoneAt && NAME_HEADER.test(h)) : -1;
  return gather(data.map((r) => [phoneOf(r[phoneAt] ?? ''), nameAt >= 0 ? r[nameAt] : null]));
}

// The plugin's groups as the form shows them (a source's segments, a filter's options):
// only the well-formed ones.
const groups = (list, max, labelMax = 60) => (Array.isArray(list) ? list : []).map((g) => ({ id: typeof g?.id === 'string' ? g.id.slice(0, 80) : '', label: text(g?.label, labelMax),
  count: Number.isInteger(g?.count) && g.count >= 0 ? g.count : null })).filter((g) => g.id && g.label).slice(0, max);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (v) => typeof v === 'string' && DAY.test(v) && !Number.isNaN(Date.parse(v + 'T00:00:00Z')) && new Date(v + 'T00:00:00Z').toISOString().startsWith(v);
// A source's filter as the form shows it, or null when the plugin's is malformed.
function readFilter(f) {
  const id = SOURCE_ID.test(String(f?.id ?? '')) ? f.id : '', label = text(f?.label, 80);
  if (!id || !label) return null;
  if (f.kind === 'options') { const options = groups(f.options, LIST_FILTER_OPTIONS_MAX, 120); return options.length ? { id, label, kind: f.kind, options } : null; }
  if (f.kind === 'number') {
    const min = Number.isInteger(f.min) ? f.min : 0, max = Number.isInteger(f.max) ? f.max : LIST_FILTER_NUMBER_MAX;
    return min <= max ? { id, label, kind: f.kind, min, max } : null;
  }
  return f.kind === 'dates' ? { id, label, kind: f.kind } : null;
}
// What the form sent for one filter → the value the plugin gets and how the list's label
// says it, or null when the filter does not take it.
function filterValue(filter, v) {
  if (filter.kind === 'options') {
    const chosen = Array.isArray(v) ? [...new Set(v)].map((id) => filter.options.find((o) => o.id === id)) : [];
    return chosen.length && chosen.every(Boolean) ? { value: chosen.map((o) => o.id), said: chosen.map((o) => o.label).join(', ') } : null;
  }
  if (filter.kind === 'number') return Number.isInteger(v) && v >= filter.min && v <= filter.max ? { value: v, said: String(v) } : null;
  return isDay(v?.from) && isDay(v?.to) && v.from <= v.to ? { value: { from: v.from, to: v.to }, said: `${v.from}..${v.to}` } : null;
}

// The form's choices so far, for a count → {source, segments, filters} or {error}. Segments may be none.
export function readChoice(b = {}) {
  if (!SOURCE_ID.test(String(b.source ?? '')) || b.source === UPLOAD || !Array.isArray(b.segments) || b.segments.length > LIST_SEGMENTS_MAX
    || !b.segments.every((s) => typeof s === 'string' && s.length <= 80)) return { error: 'source_invalid' };
  const filters = b.filters ?? {};
  if (typeof filters !== 'object' || Array.isArray(filters) || Object.keys(filters).length > LIST_FILTERS_MAX) return { error: 'filter_invalid' };
  return { choice: { source: b.source, segments: [...new Set(b.segments)], filters } };
}

const count = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
// A count hook's {id: n} for the ids the form shows, only the whole numbers.
const counts = (raw, ids) => {
  const out = {};
  if (raw && typeof raw === 'object') for (const id of ids) if (Object.hasOwn(raw, id) && count(raw[id]) !== null) out[id] = raw[id];
  return out;
};

// What the form sent → {list: {name, source, text} or {name, source, segments, filters?}} or {error}.
export function readList(b = {}) {
  const name = text(b.name, LIST_NAME_MAX + 1);
  if (!name || name.length > LIST_NAME_MAX) return { error: 'name_invalid' };
  if (b.source === UPLOAD) return typeof b.text === 'string' && b.text.trim() ? { list: { name, source: UPLOAD, text: b.text } } : { error: 'file_invalid' };
  if (!SOURCE_ID.test(String(b.source ?? '')) || !Array.isArray(b.segments) || !b.segments.length || b.segments.length > LIST_SEGMENTS_MAX
    || !b.segments.every((s) => typeof s === 'string' && s.length <= 80)) return { error: 'source_invalid' };
  const filters = b.filters ?? {};
  if (typeof filters !== 'object' || Array.isArray(filters) || Object.keys(filters).length > LIST_FILTERS_MAX) return { error: 'filter_invalid' };
  return { list: { name, source: b.source, segments: [...new Set(b.segments)], ...(Object.keys(filters).length ? { filters } : {}) } };
}

const COLUMNS = 'id, name, source, source_label, total, invalid, repeated, created_by_name, created_at';
const view = (r) => ({ id: r.id, name: r.name, source: r.source, sourceLabel: r.source_label ?? null, total: r.total, invalid: r.invalid, repeated: r.repeated,
  createdBy: r.created_by_name ?? null, createdAt: new Date(r.created_at).toISOString() });

// hooks = {sources, recipients, count, phone}: the plugin's hooks above, each optional.
export function createWaLists(pool, { S = 'mtr_harness', hooks = {}, log = console } = {}) {
  // The plugin's sources as the form shows them: only the well-formed ones, each with a
  // segment, and with its filters when it has any.
  async function sources(agentId, language) {
    if (typeof hooks.sources !== 'function' || typeof hooks.recipients !== 'function') return [];
    let raw;
    try { raw = await hooks.sources({ agentId, language }); }
    catch (e) { log.error?.('[wa-lists] sources:', e?.message ?? e); return []; }
    const out = [];
    for (const s of Array.isArray(raw) ? raw : []) {
      const segments = groups(s?.segments, LIST_SEGMENTS_MAX);
      const filters = (Array.isArray(s?.filters) ? s.filters : []).map(readFilter).filter((f, i, all) => f && all.findIndex((x) => x?.id === f.id) === i).slice(0, LIST_FILTERS_MAX);
      if (SOURCE_ID.test(String(s?.id ?? '')) && s.id !== UPLOAD && text(s.label, 60) && segments.length) out.push({ id: s.id, label: text(s.label, 60), segments, ...(filters.length ? { filters } : {}) });
    }
    return out.slice(0, LIST_SOURCES_MAX);
  }

  // A source's segments and filters as the form chose them, checked against what the
  // source declares → {source, chosen, filters, said} or {error}.
  async function choose(agentId, f, language) {
    const source = (await sources(agentId, language)).find((s) => s.id === f.source);
    const chosen = source ? f.segments.map((id) => source.segments.find((g) => g.id === id)) : [];
    if (!source || chosen.some((g) => !g)) return { error: 'source_invalid' };
    const asked = f.filters ?? {}, declared = source.filters ?? [], filters = {}, said = [];
    if (Object.keys(asked).some((id) => !declared.some((x) => x.id === id))) return { error: 'filter_invalid' };
    for (const filter of declared.filter((x) => Object.hasOwn(asked, x.id))) {
      const read = filterValue(filter, asked[filter.id]);
      if (!read) return { error: 'filter_invalid' };
      filters[filter.id] = read.value; said.push(`${filter.label}: ${read.said}`);
    }
    return { source, chosen, filters, said };
  }

  // Who the list takes → {entries, invalid, repeated, label} or {error}. The label says the
  // segments and the filters it was made with.
  async function recipients(agentId, f, language) {
    if (f.source === UPLOAD) {
      const phoneOf = typeof hooks.phone === 'function' ? (value) => normalizePhone(hooks.phone({ agentId, value })) : normalizePhone;
      return { ...readRows(parseTable(f.text), phoneOf), label: null };
    }
    const c = await choose(agentId, f, language);
    if (c.error) return c;
    const { source, chosen, filters, said } = c;
    const people = await hooks.recipients({ agentId, source: source.id, segments: chosen.map((g) => g.id), filters });
    if (!Array.isArray(people)) throw new Error('recipients: not a list');
    return { ...gather(people.map((p) => [normalizePhone(p?.phone), p?.name])),
      label: [`${source.label}: ${chosen.map((g) => g.label).join(', ')}`, ...said].join('; ').slice(0, 300) };
  }

  const sample = async (listId) => {
    const { rows } = await pool.query(`SELECT phone FROM ${S}.public_wa_list_members WHERE list_id = $1 ORDER BY position LIMIT ${LIST_SAMPLE}`, [listId]);
    return rows.map((r) => maskPhone(decMaybe(r.phone)));
  };

  return {
    sources,
    // Whether the form can show its counts as the owner picks (the plugin answers them).
    counts: () => typeof hooks.count === 'function',

    // c = what readChoice gave → {total, segments: {id: n}, options: {filterId: {optionId: n}}},
    // {error} for a choice the source does not take, or null without the hook or when it fails.
    // Only ids the source declares come back, and only whole counts.
    async count(agentId, c, language) {
      if (typeof hooks.count !== 'function') return null;
      const got = await choose(agentId, c, language);
      if (got.error) return got;
      let raw;
      try { raw = await hooks.count({ agentId, source: got.source.id, segments: got.chosen.map((g) => g.id), filters: got.filters }); }
      catch (e) { log.error?.('[wa-lists] count:', e?.message ?? e); return null; }
      if (!raw || typeof raw !== 'object') return null;
      const options = {};
      for (const f of got.source.filters ?? []) {
        if (f.kind !== 'options') continue;
        const n = counts(raw.options?.[f.id], f.options.map((o) => o.id));
        if (Object.keys(n).length) options[f.id] = n;
      }
      return { total: count(raw.total), segments: counts(raw.segments, got.source.segments.map((g) => g.id)), options };
    },

    // Whether an uploaded number may come without the country code (the plugin reads it).
    localNumbers: () => typeof hooks.phone === 'function',

    // The assistant's lists, newest first.
    async list(agentId) {
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ${S}.public_wa_lists WHERE agent_id = $1 AND ready AND deleted_at IS NULL ORDER BY created_at DESC, id`, [agentId]);
      return rows.map(view);
    },

    // One list with its first numbers, masked → {list, sample} or null.
    async get(agentId, id) {
      const { rows: [r] } = await pool.query(`SELECT ${COLUMNS} FROM ${S}.public_wa_lists WHERE agent_id = $1 AND id = $2 AND ready AND deleted_at IS NULL`, [agentId, id]);
      return r ? { list: view(r), sample: await sample(r.id) } : null;
    },

    // One page of a list's people, whole number and name, in the list's order → {list, members:
    // [{phone, name}], page, pages, size} or null. Only the list's own screen asks, for an owner or admin.
    async members(agentId, id, page = 1) {
      const { rows: [r] } = await pool.query(`SELECT ${COLUMNS} FROM ${S}.public_wa_lists WHERE agent_id = $1 AND id = $2 AND ready AND deleted_at IS NULL`, [agentId, id]);
      if (!r) return null;
      const list = view(r);
      const pages = Math.max(1, Math.ceil(list.total / LIST_PAGE));
      const at = Math.min(Math.max(1, Math.trunc(Number(page)) || 1), pages);
      const { rows } = await pool.query(`SELECT phone, name FROM ${S}.public_wa_list_members WHERE list_id = $1 ORDER BY position LIMIT ${LIST_PAGE} OFFSET $2`, [r.id, (at - 1) * LIST_PAGE]);
      return { list, members: rows.map((m) => ({ phone: decMaybe(m.phone), name: m.name ? decMaybe(m.name) : null })), page: at, pages, size: LIST_PAGE };
    },

    // f = what readList gave; by = {id, name} of who creates it. → {list, sample} or
    // {error, invalid?, repeated?, max?}. A source that fails is 'source_failed'.
    async create(agentId, f, by, language) {
      await pool.query(`DELETE FROM ${S}.public_wa_lists WHERE agent_id = $1 AND NOT ready AND created_at < now() - $2 * interval '1 millisecond'`, [agentId, HALF_MADE_MS]);
      const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM ${S}.public_wa_lists WHERE agent_id = $1 AND deleted_at IS NULL`, [agentId]);
      if (n >= LISTS_MAX) return { error: 'too_many' };
      let got;
      try { got = await recipients(agentId, f, language); }
      catch (e) { log.error?.('[wa-lists] recipients:', e?.message ?? e); return { error: 'source_failed' }; }
      if (got.error) return got;
      const { entries, invalid, repeated } = got;
      if (!entries.length) return { error: 'list_empty', invalid, repeated };
      if (entries.length > LIST_MEMBERS_MAX) return { error: 'too_many_numbers', max: LIST_MEMBERS_MAX };
      const { rows: [row] } = await pool.query(
        `INSERT INTO ${S}.public_wa_lists (agent_id, name, source, source_label, total, invalid, repeated, created_by, created_by_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
        [agentId, f.name, f.source, got.label, entries.length, invalid, repeated, by?.id ?? null, by?.name ?? null]);
      if (!row) return { error: 'name_taken' };
      try {
        for (let at = 0; at < entries.length; at += BATCH) {
          const part = entries.slice(at, at + BATCH);
          await pool.query(`INSERT INTO ${S}.public_wa_list_members (list_id, phone_key, position, phone, name)
            SELECT $1, k, p, f, n FROM unnest($2::text[], $3::int[], $4::text[], $5::text[]) AS m(k, p, f, n)`,
            [row.id, part.map((e) => chaveDoContato('whatsapp', e.phone)), part.map((_, i) => at + i), part.map((e) => encMaybe(e.phone)), part.map((e) => (e.name ? encMaybe(e.name) : null))]);
        }
      } catch (e) {
        await pool.query(`DELETE FROM ${S}.public_wa_lists WHERE id = $1`, [row.id]);
        throw e;
      }
      const { rows: [r] } = await pool.query(`UPDATE ${S}.public_wa_lists SET ready = true WHERE id = $1 RETURNING ${COLUMNS}`, [row.id]);
      return { list: view(r), sample: await sample(r.id) };
    },

    // Deletes the list's numbers and marks it deleted. → false when the assistant has no such list.
    async remove(agentId, id) {
      const { rows: [r] } = await pool.query(`UPDATE ${S}.public_wa_lists SET deleted_at = now() WHERE agent_id = $1 AND id = $2 AND ready AND deleted_at IS NULL RETURNING id`, [agentId, id]);
      if (!r) return false;
      await pool.query(`DELETE FROM ${S}.public_wa_list_members WHERE list_id = $1`, [r.id]);
      return true;
    },
  };
}
