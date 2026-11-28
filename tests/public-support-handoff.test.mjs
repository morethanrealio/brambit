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
const { createHandoffStore, HANDOFF_PATH, HANDOFF_IDLE_HOURS } = await import('../web/extensions/public-support/public-support-handoff.mjs');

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
  const calls = [];
  const provider = () => ({ name: 'fake', async complete(input) {
    calls.push(structuredClone(input.messages));
    return { stop: 'end', text: 'reply ' + calls.length, usage: { in: 1, out: 1 } };
  } });
  const { turno } = createAtendimentoPublico({ store, makeProvider: provider, recordUsage: async () => {}, saldo: async () => ({ over: false }), agora: () => 'now', log: { error() {}, info() {} } });
  const says = (mensagem, endereco = '5511000000001') => turno({ agentId: agent, canal: 'whatsapp', endereco, mensagem });
  const roles = { [owner]: 'owner', [admin]: 'admin', [viewer]: 'viewer' };
  const access = async (userId) => (roles[userId] ? { ownerId: owner, role: roles[userId] } : null);
  const areas = { contactAccess: access, agentAccess: async (userId, agentId) => { const a = await access(userId); return a && { ...a, agentId }; } };
  const activity = [];
  const rotas = createRotas();
  const send = (res, status, body) => Object.assign(res, { status, body });
  registrarRotasDoDono({ rotas, store, webStore: createPublicWebStore(pool), send, fail: (res, st, msg, e) => { throw e; }, tooManyRequests: () => false, agenteDoNumero: () => agent,
    areas, activity: { record: async (line) => activity.push([line.actorId, line.action]) }, handoff: createHandoffStore(pool) });
  const names = { [owner]: 'Olga', [admin]: 'Ana Admin' };
  const ask = async (who, method, path, body) => {
    const req = Readable.from(body ? [JSON.stringify(body)] : []); req.method = method;
    const res = { setHeader() {} };
    await rotas.atender(req, res, new URL('http://x' + path), { currentUser: async () => ({ id: who, name: names[who], email: 'someone@example.com' }) });
    return res;
  };
  const contacts = async () => (await ask(owner, 'GET', `/api/publico/contatos?agente=${agent}`)).body.contatos;
  const conversation = async (contactId) => (await ask(owner, 'GET', `/api/publico/conversa?contato=${contactId}`)).body.mensagens.map((m) => [m.role, m.content]);
  return { db, store, owner, admin, viewer, stranger, agent, calls, says, ask, activity, contacts, conversation };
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
  const read = JSON.stringify(calls.at(-1));
  for (const text of ['hello', 'is anyone there?', 'I need help with my order', 'it is late', 'thanks']) assert.ok(read.includes(text), text);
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
