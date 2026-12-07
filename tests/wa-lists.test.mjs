// Recipient lists on the panel's WhatsApp item: real database (PGlite), the real store
// and the real panel api; the plugin's source is a set of hooks written here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

process.env.VAULT_KEY = randomBytes(32).toString('base64');
const { decMaybe } = await import('../web/vault.mjs');
const { createPublicoStore, chaveDoContato } = await import('../web/extensions/public-support/public-support.mjs');
const { createWaTemplates, createMetaTemplates, readTemplate } = await import('../web/extensions/public-support/wa-templates.mjs');
const { waListsSchema, createWaLists, readList, readChoice, normalizePhone, maskPhone, parseTable, readRows, LIST_SAMPLE, LIST_PAGE } = await import('../web/extensions/public-support/wa-lists.mjs');
const { waPanelApi } = await import('../web/extensions/public-support/wa-panel.mjs');

const SHEET = '﻿Name;Mobile;City\r\n"Souza; Ana";+55 (11) 98765-4321;São Paulo\r\nBea;5521987654321;Rio\r\n\r\nCarla;not a number;Recife\r\nAna S.;55 11 98765-4321;São Paulo\r\nBea;5521987654321;Rio\r\n';

async function setup(t, { hooks } = {}) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`CREATE SCHEMA mtr_harness;
    CREATE TABLE mtr_harness.users(id uuid PRIMARY KEY);
    CREATE TABLE mtr_harness.agents(id uuid PRIMARY KEY, user_id uuid REFERENCES mtr_harness.users(id) ON DELETE CASCADE,
      name text, instructions text, profile text, summary text, archived_at timestamptz);
    CREATE TABLE mtr_harness.usage_events(id bigserial PRIMARY KEY, ts timestamptz DEFAULT now(), agent_id uuid, kind text, cost_usd numeric(12,6));`);
  const [owner, agent, other] = [1, 2, 3].map(() => randomUUID());
  await db.query('INSERT INTO mtr_harness.users VALUES ($1)', [owner]);
  const query = (sql, v) => (v ? db.query(sql, v) : db.exec(sql));
  const pool = { query };
  const store = createPublicoStore(pool); await store.init();
  for (const id of [agent, other]) {
    await db.query(`INSERT INTO mtr_harness.agents VALUES ($1,$2,'Lia',null,null,null,null)`, [id, owner]);
    await store.configurar(id, owner, { ativo: true });
  }
  await db.exec(waListsSchema('mtr_harness')); await db.exec(waListsSchema('mtr_harness'));
  const quiet = { error() {}, warn() {} };
  const api = waPanelApi({ templates: createWaTemplates(pool, { meta: createMetaTemplates({ token: () => '', account: () => '' }), log: quiet }), readTemplate,
    lists: createWaLists(pool, { hooks, log: quiet }), readList, readChoice });
  const ask = (method, op, body, { agentId = agent, id, q } = {}) => api({ method, query: new URLSearchParams({ op, ...(id ? { id } : {}), ...(q != null ? { q } : {}) }),
    body: body === undefined ? null : Buffer.from(JSON.stringify(body)), agentId, language: 'en', user: { id: owner, name: 'Olga' } });
  return { db, agent, other, ask };
}

test('wa lists: a spreadsheet is read by its header, with what is not a number or comes twice left out', () => {
  assert.equal(normalizePhone('+55 (11) 98765-4321'), '5511987654321');
  assert.equal(normalizePhone('0055 11 98765-4321'), '5511987654321');
  assert.equal(normalizePhone(5511987654321), '5511987654321');
  for (const v of ['', '1234567', '1'.repeat(16), 'ana@shop.example', '5.51199E+12', null]) assert.equal(normalizePhone(v), null);
  assert.equal(maskPhone('5511987654321'), '5511•••••••21');

  const rows = parseTable(SHEET);
  assert.deepEqual(rows[0], ['Name', 'Mobile', 'City']);
  assert.deepEqual(rows[1], ['Souza; Ana', '+55 (11) 98765-4321', 'São Paulo']);
  assert.equal(rows.length, 6);
  // Ana's number comes again under another name, so no name is kept; Bea's comes again under the same one.
  assert.deepEqual(readRows(rows), { entries: [{ phone: '5511987654321', name: null }, { phone: '5521987654321', name: 'Bea' }], invalid: 1, repeated: 2 });
  // No header: the column with the most numbers, and no names. A comma or a tab separates as well.
  assert.deepEqual(readRows(parseTable('77,5511987654321\n78,5521987654321\n')).entries.map((e) => e.phone), ['5511987654321', '5521987654321']);
  assert.deepEqual(readRows(parseTable('WhatsApp\tClient\n5511987654321\tAna\n')).entries, [{ phone: '5511987654321', name: 'Ana' }]);
  assert.deepEqual(readRows(parseTable('5511987654321\n\n5521987654321')).entries.length, 2);
  // The plugin's reading of a number takes the place of the core's.
  const local = (v) => (/^\d{10}$/.test(v) ? '1' + v : null);
  assert.deepEqual(readRows(parseTable('phone\n5551234567\n15551234567\n'), local), { entries: [{ phone: '15551234567', name: null }], invalid: 1, repeated: 0 });

  assert.equal(readList({ name: ' ', source: 'upload', text: 'x' }).error, 'name_invalid');
  assert.equal(readList({ name: 'x'.repeat(81), source: 'upload', text: 'x' }).error, 'name_invalid');
  assert.equal(readList({ name: 'May', source: 'upload', text: ' ' }).error, 'file_invalid');
  assert.equal(readList({ name: 'May', source: 'crm', segments: [] }).error, 'source_invalid');
  assert.equal(readList({ name: 'May', source: 'Not An Id', segments: ['a'] }).error, 'source_invalid');
  assert.deepEqual(readList({ name: ' May  offer ', source: 'crm', segments: ['a', 'a', 'b'] }).list, { name: 'May offer', source: 'crm', segments: ['a', 'b'] });
  assert.deepEqual(readList({ name: 'May', source: 'crm', segments: ['a'], filters: { days: 30 } }).list.filters, { days: 30 });
  for (const filters of [[], 'x', Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['f' + i, 1]))]) assert.equal(readList({ name: 'May', source: 'crm', segments: ['a'], filters }).error, 'filter_invalid');
});

test('wa lists: an uploaded list is stored encrypted, shown as counts and masked numbers, and only for its assistant', async (t) => {
  const { db, agent, other, ask } = await setup(t);
  const made = await ask('POST', 'list-create', { name: 'May offer', source: 'upload', text: SHEET });
  assert.equal(made.status, undefined);
  const { id } = made.body.list;
  assert.deepEqual({ ...made.body.list, id: null, createdAt: null }, { id: null, name: 'May offer', source: 'upload', sourceLabel: null, total: 2, invalid: 1, repeated: 2, createdBy: 'Olga', createdAt: null });
  assert.deepEqual(made.body.sample, ['5511•••••••21', '5521•••••••21']);

  // In the database: nothing in the clear, and each number under the blind index its WhatsApp contact has.
  const { rows } = await db.query('SELECT phone_key, phone, name FROM mtr_harness.public_wa_list_members WHERE list_id = $1 ORDER BY position', [id]);
  assert.ok(rows.every((r) => r.phone.startsWith('v1:') && !JSON.stringify(r).includes('98765')));
  assert.deepEqual(rows.map((r) => [decMaybe(r.phone), r.name && decMaybe(r.name)]), [['5511987654321', null], ['5521987654321', 'Bea']]);
  assert.equal(rows[0].phone_key, chaveDoContato('whatsapp', '5511987654321'));

  // The screen's requests carry no whole number and no name.
  const listed = await ask('GET', 'lists');
  assert.deepEqual(listed.body.lists.map((l) => [l.name, l.total]), [['May offer', 2]]);
  const one = await ask('GET', 'list', undefined, { id });
  assert.deepEqual(one.body.sample, made.body.sample);
  for (const answer of [made, listed, one]) assert.ok(!/98765|Bea/.test(JSON.stringify(answer.body)));
  assert.deepEqual((await ask('GET', 'list-sources')).body, { sources: [], localNumbers: false, counts: false });

  // The same name again, whatever the case, is refused; a file with no number leaves nothing behind.
  assert.deepEqual([(await ask('POST', 'list-create', { name: 'MAY OFFER', source: 'upload', text: SHEET })).status, (await ask('POST', 'list-create', { name: 'may offer', source: 'upload', text: SHEET })).body.error], [409, 'name_taken']);
  const empty = await ask('POST', 'list-create', { name: 'Empty', source: 'upload', text: 'name\nAna\nBea\n' });
  assert.deepEqual([empty.status, empty.body], [422, { error: 'list_empty', invalid: 2, repeated: 0 }]);
  assert.equal((await ask('POST', 'list-create', { name: 'No file', source: 'upload' })).body.error, 'file_invalid');
  // Without a plugin source there is none to ask for.
  assert.deepEqual([(await ask('POST', 'list-create', { name: 'CRM', source: 'crm', segments: ['a'] })).status, (await ask('GET', 'lists')).body.lists.length], [400, 1]);

  // Another assistant neither sees nor deletes it.
  assert.deepEqual((await ask('GET', 'lists', undefined, { agentId: other })).body.lists, []);
  assert.equal((await ask('GET', 'list', undefined, { agentId: other, id })).status, 404);
  assert.equal((await ask('POST', 'list-delete', { id }, { agentId: other })).status, 404);

  // A long list shows only its first numbers.
  const long = Array.from({ length: 2500 }, (_, i) => `55119${String(10000000 + i)}`).join('\n');
  const big = await ask('POST', 'list-create', { name: 'Long', source: 'upload', text: long });
  assert.deepEqual([big.body.list.total, big.body.sample.length], [2500, LIST_SAMPLE]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM mtr_harness.public_wa_list_members WHERE list_id = $1', [big.body.list.id])).rows[0].n, 2500);

  // The list's window gets the people whole, a page at a time, in the list's order; only through the POST (owner or admin, logged).
  const people = await ask('POST', 'list-members', { id });
  assert.deepEqual([people.body.members, people.body.page, people.body.pages], [[{ phone: '5511987654321', name: null }, { phone: '5521987654321', name: 'Bea' }], 1, 1]);
  const second = await ask('POST', 'list-members', { id: big.body.list.id, page: 2 });
  assert.deepEqual([second.body.members.length, second.body.members[0].phone, second.body.pages, second.body.size], [LIST_PAGE, `55119${10000000 + LIST_PAGE}`, Math.ceil(2500 / LIST_PAGE), LIST_PAGE]);
  assert.equal((await ask('POST', 'list-members', { id: big.body.list.id, page: 999 })).body.page, Math.ceil(2500 / LIST_PAGE));
  assert.equal((await ask('POST', 'list-members', { id }, { agentId: other })).status, 404);
  assert.equal((await ask('POST', 'list-members', { id: 'x' })).status, 400);
  assert.equal((await ask('GET', 'list-members', undefined, { id })).status, 404);

  // Deleting takes the numbers away for good and frees the name.
  assert.equal((await ask('POST', 'list-delete', { id })).body.ok, true);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM mtr_harness.public_wa_list_members WHERE list_id = $1', [id])).rows[0].n, 0);
  assert.equal((await ask('GET', 'list', undefined, { id })).status, 404);
  assert.equal((await ask('POST', 'list-delete', { id })).status, 404);
  assert.equal((await ask('POST', 'list-create', { name: 'May offer', source: 'upload', text: SHEET })).body.ok, true);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM mtr_harness.public_wa_lists WHERE agent_id = $1 AND deleted_at IS NOT NULL', [agent])).rows[0].n, 1);
});

test('wa lists: a list from the plugin takes the segments chosen, and its market\'s way of writing a number', async (t) => {
  const asked = [];
  let fail = false;
  const hooks = {
    sources: async ({ agentId, language }) => [
      { id: 'crm', label: `Customers (${language})`, segments: [{ id: 'pro', label: 'Professionals', count: 2 }, { id: 'home', label: 'Home use' }, { id: '', label: 'No id' }] },
      { id: 'upload', label: 'Takes the core\'s name', segments: [{ id: 'a', label: 'A' }] }, { id: 'empty', label: 'No segments', segments: [] }, null],
    recipients: async (q) => {
      asked.push(q);
      if (fail) throw new Error('crm down');
      return [{ phone: '+55 11 98765-4321', name: 'Ana' }, { phone: '5511987654321', name: 'Ana' }, { phone: 'none' }, { phone: '5521987654321' }];
    },
    phone: ({ value }) => { const d = String(value).replace(/\D/g, ''); return d.length === 11 ? '55' + d : null; },
  };
  const { agent, ask } = await setup(t, { hooks });
  assert.deepEqual((await ask('GET', 'list-sources')).body, { localNumbers: true, counts: false,
    sources: [{ id: 'crm', label: 'Customers (en)', segments: [{ id: 'pro', label: 'Professionals', count: 2 }, { id: 'home', label: 'Home use', count: null }] }] });

  const made = await ask('POST', 'list-create', { name: 'Pros', source: 'crm', segments: ['pro', 'home'] });
  assert.deepEqual(asked, [{ agentId: agent, source: 'crm', segments: ['pro', 'home'], filters: {} }]);
  assert.deepEqual([made.body.list.sourceLabel, made.body.list.total, made.body.list.invalid, made.body.list.repeated], ['Customers (en): Professionals, Home use', 2, 1, 1]);

  // A segment the source does not have is refused before the plugin is asked; a source that fails leaves no list.
  assert.deepEqual([(await ask('POST', 'list-create', { name: 'Other', source: 'crm', segments: ['vip'] })).status, asked.length], [400, 1]);
  fail = true;
  const down = await ask('POST', 'list-create', { name: 'Down', source: 'crm', segments: ['pro'] });
  assert.deepEqual([down.status, down.body.error, (await ask('GET', 'lists')).body.lists.length], [422, 'source_failed', 1]);

  // An uploaded number is read the plugin's way: here, without the country code.
  const local = await ask('POST', 'list-create', { name: 'Local', source: 'upload', text: '(11) 98765-4321\n5511987654321\n' });
  assert.deepEqual([local.body.list.total, local.body.list.invalid, local.body.sample], [1, 1, ['5511•••••••21']]);
});

test('wa lists: a source\'s filters reach the plugin only as it declared them, and the list says what it was made with', async (t) => {
  const asked = [];
  const hooks = {
    sources: async () => [{ id: 'crm', label: 'Customers', segments: [{ id: 'pro', label: 'Professionals' }], filters: [
      { id: 'product', label: 'Last product', kind: 'options', options: [{ id: 'gel', label: 'Gel', count: 3 }, { id: 'toner', label: 'Toner' }, { id: '', label: 'No id' }] },
      { id: 'idle', label: 'Days without buying', kind: 'number', min: 1, max: 730 }, { id: 'bought', label: 'Bought between', kind: 'dates' },
      { id: 'idle', label: 'The same id again', kind: 'number' }, { id: 'empty', label: 'No options', kind: 'options', options: [] },
      { id: 'odd', label: 'Unknown kind', kind: 'text' }, { id: 'Bad Id', label: 'x', kind: 'dates' }, { id: 'back', label: 'Limits the wrong way', kind: 'number', min: 5, max: 1 }, null] },
    { id: 'plain', label: 'No filters', segments: [{ id: 'all', label: 'Everyone' }] }],
    recipients: async (q) => { asked.push(q); return [{ phone: '5511987654321' }]; },
  };
  const { ask } = await setup(t, { hooks });
  const [crm, plain] = (await ask('GET', 'list-sources')).body.sources;
  assert.deepEqual(crm.filters, [
    { id: 'product', label: 'Last product', kind: 'options', options: [{ id: 'gel', label: 'Gel', count: 3 }, { id: 'toner', label: 'Toner', count: null }] },
    { id: 'idle', label: 'Days without buying', kind: 'number', min: 1, max: 730 }, { id: 'bought', label: 'Bought between', kind: 'dates' }]);
  assert.equal(plain.filters, undefined);

  const create = (name, filters, source = 'crm') => ask('POST', 'list-create', { name, source, segments: [source === 'crm' ? 'pro' : 'all'], ...(filters ? { filters } : {}) });
  const made = await create('Idle gel', { bought: { from: '2026-01-01', to: '2026-01-31' }, idle: 90, product: ['toner', 'gel', 'gel'] });
  assert.deepEqual(asked, [{ agentId: asked[0].agentId, source: 'crm', segments: ['pro'], filters: { product: ['toner', 'gel'], idle: 90, bought: { from: '2026-01-01', to: '2026-01-31' } } }]);
  assert.equal(made.body.list.sourceLabel, 'Customers: Professionals; Last product: Toner, Gel; Days without buying: 90; Bought between: 2026-01-01..2026-01-31');
  // A filter left empty is not sent: the plugin gets none.
  assert.equal((await create('Everyone')).body.list.sourceLabel, 'Customers: Professionals');
  assert.deepEqual(asked.at(-1).filters, {});

  // What a filter does not take is refused before the plugin is asked.
  for (const filters of [{ product: ['vip'] }, { product: [] }, { product: 'gel' }, { idle: 0 }, { idle: 731 }, { idle: 1.5 }, { idle: '90' },
    { bought: { from: '2026-01-31', to: '2026-01-01' } }, { bought: { from: '2026-02-30', to: '2026-03-01' } }, { bought: { from: '2026-01-01' } }, { odd: 'x' }, { other: 1 }]) {
    const refused = await create('Refused', filters);
    assert.deepEqual([refused.status, refused.body.error, asked.length], [400, 'filter_invalid', 2], JSON.stringify(filters));
  }
  assert.equal((await create('Plain', { idle: 90 }, 'plain')).body.error, 'filter_invalid', 'a source without filters takes none');
});

test('wa lists: the form asks how many its choices take, a GET checked as a list is, and only what the source declares comes back', async (t) => {
  const asked = [];
  let answer = { total: 41, segments: { pro: 41, home: 16, ghost: 9 }, options: { status: { active: 41, idle: -1, nope: 3 }, idle: { 1: 2 } } };
  const hooks = {
    sources: async () => [{ id: 'crm', label: 'Customers', segments: [{ id: 'pro', label: 'Professionals', count: 53 }, { id: 'home', label: 'Home care' }], filters: [
      { id: 'status', label: 'Status', kind: 'options', options: [{ id: 'active', label: 'Active' }, { id: 'idle', label: 'Idle' }] },
      { id: 'idle', label: 'Days without buying', kind: 'number', min: 1, max: 730 }] }],
    recipients: async () => [],
    count: async (q) => { asked.push(q); if (answer instanceof Error) throw answer; return answer; },
  };
  const { ask } = await setup(t, { hooks });
  assert.equal((await ask('GET', 'list-sources')).body.counts, true);
  const count = (choice) => ask('GET', 'list-count', undefined, { q: JSON.stringify(choice) });

  const got = await count({ source: 'crm', segments: ['pro', 'pro'], filters: { status: ['active'] } });
  assert.equal(got.status, undefined);
  // Unknown ids and counts that are not whole numbers are dropped.
  assert.deepEqual(got.body, { total: 41, segments: { pro: 41, home: 16 }, options: { status: { active: 41 } } });
  assert.deepEqual(asked, [{ agentId: asked[0].agentId, source: 'crm', segments: ['pro'], filters: { status: ['active'] } }]);
  // No segment yet: the plugin is still asked (the boxes' counts follow the filters).
  assert.equal((await count({ source: 'crm', segments: [] })).status, undefined);
  assert.deepEqual(asked.at(-1).segments, []);

  // A choice the source does not take is refused before the plugin is asked.
  for (const choice of [{ source: 'crm', segments: ['vip'] }, { source: 'upload', segments: [] }, { source: 'crm', segments: ['pro'], filters: { idle: 0 } },
    { source: 'crm', segments: ['pro'], filters: { other: 1 } }]) assert.equal((await count(choice)).status, 400, JSON.stringify(choice));
  assert.equal((await ask('GET', 'list-count', undefined, { q: 'not json' })).status, 400);
  assert.equal((await ask('GET', 'list-count', undefined, { q: JSON.stringify({ source: 'crm', segments: ['pro'], pad: 'x'.repeat(9000) }) })).body.error, 'bad_request');
  assert.equal(asked.length, 2);

  // A plugin that fails, or answers garbage, leaves the form with the sources' counts.
  for (const bad of [new Error('down'), null, 'x']) {
    answer = bad;
    assert.deepEqual((await count({ source: 'crm', segments: ['pro'] })).body, { error: 'count_unavailable' });
  }
});

test('wa lists: without the plugin\'s count hook the form says so and list-count answers nothing', async (t) => {
  const { ask } = await setup(t, { hooks: { sources: async () => [{ id: 'crm', label: 'Customers', segments: [{ id: 'pro', label: 'Pro' }] }], recipients: async () => [] } });
  assert.equal((await ask('GET', 'list-sources')).body.counts, false);
  assert.equal((await ask('GET', 'list-count', undefined, { q: JSON.stringify({ source: 'crm', segments: ['pro'] }) })).status, 409);
  assert.deepEqual(readChoice({ source: 'crm', segments: ['a', 'a'] }).choice, { source: 'crm', segments: ['a'], filters: {} });
});
