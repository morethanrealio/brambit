// WhatsApp message templates on the panel: real database (PGlite), the real store and
// the real panel api; Meta is a fake fetch that records what it was asked.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

process.env.VAULT_KEY = randomBytes(32).toString('base64');
const { createPublicoStore } = await import('../web/extensions/public-support/public-support.mjs');
const { waTemplatesSchema, createWaTemplates, createMetaTemplates, readTemplate, metaComponents, renderTemplate } = await import('../web/extensions/public-support/wa-templates.mjs');
const { waPanelApi, waPanelCatalog, withCoreTemplates, WA_PANEL_TEMPLATE } = await import('../web/extensions/public-support/wa-panel.mjs');
const { readPanelCatalog } = await import('../web/extensions/public-support/public-support-panel.mjs');

const FORM = { name: 'order_ready', language: 'pt_BR', category: 'UTILITY', body: 'Hi, {{1}}!\r\nYour order {{2}} is ready.', examples: [' Ana ', 'A-10'],
  footer: 'Reply STOP to leave', buttonText: 'See the order', buttonUrl: 'https://shop.example/orders' };

// Meta as the store sees it. meta.calls = [method, path, body]; meta.next = what the next call answers.
function fakeMeta({ account = '10000000001' } = {}) {
  const meta = { calls: [], next: null, statuses: {} };
  const fetch = async (url, { method, headers, body } = {}) => {
    const path = url.replace('https://graph.facebook.com/v21.0/', '');
    meta.calls.push([method, path, body ? JSON.parse(body) : null, headers.authorization]);
    const answer = meta.next ?? (method === 'POST' ? { status: 200, body: { id: '900' + meta.calls.length, status: 'PENDING', category: 'UTILITY' } }
      : method === 'GET' ? { status: 200, body: meta.statuses[path.split('?')[0]] ?? { status: 'PENDING' } } : { status: 200, body: { success: true } });
    meta.next = null;
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
  };
  meta.api = createMetaTemplates({ fetch, token: () => 'token-for-tests', account: () => account });
  return meta;
}

async function setup(t, { account } = {}) {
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
  await db.exec(waTemplatesSchema('mtr_harness')); await db.exec(waTemplatesSchema('mtr_harness'));
  const meta = fakeMeta({ account });
  const clock = { now: Date.now() };
  const templates = createWaTemplates(pool, { meta: meta.api, log: { error() {}, warn() {} }, now: () => clock.now });
  const api = waPanelApi({ templates, readTemplate });
  const ask = (method, op, body, agentId = agent) => api({ method, query: new URLSearchParams({ op }), body: body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    agentId, user: { id: owner, name: 'Olga' } });
  return { db, owner, agent, other, meta, clock, templates, ask };
}

test('wa templates: the form is checked before Meta hears of it', () => {
  const { template } = readTemplate(FORM);
  assert.deepEqual(template, { name: 'order_ready', language: 'pt_BR', category: 'UTILITY', body: 'Hi, {{1}}!\nYour order {{2}} is ready.', examples: ['Ana', 'A-10'],
    footer: 'Reply STOP to leave', buttonText: 'See the order', buttonUrl: 'https://shop.example/orders' });
  assert.deepEqual(metaComponents(template), [
    { type: 'BODY', text: 'Hi, {{1}}!\nYour order {{2}} is ready.', example: { body_text: [['Ana', 'A-10']] } },
    { type: 'FOOTER', text: 'Reply STOP to leave' },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'See the order', url: 'https://shop.example/orders' }] }]);
  assert.deepEqual(metaComponents(readTemplate({ name: 'hello', language: 'en', category: 'MARKETING', body: 'Hello!' }).template), [{ type: 'BODY', text: 'Hello!' }]);
  assert.equal(renderTemplate(template.body, ['Ana']), 'Hi, Ana!\nYour order {{2}} is ready.');
  const wrong = (change) => readTemplate({ ...FORM, ...change }).error;
  assert.equal(wrong({ name: 'Order Ready' }), 'name_invalid');
  assert.equal(wrong({ language: 'portuguese' }), 'language_invalid');
  assert.equal(wrong({ category: 'AUTHENTICATION' }), 'category_invalid');
  assert.equal(wrong({ body: ' ' }), 'body_invalid');
  assert.equal(wrong({ body: 'x'.repeat(1025), examples: [] }), 'body_invalid');
  assert.equal(wrong({ body: 'Hi, {{2}}', examples: ['Ana'] }), 'variables_invalid');
  assert.equal(wrong({ body: 'Hi, {{name}}', examples: [] }), 'variables_invalid');
  assert.equal(wrong({ examples: ['Ana'] }), 'examples_invalid');
  assert.equal(wrong({ examples: ['Ana', ' '] }), 'examples_invalid');
  assert.equal(wrong({ footer: 'x'.repeat(61) }), 'footer_invalid');
  assert.equal(wrong({ buttonUrl: '' }), 'button_invalid');
  assert.equal(wrong({ buttonUrl: 'http://shop.example' }), 'button_invalid');
  assert.equal(wrong({ buttonUrl: 'https://shop.example/{{1}}' }), 'button_invalid');
});

test('wa templates: created in the account, listed with the status Meta gives now, and only for its assistant', async (t) => {
  const { db, other, meta, clock, ask } = await setup(t);
  const made = await ask('POST', 'template-create', FORM);
  assert.equal(made.status, undefined);
  assert.equal(made.body.template.status, 'PENDING');
  assert.equal(made.body.template.createdBy, 'Olga');
  assert.deepEqual(meta.calls[0].slice(0, 2), ['POST', '10000000001/message_templates']);
  assert.deepEqual(meta.calls[0][2], { name: 'order_ready', language: 'pt_BR', category: 'UTILITY', components: metaComponents(readTemplate(FORM).template) });
  assert.equal(meta.calls[0][3], 'Bearer token-for-tests');
  const metaId = made.body.template.metaId;

  // The same name in the same language is refused here; in another language it is another template.
  const again = await ask('POST', 'template-create', FORM);
  assert.deepEqual([again.status, again.body.error], [409, 'name_taken']);
  assert.equal(meta.calls.length, 1);
  assert.equal((await ask('POST', 'template-create', { ...FORM, language: 'en_US' })).body.ok, true);

  // Just read: the stored status is current. Later it is asked again, and Meta's decision is kept.
  assert.equal((await ask('GET', 'templates')).body.templates.length, 2);
  assert.equal(meta.calls.filter((c) => c[0] === 'GET').length, 0);
  meta.statuses[metaId] = { status: 'REJECTED', category: 'MARKETING', rejected_reason: 'INVALID_FORMAT' };
  clock.now += 60_000;
  const listed = (await ask('GET', 'templates')).body;
  assert.equal(listed.ready, true);
  const mine = listed.templates.find((x) => x.id === made.body.template.id);
  assert.deepEqual([mine.status, mine.category, mine.rejectedReason], ['REJECTED', 'MARKETING', 'INVALID_FORMAT']);
  assert.ok(meta.calls.some((c) => c[0] === 'GET' && c[1] === `${metaId}?fields=status,category,rejected_reason`));
  const { rows: [stored] } = await db.query('SELECT status, rejected_reason FROM mtr_harness.public_wa_templates WHERE id = $1', [mine.id]);
  assert.deepEqual(stored, { status: 'REJECTED', rejected_reason: 'INVALID_FORMAT' });

  // Another assistant neither sees nor deletes it.
  assert.deepEqual((await ask('GET', 'templates', undefined, other)).body.templates, []);
  assert.equal((await ask('POST', 'template-delete', { id: mine.id }, other)).status, 404);

  // Deleted at Meta by id and name (the name alone would take every language), gone from the list, and the name is free again.
  assert.equal((await ask('POST', 'template-delete', { id: mine.id })).body.ok, true);
  assert.deepEqual(meta.calls.at(-1).slice(0, 2), ['DELETE', `10000000001/message_templates?hsm_id=${metaId}&name=order_ready`]);
  assert.deepEqual((await ask('GET', 'templates')).body.templates.map((x) => x.language), ['en_US']);
  assert.equal((await ask('POST', 'template-create', FORM)).body.ok, true);
  assert.equal((await ask('POST', 'template-delete', { id: 'nope' })).body.error, 'id_invalid');
  assert.equal((await ask('POST', 'template-create', '[1]')).body.error, 'bad_request');
  assert.equal((await ask('POST', 'unknown', {})).status, 404);
});

test('wa templates: what Meta refuses is not kept, and its explanation reaches the person', async (t) => {
  const { db, meta, ask } = await setup(t);
  meta.next = { status: 400, body: { error: { message: 'Invalid parameter', error_user_title: 'Too many variables', error_user_msg: 'The body has too many variables for its length.' } } };
  const refused = await ask('POST', 'template-create', FORM);
  assert.deepEqual([refused.status, refused.body.error, refused.body.detail], [422, 'meta_refused', 'Too many variables: The body has too many variables for its length.']);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM mtr_harness.public_wa_templates')).rows[0].n, 0);
  // Meta out of reach is an error of ours, not a refusal, and leaves nothing behind either.
  meta.next = { status: 503, body: {} };
  await assert.rejects(ask('POST', 'template-create', FORM), /HTTP 503/);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM mtr_harness.public_wa_templates')).rows[0].n, 0);
  assert.equal((await ask('POST', 'template-create', { ...FORM, name: '9' })).body.error, 'name_invalid');
});

test('wa templates: without the account nothing is created, and the panel item exists only for the number\'s assistant', async (t) => {
  const { meta, ask, agent } = await setup(t, { account: '' });
  assert.equal((await ask('GET', 'templates')).body.ready, false);
  const made = await ask('POST', 'template-create', FORM);
  assert.deepEqual([made.status, made.body.error], [409, 'account_missing']);
  assert.equal(meta.calls.length, 0);

  const label = { en: 'WhatsApp campaigns' }, api = async () => ({ body: {} });
  assert.deepEqual(waPanelCatalog({ enabled: () => false, agentOfNumber: () => agent, label, api }), []);
  assert.deepEqual(waPanelCatalog({ enabled: () => true, agentOfNumber: () => null, label, api }), []);
  const core = waPanelCatalog({ enabled: () => true, agentOfNumber: () => agent, label, api });
  // It passes the catalog's own check, comes before a plugin's templates and keeps the plugin's modules.
  const plugin = { modules: [{ id: 'prices', label: 'Prices' }], templates: [{ id: 'price-check', module: 'prices', label: 'Check', script: '/price-check.js' }, { id: WA_PANEL_TEMPLATE, module: 'whatsapp', label: 'Other', script: '/other.js' }] };
  const read = readPanelCatalog(withCoreTemplates(core, plugin), { warn() {} });
  assert.deepEqual(read.templates.map((x) => [x.id, x.module, x.script, x.agentIds]), [[WA_PANEL_TEMPLATE, 'whatsapp', '/wa-campaigns.js', [agent]], ['price-check', 'prices', '/price-check.js', null]]);
  assert.deepEqual(read.modules.map((m) => m.id), ['prices']);
  assert.deepEqual(readPanelCatalog(withCoreTemplates(core, null), { warn() {} }).templates.length, 1);
});
