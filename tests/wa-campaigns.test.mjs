// Campaigns on the panel's WhatsApp item: real database (PGlite), the real stores and
// the real panel api; Meta is a function written here, so nothing goes out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

process.env.VAULT_KEY = randomBytes(32).toString('base64');
Object.assign(process.env, { WA_TOKEN: 'x', WA_PHONE_NUMBER_ID: '1' });
const { encMaybe } = await import('../web/vault.mjs');
const { createPublicoStore, createAtendimentoPublico } = await import('../web/extensions/public-support/public-support.mjs');
const { waTemplatesSchema, createWaTemplates, readTemplate } = await import('../web/extensions/public-support/wa-templates.mjs');
const { waListsSchema, createWaLists, readList } = await import('../web/extensions/public-support/wa-lists.mjs');
const { waCampaignsSchema, createWaCampaigns, readCampaign, firstName, campaignValues } = await import('../web/extensions/public-support/wa-campaigns.mjs');
const { waNumbersSchema, createWaNumbers, readNumber } = await import('../web/extensions/public-support/wa-numbers.mjs');
const { waPanelApi } = await import('../web/extensions/public-support/wa-panel.mjs');
const { sendWhatsAppTemplate } = await import('../web/whatsapp.mjs');

const ANA = '5511987654321', ANA_AT_META = '551187654321'; // the same mobile, as Meta may write it
const BEA = '5521987654321', CAIO = '5531987654321', DUDA = '5541987654321';
const refusal = (code, message = 'refused') => Object.assign(new Error(`wa 1/messages: (#${code}) ${message}`), { definitive: true, status: 400, code });

const ACCOUNT = '30003', SHOP = '20002', KIOSK = '20003', ABROAD = '20004';

// live = WA_BROADCAST_LIVE; meta(to, template) answers as Meta would, or throws;
// sources = the list sources a plugin would give, people = who each one lists.
async function setup(t, { live = true, meta = null, sources = [], people = [] } = {}) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`CREATE SCHEMA mtr_harness;
    CREATE TABLE mtr_harness.users(id uuid PRIMARY KEY);
    CREATE TABLE mtr_harness.agents(id uuid PRIMARY KEY, user_id uuid REFERENCES mtr_harness.users(id) ON DELETE CASCADE,
      name text, instructions text, profile text, summary text, archived_at timestamptz);
    CREATE TABLE mtr_harness.usage_events(id bigserial PRIMARY KEY, ts timestamptz DEFAULT now(), agent_id uuid, kind text, cost_usd numeric(12,6));
    CREATE TABLE mtr_harness.wa_message_status(wamid text PRIMARY KEY, status text NOT NULL DEFAULT '', error_code int, error_title text);`);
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
  for (const schema of [waTemplatesSchema, waListsSchema, waCampaignsSchema, waCampaignsSchema, waNumbersSchema]) await db.exec(schema('mtr_harness'));
  const quiet = { error() {}, warn() {} };
  const sent = [];
  let seq = 0;
  const send = async (to, template, from) => {
    sent.push({ to, ...template, ...(from ? { from } : {}) });
    return meta ? meta(to, template) : { contacts: [{ wa_id: to === ANA ? ANA_AT_META : to }], messages: [{ id: `wamid.${++seq}` }] };
  };
  const status = { value: 'APPROVED' };
  const templates = createWaTemplates(pool, { log: quiet, meta: { ready: () => true, create: async (x) => ({ id: String(++seq), status: status.value, category: x.category }),
    status: async () => ({ status: status.value, category: null, rejectedReason: null }), remove: async () => {} } });
  const lists = createWaLists(pool, { log: quiet, hooks: { sources: async () => sources, recipients: async () => people } });
  const numbers = createWaNumbers(pool, { log: quiet, refreshMs: 0, meta: { read: async (phoneId) => ({ display: `+1 555 ${phoneId}`, verifiedName: null }) } });
  const campaigns = createWaCampaigns(pool, { templates, lists, send, live: () => live, agentOfNumber: () => agent, numbers, account: () => ACCOUNT, log: quiet, sendTimeoutMs: 200 });
  const api = waPanelApi({ templates, readTemplate, lists, readList, campaigns, readCampaign, numbers, readNumber });
  const ask = (method, op, body, { agentId = agent, query = {} } = {}) => api({ method, query: new URLSearchParams({ op, ...query }),
    body: body === undefined ? null : Buffer.from(JSON.stringify(body)), agentId, language: 'en', user: { id: owner, name: 'Olga' } });
  const template = async (body = 'Hi {{1}}, {{2}} is back in stock.', examples = ['Ana', 'the serum']) =>
    (await ask('POST', 'template-create', { name: `offer_${++seq}`, language: 'en_US', category: 'MARKETING', body, examples })).body.template.id;
  const list = async (text, name = `List ${++seq}`) => (await ask('POST', 'list-create', { name, source: 'upload', text })).body.list.id;
  const VARIABLES = [{ kind: 'first_name', value: 'there' }, { kind: 'text', value: 'the serum' }];
  const create = (templateId, listId, more = {}) => ask('POST', 'campaign-create', { name: `Campaign ${++seq}`, templateId, listId, variables: VARIABLES, ...more });
  // Rounds of the worker until the campaign stops moving → its report.
  const run = async (id, rounds = 12) => {
    for (let i = 0; i < rounds; i++) await campaigns.tick();
    return (await ask('GET', 'campaign', undefined, { query: { id } })).body;
  };
  const rows = async (id) => (await db.query('SELECT phone_key, phone, name, status, reason, wamid, error_code FROM mtr_harness.public_wa_campaign_messages WHERE campaign_id = $1 ORDER BY position', [id])).rows;
  return { db, store, agent, other, ask, template, list, create, run, rows, sent, campaigns, numbers, status, quiet, VARIABLES };
}

test('wa campaigns: the greeting takes a first name only when the list has one that reads as a name', () => {
  assert.deepEqual(['ANA SOUZA', 'bea', 'McKay Jr', ' João  Pedro ', "D'Ávila"].map(firstName), ['Ana', 'Bea', 'McKay', 'João', "D'Ávila"]);
  assert.deepEqual(['', null, 'A', '4 Friends Ltd', 'DR. Ana', 'dra Ana', 'x'.repeat(31)].map(firstName), [null, null, null, null, null, null, null]);
  const variables = [{ kind: 'text', value: '10%' }, { kind: 'first_name', value: 'there' }];
  assert.deepEqual([campaignValues(variables, 'ANA SOUZA'), campaignValues(variables, null)], [['10%', 'Ana'], ['10%', 'there']]);

  const ok = { name: ' May  offer ', templateId: randomUUID(), listId: randomUUID(), variables: [{ kind: 'first_name', value: ' there ' }] };
  assert.deepEqual(readCampaign(ok).campaign, { ...ok, name: 'May offer', numberId: null, variables: [{ kind: 'first_name', value: 'there' }] });
  const numberId = randomUUID();
  assert.deepEqual([readCampaign({ ...ok, numberId }).campaign.numberId, readCampaign({ ...ok, numberId: '' }).campaign.numberId, readCampaign({ ...ok, numberId: '20002' }).error],
    [numberId, null, 'number_invalid']);
  assert.equal(readCampaign({ ...ok, name: ' ' }).error, 'name_invalid');
  assert.equal(readCampaign({ ...ok, templateId: 'x' }).error, 'template_invalid');
  assert.equal(readCampaign({ ...ok, listId: null }).error, 'list_invalid');
  for (const v of [{ kind: 'first_name', value: ' ' }, { kind: 'last_name', value: 'x' }, { kind: 'text', value: 'x'.repeat(201) }]) assert.equal(readCampaign({ ...ok, variables: [v] }).error, 'variables_invalid');
});

test('wa campaigns: a template without variables goes with no parameters, and a refusal carries Meta\'s code', async (t) => {
  const real = globalThis.fetch; t.after(() => { globalThis.fetch = real; });
  const bodies = [];
  globalThis.fetch = async (_url, o) => { bodies.push(JSON.parse(o.body)); return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.1' }] }) }; };
  await sendWhatsAppTemplate(ANA, null, { name: 'news', lang: 'en_US', params: [] });
  await sendWhatsAppTemplate(ANA, 'text', { name: 'notice', params: [] });
  assert.deepEqual(bodies.map((b) => b.template), [{ name: 'news', language: { code: 'en_US' } },
    { name: 'notice', language: { code: 'pt_BR' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'text' }] }] }]);
  globalThis.fetch = async () => ({ ok: false, status: 400, json: async () => ({ error: { message: '(#131026) Message undeliverable', code: 131026 } }) });
  await assert.rejects(sendWhatsAppTemplate(ANA, null, { name: 'news', params: [] }), (e) => e.code === 131026 && e.definitive === true);
});

test('wa campaigns: without the live switch only the assistant\'s test contacts get the message', async (t) => {
  const { db, agent, ask, template, list, create, run, rows, sent } = await setup(t, { live: false });
  // The test contact is written without the ninth digit; the list has it with it.
  await db.query('UPDATE mtr_harness.public_agents SET test_contacts = $2 WHERE agent_id = $1', [agent, encMaybe(JSON.stringify(['tester@example.com', ANA_AT_META]))]);
  const templateId = await template(), listId = await list(`name;phone\nANA SOUZA;${ANA}\nBea;${BEA}\nCaio;${CAIO}\n`);

  const preview = (await ask('GET', 'campaign-preview', undefined, { query: { template: 'wa-campaigns', waTemplate: templateId, list: listId } })).body;
  assert.deepEqual([preview.live, preview.test, preview.stopped, preview.named, preview.list.total, preview.template.variables], [false, 1, 0, 3, 3, [1, 2]]);

  const made = await create(templateId, listId);
  assert.deepEqual([made.body.campaign.status, made.body.campaign.total, made.body.campaign.live], ['running', 3, false]);
  const { campaign, report } = await run(made.body.campaign.id);
  assert.equal(campaign.status, 'done');
  assert.deepEqual(sent.map((s) => [s.to, s.lang, s.params]), [[ANA, 'en_US', ['Ana', 'the serum']]]);
  assert.deepEqual({ ...report, reasons: null }, { total: 3, queued: 0, sent: 1, delivered: 0, read: 0, failed: 0, skipped: 0, stopped: 0, blocked: 0, repeated: 0, cancelled: 0,
    simulated: 2, unknown: 0, replied: 0, reasons: null });
  // Settled rows keep no number and no name; the panel's answers never had them.
  assert.ok((await rows(campaign.id)).every((r) => r.phone === null && r.name === null));
  assert.ok(!/98765|Souza|Bea/i.test(JSON.stringify([preview, made.body, campaign, report, (await ask('GET', 'campaigns')).body])));
});

test('wa campaigns: live, each number gets it once; who asked to stop and a number written twice are left out; the report follows Meta', async (t) => {
  const { db, store, agent, other, ask, template, list, create, run, rows, sent, campaigns, quiet } = await setup(t);
  // Ana asked to stop, under the number as Meta writes it. Bea is in the list twice, with and without the ninth digit.
  await store.parar((await store.contato(agent, 'whatsapp', ANA_AT_META)).id, true);
  const templateId = await template(), listId = await list(`name;phone\nAna;${ANA}\nBEA LIMA;${BEA}\nBea;552187654321\n4 Friends;${CAIO}\nDuda;${DUDA}\n`);
  assert.equal((await ask('GET', 'campaign-preview', undefined, { query: { template: 'wa-campaigns', waTemplate: templateId, list: listId } })).body.stopped, 1);
  const id = (await create(templateId, listId)).body.campaign.id;

  // One row a round: after two rounds the rest is still queued, and a pause holds it there.
  await campaigns.tick(); await campaigns.tick();
  assert.deepEqual((await rows(id)).map((r) => r.status), ['skipped', 'sent', 'queued', 'queued', 'queued']);
  assert.equal((await ask('POST', 'campaign-pause', { id })).body.ok, true);
  assert.equal((await run(id, 2)).report.queued, 3);
  assert.equal((await ask('POST', 'campaign-pause', { id })).status, 409);
  assert.equal((await ask('POST', 'campaign-resume', { id })).body.ok, true);
  let { campaign, report } = await run(id);
  assert.equal(campaign.status, 'done');
  assert.deepEqual(sent.map((s) => [s.to, s.params[0]]), [[BEA, 'Bea'], [CAIO, 'there'], [DUDA, 'Duda']]);
  assert.deepEqual((await rows(id)).map((r) => [r.status, r.reason]), [['skipped', 'stopped'], ['sent', null], ['skipped', 'repeated'], ['sent', null], ['sent', null]]);

  // Meta's webhook: Bea read it, Caio's could not be delivered. Duda answered.
  const wamids = (await rows(id)).map((r) => r.wamid);
  await db.query(`INSERT INTO mtr_harness.wa_message_status VALUES ($1,'read',null,null), ($2,'failed',131026,'Message undeliverable')`, [wamids[1], wamids[3]]);
  const duda = await store.contato(agent, 'whatsapp', DUDA);
  await db.query(`INSERT INTO mtr_harness.public_messages (contact_id, role, content, criado_em) VALUES ($1,'user','Tell me more', now() + interval '1 minute')`, [duda.id]);
  ({ report } = await run(id, 1));
  assert.deepEqual(report, { total: 5, queued: 0, sent: 2, delivered: 1, read: 1, failed: 1, skipped: 2, stopped: 1, blocked: 0, repeated: 1, cancelled: 0, simulated: 0, unknown: 0, replied: 1,
    reasons: [{ code: 131026, title: 'Message undeliverable', count: 1 }] });

  // The assistant is told of the campaign when one who got it writes (under either spelling), and only then.
  const note = await campaigns.note(agent, '552187654321');
  assert.match(note, /Hi \[first name\], the serum is back in stock\./);
  assert.deepEqual([await campaigns.note(agent, ANA), await campaigns.note(other, BEA), await campaigns.note(agent, '')], [null, null, null]);

  // And the turn hands it to the model: for Bea, who got it, not for someone who did not; a note that fails costs the reply nothing.
  const systems = [];
  const turn = (campaignNote) => createAtendimentoPublico({ store, recordUsage: async () => {}, saldo: async () => ({ over: false }), agora: () => 'now', log: quiet, campaignNote,
    makeProvider: () => ({ name: 'fake', async complete(input) { systems.push(input.system); return { stop: 'end', text: 'reply', usage: { in: 1, out: 1 } }; } }) }).turno;
  const says = turn(({ agentId, endereco }) => campaigns.note(agentId, endereco));
  await says({ agentId: agent, canal: 'whatsapp', endereco: '552187654321', mensagem: 'How much is it?' });
  await says({ agentId: agent, canal: 'whatsapp', endereco: '5551987654321', mensagem: 'Hello' });
  const broken = await turn(async () => { throw new Error('down'); })({ agentId: agent, canal: 'whatsapp', endereco: BEA, mensagem: 'Still there?' });
  assert.deepEqual([systems.map((x) => x.includes(note)), broken.text], [[true, false, false], 'reply']);

  // Another assistant sees none of it.
  assert.deepEqual((await ask('GET', 'campaigns', undefined, { agentId: other })).body.campaigns, []);
  assert.equal((await ask('GET', 'campaign', undefined, { agentId: other, query: { id } })).status, 404);
  assert.equal((await ask('POST', 'campaign-cancel', { id }, { agentId: other })).status, 404);
});

test('wa campaigns: what Meta refuses for the account pauses the campaign; a refused number only fails; an unknown outcome is never sent again', async (t) => {
  const plan = [];
  let seq = 0;
  const meta = async () => { const next = plan.shift(); if (next) throw next; return { messages: [{ id: `wamid.x${++seq}` }] }; };
  const { ask, template, list, create, run, rows, sent } = await setup(t, { meta });
  const templateId = await template('News for everyone.', []);
  const listId = await list([ANA, BEA, CAIO, DUDA].join('\n'));
  const id = (await create(templateId, listId, { variables: [] })).body.campaign.id;

  // Template paused at Meta (132015): nothing is lost, the row goes back to the queue.
  plan.push(refusal(132015, 'Template is paused 5511987654321'));
  let { campaign, report } = await run(id, 3);
  assert.deepEqual([campaign.status, campaign.pauseReason, campaign.pauseDetail, report.queued, sent.length], ['paused', 'refused', '(#132015) Template is paused •••', 4, 1]);
  assert.equal(sent[0].params.length, 0);

  // Resumed: Ana's number is refused (131026), Bea's send gets no answer, and the campaign stops again.
  plan.push(refusal(131026, 'Message undeliverable'), new Error('fetch failed'));
  await ask('POST', 'campaign-resume', { id });
  ({ campaign, report } = await run(id, 4));
  assert.deepEqual([campaign.status, campaign.pauseReason, report.failed, report.unknown, report.queued, sent.length], ['paused', 'uncertain', 1, 1, 2, 3]);
  assert.deepEqual(report.reasons, [{ code: 131026, title: '(#131026) Message undeliverable', count: 1 }]);

  // Resumed again: the rest goes out and Bea is not tried a second time.
  await ask('POST', 'campaign-resume', { id });
  ({ campaign, report } = await run(id));
  assert.deepEqual([campaign.status, report.sent, report.unknown, sent.map((s) => s.to)], ['done', 2, 1, [ANA, ANA, BEA, CAIO, DUDA]]);
  assert.deepEqual((await rows(id)).map((r) => r.status), ['failed', 'unknown', 'sent', 'sent']);
});

test('wa campaigns: refusals in a row and messages failing after Meta took them pause the campaign', async (t) => {
  let failing = true, seq = 0;
  const meta = async () => { if (failing) throw refusal(131026); return { messages: [{ id: `wamid.y${++seq}` }] }; };
  const { db, ask, template, list, create, run } = await setup(t, { meta });
  const templateId = await template('News for everyone.', []);
  const numbers = Array.from({ length: 40 }, (_, i) => `55119${String(10000000 + i)}`);
  const id = (await create(templateId, await list(numbers.join('\n')), { variables: [] })).body.campaign.id;
  let { campaign, report } = await run(id, 10);
  assert.deepEqual([campaign.status, campaign.pauseReason, report.failed, report.queued], ['paused', 'failures', 5, 35]);

  // Meta takes the next ones, and its webhook says each of them failed (131049).
  failing = false;
  await db.exec(`CREATE FUNCTION mtr_harness.fail_it() RETURNS trigger AS $$ BEGIN
      IF NEW.wamid IS NOT NULL THEN INSERT INTO mtr_harness.wa_message_status VALUES (NEW.wamid, 'failed', 131049, 'Not delivered') ON CONFLICT DO NOTHING; END IF;
      RETURN NEW; END $$ LANGUAGE plpgsql;
    CREATE TRIGGER fail_it AFTER UPDATE ON mtr_harness.public_wa_campaign_messages FOR EACH ROW EXECUTE FUNCTION mtr_harness.fail_it();`);
  await ask('POST', 'campaign-resume', { id });
  ({ campaign, report } = await run(id, 30));
  assert.deepEqual([campaign.status, campaign.pauseReason, report.failed, report.sent, report.queued], ['paused', 'delivery_failures', 15, 0, 25]);

  // Cancelled: who was still in the queue is left out for good, and another campaign may start.
  assert.equal((await create(templateId, await list(ANA), { variables: [] })).body.error, 'campaign_active');
  assert.equal((await ask('POST', 'campaign-cancel', { id })).body.ok, true);
  ({ campaign, report } = await run(id, 2));
  assert.deepEqual([campaign.status, report.queued, report.skipped, report.cancelled], ['cancelled', 0, 25, 25]);
  assert.equal((await ask('POST', 'campaign-resume', { id })).status, 409);
});

test('wa campaigns: a campaign needs an approved template, a list with numbers, a value per variable and a name of its own', async (t) => {
  const { ask, template, list, create, status, VARIABLES } = await setup(t);
  const templateId = await template(), listId = await list(ANA);
  assert.deepEqual([(await create(templateId, listId, { variables: [VARIABLES[0]] })).status, (await create(templateId, listId, { variables: [VARIABLES[0]] })).body.error], [409, 'variables_invalid']);
  assert.equal((await create(templateId, randomUUID())).body.error, 'list_invalid');
  assert.equal((await create(randomUUID(), listId)).body.error, 'template_invalid');
  status.value = 'PENDING';
  const pending = await template();
  assert.equal((await create(pending, listId)).body.error, 'template_not_approved');
  assert.equal((await ask('GET', 'campaign-preview', undefined, { query: { template: 'wa-campaigns', waTemplate: pending, list: listId } })).body.error, 'template_not_approved');
  assert.equal((await ask('GET', 'campaign-preview', undefined, { query: { template: 'wa-campaigns', waTemplate: 'x', list: listId } })).status, 400);

  assert.equal((await create(templateId, listId, { name: 'May offer' })).body.campaign.name, 'May offer');
  assert.equal((await ask('POST', 'campaign-cancel', { id: (await ask('GET', 'campaigns')).body.campaigns[0].id })).body.ok, true);
  assert.equal((await create(templateId, listId, { name: 'MAY OFFER' })).body.error, 'name_taken');
  // The list may be deleted once the campaign has its copy.
  const made = await create(templateId, listId);
  assert.equal((await ask('POST', 'list-delete', { id: listId })).body.ok, true);
  assert.deepEqual((await ask('GET', 'campaigns')).body.campaigns.map((c) => [c.status, c.left, c.handled, c.listName === made.body.campaign.listName]), [['running', 1, 0, true], ['cancelled', 0, 1, true]]);
});

test('wa campaigns: a campaign leaves through the extra number the form says, offered from the list source\'s, and stops when that number is gone', async (t) => {
  const segments = [{ id: 'all', label: 'Everyone', count: 2 }];
  const { db, agent, other, ask, template, list, create, run, rows, sent, numbers } = await setup(t, { sources: [{ id: 'north', label: 'North', segments }],
    people: [{ phone: BEA, name: 'Bea' }, { phone: CAIO, name: 'Caio' }] });
  const number = async (label, phoneId, more = {}, opts) => (await ask('POST', 'number-create', { label, phoneId, ...more }, opts)).body.number.id;
  const shop = await number('Shop', SHOP, { accountId: ACCOUNT }), kiosk = await number('Kiosk', KIOSK);
  const abroad = await number('Abroad', ABROAD, { accountId: '39999', token: 'abroad-token-' + 'x'.repeat(20) }), theirs = await number('Theirs', '20005', {}, { agentId: other });
  const templateId = await template(), plain = await list(ANA);
  const fromNorth = (await ask('POST', 'list-create', { name: 'North people', source: 'north', segments: ['all'] })).body.list.id;
  await ask('POST', 'number-source-set', { source: 'north', numberId: shop });

  // The form: the numbers that can send the installation's templates (not the other account's, not another assistant's), and each source's.
  assert.deepEqual((await ask('GET', 'campaign-senders')).body, { numbers: [{ id: shop, label: 'Shop' }, { id: kiosk, label: 'Kiosk' }], sources: { north: shop } });
  assert.deepEqual((await ask('GET', 'campaign-senders', undefined, { agentId: other })).body, { numbers: [{ id: theirs, label: 'Theirs' }], sources: {} });
  const preview = async (query) => { const r = await ask('GET', 'campaign-preview', undefined, { query: { template: 'wa-campaigns', waTemplate: templateId, list: fromNorth, ...query } }); return r.body.error ?? r.body.number; };
  assert.deepEqual([await preview({}), await preview({ number: shop }), await preview({ number: abroad }), await preview({ number: theirs }), await preview({ number: 'x' })],
    [null, { id: shop, label: 'Shop' }, 'number_account', 'number_invalid', 'bad_request']);
  assert.deepEqual([(await create(templateId, fromNorth, { numberId: abroad })).body.error, (await create(templateId, fromNorth, { numberId: theirs })).body.error,
    (await create(templateId, fromNorth, { numberId: 'x' })).body.error], ['number_account', 'number_invalid', 'number_invalid']);
  assert.equal((await ask('GET', 'campaigns')).body.campaigns.length, 0);

  // Through the extra number: every message carries it; its id stays out of what the screen gets.
  const made = await create(templateId, fromNorth, { numberId: shop });
  assert.equal(made.body.campaign.numberLabel, 'Shop');
  assert.ok(!JSON.stringify(made.body).includes(SHOP));
  const id = made.body.campaign.id;
  await run(id, 1);
  assert.deepEqual(sent.map((s) => [s.to, s.from]), [[BEA, { phoneId: SHOP, token: null }]]);
  // The number is removed meanwhile: the campaign is held with the row back in the queue, and nothing leaves through another number.
  await ask('POST', 'number-delete', { id: shop });
  let { campaign, report } = await run(id, 3);
  assert.deepEqual([campaign.status, campaign.pauseReason, campaign.pauseDetail, report.queued, report.sent, sent.length], ['paused', 'number_gone', 'Shop', 1, 1, 1]);
  assert.deepEqual((await rows(id)).map((r) => r.status), ['sent', 'queued']);
  await ask('POST', 'campaign-resume', { id });
  assert.equal((await run(id, 2)).campaign.pauseReason, 'number_gone');
  assert.equal(sent.length, 1);
  // Registered again under the same id, a resume goes on through it.
  await number('Shop again', SHOP);
  await ask('POST', 'campaign-resume', { id });
  ({ campaign, report } = await run(id));
  assert.deepEqual([campaign.status, campaign.numberLabel, report.sent, sent[1].to, sent[1].from.phoneId], ['done', 'Shop', 2, CAIO, SHOP]);

  // Without a number in the form it is the installation's, whatever the list's source was given; a number the memory missed is looked up before a hold.
  const own = (await create(templateId, plain)).body.campaign;
  assert.equal(own.numberLabel, null);
  await run(own.id);
  assert.deepEqual([sent[2].to, sent[2].from], [ANA, undefined]);
  await db.query(`INSERT INTO mtr_harness.public_wa_numbers (agent_id, phone_id, label) VALUES ($1, '20006', 'Late')`, [agent]);
  const late = (await ask('GET', 'numbers')).body.numbers.find((n) => n.label === 'Late').id;
  assert.equal(numbers.sender('20006'), null);
  const last = (await create(templateId, plain, { numberId: late })).body.campaign.id;
  assert.deepEqual([(await run(last)).campaign.status, sent[3].from.phoneId], ['done', '20006']);
});
