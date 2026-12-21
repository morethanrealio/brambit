// Client areas: a member of one client's area reaches only that area's assistants,
// with what their role allows; the owner keeps everything. Real database (PGlite)
// and the real owner routes; only the model is fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

process.env.VAULT_KEY = randomBytes(32).toString('base64');
const { createPublicoStore, createAtendimentoPublico, METRIC_CARDS_MAX } = await import('../web/extensions/public-support/public-support.mjs');
const { registrarRotasDoDono, AGENT_TEXTS_PATH, PROFILES_PATH, PROFILES_CSV_PATH } = await import('../web/extensions/public-support/public-support-owner.mjs');
const { createPublicWebStore } = await import('../web/extensions/public-support/public-web.mjs');
const { createPromptStore } = await import('../web/extensions/public-support/public-support-prompts.mjs');
const { createClientAreaStore, registerClientAreaRoutes, panelScope, CLIENT_AREAS_PATH } = await import('../web/extensions/public-support/client-areas.mjs');
const { createMetricsStore, METRICS_PATH } = await import('../web/extensions/public-support/public-support-metrics.mjs');
const { activitySchema, createActivityStore, ACTIVITY_PATH } = await import('../web/extensions/public-support/client-area-activity.mjs');
const { listThemes } = await import('../web/extensions/public-support/client-area-themes.mjs');
const { createRotas } = await import('../web/routes.mjs');
const { createAccountScope } = await import('../web/account-scope.mjs');

const TZ = 'America/Sao_Paulo';

async function setup(t, { mail = { enabled: () => false, send: async () => { throw new Error('no e-mail in tests'); } }, ganchos = null, themes = () => ['client-a'], numbers = undefined } = {}) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`CREATE SCHEMA mtr_harness;
    CREATE TABLE mtr_harness.users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, name text,
      password_hash text NOT NULL DEFAULT 'x', deleted_at timestamptz);
    CREATE TABLE mtr_harness.password_resets(token text PRIMARY KEY, user_id uuid NOT NULL REFERENCES mtr_harness.users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL, used_at timestamptz);
    CREATE TABLE mtr_harness.agents(id uuid PRIMARY KEY, user_id uuid REFERENCES mtr_harness.users(id) ON DELETE CASCADE,
      name text, instructions text, profile text, summary text, archived_at timestamptz);
    CREATE TABLE mtr_harness.usage_events(id bigserial PRIMARY KEY, ts timestamptz DEFAULT now(), agent_id uuid, kind text, cost_usd numeric(12,6));`);
  const owner = randomUUID(), adminA = randomUUID(), viewerB = randomUUID(), stranger = randomUUID();
  const agA = randomUUID(), agB = randomUUID(), agOwn = randomUUID(), agStranger = randomUUID();
  await db.query(`INSERT INTO mtr_harness.users (id, email) VALUES ($1,'owner@x.test'), ($2,'admin@a.test'), ($3,'viewer@b.test'), ($4,'stranger@x.test')`,
    [owner, adminA, viewerB, stranger]);
  await db.query(`INSERT INTO mtr_harness.agents VALUES ($1,$4,'A',null,null,null,null), ($2,$4,'B',null,null,null,null),
    ($3,$4,'Own',null,null,null,null), ($5,$6,'S',null,null,null,null)`, [agA, agB, agOwn, owner, agStranger, stranger]);
  let queue = Promise.resolve();
  const query = (sql, v) => v ? db.query(sql, v) : db.exec(sql);
  const pool = { query, async connect() { const before = queue; let release; queue = new Promise((r) => { release = r; }); await before; return { query, release }; } };
  const store = createPublicoStore(pool); await store.init();
  const prompts = createPromptStore(pool); await prompts.init();
  const areas = createClientAreaStore(pool); await areas.init(); await areas.init();
  await db.exec(activitySchema('mtr_harness'));
  const activity = createActivityStore(pool, { log: { error() {} } });
  const model = () => ({ name: 'fake', async complete() { return { stop: 'end', text: 'ok', usage: { in: 1, out: 1 } }; } });
  const turns = createAtendimentoPublico({ store, makeProvider: model, recordUsage: async () => {}, saldo: async () => ({ over: false }),
    agora: () => 'segunda', ganchos, log: { error() {} } });
  const contact = async (agentId, phone, waNumber, profileName = null) => {
    await store.configurar(agentId, owner, { ativo: true });
    return (await turns.turno({ agentId, canal: 'whatsapp', endereco: phone, mensagem: 'oi', waNumber, profileName })).contatoId;
  };
  const rotas = createRotas();
  const send = (res, status, body, headers = {}) => Object.assign(res, { status, body, headers });
  const fail = (res, st, msg, e) => { throw e; };
  registrarRotasDoDono({ rotas, store, webStore: createPublicWebStore(pool), send, fail, tooManyRequests: () => false, agenteDoNumero: () => null,
    prompts, defaultTexts: async () => ({ written: 'default', spoken: null }), areas, metrics: createMetricsStore(pool, { timezone: TZ }), metricCards: turns.metricCards, contactProfiles: turns.contactProfiles,
    contactNames: turns.contactNames, activity, numbers });
  registerClientAreaRoutes({ rotas, areas, send, fail, tooManyRequests: () => false, publicBase: () => 'https://panel.example/', mail, activity, log: { error() {} }, themes });
  const ask = async (who, method, path, body) => {
    const req = Readable.from(body ? [JSON.stringify(body)] : []); req.method = method;
    const res = { setHeader() {}, writeHead(status, headers) { Object.assign(this, { status, headers }); }, end(body) { this.body = body; } };
    await rotas.atender(req, res, new URL('http://x' + path), { currentUser: async () => who && (typeof who === 'object' ? who : { id: who }) });
    return res;
  };
  return { db, store, prompts, areas, ask, contact, owner, adminA, viewerB, stranger, agA, agB, agOwn, agStranger };
}

// Owner sets up area A (admin@a) with assistant A and area B (viewer@b) with assistant B.
async function twoClients(s) {
  const { ask, owner, agA, agB } = s;
  const a = (await ask(owner, 'POST', CLIENT_AREAS_PATH, { name: 'Client A' })).body;
  const b = (await ask(owner, 'POST', CLIENT_AREAS_PATH, { name: 'Client B' })).body;
  for (const [agentId, areaId] of [[agA, a.id], [agB, b.id]]) {
    assert.equal((await ask(owner, 'POST', CLIENT_AREAS_PATH + '/agent', { agentId, areaId })).status, 200);
  }
  assert.equal((await ask(owner, 'POST', CLIENT_AREAS_PATH + '/member', { areaId: a.id, email: 'Admin@A.test', role: 'admin' })).status, 200);
  assert.equal((await ask(owner, 'POST', CLIENT_AREAS_PATH + '/member', { areaId: b.id, email: 'viewer@b.test', role: 'viewer' })).status, 200);
  return { a, b, contactA: await s.contact(agA, '5511000000001'), contactB: await s.contact(agB, '5511000000002') };
}

test('a client sees only its own area: another area\'s assistant, contact and texts answer 404', async (t) => {
  const s = await setup(t);
  const { ask, owner, adminA, viewerB, agA, agB, agOwn } = s;
  const { contactA, contactB } = await twoClients(s);

  const listA = (await ask(adminA, 'GET', '/api/publico/agentes')).body.agentes;
  assert.deepEqual(listA.map((x) => [x.nome, x.role, x.areaName]), [['A', 'admin', 'Client A']]);
  assert.equal(listA[0].tetoDiarioUsd, undefined, 'a member does not see the spend cap');
  assert.deepEqual((await ask(viewerB, 'GET', '/api/publico/agentes')).body.agentes.map((x) => [x.nome, x.role]), [['B', 'viewer']]);
  const listOwner = (await ask(owner, 'GET', '/api/publico/agentes')).body.agentes;
  assert.deepEqual(listOwner.map((x) => [x.nome, x.role, x.areaName]), [['A', 'owner', 'Client A'], ['B', 'owner', 'Client B'], ['Own', 'owner', null]]);

  for (const [method, path, body] of [['GET', `/api/publico/contatos?agente=${agB}`], ['GET', `/api/publico/contatos?agente=${agOwn}`],
    ['GET', `/api/publico/conversa?contato=${contactB}`], ['GET', `/api/publico/exportar?contato=${contactB}`],
    ['POST', '/api/publico/bloquear', { contatoId: contactB, bloqueado: true }], ['POST', '/api/publico/apagar', { contatoId: contactB }],
    ['POST', '/api/publico/configurar', { agentId: agB, instrucoes: 'x' }], ['POST', '/api/publico/web-key', { agentId: agB }],
    ['GET', `${AGENT_TEXTS_PATH}?agent=${agB}`], ['POST', AGENT_TEXTS_PATH, { agentId: agB, kind: 'written', content: 'x' }]]) {
    assert.equal((await ask(adminA, method, path, body)).status, 404, `${method} ${path}`);
  }
  assert.equal((await s.store.exportar(contactB)).contato.bloqueadoEm, null);
  assert.deepEqual((await ask(adminA, 'GET', `/api/publico/contatos?agente=${agA}`)).body.contatos.map((c) => c.id), [contactA]);

  // Areas are the owner's: a member or anyone else can neither see nor change them.
  assert.deepEqual((await ask(adminA, 'GET', CLIENT_AREAS_PATH)).body.areas, []);
  const areaB = (await ask(owner, 'GET', CLIENT_AREAS_PATH)).body.areas.find((x) => x.name === 'Client B');
  assert.deepEqual(areaB.members.map((m) => [m.email, m.role]), [['viewer@b.test', 'viewer']]);
  assert.equal((await ask(adminA, 'POST', CLIENT_AREAS_PATH + '/member', { areaId: areaB.id, email: 'admin@a.test', role: 'admin' })).status, 404);
  assert.equal((await ask(adminA, 'POST', CLIENT_AREAS_PATH + '/agent', { agentId: agA, areaId: null })).status, 404);
  assert.equal((await ask(s.stranger, 'POST', CLIENT_AREAS_PATH + '/agent', { agentId: s.agStranger, areaId: areaB.id })).status, 404,
    'an assistant goes only into an area of its own owner');

  // Out of the area = out of everything.
  assert.equal((await ask(owner, 'POST', CLIENT_AREAS_PATH + '/member', { areaId: areaB.id, email: 'viewer@b.test', role: null })).status, 200);
  assert.deepEqual((await ask(viewerB, 'GET', '/api/publico/agentes')).body.agentes, []);
  assert.equal((await ask(viewerB, 'GET', `/api/publico/conversa?contato=${contactB}`)).status, 404);
  assert.equal((await ask(owner, 'POST', CLIENT_AREAS_PATH + '/member', { areaId: areaB.id, email: 'nobody@x.test', role: null })).status, 400);
});

test('roles: the admin edits instructions, texts, link sites and contacts; the viewer only reads; the rest is the owner\'s', async (t) => {
  const s = await setup(t);
  const { ask, owner, adminA, viewerB, agA, agB } = s;
  const { contactA, contactB } = await twoClients(s);

  const saved = await ask(adminA, 'POST', '/api/publico/configurar', { agentId: agA, instrucoes: 'Be brief.', linkSites: ['shop.example'] });
  assert.deepEqual([saved.status, saved.body.instrucoes, saved.body.linkSites], [200, 'Be brief.', ['shop.example']]);
  for (const extra of [{ ativo: false }, { tetoDiarioUsd: 500 }, { limitePorHora: 600 }, { agentHourlyLimit: 9 }, { retencaoDias: 3650 },
    { webEnabled: true }, { webOrigins: ['https://evil.example'] }, { avatarEnabled: true }]) {
    assert.equal((await ask(adminA, 'POST', '/api/publico/configurar', { agentId: agA, instrucoes: 'y', ...extra })).status, 403, JSON.stringify(extra));
  }
  assert.equal((await ask(adminA, 'POST', '/api/publico/web-key', { agentId: agA })).status, 403);
  const a = await s.store.agente(agA);
  assert.deepEqual([a.ativo, a.instrucoes], [true, 'Be brief.'], 'nothing of a refused request was saved');

  const text = await ask(adminA, 'POST', AGENT_TEXTS_PATH, { agentId: agA, kind: 'written', content: 'client text' });
  assert.equal(text.body.content, 'client text');
  assert.equal((await ask(owner, 'GET', `${AGENT_TEXTS_PATH}?agent=${agA}`)).body.written.content, 'client text', 'one text, the same the owner sees');
  assert.deepEqual(await s.prompts.current(agA), { installation: '', written: 'client text', spoken: '' });
  assert.equal((await ask(adminA, 'GET', `/api/publico/exportar?contato=${contactA}`)).status, 200);
  assert.equal((await ask(adminA, 'POST', '/api/publico/bloquear', { contatoId: contactA, bloqueado: true })).status, 200);
  assert.equal((await ask(adminA, 'POST', '/api/publico/apagar', { contatoId: contactA })).status, 200);
  assert.equal(await s.store.exportar(contactA), null);

  assert.equal((await ask(viewerB, 'GET', `/api/publico/conversa?contato=${contactB}`)).status, 200);
  assert.equal((await ask(viewerB, 'GET', `${AGENT_TEXTS_PATH}?agent=${agB}`)).status, 200);
  for (const [method, path, body] of [['POST', '/api/publico/configurar', { agentId: agB, instrucoes: 'x' }],
    ['POST', AGENT_TEXTS_PATH, { agentId: agB, kind: 'written', content: 'x' }], ['POST', AGENT_TEXTS_PATH + '/restore', { agentId: agB, kind: 'written', versionId: '1' }],
    ['POST', '/api/publico/bloquear', { contatoId: contactB, bloqueado: true }], ['POST', '/api/publico/apagar', { contatoId: contactB }],
    ['GET', `/api/publico/exportar?contato=${contactB}`]]) {
    assert.equal((await ask(viewerB, method, path, body)).status, 403, `${method} ${path}`);
  }
  assert.equal((await s.store.exportar(contactB)).contato.bloqueadoEm, null);

  // The owner still changes everything, inside an area too.
  assert.equal((await ask(owner, 'POST', '/api/publico/configurar', { agentId: agA, ativo: false, tetoDiarioUsd: 5 })).status, 200);
  assert.equal((await ask(owner, 'POST', '/api/publico/web-key', { agentId: agB })).status, 200);
});

test('invite: a new e-mail becomes a panel account with a one-time password link; the core holds it to this screen', async (t) => {
  const sent = [];
  const s = await setup(t, { mail: { enabled: () => true, send: async (m) => { sent.push(m); return { ok: true }; } } });
  const { ask, db, areas, owner, stranger, agA } = s;
  const { a } = await twoClients(s);
  const invite = (body) => ask(owner, 'POST', CLIENT_AREAS_PATH + '/member', { areaId: a.id, role: 'admin', ...body });

  const first = await invite({ email: 'New@C.test', sendEmail: true });
  assert.equal(first.status, 200);
  assert.equal(first.body.created, true);
  assert.match(first.body.link, /^https:\/\/panel\.example\/reset\?token=\w+/);
  assert.equal(first.body.emailed, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'new@c.test');
  assert.ok(sent[0].text.includes(first.body.link) && sent[0].subject.includes('Client A'));
  const invited = (await db.query(`SELECT id FROM mtr_harness.users WHERE email = 'new@c.test'`)).rows[0].id;
  assert.equal(await areas.isPanelAccount(invited), true);
  assert.equal((await ask(invited, 'GET', '/api/publico/agentes')).body.agentes[0].agentId, agA, 'the panel account sees its area');
  assert.equal((await ask(invited, 'GET', '/api/publico/agentes')).body.panelAccount, true);

  // While it has no password, inviting again gives a new link (no e-mail unless asked); once one is set, no more links.
  const again = await invite({ email: 'new@c.test' });
  assert.equal(again.body.created, false);
  assert.ok(again.body.link && again.body.link !== first.body.link);
  assert.equal(again.body.emailed, false);
  assert.equal(sent.length, 1);
  await db.query(`UPDATE mtr_harness.password_resets SET used_at = now() WHERE user_id = $1`, [invited]);
  assert.equal((await invite({ email: 'new@c.test' })).body.link, undefined);

  // An account that already exists joins as it is: no link, not held.
  const full = await invite({ email: 'stranger@x.test' });
  assert.equal(full.body.link, undefined);
  assert.equal(await areas.isPanelAccount(stranger), false);

  // The core's account scope, with the extension's rules.
  const scope = createAccountScope();
  scope.register(panelScope(areas));
  const as = (id) => async () => id && { id };
  for (const [method, path, verdict] of [
    ['GET', '/chats', { status: 302, location: '/public-support' }],
    ['POST', '/api/chat', { status: 404 }], ['POST', '/api/agent', { status: 404 }], ['GET', '/api/usage', { status: 404 }],
    ['POST', CLIENT_AREAS_PATH, { status: 404 }],
    ['GET', '/public-support', null], ['GET', '/api/publico/agentes', null], ['GET', METRICS_PATH, null], ['POST', '/api/public-support/texts/restore', null],
    ['POST', '/api/login', null], ['POST', '/api/reset', null], ['POST', '/api/logout', null],
  ]) assert.deepEqual(await scope.check(method, path, as(invited)), verdict, `${method} ${path}`);
  assert.equal(await scope.check('POST', '/api/chat', as(stranger)), null, 'a full account is not held');
  assert.equal(await scope.check('POST', '/api/chat', as(null)), null);
  // Where the sign-in screen sends each account (server.mjs /api/login → home).
  assert.equal(await scope.homeFor(invited), '/public-support');
  assert.equal(await scope.homeFor(stranger), null);
});

test('password link: the owner who created a panel account gets a new one-time link for it, logged; nobody else does', async (t) => {
  const s = await setup(t);
  const { ask, db, owner, stranger } = s;
  const { a } = await twoClients(s);
  await ask(owner, 'POST', CLIENT_AREAS_PATH + '/member', { areaId: a.id, email: 'new@c.test', role: 'viewer' });
  const invited = (await db.query(`SELECT id FROM mtr_harness.users WHERE email = 'new@c.test'`)).rows[0].id;
  await db.query(`UPDATE mtr_harness.password_resets SET used_at = now() WHERE user_id = $1`, [invited]);
  const members = (await ask(owner, 'GET', CLIENT_AREAS_PATH)).body.areas.find((x) => x.id === a.id).members;
  assert.deepEqual(members.map((m) => [m.email, m.panel]), [['admin@a.test', false], ['new@c.test', true]]);

  const link = (who, userId, areaId = a.id) => ask(who, 'POST', CLIENT_AREAS_PATH + '/password-link', { areaId, userId });
  const first = await link(owner, invited);
  assert.equal(first.status, 200);
  assert.match(first.body.link, /^https:\/\/panel\.example\/reset\?token=\w+/);
  assert.equal(first.body.linkHours, 24);
  const second = await link(owner, invited);
  const live = (await db.query(`SELECT token FROM mtr_harness.password_resets WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()`, [invited])).rows;
  assert.deepEqual(live.map((r) => r.token), [second.body.link.split('token=')[1]], 'only the newest link works');
  const log = (await ask(owner, 'GET', `${ACTIVITY_PATH}?agent=${s.agA}`)).body.lines.filter((l) => l.action === 'password_link');
  assert.deepEqual(log.map((l) => l.detail.email), ['new@c.test', 'new@c.test']);

  // A full account, the panel account itself, and another owner who added the same person: 404.
  assert.equal((await link(owner, s.adminA)).status, 404);
  assert.equal((await link(invited, invited)).status, 404);
  const other = (await ask(stranger, 'POST', CLIENT_AREAS_PATH, { name: 'Other' })).body;
  await ask(stranger, 'POST', CLIENT_AREAS_PATH + '/member', { areaId: other.id, email: 'new@c.test', role: 'viewer' });
  assert.equal((await link(stranger, invited, other.id)).status, 404);
});

test('account scope: with no panel account loaded, the core does not look the session up', async (t) => {
  const s = await setup(t);
  const scope = createAccountScope();
  scope.register(panelScope(s.areas));
  let lookups = 0;
  const user = async () => { lookups += 1; return { id: s.stranger }; };
  assert.equal(await scope.check('GET', '/chats', user), null);
  assert.equal(lookups, 1, 'checked until the list loads');
  assert.equal(await scope.check('GET', '/chats', user), null);
  assert.equal(lookups, 1);
});

test('metrics: an area\'s volume by channel and day, without page events, only to whoever reaches the assistant', async (t) => {
  const asked = [];
  const s = await setup(t, { ganchos: { async metricCards(q) {
    asked.push(q);
    if (q.days === 90) throw Error('plugin down');
    return [{ label: ' Orders ', value: 12, top: 'yes' }, { label: 'Top product', value: 'Sunscreen' }, { label: 'NaN', value: NaN },
      { label: 'Bag', value: 3, detail: ' 1 person ', top: true }, { label: 'Scan', steps: [{ label: 'Click', value: 4 }, { label: 'Result', value: 2 }] },
      { label: 'One step', steps: [{ label: 'Click', value: 4 }] }, { label: 'Text step', steps: [{ label: 'a', value: '4' }, { label: 'b', value: 2 }] },
      { label: 'Top', detail: '9 in all', columns: ['Product', 'Shown'], rows: [{ label: 'Gel', values: [5] }, { label: 'Toner', values: [2] }] },
      { label: 'Short row', columns: ['Product', 'Shown', 'Clicks'], rows: [{ label: 'Gel', values: [5] }] },
      { label: '', value: 1 }, { label: 'Object', value: {} }, ...Array.from({ length: 10 }, (_, i) => ({ label: 'n' + i, value: i }))];
  } } });
  const { ask, db, store, owner, adminA, viewerB, agA, agB } = s;
  await twoClients(s); // one WhatsApp contact each, with one message and its reply
  const web = await store.contato(agA, 'web', 'visitor-1');
  await store.registrar(web.id, [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' },
    { role: 'user', content: '[event: click]', event: { type: 'click', data: {} } }]);
  await store.registrar(web.id, [{ role: 'user', content: 'back again' }], 2); // same person, a second conversation
  const old = await store.contato(agA, 'whatsapp', '5511000000009');
  await store.registrar(old.id, [{ role: 'user', content: 'old' }]);
  await db.query(`UPDATE mtr_harness.public_contacts SET criado_em = now() - interval '40 days' WHERE id = $1`, [old.id]);
  await db.query(`UPDATE mtr_harness.public_messages SET criado_em = now() - interval '40 days' WHERE contact_id = $1`, [old.id]);

  const get = (who, agentId, days) => ask(who, 'GET', `${METRICS_PATH}?agent=${agentId}&days=${days}`);
  const month = await get(adminA, agA, 30);
  assert.equal(month.status, 200);
  assert.deepEqual(month.body.total, { people: 2, conversations: 3, received: 3, replies: 2 });
  assert.deepEqual(month.body.channels, { whatsapp: { people: 1, conversations: 1, received: 1, replies: 1 },
    web: { people: 1, conversations: 2, received: 2, replies: 1 } });
  assert.equal(month.body.daily.length, 30);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
  assert.deepEqual(month.body.daily.at(-1), { day: today, conversations: 3, received: 3, replies: 2 });
  assert.equal(month.body.daily.slice(0, -1).reduce((n, d) => n + d.conversations, 0), 0);
  assert.deepEqual(month.body.cards.slice(0, 6), [{ label: 'Orders', value: 12 }, { label: 'Top product', value: 'Sunscreen' },
    { label: 'Bag', value: 3, detail: '1 person', top: true }, { label: 'Scan', steps: [{ label: 'Click', value: 4 }, { label: 'Result', value: 2 }] },
    { label: 'Top', detail: '9 in all', columns: ['Product', 'Shown'], rows: [{ label: 'Gel', values: [5] }, { label: 'Toner', values: [2] }] },
    { label: 'n0', value: 0 }], 'the plugin\'s cards and funnels, without the malformed ones');
  assert.equal(month.body.cards.length, METRIC_CARDS_MAX);
  const { events, ...range } = asked[0];
  assert.deepEqual(range, { agentId: agA, days: 30, from: month.body.daily[0].day, to: today, language: 'en' });
  await ask(adminA, 'GET', `${METRICS_PATH}?agent=${agA}&days=30&lang=pt-br`);
  assert.equal(asked.at(-1).language, 'pt-BR', 'the cards come in the page\'s language');
  // One conversation's cards: for whoever can open it, with its assistant and contact.
  const conversation = (who) => ask(who, 'GET', `${METRICS_PATH}?contact=${web.id}&lang=es`);
  assert.equal((await conversation(adminA)).body.cards.length, METRIC_CARDS_MAX);
  assert.equal((await conversation(viewerB)).status, 404, 'another area\'s conversation');
  assert.equal((await conversation(owner)).status, 200);
  const { agentId, contactId, language, from } = asked.at(-1);
  assert.deepEqual({ agentId, contactId, language, from }, { agentId: agA, contactId: web.id, language: 'es', from: undefined });
  assert.deepEqual(await events.count({ kind: 'bag_add' }), { times: 0, people: 0 });
  const quarter = await get(owner, agA, 90);
  assert.deepEqual(quarter.body.total, { people: 3, conversations: 4, received: 4, replies: 2 });
  assert.equal(quarter.body.retentionDays, 90);
  assert.deepEqual(quarter.body.cards, [], 'a failing plugin leaves only the volume');

  assert.equal((await get(viewerB, agA, 30)).status, 404, 'another area');
  assert.equal((await get(viewerB, agB, 7)).body.total.conversations, 1, 'a viewer sees its own');
  assert.equal((await get(adminA, agA, 8)).status, 400);
  // Picked dates: the first and last day, an end after today counts as today.
  const day = (n) => new Date(Date.parse(today) - n * 86400000).toISOString().slice(0, 10);
  const picked = await ask(owner, 'GET', `${METRICS_PATH}?agent=${agA}&from=${day(45)}&to=${day(35)}`);
  assert.deepEqual([picked.body.total.conversations, picked.body.daily.length, picked.body.daily[0].day], [1, 11, day(45)], 'only the 40-day-old conversation');
  // The dashboard's latest conversations follow the period too.
  const latest = async (q) => (await ask(owner, 'GET', `/api/publico/contatos?agente=${agA}&limit=20${q}`)).body.contatos.map((c) => [c.id, c.mensagens]);
  assert.deepEqual(await latest(`&from=${day(45)}&to=${day(35)}`), [[old.id, 1]], 'only who had messages in the period');
  assert.ok(!(await latest('&days=7')).some(([id]) => id === old.id));
  assert.ok((await latest('')).some(([id]) => id === old.id), 'without a period, everyone');
  assert.equal((await ask(owner, 'GET', `/api/publico/contatos?agente=${agA}&days=8`)).status, 400);
  assert.equal((await ask(owner, 'GET', `${METRICS_PATH}?agent=${agA}&from=${day(2)}&to=2999-01-01`)).body.daily.length, 3);
  for (const bad of [`from=${day(1)}&to=${day(2)}`, `from=${day(400)}&to=${today}`, 'from=2026-02-30&to=2026-03-01', `from=${today}`])
    assert.equal((await ask(owner, 'GET', `${METRICS_PATH}?agent=${agA}&${bad}`)).status, 400, bad);
});

test('profile: the plugin reads each contact\'s notes into fields on the contact list; its technical notes and malformed fields stay out', async (t) => {
  const asked = [];
  let down = false;
  const s = await setup(t, { ganchos: { async contactProfiles(q) {
    asked.push(q);
    if (down) throw Error('plugin down');
    return Object.fromEntries(q.contacts.map((c) => [c.id, [{ label: ' Customer ', value: c.notes.kind === 'pro' ? 'Professional' : 'Home' },
      { label: 'Skin', value: c.notes.skin }, { label: 'Visits', value: 3 }, { label: '', value: 'x' }, { label: 'Object', value: {} }]]));
  } } });
  const { ask, store, owner, adminA, viewerB, agA, agB } = s;
  const { contactA, contactB } = await twoClients(s);
  await store.lembrar(contactA, 'kind', 'pro');
  await store.lembrar(contactA, 'skin', 'oily');
  await store.lembrar(contactA, 'search_1', 'internal');

  const list = await ask(adminA, 'GET', `/api/publico/contatos?agente=${agA}&lang=pt-br`);
  assert.deepEqual(list.body.contatos[0].profile, [{ label: 'Customer', value: 'Professional' }, { label: 'Skin', value: 'oily' }, { label: 'Visits', value: 3 }]);
  assert.ok(!JSON.stringify(list.body).includes('internal'), 'the notes themselves never reach the screen');
  assert.deepEqual(asked.at(-1), { agentId: agA, language: 'pt-BR', contacts: [{ id: contactA, notes: { kind: 'pro', search_1: 'internal', skin: 'oily' }, channel: 'whatsapp', address: '5511000000001' }] });
  assert.deepEqual((await ask(viewerB, 'GET', `/api/publico/contatos?agente=${agB}`)).body.contatos.map((c) => [c.id, c.profile]),
    [[contactB, [{ label: 'Customer', value: 'Home' }, { label: 'Visits', value: 3 }]]], 'a field without a value is left out');
  assert.equal((await ask(viewerB, 'GET', `/api/publico/contatos?agente=${agA}`)).status, 404);
  down = true;
  const without = await ask(owner, 'GET', `/api/publico/contatos?agente=${agA}`);
  assert.deepEqual(without.body.contatos.map((c) => [c.id, c.profile]), [[contactA, []]], 'a broken plugin leaves the list as it was');
});

test('profile filter and spreadsheet: a field\'s value, or one item of a list, picks the contacts; only who can edit downloads them, and it is logged', async (t) => {
  const s = await setup(t, { ganchos: { async contactProfiles(q) {
    return Object.fromEntries(q.contacts.map((c) => [c.id, [{ label: 'Skin', value: c.notes.skin }, { label: 'Concerns', value: c.notes.concerns?.split(',') }]]));
  } } });
  const { ask, store, db, areas, adminA, viewerB, agA, agB } = s;
  const { contactA } = await twoClients(s);
  const second = await s.contact(agA, '5511000000003');
  const third = await s.contact(agA, '5511000000004');
  await store.lembrar(contactA, 'skin', 'oily'); await store.lembrar(contactA, 'concerns', 'spots,acne');
  await store.lembrar(second, 'skin', 'dry'); await store.lembrar(second, 'concerns', 'acne');
  const ids = async (who, q) => (await ask(who, 'GET', `/api/publico/contatos?agente=${agA}${q}`)).body.contatos.map((c) => c.id);

  assert.deepEqual(await ids(adminA, ''), [third, second, contactA]);
  assert.deepEqual(await ids(adminA, '&field=Skin&value=oily'), [contactA]);
  assert.deepEqual(await ids(adminA, '&field=Concerns&value=acne'), [second, contactA]);
  assert.deepEqual(await ids(adminA, '&field=Concerns&value=acne&antes=' + encodeURIComponent((await store.contatosDoDono(s.owner, agA)).find((c) => c.id === second).ultimaEm.toISOString())), [contactA]);
  assert.deepEqual((await ask(adminA, 'GET', `${PROFILES_PATH}?agent=${agA}`)).body.fields, [
    { label: 'Skin', values: [{ value: 'dry', count: 1 }, { value: 'oily', count: 1 }] },
    { label: 'Concerns', values: [{ value: 'acne', count: 2 }, { value: 'spots', count: 1 }] }]);

  const csv = await ask(adminA, 'GET', `${PROFILES_CSV_PATH}?agent=${agA}&field=Concerns&value=acne`);
  assert.equal(csv.status, 200);
  assert.deepEqual(csv.body.replace(/^\ufeff/, '').trim().split('\r\n').map((l) => l.split('","').at(0) + '|' + l.split('","').slice(-2).join('|')), [
    '"contact|Skin|Concerns"', '"5511000000003|dry|acne"', '"5511000000001|oily|spots, acne"']);
  assert.deepEqual((await db.query(`SELECT action, detail FROM mtr_harness.public_support_activity WHERE action = 'profiles_exported'`)).rows,
    [{ action: 'profiles_exported', detail: { rows: 2, filtered: true } }]);
  assert.equal((await ask(viewerB, 'GET', `${PROFILES_CSV_PATH}?agent=${agB}`)).status, 403, 'a viewer reads the list but downloads nothing');
  assert.equal((await ask(viewerB, 'GET', `${PROFILES_PATH}?agent=${agB}`)).status, 200);
  assert.equal((await ask(viewerB, 'GET', `${PROFILES_PATH}?agent=${agB}`)).body.numbers, undefined, 'no extra number, no number filter');
  assert.equal((await ask(viewerB, 'GET', `${PROFILES_PATH}?agent=${agA}`)).status, 404);
  assert.ok([PROFILES_PATH, PROFILES_CSV_PATH].every((p) => panelScope(areas).api('GET', p)), 'a panel account reaches both');
});

test('date filter: the list, its next page, the profile filter and the spreadsheet keep only who had messages in the period', async (t) => {
  const s = await setup(t, { ganchos: { async contactProfiles(q) { return Object.fromEntries(q.contacts.map((c) => [c.id, [{ label: 'Skin', value: c.notes.skin }]])); } } });
  const { ask, store, db, adminA, agA } = s;
  const { contactA } = await twoClients(s);
  const second = await s.contact(agA, '5511000000003');
  const age = async (id, days) => {
    await db.query(`UPDATE mtr_harness.public_messages SET criado_em = now() - $2 * interval '1 day' WHERE contact_id = $1`, [id, days]);
    await db.query(`UPDATE mtr_harness.public_contacts SET ultima_em = now() - $2 * interval '1 day' WHERE id = $1`, [id, days]);
  };
  await age(contactA, 40); await age(second, 38);
  // The first one wrote again today, and a third only today.
  assert.equal(await s.contact(agA, '5511000000001'), contactA);
  const third = await s.contact(agA, '5511000000004');
  await store.lembrar(contactA, 'skin', 'oily'); await store.lembrar(third, 'skin', 'oily');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
  const day = (n) => new Date(Date.parse(today) - n * 86400000).toISOString().slice(0, 10);
  const then = `&from=${day(45)}&to=${day(35)}`;
  const list = async (q) => (await ask(adminA, 'GET', `/api/publico/contatos?agente=${agA}${q}`)).body.contatos;
  const ids = async (q) => (await list(q)).map((c) => c.id);

  assert.deepEqual(await ids(''), [third, contactA, second]);
  const [first] = await list(then);
  assert.deepEqual(await ids(then), [second, contactA], 'by the last message in the period');
  // The next page starts from the period's last message, not from today's.
  assert.deepEqual(await ids(`${then}&antes=${encodeURIComponent(new Date(first.ultimaEm).toISOString())}`), [contactA]);
  assert.deepEqual(await ids(`${then}&field=Skin&value=oily`), [contactA], 'with the profile filter');
  assert.deepEqual(await ids(`&from=${day(1)}&to=${today}&field=Skin&value=oily`), [third, contactA]);
  assert.equal((await ask(adminA, 'GET', `/api/publico/contatos?agente=${agA}&field=Skin&value=oily&from=${day(400)}&to=${today}`)).status, 400);

  const csv = await ask(adminA, 'GET', `${PROFILES_CSV_PATH}?agent=${agA}${then}`);
  assert.deepEqual(csv.body.replace(/^\ufeff/, '').trim().split('\r\n').map((l) => l.split('","').at(0)), ['"contact', '"5511000000003', '"5511000000001']);
  assert.deepEqual((await db.query(`SELECT detail FROM mtr_harness.public_support_activity WHERE action = 'profiles_exported'`)).rows, [{ detail: { rows: 2, filtered: true } }]);
  assert.equal((await ask(adminA, 'GET', `${PROFILES_CSV_PATH}?agent=${agA}&from=${day(1)}`)).status, 400);
});

test('phone filter: the list keeps one WhatsApp number\'s contact, typed with or without the country code, the ninth digit and punctuation', async (t) => {
  const s = await setup(t);
  const { ask, adminA, agA } = s;
  const { contactA } = await twoClients(s);
  const second = await s.contact(agA, '5511900000003');
  const ids = async (q) => (await ask(adminA, 'GET', `/api/publico/contatos?agente=${agA}${q}`)).body.contatos.map((c) => c.id);

  assert.deepEqual(await ids(''), [second, contactA]);
  assert.deepEqual(await ids('&phone=5511900000003'), [second]);
  assert.deepEqual(await ids('&phone=' + encodeURIComponent('(11) 90000-0003')), [second], 'without the country code, with punctuation');
  assert.deepEqual(await ids('&phone=551100000003'), [second], 'without the ninth digit');
  assert.deepEqual(await ids('&phone=5511900000003&days=7'), [second], 'with the period');
  assert.deepEqual(await ids('&phone=5511999999999'), [], 'a number nobody wrote from');
  assert.deepEqual(await ids('&phone=abc'), [second, contactA], 'no digits: no filter');
  const csv = await ask(adminA, 'GET', `${PROFILES_CSV_PATH}?agent=${agA}&phone=5511900000003`);
  assert.deepEqual(csv.body.replace(/^\ufeff/, '').trim().split('\r\n').map((l) => l.split('","').at(0)), ['"contact', '"5511900000003']);
});

test('number filter: with extra WhatsApp numbers, the list keeps only who wrote to one of them and names it on the row', async (t) => {
  const STORE = '700000000000001', GONE = '700000000000002';
  const s = await setup(t, { numbers: async () => [{ phoneId: STORE, label: 'Store 1' }],
    ganchos: { async contactProfiles(q) { return Object.fromEntries(q.contacts.map((c) => [c.id, [{ label: 'Skin', value: c.notes.skin }]])); } } });
  const { ask, store, adminA, agA } = s;
  const { contactA } = await twoClients(s);
  const second = await s.contact(agA, '5511000000003', STORE);
  const third = await s.contact(agA, '5511000000004', GONE);
  await store.lembrar(contactA, 'skin', 'oily'); await store.lembrar(second, 'skin', 'oily');
  const list = async (q) => (await ask(adminA, 'GET', `/api/publico/contatos?agente=${agA}${q}`)).body.contatos;
  const ids = async (q) => (await list(q)).map((c) => c.id);

  assert.deepEqual(await ids(''), [third, second, contactA]);
  assert.deepEqual(await ids('&number=' + STORE), [second]);
  assert.deepEqual(await ids('&number=own'), [contactA], 'the installation\'s number: who wrote to no extra one');
  assert.deepEqual(await ids('&number=' + STORE + '&days=7'), [second]);
  assert.deepEqual(await ids('&field=Skin&value=oily'), [second, contactA]);
  assert.deepEqual(await ids('&field=Skin&value=oily&number=own'), [contactA]);
  assert.deepEqual(await ids('&number=x'), [third, second, contactA], 'not a number id: no filter');
  assert.deepEqual((await list('')).map((c) => [c.numberLabel ?? null, 'waNumber' in c]), [[null, false], ['Store 1', false], [null, false]],
    'a number no longer registered has no name to show');
  assert.deepEqual((await ask(adminA, 'GET', `${PROFILES_PATH}?agent=${agA}`)).body.numbers, [{ id: STORE, label: 'Store 1' }]);
  const csv = await ask(adminA, 'GET', `${PROFILES_CSV_PATH}?agent=${agA}&number=${STORE}`);
  assert.deepEqual(csv.body.replace(/^\ufeff/, '').trim().split('\r\n').map((l) => l.split('","').at(0)), ['"contact', '"5511000000003']);
});

test('contact names: the plugin names a contact from its notes; the list shows it, filters by it and puts it in the spreadsheet; without a plugin name, the WhatsApp profile name; a tag beside the name', async (t) => {
  let down = false; const asked = [];
  const s = await setup(t, { ganchos: { async contactNames(q) {
    if (down) throw Error('plugin down');
    asked.push(...q.contacts.map((c) => [c.address, c.profileName ?? null]));
    return Object.fromEntries(q.contacts.map((c) => [c.id, c.notes.tag ? { name: c.notes.email, tag: c.notes.tag } : c.notes.email]));
  } } });
  const { ask, store, owner, adminA, agA } = s;
  const { contactA } = await twoClients(s);
  const second = await s.contact(agA, '5511000000003');
  const third = await s.contact(agA, '5511000000004', undefined, '  Ana   Lima ');
  await store.lembrar(contactA, 'email', 'person@example.com');
  await store.lembrar(second, 'tag', 'not in the CRM');
  const list = async (q = '') => (await ask(adminA, 'GET', `/api/publico/contatos?agente=${agA}${q}`)).body.contatos.map((c) => [c.id, c.name ?? null, c.tag ?? null]);

  assert.deepEqual(await list(), [[third, 'Ana Lima', null], [second, null, 'not in the CRM'], [contactA, 'person@example.com', null]]);
  assert.deepEqual(asked.sort(), [['5511000000001', null], ['5511000000003', null], ['5511000000004', 'Ana Lima']], 'the plugin gets the profile name too');
  assert.deepEqual(await list('&named=1'), [[third, 'Ana Lima', null], [contactA, 'person@example.com', null]]);
  assert.equal((await ask(adminA, 'GET', `${PROFILES_PATH}?agent=${agA}`)).body.named, 2);
  const csv = (await ask(adminA, 'GET', `${PROFILES_CSV_PATH}?agent=${agA}&named=1`)).body.replace(/^\ufeff/, '').trim().split('\r\n');
  assert.deepEqual(csv.map((l) => l.split(',').slice(0, 2).join('|')), ['"contact"|"name"', '"5511000000004"|"Ana Lima"', '"5511000000001"|"person@example.com"']);
  // The profile name follows the person's profile: a message with a new one replaces it, one without keeps it.
  await s.contact(agA, '5511000000004', undefined, 'Ana L.');
  assert.deepEqual((await list()).find(([id]) => id === third), [third, 'Ana L.', null]);
  await s.contact(agA, '5511000000004');
  assert.deepEqual((await list()).find(([id]) => id === third), [third, 'Ana L.', null]);
  await store.lembrar(third, 'email', 'ana@example.com');
  assert.deepEqual((await list()).find(([id]) => id === third), [third, 'ana@example.com', null], 'the plugin\'s name comes first');
  down = true;
  assert.deepEqual(await list(), [[third, 'Ana L.', null], [second, null, null], [contactA, null, null]], 'a broken plugin leaves the list as it was, profile names included');
  assert.equal((await ask(owner, 'GET', `${PROFILES_PATH}?agent=${agA}`)).body.named, 1);
});

test('access log: only the owner reads it, a member\'s sign-in is one line per session; never what was said', async (t) => {
  const s = await setup(t);
  const { ask, owner, adminA, viewerB, agA, agB } = s;
  const { contactA } = await twoClients(s);
  await ask(owner, 'GET', `/api/publico/conversa?contato=${contactA}`);
  await ask(owner, 'GET', `/api/publico/conversa?contato=${contactA}&antes=999999`);
  await ask(adminA, 'GET', `/api/publico/exportar?contato=${contactA}`);
  await ask(adminA, 'POST', AGENT_TEXTS_PATH, { agentId: agA, kind: 'written', content: 'a secret greeting' });
  const firstSession = new Date(Date.now() - 60_000).toISOString();
  for (let i = 0; i < 2; i++) await ask({ id: adminA, session_started_at: firstSession }, 'GET', '/api/publico/agentes');
  await ask(owner, 'GET', '/api/publico/agentes');

  const log = async (who, agentId) => ask(who, 'GET', `${ACTIVITY_PATH}?agent=${agentId}`);
  const all = (await log(owner, agB)).body.lines;
  assert.deepEqual(all.map((l) => [l.action, l.actor, l.area]), [
    ['panel_signed_in', 'admin@a.test', 'Client A'],
    ['text_changed', 'admin@a.test', 'Client A'], ['contact_exported', 'admin@a.test', 'Client A'],
    ['conversation_opened', 'owner@x.test', 'Client A'],
    ['member_invited', 'owner@x.test', 'Client B'], ['member_invited', 'owner@x.test', 'Client A'],
    ['assistant_added', 'owner@x.test', 'Client B'], ['assistant_added', 'owner@x.test', 'Client A'],
    ['area_created', 'owner@x.test', 'Client B'], ['area_created', 'owner@x.test', 'Client A'],
  ], 'a paged read is not a new opening, a second load in the same session is not a new sign-in, the owner\'s own is not logged');
  assert.deepEqual(all[1].detail, { kind: 'written' });
  assert.deepEqual(all.find((l) => l.area === 'Client B' && l.action === 'member_invited').detail, { email: 'viewer@b.test', role: 'viewer' });
  assert.equal(JSON.stringify(all).includes('secret') || JSON.stringify(all).includes('oi'), false, 'no text or message in the log');

  await new Promise((r) => setTimeout(r, 5));
  await ask({ id: adminA, session_started_at: new Date().toISOString() }, 'GET', '/api/publico/agentes');
  assert.equal((await log(owner, agA)).body.lines.filter((l) => l.action === 'panel_signed_in').length, 2, 'a new session is a new line');

  assert.equal((await log(adminA, agA)).status, 403);
  assert.equal((await log(adminA, agB)).status, 404);
  assert.equal((await log(viewerB, agB)).status, 403);
  assert.equal((await log(s.stranger, agA)).status, 404);
});

test('themes: the owner gives an area one of the themes found; its people get it with the assistant, nobody else can set it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'themes-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'themes'));
  for (const n of ['client-a.css', 'Bad.css', '..css', 'notes.txt']) fs.writeFileSync(path.join(dir, 'themes', n), '');
  assert.deepEqual(listThemes([dir, path.join(dir, 'missing')]), ['client-a']);

  const s = await setup(t);
  const { ask, owner, adminA, viewerB } = s;
  const { a } = await twoClients(s);
  const setTheme = (who, areaId, theme) => ask(who, 'POST', CLIENT_AREAS_PATH + '/theme', { areaId, theme });
  assert.deepEqual((await ask(owner, 'GET', CLIENT_AREAS_PATH)).body.themes, ['client-a']);
  assert.equal((await setTheme(owner, a.id, '../x')).status, 400, 'only a theme found now');
  assert.equal((await setTheme(adminA, a.id, 'client-a')).status, 404, 'a member cannot change the look');
  assert.equal((await setTheme(s.stranger, a.id, 'client-a')).status, 404);
  assert.equal((await setTheme(owner, a.id, 'client-a')).status, 200);

  assert.deepEqual((await ask(adminA, 'GET', '/api/publico/agentes')).body.agentes.map((x) => x.areaTheme), ['client-a']);
  assert.deepEqual((await ask(viewerB, 'GET', '/api/publico/agentes')).body.agentes.map((x) => x.areaTheme), [null], 'another area keeps the default');
  assert.deepEqual((await ask(owner, 'GET', '/api/publico/agentes')).body.agentes.map((x) => [x.nome, x.areaTheme]), [['A', 'client-a'], ['B', null], ['Own', null]]);
  assert.equal((await ask(owner, 'GET', CLIENT_AREAS_PATH)).body.areas.find((x) => x.id === a.id).theme, 'client-a');

  assert.equal((await setTheme(owner, a.id, null)).status, 200);
  assert.deepEqual((await ask(adminA, 'GET', '/api/publico/agentes')).body.agentes.map((x) => x.areaTheme), [null]);
  const lines = (await ask(owner, 'GET', `${ACTIVITY_PATH}?agent=${s.agA}`)).body.lines.filter((l) => l.action === 'theme_changed');
  assert.deepEqual(lines.map((l) => [l.area, l.detail]), [['Client A', { theme: null }], ['Client A', { theme: 'client-a' }]]);
});
