// Extra WhatsApp numbers on the panel's WhatsApp item: real database (PGlite), the real
// store and the real panel api; Meta is a function written here, so nothing goes out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

process.env.VAULT_KEY = randomBytes(32).toString('base64');
const OWN = '10001', SHOP = '20002', KIOSK = '20003';
Object.assign(process.env, { WA_TOKEN: 'installation-token-0000000000', WA_PHONE_NUMBER_ID: OWN });
const { createPublicoStore, createAtendimentoPublico } = await import('../web/extensions/public-support/public-support.mjs');
const { createHandoffStore } = await import('../web/extensions/public-support/public-support-handoff.mjs');
const { waTemplatesSchema, createWaTemplates, readTemplate } = await import('../web/extensions/public-support/wa-templates.mjs');
const { waNumbersSchema, createWaNumbers, createMetaNumbers, readNumber, NUMBERS_MAX, NUMBER_LABEL_MAX } = await import('../web/extensions/public-support/wa-numbers.mjs');
const { createWaLists, readList } = await import('../web/extensions/public-support/wa-lists.mjs');
const { waPanelApi } = await import('../web/extensions/public-support/wa-panel.mjs');

const SHOP_TOKEN = 'shop-token-' + 'x'.repeat(30);

// meta.read(phoneId, token) answers as Meta would, or throws; seen = what it was asked.
// sources = the list sources a plugin would give (wa-lists.mjs).
async function setup(t, { sources = [] } = {}) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`CREATE SCHEMA mtr_harness;
    CREATE TABLE mtr_harness.users(id uuid PRIMARY KEY);
    CREATE TABLE mtr_harness.agents(id uuid PRIMARY KEY, user_id uuid REFERENCES mtr_harness.users(id) ON DELETE CASCADE,
      name text, instructions text, profile text, summary text, archived_at timestamptz);
    CREATE TABLE mtr_harness.usage_events(id bigserial PRIMARY KEY, ts timestamptz DEFAULT now(), agent_id uuid, kind text, cost_usd numeric(12,6));`);
  const [owner, agent, other] = [1, 2, 3].map(() => randomUUID());
  await db.query('INSERT INTO mtr_harness.users VALUES ($1)', [owner]);
  let queue = Promise.resolve();
  const query = async (sql, v) => (v ? db.query(sql, v) : (await db.exec(sql)).at(-1));
  const pool = { query, async connect() { const before = queue; let free; queue = new Promise((r) => { free = r; }); await before; return { query, release: free }; } };
  const store = createPublicoStore(pool); await store.init();
  for (const id of [agent, other]) {
    await db.query(`INSERT INTO mtr_harness.agents VALUES ($1,$2,'Lia',null,null,null,null)`, [id, owner]);
    await store.configurar(id, owner, { ativo: true });
  }
  for (const schema of [waTemplatesSchema, waNumbersSchema, waNumbersSchema]) await db.exec(schema('mtr_harness'));
  const quiet = { error() {}, warn() {} };
  const seen = [];
  const meta = { read: async (phoneId, token) => {
    seen.push([phoneId, token]);
    if (phoneId === '40404') throw Object.assign(new Error('refused'), { status: 400, refused: 'Object with ID 40404 does not exist' });
    if (phoneId === '50505') throw Object.assign(new Error('down'), { status: 503 });
    return { display: `+1 555 ${phoneId}`, verifiedName: 'Lia Store' };
  } };
  const numbers = createWaNumbers(pool, { meta, log: quiet, refreshMs: 0 });
  const lists = createWaLists(pool, { log: quiet, hooks: { sources: async () => sources, recipients: async () => [] } });
  const api = waPanelApi({ templates: createWaTemplates(pool, { log: quiet, meta: { ready: () => true } }), readTemplate, lists, readList, numbers, readNumber });
  const ask = (method, op, body, { agentId = agent } = {}) => api({ method, query: new URLSearchParams({ op }),
    body: body === undefined ? null : Buffer.from(JSON.stringify(body)), agentId, language: 'en', user: { id: owner, name: 'Olga' } });
  return { db, pool, store, owner, agent, other, numbers, ask, seen };
}

test('wa numbers: what the panel sends is read strictly', () => {
  assert.deepEqual(readNumber({ label: '  Shop   downtown ', phoneId: ` ${SHOP} `, accountId: '', token: '' }),
    { number: { label: 'Shop downtown', phoneId: SHOP, accountId: null, token: null } });
  assert.deepEqual(readNumber({ label: 'Shop', phoneId: SHOP, accountId: '30003', token: ` ${SHOP_TOKEN} ` }).number, { label: 'Shop', phoneId: SHOP, accountId: '30003', token: SHOP_TOKEN });
  assert.deepEqual([{ phoneId: SHOP }, { label: 'x'.repeat(NUMBER_LABEL_MAX + 1), phoneId: SHOP }, { label: 'Shop', phoneId: '+1 555 0100' }, { label: 'Shop' },
    { label: 'Shop', phoneId: SHOP, accountId: 'abc' }, { label: 'Shop', phoneId: SHOP, token: 'short' }, { label: 'Shop', phoneId: SHOP, token: 'with a space in the middle of it' }]
    .map((b) => readNumber(b).error), ['label_invalid', 'label_invalid', 'phone_id_invalid', 'phone_id_invalid', 'account_invalid', 'token_invalid', 'token_invalid']);
});

test('wa numbers: a number is kept only after Meta shows it, its token is stored encrypted and never comes back', async (t) => {
  const { db, agent, other, numbers, ask, seen } = await setup(t);
  assert.deepEqual((await ask('GET', 'numbers')).body, { numbers: [] });
  const made = await ask('POST', 'number-create', { label: 'Shop', phoneId: SHOP, accountId: '30003', token: SHOP_TOKEN });
  const { id, createdAt, ...shown } = made.body.number;
  assert.deepEqual([made.status, shown], [undefined, { label: 'Shop', phoneId: SHOP, accountId: '30003', display: `+1 555 ${SHOP}`, verifiedName: 'Lia Store', ownToken: true, createdBy: 'Olga' }]);
  await ask('POST', 'number-create', { label: 'Kiosk', phoneId: KIOSK });
  // Meta was asked with the token each number will use (none = the installation's).
  assert.deepEqual(seen, [[SHOP, SHOP_TOKEN], [KIOSK, null]]);
  const { rows } = await db.query('SELECT phone_id, token_enc FROM mtr_harness.public_wa_numbers ORDER BY created_at, id');
  assert.match(rows[0].token_enc, /^v1:/); assert.equal(rows[1].token_enc, null);
  const listed = (await ask('GET', 'numbers')).body.numbers;
  assert.deepEqual(listed.map((n) => [n.label, n.phoneId, n.ownToken]), [['Shop', SHOP, true], ['Kiosk', KIOSK, false]]);
  assert.ok(!JSON.stringify([made.body, listed]).includes(SHOP_TOKEN));
  // For the channel: who answers each number and how to send through it.
  assert.deepEqual([numbers.ids(), numbers.agentOf(SHOP), numbers.agentOf(OWN), numbers.agentOf('99999')], [[SHOP, KIOSK], agent, null, null]);
  assert.deepEqual([numbers.sender(SHOP), numbers.sender(KIOSK, agent), numbers.sender(SHOP, other), numbers.sender(OWN)],
    [{ phoneId: SHOP, token: SHOP_TOKEN }, { phoneId: KIOSK, token: null }, null, null]);

  const refuse = async (body, opts) => { const r = await ask('POST', 'number-create', body, opts); return [r.status, r.body.error]; };
  assert.deepEqual(await refuse({ label: 'Main', phoneId: OWN }), [409, 'own_number']);
  assert.deepEqual(await refuse({ label: 'Other shop', phoneId: SHOP }, { agentId: other }), [409, 'number_taken']);
  assert.deepEqual(await refuse({ label: 'shop', phoneId: '20004' }), [409, 'label_taken']);
  assert.deepEqual(await refuse({ label: 'Shop', phoneId: 'x' }), [400, 'phone_id_invalid']);
  const refused = await ask('POST', 'number-create', { label: 'Ghost', phoneId: '40404' });
  assert.deepEqual([refused.status, refused.body], [422, { error: 'meta_refused', detail: 'Object with ID 40404 does not exist' }]);
  await assert.rejects(ask('POST', 'number-create', { label: 'Later', phoneId: '50505' }), /down/);
  assert.equal((await ask('GET', 'numbers')).body.numbers.length, 2);

  // Another assistant neither sees nor deletes it; deleted, the channel forgets it at once.
  assert.deepEqual((await ask('GET', 'numbers', undefined, { agentId: other })).body, { numbers: [] });
  assert.equal((await ask('POST', 'number-delete', { id }, { agentId: other })).status, 404);
  assert.equal((await ask('POST', 'number-delete', { id: 'x' })).body.error, 'id_invalid');
  assert.deepEqual((await ask('POST', 'number-delete', { id })).body, { ok: true });
  assert.deepEqual([numbers.ids(), numbers.sender(SHOP)], [[KIOSK], null]);
  // A number whose token can no longer be read is off, not sent through with another token.
  await db.query(`INSERT INTO mtr_harness.public_wa_numbers (agent_id, phone_id, label, token_enc) VALUES ($1, '20005', 'Broken', 'v1:not-a-real-blob')`, [agent]);
  await numbers.load();
  assert.deepEqual(numbers.ids(), [KIOSK]);
});

test('wa numbers: a list source is given one of the assistant\'s numbers, several may share it, and it goes back to the installation\'s', async (t) => {
  const segments = [{ id: 'all', label: 'Everyone', count: 3 }];
  const { db, agent, other, numbers, ask } = await setup(t, { sources: [{ id: 'north', label: 'North', segments }, { id: 'south', label: 'South', segments }] });
  const shop = (await ask('POST', 'number-create', { label: 'Shop', phoneId: SHOP })).body.number.id;
  const theirs = (await ask('POST', 'number-create', { label: 'Theirs', phoneId: KIOSK }, { agentId: other })).body.number.id;
  const shown = async (opts) => (await ask('GET', 'number-sources', undefined, opts)).body.sources;
  assert.deepEqual(await shown(), [{ id: 'north', label: 'North', numberId: null }, { id: 'south', label: 'South', numberId: null }]);
  for (const source of ['north', 'south']) assert.deepEqual((await ask('POST', 'number-source-set', { source, numberId: shop })).body, { ok: true });
  assert.deepEqual((await shown()).map((s) => s.numberId), [shop, shop]);
  assert.deepEqual(await numbers.sources(agent), { north: shop, south: shop });
  // Another assistant's link is its own; a number of another assistant, a source the plugin does not have and a bad id are refused.
  assert.deepEqual((await shown({ agentId: other })).map((s) => s.numberId), [null, null]);
  const refuse = async (body) => { const r = await ask('POST', 'number-source-set', body); return [r.status, r.body.error]; };
  assert.deepEqual([await refuse({ source: 'north', numberId: theirs }), await refuse({ source: 'east', numberId: shop }), await refuse({ source: 'north', numberId: 'x' })],
    [[404, 'not_found'], [400, 'source_invalid'], [400, 'id_invalid']]);
  assert.deepEqual(await numbers.sources(agent), { north: shop, south: shop });
  assert.deepEqual((await ask('POST', 'number-source-set', { source: 'south', numberId: null })).body, { ok: true });
  assert.deepEqual(await numbers.sources(agent), { north: shop });
  // A number that is removed takes its links with it.
  await ask('POST', 'number-delete', { id: shop });
  assert.deepEqual([await numbers.sources(agent), (await db.query('SELECT count(*)::int AS n FROM mtr_harness.public_wa_number_sources')).rows[0].n], [{}, 0]);
});

test('wa numbers: an assistant has a ceiling of numbers', async (t) => {
  const { other, ask } = await setup(t);
  for (let i = 0; i < NUMBERS_MAX; i++) assert.equal((await ask('POST', 'number-create', { label: `Chip ${i}`, phoneId: String(70000 + i) })).body.ok, true);
  const over = await ask('POST', 'number-create', { label: 'One more', phoneId: '79999' });
  assert.deepEqual([over.status, over.body.error], [409, 'too_many']);
  assert.equal((await ask('POST', 'number-create', { label: 'One more', phoneId: '79999' }, { agentId: other })).body.ok, true);
});

test('wa numbers: Meta is asked for the number with the token it will use, and a refusal is told apart from an outage', async () => {
  const asked = [];
  const answer = { status: 200, body: { display_phone_number: '+1 555 0100', verified_name: 'Lia Store' } };
  const meta = createMetaNumbers({ token: () => 'installation', fetch: async (url, options) => {
    asked.push([String(url), options.headers.authorization]);
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body };
  } });
  assert.deepEqual(await meta.read(SHOP, 'own'), { display: '+1 555 0100', verifiedName: 'Lia Store' });
  await meta.read(KIOSK);
  assert.deepEqual(asked.map(([url, auth]) => [new URL(url).pathname.split('/').pop(), auth]), [[SHOP, 'Bearer own'], [KIOSK, 'Bearer installation']]);
  Object.assign(answer, { status: 400, body: { error: { message: 'Unsupported get request', fbtrace_id: 'T1' } } });
  await assert.rejects(meta.read(SHOP), (e) => e.refused === 'Unsupported get request' && e.status === 400);
  Object.assign(answer, { status: 200, body: { id: SHOP } }); // an object that is not a phone number
  await assert.rejects(meta.read(SHOP), (e) => e.refused === '');
  for (const status of [429, 500]) {
    Object.assign(answer, { status, body: { error: { message: 'try later' } } });
    await assert.rejects(meta.read(SHOP), (e) => e.refused === undefined && e.status === status);
  }
});

test('wa numbers: the contact keeps the number it last wrote to', async (t) => {
  const { pool, store, agent } = await setup(t);
  const { turno } = createAtendimentoPublico({ store, makeProvider: () => ({ name: 'fake', complete: async () => ({ stop: 'end', text: 'hi', usage: { in: 1, out: 1 } }) }),
    recordUsage: async () => {}, saldo: async () => ({ over: false }), agora: () => 'now', log: { error() {}, info() {} } });
  const handoff = createHandoffStore(pool);
  const says = (waNumber) => turno({ agentId: agent, canal: 'whatsapp', endereco: '5511000000001', mensagem: 'hello', ...(waNumber === undefined ? {} : { waNumber }) });
  const { contatoId } = await says(SHOP);
  assert.equal((await handoff.contact(contatoId)).waNumber, SHOP);
  await says(undefined); // a turn that is not an inbound message of the channel
  assert.equal((await handoff.contact(contatoId)).waNumber, SHOP);
  assert.equal((await says(null)).contatoId, contatoId); // the installation's number
  assert.equal((await handoff.contact(contatoId)).waNumber, null);
});
