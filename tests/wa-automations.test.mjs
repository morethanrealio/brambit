// Automations on the panel's WhatsApp item: real database (PGlite), the real stores and
// the real panel api; Meta and the plugin's trigger are functions written here, so
// nothing goes out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

process.env.VAULT_KEY = randomBytes(32).toString('base64');
Object.assign(process.env, { WA_TOKEN: 'x', WA_PHONE_NUMBER_ID: '1' });
const { encMaybe } = await import('../web/vault.mjs');
const { createPublicoStore } = await import('../web/extensions/public-support/public-support.mjs');
const { waTemplatesSchema, createWaTemplates, readTemplate } = await import('../web/extensions/public-support/wa-templates.mjs');
const { waListsSchema } = await import('../web/extensions/public-support/wa-lists.mjs');
const { waCampaignsSchema } = await import('../web/extensions/public-support/wa-campaigns.mjs');
const { waNumbersSchema, createWaNumbers, readNumber } = await import('../web/extensions/public-support/wa-numbers.mjs');
const { waAutomationsSchema, createWaAutomations, readAutomation, clockIn, DUE_MAX } = await import('../web/extensions/public-support/wa-automations.mjs');
const { waPanelApi } = await import('../web/extensions/public-support/wa-panel.mjs');

const ANA = '5511987654321', ANA_AT_META = '551187654321'; // the same mobile, as Meta may write it
const BEA = '5521987654321', CAIO = '5531987654321';
const refusal = (code, message = 'refused') => Object.assign(new Error(`wa 1/messages: (#${code}) ${message}`), { definitive: true, status: 400, code });
const ACCOUNT = '30003', SHOP = '20002';
const TRIGGER = 'after-purchase';
const at = (day, hour) => new Date(`${day}T${String(hour).padStart(2, '0')}:30:00Z`);

// live = WA_BROADCAST_LIVE; meta(to, template) answers as Meta would, or throws.
// The trigger answers `world.due` (or throws `world.fails`); the clock is `world.now`.
async function setup(t, { live = true, meta = null } = {}) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`CREATE SCHEMA mtr_harness;
    CREATE TABLE mtr_harness.users(id uuid PRIMARY KEY);
    CREATE TABLE mtr_harness.agents(id uuid PRIMARY KEY, user_id uuid REFERENCES mtr_harness.users(id) ON DELETE CASCADE,
      name text, instructions text, profile text, summary text, archived_at timestamptz);
    CREATE TABLE mtr_harness.usage_events(id bigserial PRIMARY KEY, ts timestamptz DEFAULT now(), agent_id uuid, kind text, cost_usd numeric(12,6));
    CREATE TABLE mtr_harness.wa_message_status(wamid text PRIMARY KEY, status text NOT NULL DEFAULT '', error_code int, error_title text);`);
  const [owner, agent, other] = [1, 2, 3].map(() => randomUUID());
  await db.query('INSERT INTO mtr_harness.users VALUES ($1)', [owner]);
  const query = async (sql, v) => (v ? db.query(sql, v) : (await db.exec(sql)).at(-1));
  const pool = { query };
  const store = createPublicoStore(pool); await store.init();
  for (const id of [agent, other]) {
    await db.query(`INSERT INTO mtr_harness.agents VALUES ($1,$2,'Lia',null,null,null,null)`, [id, owner]);
    await store.configurar(id, owner, { ativo: true });
  }
  for (const schema of [waTemplatesSchema, waListsSchema, waCampaignsSchema, waNumbersSchema, waAutomationsSchema, waAutomationsSchema]) await db.exec(schema('mtr_harness'));
  const quiet = { error() {}, warn() {} };
  const sent = [];
  let seq = 0;
  const send = async (to, template, from) => {
    sent.push({ to, ...template, ...(from ? { from } : {}) });
    return meta ? meta(to, template) : { contacts: [{ wa_id: to === ANA ? ANA_AT_META : to }], messages: [{ id: `wamid.${++seq}` }] };
  };
  const world = { now: at('2026-03-10', 9), due: [], fails: null, asked: 0, status: 'APPROVED' };
  const templates = createWaTemplates(pool, { log: quiet, meta: { ready: () => true, create: async (x) => ({ id: String(++seq), status: world.status, category: x.category }),
    status: async () => ({ status: world.status, category: null, rejectedReason: null }), remove: async () => {} } });
  const numbers = createWaNumbers(pool, { log: quiet, refreshMs: 0, meta: { read: async (phoneId) => ({ display: `+1 555 ${phoneId}`, verifiedName: null }) } });
  const hooks = {
    triggers: async ({ agentId }) => (agentId === agent ? [{ id: TRIGGER, label: 'After a purchase' }, { id: 'Not An Id', label: 'x' }, { id: 'birthday', label: 'Birthday' }] : []),
    due: async () => { world.asked += 1; if (world.fails) throw new Error(world.fails); return world.due; },
  };
  const automations = createWaAutomations(pool, { templates, hooks, send, live: () => live, agentOfNumber: () => agent, numbers, account: () => ACCOUNT, log: quiet,
    sendTimeoutMs: 200, now: () => world.now, timezone: () => 'UTC' });
  const api = waPanelApi({ templates, readTemplate, numbers, readNumber, automations, readAutomation });
  const ask = (method, op, body, { agentId = agent, query = {} } = {}) => api({ method, query: new URLSearchParams({ op, ...query }),
    body: body === undefined ? null : Buffer.from(JSON.stringify(body)), agentId, language: 'en', user: { id: owner, name: 'Olga' } });
  const template = async (body = 'Hi {{1}}, how is {{2}} going?', examples = ['Ana', 'the serum']) =>
    (await ask('POST', 'template-create', { name: `after_${++seq}`, language: 'en_US', category: 'MARKETING', body, examples })).body.template.id;
  const VARIABLES = [{ kind: 'first_name', value: 'there' }, { kind: 'text', value: 'the serum' }];
  const create = async (more = {}) => ask('POST', 'automation-create', { trigger: TRIGGER, templateId: more.templateId ?? await template(), variables: VARIABLES, hour: 9, ...more });
  // One round of the collector and enough of the sender → the rule as the screen gets it.
  const run = async (rounds = 8) => {
    await automations.collect();
    for (let i = 0; i < rounds; i++) await automations.tick();
    return (await ask('GET', 'automations')).body.automations[0];
  };
  const rows = async () => (await db.query('SELECT phone_key, event, automation_id, phone, name, status, reason, wamid FROM mtr_harness.public_wa_automation_messages ORDER BY queued_at, position')).rows;
  return { db, store, agent, other, ask, template, create, run, rows, sent, automations, numbers, world, VARIABLES };
}

test('wa automations: the form is read strictly and the clock follows the time zone', () => {
  const id = randomUUID();
  const ok = { trigger: TRIGGER, templateId: id, variables: [], hour: 9 };
  assert.deepEqual(readAutomation(ok), { automation: { trigger: TRIGGER, templateId: id, numberId: null, variables: [], hour: 9 } });
  assert.equal(readAutomation({ ...ok, trigger: 'Bad Id' }).error, 'trigger_invalid');
  assert.equal(readAutomation({ ...ok, templateId: 'x' }).error, 'template_invalid');
  assert.equal(readAutomation({ ...ok, numberId: 'x' }).error, 'number_invalid');
  assert.equal(readAutomation({ ...ok, variables: [{ kind: 'other', value: 'x' }] }).error, 'variables_invalid');
  // Only the hours a message may leave in.
  assert.deepEqual([7, 21, 9.5, '9', undefined].map((hour) => readAutomation({ ...ok, hour }).error), Array(5).fill('hour_invalid'));
  assert.deepEqual([8, 20].map((hour) => readAutomation({ ...ok, hour }).automation.hour), [8, 20]);
  assert.deepEqual(clockIn('America/Sao_Paulo', new Date('2026-03-10T02:30:00Z')), { day: '2026-03-09', hour: 23 });
  assert.deepEqual(clockIn('UTC', new Date('2026-03-10T00:05:00Z')), { day: '2026-03-10', hour: 0 });
});

test('wa automations: each person gets the message once per event, even after the rule is deleted and created again', async (t) => {
  const { ask, create, run, rows, sent, world, automations, agent, other } = await setup(t);
  assert.deepEqual((await ask('GET', 'automations')).body, { automations: [], triggers: [{ id: TRIGGER, label: 'After a purchase' }, { id: 'birthday', label: 'Birthday' }], live: true });
  // An assistant the plugin gives no trigger has nothing to create.
  assert.deepEqual((await ask('GET', 'automations', undefined, { agentId: other })).body.triggers, []);
  assert.equal((await create({}, )).status ?? 200, 200);
  const made = await ask('POST', 'automation-create', { trigger: TRIGGER, templateId: randomUUID(), variables: [], hour: 9 });
  assert.deepEqual([made.status, made.body.error], [409, 'template_invalid']);

  world.due = [{ phone: ANA, name: 'ANA SOUZA', event: '2026-02-23' }, { phone: BEA, event: '2026-02-23' }, { phone: 'not a number', event: '2026-02-23' }, { phone: CAIO, event: '' },
    { phone: ANA_AT_META, name: 'Ana', event: '2026-02-23' }];
  // Before the rule's hour the trigger is not asked.
  world.now = at('2026-03-10', 8);
  assert.equal((await run()).lastRunAt, null);
  assert.equal(world.asked, 0);
  world.now = at('2026-03-10', 9);
  let a = await run();
  assert.deepEqual([a.lastFound, a.report.sent, a.report.queued, a.status], [2, 2, 0, 'active']);
  assert.deepEqual(sent.map((m) => [m.to, m.name.startsWith('after_'), m.lang, m.params]), [[ANA, true, 'en_US', ['Ana', 'the serum']], [BEA, true, 'en_US', ['there', 'the serum']]]);
  // A settled row keeps no number and no name.
  assert.deepEqual((await rows()).map((r) => [r.phone, r.name, r.status]), [[null, null, 'sent'], [null, null, 'sent']]);
  // Asked once a day: later rounds of the same day do not ask again.
  world.now = at('2026-03-10', 15);
  await run();
  assert.equal(world.asked, 1);
  // The next day the trigger still names them (and Ana under Meta's spelling): nobody is written to again; a new event is.
  world.now = at('2026-03-11', 9);
  world.due = [{ phone: ANA_AT_META, event: '2026-02-23' }, { phone: BEA, event: '2026-02-23' }, { phone: CAIO, name: 'caio', event: '2026-02-24' }, { phone: BEA, event: '2026-02-24' }];
  a = await run();
  assert.deepEqual([world.asked, a.lastFound, a.report.sent, sent.length], [2, 4, 4, 4]);
  assert.deepEqual(sent.slice(2).map((m) => [m.to, m.params[0]]), [[CAIO, 'Caio'], [BEA, 'there']]);

  // Deleted and created again: the rows stay, so the same events write to nobody.
  assert.equal((await ask('POST', 'automation-delete', { id: a.id })).body.ok, true);
  assert.equal((await ask('POST', 'automation-delete', { id: a.id })).status, 404);
  assert.deepEqual((await rows()).map((r) => r.automation_id), [null, null, null, null]);
  await create();
  world.now = at('2026-03-12', 9);
  a = await run();
  assert.deepEqual([world.asked, a.lastFound, a.report.sent, sent.length], [3, 4, 0, 4]);
  // For the assistant, when the person answers: the text that was sent, of a rule that still exists.
  assert.equal(await automations.lastNote(agent, CAIO), null);
  world.due = [{ phone: CAIO, name: 'Caio', event: '2026-02-26' }];
  world.now = at('2026-03-13', 9);
  await run();
  const note = await automations.lastNote(agent, CAIO);
  assert.match(note.text, /automatic message on WhatsApp[\s\S]*Hi \[first name\], how is the serum going\?/);
  assert.ok(note.sentAt instanceof Date);
  assert.equal(await automations.lastNote(other, CAIO), null);
});

test('wa automations: without the live switch only test contacts get a real message', async (t) => {
  const { db, ask, create, run, sent, world, agent } = await setup(t, { live: false });
  await db.query('UPDATE mtr_harness.public_agents SET test_contacts = $2 WHERE agent_id = $1', [agent, encMaybe(JSON.stringify(['tester@example.com', ANA_AT_META]))]);
  assert.equal((await ask('GET', 'automations')).body.live, false);
  const { body: { automation } } = await create();
  assert.equal(automation.live, false);
  world.due = [{ phone: ANA, event: 'e1' }, { phone: BEA, event: 'e1' }, { phone: CAIO, event: 'e1' }];
  assert.deepEqual((await ask('GET', 'automation-due', undefined, { query: { trigger: TRIGGER } })).body, { due: 3, test: 1 });
  assert.equal((await ask('GET', 'automation-due', undefined, { query: { trigger: 'nope' } })).status, 400);
  const a = await run();
  assert.deepEqual([a.report.sent, a.report.simulated, sent.map((m) => m.to)], [1, 2, [ANA]]);
});

test('wa automations: nothing leaves outside the hours, late, in bulk or while the trigger fails', async (t) => {
  const { db, create, run, sent, world, automations } = await setup(t);
  await create();
  world.due = [{ phone: ANA, event: 'e1' }];
  // The trigger fails: the error is kept and it is asked again on the next round.
  world.fails = 'the source is down 12345678901';
  let a = await run();
  assert.deepEqual([a.lastError, a.lastFound, a.status, world.asked], ['the source is down •••', null, 'active', 1]);
  world.fails = null;
  await automations.collect();
  assert.equal(world.asked, 2);
  // Queued in the hours, but the sender waits for the morning.
  world.now = at('2026-03-10', 21);
  a = await run();
  assert.deepEqual([a.lastError, a.report.queued, sent.length], [null, 1, 0]);
  world.now = at('2026-03-11', 7);
  assert.deepEqual([(await run()).report.queued, sent.length], [1, 0]);
  // What waited more than three days is dropped, not sent late.
  await db.exec(`UPDATE mtr_harness.public_wa_automation_messages SET queued_at = now() - interval '4 days'`);
  world.due = [];
  world.now = at('2026-03-11', 9);
  a = await run();
  assert.deepEqual([a.report.queued, sent.length], [0, 0]);
  assert.deepEqual((await db.query('SELECT status, reason, phone FROM mtr_harness.public_wa_automation_messages')).rows, [{ status: 'skipped', reason: 'expired', phone: null }]);
  // A trigger that names too many people at once pauses the rule and queues nobody.
  world.due = Array.from({ length: DUE_MAX + 1 }, (_, i) => ({ phone: `55119${String(10000000 + i)}`, event: 'e2' }));
  world.now = at('2026-03-12', 9);
  a = await run();
  assert.deepEqual([a.status, a.pauseReason, a.pauseDetail, a.lastFound, sent.length], ['paused', 'too_many', String(DUE_MAX + 1), DUE_MAX + 1, 0]);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM mtr_harness.public_wa_automation_messages WHERE event = 'e2'`)).rows[0].n, 0);
});

test('wa automations: a rule pauses by itself as a campaign does and leaves out who asked to stop', async (t) => {
  let answer = () => { throw refusal(131042, 'payment issue'); };
  const { store, agent, ask, create, run, rows, sent, world, numbers, template } = await setup(t, { meta: (to) => answer(to) });
  await store.parar((await store.contato(agent, 'whatsapp', BEA)).id, true);
  // An extra number of the templates' account may be the one it leaves through; another account's may not.
  const shop = (await ask('POST', 'number-create', { phoneId: SHOP, label: 'Shop' })).body.number;
  const abroad = (await ask('POST', 'number-create', { phoneId: '20004', label: 'Abroad', accountId: '40004', token: 'secret-token-of-another-account' })).body.number;
  const templateId = await template();
  assert.equal((await create({ templateId, numberId: abroad.id })).body.error, 'number_account');
  const { body: { automation } } = await create({ templateId, numberId: shop.id });
  assert.equal(automation.numberLabel, 'Shop');
  assert.deepEqual([(await create({ templateId })).status, (await create({ templateId })).body.error], [409, 'trigger_taken']);

  world.due = [{ phone: BEA, event: 'e1' }, { phone: ANA, event: 'e1' }, { phone: CAIO, event: 'e1' }];
  // Meta refuses for the account: the row goes back to the queue and the rule waits for a person.
  let a = await run();
  assert.deepEqual([a.status, a.pauseReason, a.report.queued, a.report.skipped], ['paused', 'refused', 2, 1]);
  assert.match(a.pauseDetail, /payment issue/);
  assert.equal((await rows()).find((r) => r.status === 'skipped').reason, 'stopped');
  assert.equal((await ask('POST', 'automation-pause', { id: a.id })).status, 409);
  // Resumed: it leaves through the number it was given, and an outcome nobody knows is never sent again.
  answer = (to) => { if (to === CAIO) throw new Error('socket hang up'); return { contacts: [{ wa_id: to }], messages: [{ id: `wamid.${to}` }] }; };
  assert.equal((await ask('POST', 'automation-resume', { id: a.id })).body.ok, true);
  a = await run();
  assert.deepEqual([a.status, a.pauseReason, a.report.sent, a.report.unknown, a.report.queued], ['paused', 'uncertain', 1, 1, 0]);
  assert.deepEqual(sent.at(-2).from?.phoneId, SHOP);
  // The number is removed: the rule never falls back to another one.
  await ask('POST', 'automation-resume', { id: a.id });
  await ask('POST', 'number-delete', { id: shop.id });
  world.due = [{ phone: CAIO, event: 'e2' }];
  world.now = at('2026-03-11', 9);
  const before = sent.length;
  a = await run();
  assert.deepEqual([a.status, a.pauseReason, a.pauseDetail, a.report.queued, sent.length], ['paused', 'number_gone', 'Shop', 1, before]);
  await numbers.load();
});
