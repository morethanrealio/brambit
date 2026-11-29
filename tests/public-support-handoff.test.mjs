// A person takes a contact's conversation over from the assistant: real database
// (PGlite), the real turn and the real owner routes; only the model is fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { PGlite } from '@electric-sql/pglite';

process.env.VAULT_KEY = randomBytes(32).toString('base64');
const { createPublicoStore, createAtendimentoPublico } = await import('../web/extensions/public-support/public-support.mjs');
const { registrarRotasDoDono } = await import('../web/extensions/public-support/public-support-owner.mjs');
const { createRotas } = await import('../web/routes.mjs');
const { createPublicWebStore } = await import('../web/extensions/public-support/public-web.mjs');
const { createHandoffStore, asModelHistory, HANDOFF_PATH, REPLY_PATH, REPLY_MAX, HANDOFF_IDLE_HOURS, PERSON_NOTE, PERSON_INSTRUCTION } = await import('../web/extensions/public-support/public-support-handoff.mjs');

// owner, admin and viewer reach the assistant (the last two as members of its client area); stranger doesn't.
async function setup(t, config = {}) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`CREATE SCHEMA mtr_harness;
    CREATE TABLE mtr_harness.users(id uuid PRIMARY KEY);
    CREATE TABLE mtr_harness.agents(id uuid PRIMARY KEY, user_id uuid REFERENCES mtr_harness.users(id) ON DELETE CASCADE,
      name text, instructions text, profile text, summary text, archived_at timestamptz);
    CREATE TABLE mtr_harness.usage_events(id bigserial PRIMARY KEY, ts timestamptz DEFAULT now(), agent_id uuid, kind text, cost_usd numeric(12,6));`);
  const [owner, admin, viewer, stranger, agent] = [1, 2, 3, 4, 5].map(() => randomUUID());
  for (const id of [owner, admin, viewer, stranger]) await db.query('INSERT INTO mtr_harness.users VALUES ($1)', [id]);
  await db.query(`INSERT INTO mtr_harness.agents VALUES ($1,$2,'Lia',null,null,null,null)`, [agent, owner]);
  let queue = Promise.resolve();
  const query = (sql, v) => (v ? db.query(sql, v) : db.exec(sql));
  const pool = { query, async connect() { const before = queue; let free; queue = new Promise((r) => { free = r; }); await before; return { query, release: free }; } };
  const store = createPublicoStore(pool); await store.init(); await store.init();
  await store.configurar(agent, owner, { ativo: true, ...config });
  const calls = [], systems = [];
  const provider = () => ({ name: 'fake', async complete(input) {
    calls.push(structuredClone(input.messages)); systems.push(input.system);
    return { stop: 'end', text: 'reply ' + calls.length, usage: { in: 1, out: 1 } };
  } });
  const { turno } = createAtendimentoPublico({ store, makeProvider: provider, recordUsage: async () => {}, saldo: async () => ({ over: false }), agora: () => 'now', log: { error() {}, info() {} } });
  // waNumber: the extra number the contact wrote to (null = the installation's).
  const says = (mensagem, endereco = '5511000000001', canal = 'whatsapp', waNumber) => turno({ agentId: agent, canal, endereco, mensagem, ...(waNumber === undefined ? {} : { waNumber }) });
  const roles = { [owner]: 'owner', [admin]: 'admin', [viewer]: 'viewer' };
  const access = async (userId) => (roles[userId] ? { ownerId: owner, role: roles[userId] } : null);
  const areas = { contactAccess: access, agentAccess: async (userId, agentId) => { const a = await access(userId); return a && { ...a, agentId }; } };
  const activity = [];
  const rotas = createRotas();
  const send = (res, status, body) => Object.assign(res, { status, body });
  // The installation's number: wa.sent = what left on it; wa.fail = the error the next send throws.
  // wa.numbers = the extra numbers registered ({ phoneId: { agentId, token } }).
  const wa = { on: true, sent: [], fail: null, numbers: {} };
  const whatsappReply = { enabled: () => wa.on, windowMs: 24 * 3600_000, async send(to, text, ident) {
    if (wa.fail) { const e = wa.fail; wa.fail = null; throw e; }
    wa.sent.push([to, text, ident]);
  }, number: (phoneId, agentId) => (wa.numbers[phoneId]?.agentId === agentId ? { phoneId, token: wa.numbers[phoneId].token } : null) };
  const webStore = createPublicWebStore(pool);
  registrarRotasDoDono({ rotas, store, webStore, send, fail: (res, st, msg, e) => { if (st === 500) throw e; return send(res, st, { error: msg }); }, tooManyRequests: () => false, agenteDoNumero: () => agent,
    areas, activity: { record: async (line) => activity.push([line.actorId, line.action]) }, handoff: createHandoffStore(pool), whatsappReply });
  const names = { [owner]: 'Olga', [admin]: 'Ana Admin' };
  const ask = async (who, method, path, body) => {
    const req = Readable.from(body ? [JSON.stringify(body)] : []); req.method = method;
    const res = { setHeader() {} };
    await rotas.atender(req, res, new URL('http://x' + path), { currentUser: async () => ({ id: who, name: names[who], email: 'someone@example.com' }) });
    return res;
  };
  const contacts = async () => (await ask(owner, 'GET', `/api/publico/contatos?agente=${agent}`)).body.contatos;
  const conversation = async (contactId) => (await ask(owner, 'GET', `/api/publico/conversa?contato=${contactId}`)).body.mensagens.map((m) => [m.role, m.content]);
  return { db, store, webStore, owner, admin, viewer, stranger, agent, calls, systems, says, ask, activity, contacts, conversation, wa };
}

test('handoff: while a person holds the conversation the contact is recorded and the assistant is silent; handed back, it reads what was said', async (t) => {
  const { owner, admin, calls, says, ask, activity, contacts, conversation } = await setup(t, { limitePorHora: 3 });
  const { contatoId: contactId } = await says('hello');
  assert.equal(calls.length, 1);
  const taken = await ask(admin, 'POST', HANDOFF_PATH, { contactId, held: true });
  assert.deepEqual([taken.status, taken.body.held.by, taken.body.held.byId], [200, 'Ana Admin', admin]);
  assert.deepEqual((await contacts()).map((c) => [c.held.by, c.held.byId]), [['Ana Admin', admin]]);
  for (const text of ['is anyone there?', 'I need help with my order', 'it is late']) {
    const r = await says(text);
    assert.deepEqual([r.text, r.motivo, r.contatoId], [null, 'held', contactId]);
  }
  assert.equal(calls.length, 1, 'the model was called for a held contact');
  assert.deepEqual(await conversation(contactId), [['user', 'hello'], ['assistant', 'reply 1'],
    ['user', 'is anyone there?'], ['user', 'I need help with my order'], ['user', 'it is late']]);
  // Another contact of the same assistant is still answered.
  assert.equal((await says('hi', '5511000000002')).text, 'reply 2');
  // Taking over what someone else holds passes it on; handing back twice is one release.
  assert.equal((await ask(owner, 'POST', HANDOFF_PATH, { contactId, held: true })).body.held.by, 'Olga');
  assert.deepEqual((await ask(owner, 'POST', HANDOFF_PATH, { contactId, held: false })).body, { ok: true, held: null });
  await ask(owner, 'POST', HANDOFF_PATH, { contactId, held: false });
  assert.deepEqual(activity.filter(([, action]) => action.startsWith('conversation_t') || action.startsWith('conversation_r')),
    [[admin, 'conversation_taken'], [owner, 'conversation_taken'], [owner, 'conversation_released']]);
  assert.equal((await contacts()).find((c) => c.id === contactId).held, undefined);
  // What the contact wrote meanwhile doesn't count against their hourly limit (3) and the model reads it.
  const back = await says('thanks');
  assert.equal(back.text, 'reply 3');
  // As turns that alternate: what nobody answered goes with the message that arrives now.
  assert.deepEqual(calls.at(-1), [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'reply 1' },
    { role: 'user', content: 'is anyone there?\n\nI need help with my order\n\nit is late\n\nthanks\n\n(Contexto do sistema: agora é now.)' }]);
});

test('handoff: only who can change the assistant takes over; a blocked contact is not taken; a forgotten one goes back to the assistant', async (t) => {
  const { db, store, owner, viewer, stranger, calls, says, ask, contacts } = await setup(t);
  const { contatoId: contactId } = await says('hello');
  assert.equal((await ask(viewer, 'POST', HANDOFF_PATH, { contactId, held: true })).status, 403);
  assert.equal((await ask(stranger, 'POST', HANDOFF_PATH, { contactId, held: true })).status, 404);
  assert.equal((await ask(owner, 'POST', HANDOFF_PATH, { contactId: randomUUID(), held: true })).status, 404);
  assert.equal((await ask(owner, 'POST', HANDOFF_PATH, { contactId, held: 'yes' })).status, 400);
  assert.equal((await contacts())[0].held, undefined);
  await store.bloquear(contactId, true);
  assert.deepEqual([(await ask(owner, 'POST', HANDOFF_PATH, { contactId, held: true })).status, (await contacts())[0].held], [409, undefined]);
  await store.bloquear(contactId, false);
  assert.equal((await ask(owner, 'POST', HANDOFF_PATH, { contactId, held: true })).status, 200);
  assert.equal((await says('still there?')).motivo, 'held');
  // The contact's own commands still work while held.
  assert.equal((await says('parar')).motivo, 'parado');
  assert.equal((await says('voltar')).motivo, 'voltou');
  await db.query(`UPDATE mtr_harness.public_contacts SET held_active_at = now() - interval '${HANDOFF_IDLE_HOURS} hours' WHERE id = $1`, [contactId]);
  assert.equal((await contacts())[0].held, undefined);
  assert.equal((await says('hello again')).text, 'reply 2');
  assert.equal(calls.length, 2);
});

test('handoff: what the person writes leaves on the contact\'s channel, stays in the conversation under their name, and the assistant reads it when it gets the conversation back', async (t) => {
  const { webStore, owner, admin, agent, calls, systems, says, ask, activity, wa, contacts } = await setup(t);
  const { contatoId: contactId } = await says('hello');
  await ask(admin, 'POST', HANDOFF_PATH, { contactId, held: true });
  await says('is anyone there?');
  const first = await ask(admin, 'POST', REPLY_PATH, { contactId, text: '  Hi, Ana here. Your order ships today.  ' });
  assert.deepEqual([first.status, first.body.message.role, first.body.message.content, first.body.message.by], [200, 'assistant', 'Hi, Ana here. Your order ships today.', 'Ana Admin']);
  assert.deepEqual(wa.sent, [['5511000000001', 'Hi, Ana here. Your order ships today.', { userId: owner, agentId: agent }]]);
  await says('great, thanks');
  assert.equal((await ask(owner, 'POST', REPLY_PATH, { contactId, text: 'You are welcome.' })).status, 200);
  assert.equal(calls.length, 1, 'the model was called for a held contact');
  const opened = () => activity.filter(([, action]) => action === 'conversation_opened').length;
  const all = (await ask(owner, 'GET', `/api/publico/conversa?contato=${contactId}`)).body.mensagens;
  assert.deepEqual(all.map((m) => [m.role, m.content, m.by]), [['user', 'hello', undefined], ['assistant', 'reply 1', undefined], ['user', 'is anyone there?', undefined],
    ['assistant', 'Hi, Ana here. Your order ships today.', 'Ana Admin'], ['user', 'great, thanks', undefined], ['assistant', 'You are welcome.', 'Olga']]);
  // The open conversation asks only for what arrived since, and that is not another opening in the access log.
  const before = opened();
  const { mensagens: since, held } = (await ask(owner, 'GET', `/api/publico/conversa?contato=${contactId}&after=${first.body.message.id}`)).body;
  assert.deepEqual([since.map((m) => m.content), opened()], [['great, thanks', 'You are welcome.'], before]);
  // The screen follows who holds it, and the list says who wrote last.
  assert.deepEqual([held.byId, held.by, (await contacts())[0].lastMessage], [admin, 'Ana Admin', { role: 'assistant', text: 'You are welcome.', by: 'Olga' }]);
  assert.deepEqual(activity.filter(([, action]) => action === 'reply_sent'), [[admin, 'reply_sent'], [owner, 'reply_sent']]);
  // The export says a person wrote it, without their name.
  const exported = (await ask(owner, 'GET', `/api/publico/exportar?contato=${contactId}`)).body;
  assert.deepEqual(exported.mensagens.filter((m) => m.fromPerson).map((m) => m.content), ['Hi, Ana here. Your order ships today.', 'You are welcome.']);
  assert.ok(!JSON.stringify(exported).includes('Ana Admin'));
  await ask(owner, 'POST', HANDOFF_PATH, { contactId, held: false });
  assert.equal((await ask(owner, 'GET', `/api/publico/conversa?contato=${contactId}&after=${first.body.message.id}`)).body.held, null);
  assert.equal((await says('one more thing')).text, 'reply 2');
  assert.deepEqual(calls.at(-1), [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'reply 1' }, { role: 'user', content: 'is anyone there?' },
    { role: 'assistant', content: `${PERSON_NOTE}\nHi, Ana here. Your order ships today.` }, { role: 'user', content: 'great, thanks' },
    { role: 'assistant', content: `${PERSON_NOTE}\nYou are welcome.` }, { role: 'user', content: 'one more thing\n\n(Contexto do sistema: agora é now.)' }]);
  assert.deepEqual(systems.map((x) => x.includes(PERSON_INSTRUCTION)), [false, true]);
  // On the web nothing is pushed: the visitor's page reads the reply from the conversation.
  const visitor = 'browser:0123456789abcdef';
  const web = await says('hi from the site', visitor, 'web');
  await ask(owner, 'POST', HANDOFF_PATH, { contactId: web.contatoId, held: true });
  assert.equal((await ask(owner, 'POST', REPLY_PATH, { contactId: web.contatoId, text: 'A person here now.' })).status, 200);
  assert.equal(wa.sent.length, 2);
  assert.deepEqual((await webStore.history(agent, visitor)).map((m) => [m.role, m.text]).at(-1), ['assistant', 'A person here now.']);
});

test('handoff: the reply to a contact that wrote to an extra number leaves through that number while it is registered', async (t) => {
  const { owner, agent, says, ask, wa } = await setup(t);
  const SHOP = '20002', ident = { userId: owner, agentId: agent };
  wa.numbers[SHOP] = { agentId: agent, token: 'shop-token' };
  const { contatoId: contactId } = await says('hello', '5511000000001', 'whatsapp', SHOP);
  await ask(owner, 'POST', HANDOFF_PATH, { contactId, held: true });
  const reply = async (text) => (await ask(owner, 'POST', REPLY_PATH, { contactId, text })).status;
  assert.equal(await reply('From the shop.'), 200);
  // No longer this assistant's, then no longer registered: nothing leaves through another number.
  wa.numbers[SHOP].agentId = randomUUID();
  assert.equal(await reply('Lost.'), 409);
  delete wa.numbers[SHOP];
  assert.equal(await reply('Lost.'), 409);
  // The contact writes to the installation's number: the reply follows it there.
  await says('are you there?', '5511000000001', 'whatsapp', null);
  assert.equal(await reply('Here.'), 200);
  assert.deepEqual(wa.sent, [['5511000000001', 'From the shop.', { ...ident, number: { phoneId: SHOP, token: 'shop-token' } }], ['5511000000001', 'Here.', ident]]);
});

test('handoff: a reply is refused unless the contact is held by someone who can change the assistant and, on WhatsApp, wrote within the window', async (t) => {
  const { db, store, owner, viewer, stranger, says, ask, conversation, wa } = await setup(t);
  const { contatoId: contactId } = await says('hello');
  const reply = async (who, text = 'hi') => { const r = await ask(who, 'POST', REPLY_PATH, { contactId, text }); return [r.status, r.body.error ?? r.body.partial ?? null]; };
  assert.deepEqual(await reply(owner), [409, 'not_held']);
  await ask(owner, 'POST', HANDOFF_PATH, { contactId, held: true });
  assert.deepEqual([await reply(viewer), (await ask(stranger, 'POST', REPLY_PATH, { contactId, text: 'hi' })).status], [[403, 'forbidden'], 404]);
  assert.deepEqual([await reply(owner, '   '), await reply(owner, 'x'.repeat(REPLY_MAX + 1)), await reply(owner, 7)], [[400, 'text_invalid'], [400, 'text_invalid'], [400, 'text_invalid']]);
  // The contact last wrote more than the window ago: Meta would take the text and drop it.
  await db.query(`UPDATE mtr_harness.public_messages SET criado_em = now() - interval '25 hours' WHERE contact_id = $1`, [contactId]);
  assert.deepEqual(await reply(owner), [409, 'window_closed']);
  await says('are you there?');
  wa.on = false;
  assert.deepEqual(await reply(owner), [409, 'channel_unavailable']);
  wa.on = true;
  wa.fail = new Error('graph down');
  assert.deepEqual(await reply(owner), [502, 'not_delivered']);
  assert.deepEqual([wa.sent, await conversation(contactId)], [[], [['user', 'hello'], ['assistant', 'reply 1'], ['user', 'are you there?']]]);
  // A long text that left in part was read by the contact, so it is recorded.
  wa.fail = Object.assign(new Error('second part failed'), { wamids: ['wamid.1'] });
  assert.deepEqual(await reply(owner, 'a long one'), [200, true]);
  assert.deepEqual((await conversation(contactId)).at(-1), ['assistant', 'a long one']);
  // Writing counts as acting on it: the day without the person starts again.
  await db.query(`UPDATE mtr_harness.public_contacts SET held_active_at = now() - interval '${HANDOFF_IDLE_HOURS - 1} hours' WHERE id = $1`, [contactId]);
  assert.deepEqual(await reply(owner), [200, null]);
  assert.equal((await db.query(`SELECT held_active_at > now() - interval '1 minute' AS fresh FROM mtr_harness.public_contacts WHERE id = $1`, [contactId])).rows[0].fresh, true);
  assert.equal((await says('parar')).motivo, 'parado');
  assert.deepEqual(await reply(owner), [409, 'contact_stopped']);
  assert.equal((await says('voltar')).motivo, 'voltou');
  await ask(owner, 'POST', HANDOFF_PATH, { contactId, held: false });
  assert.deepEqual(await reply(owner), [409, 'not_held']);
});

test('handoff: the model takes a conversation only the assistant answered as it is, and one cut at a person\'s message starts at the contact', () => {
  const plain = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }];
  assert.deepEqual(asModelHistory(plain), { history: plain, pending: null, person: false });
  assert.deepEqual(asModelHistory([{ role: 'assistant', content: 'x', person: true }, { role: 'assistant', content: 'y', person: true }, { role: 'user', content: 'c' }]),
    { history: [], pending: 'c', person: true });
});
