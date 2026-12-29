import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
Object.assign(process.env, { WA_PHONE_NUMBER_ID: 'synthetic-phone', WA_TOKEN: 'synthetic', WA_DEBOUNCE_MS: '10', WA_TURN_HEARTBEAT_MS: '0', WA_INTERJECT: '1', CHANNEL_RESEND_MS: '0,0' });
const { confirmationFixture } = await import('../test-support/confirmation-fixture.mjs');
const { createWhatsAppHeldDelivery } = await import('../web/whatsapp-held-delivery.mjs');
const { createUnseenCardWithdrawal } = await import('../web/channel-confirmation.mjs');
const { proposalCard } = await import('../web/confirmation-flow.mjs');
const { createWhatsAppHandler } = await import('../web/whatsapp.mjs');

const phone = '5511000000000';
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
async function until(fn) { for (let i = 0; i < 300; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 10)); } throw Error('Expected state did not arrive'); }

// The real store and handler; only Meta and the model are synthetic.
async function fixture(t, { run = async () => ({ text: 'answer' }) } = {}) {
  const f = await confirmationFixture(); t.after(() => f.db.close());
  await f.db.exec('CREATE TABLE mtr_harness.routines(id uuid PRIMARY KEY, user_id uuid, agent_id uuid, title text, enabled boolean NOT NULL DEFAULT true)');
  const { userId, agentId } = f.scope, history = [], sent = [], turns = [];
  let refuse = null;
  const held = createWhatsAppHeldDelivery(f.pool, {
    persist: async (row, text) => history.push(text),
    withdrawCards: createUnseenCardWithdrawal({ store: f.store, getOrCreateThreadByTitle: async () => ({ id: f.scope.threadId }) }),
  });
  await held.init(); await held.init();
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, options) => {
    assert.ok(String(url).startsWith('https://graph.facebook.com/'), 'unexpected network');
    const body = JSON.parse(options?.body || '{}');
    if (body.type === 'text') {
      if (refuse?.test(body.text.body)) return { ok: false, status: 400, json: async () => ({ error: { code: 131047 } }), text: async () => '' };
      sent.push(body.text.body);
    }
    return { ok: true, json: async () => ({ messages: [{ id: `out-${sent.length}` }] }) };
  };
  const agent = { id: agentId, name: 'Alpha' };
  const handler = createWhatsAppHandler({
    heldDelivery: held, loadAgent: async () => agent,
    db: { getWhatsAppLink: async () => ({ enabled: true, user_id: userId, active_agent_id: agentId }), listAgents: async () => [agent], setWhatsAppActiveAgent: async () => {}, touchWaInbound: async () => {} },
    runConversation: async (a, u, text, images, files, extra) => { turns.push({ text, note: extra.turnNote }); return run(text, extra); },
  });
  let n = 0;
  return {
    ...f, held, history, sent, turns, refuse: (re) => { refuse = re; },
    routine: async (title) => {
      const id = randomUUID();
      await f.db.query('INSERT INTO mtr_harness.routines VALUES($1,$2,$3,$4)', [id, userId, agentId, title]);
      return { id, stop: () => f.db.query('UPDATE mtr_harness.routines SET enabled=false WHERE id=$1', [id]), hold: (text, extra) => held.hold({ userId, agentId, routineId: id, phone, body: `*${title}*\n\n${text}`, ...extra }) };
    },
    say: (text, extra = {}) => handler.process({ entry: [{ changes: [{ value: { metadata: { phone_number_id: 'synthetic-phone' }, messages: [{ id: `in-${++n}`, from: phone, type: 'text', text: { body: text }, ...extra }] } }] }] }),
    pending: async () => (await f.db.query('SELECT body FROM mtr_harness.whatsapp_held_messages WHERE released_at IS NULL AND dropped_at IS NULL')).rows.length,
  };
}

test('a message is answered first, then only the latest delivery of each routine goes out', async (t) => {
  const f = await fixture(t);
  const news = await f.routine('News'), menu = await f.routine('Menu');
  await news.hold('monday'); await menu.hold('soup'); await news.hold('tuesday'); await news.hold('wednesday');
  await f.held.hold({ userId: f.scope.userId, agentId: f.scope.agentId, phone, body: 'Reminder: buy\n• milk' });
  await f.say('what is on my calendar?');
  await until(() => f.sent.length === 4);
  assert.equal(f.sent[0], 'answer');
  assert.deepEqual(f.sent.slice(1).map((s) => s.split('\n').at(-1)), ['soup', 'wednesday', '• milk']);
  assert.equal(f.history.length, 3);
  // The turn knows what comes after it, without the text.
  assert.match(f.turns[0].note, /"Menu", "News", "Reminder: buy"/);
  assert.doesNotMatch(f.turns[0].note, /wednesday|soup/);
  await f.say('and tomorrow?'); await until(() => f.turns.length === 2 && f.sent.length === 5);
  assert.equal(f.turns[1].note, null);
  assert.equal(await f.pending(), 0);
});

test('a delivery with no content does not take the place of the last one that has it', async (t) => {
  const f = await fixture(t), news = await f.routine('News'), empty = { noContent: true };
  await news.hold('monday'); await news.hold('tuesday'); await news.hold('no credit', empty); await news.hold('still no credit', empty);
  await f.say('hi'); await until(() => f.sent.length === 3);
  assert.deepEqual(f.sent.slice(1).map((s) => s.split('\n').at(-1)), ['tuesday', 'still no credit']);
  assert.equal(f.turns[0].note.match(/"News"/g).length, 1);
  // Content again: what came before it, the failure included, is old.
  await news.hold('no credit', empty); await news.hold('friday');
  await f.say('ok'); await until(() => f.sent.length === 4);
  assert.match(f.sent[3], /friday/);
  assert.equal(await f.pending(), 0);
});

test('a bare ok or a reaction on the notice gets the content with no turn; with nothing held they are normal messages', async (t) => {
  const f = await fixture(t), news = await f.routine('News');
  await news.hold('first'); await f.say('ok');
  await until(() => f.sent.length === 1);
  const id = await news.hold('second'); await f.held.attachNotice(id, 'notice-1');
  await f.say('', { type: 'reaction', reaction: { message_id: 'notice-1', emoji: '👍' } });
  await until(() => f.sent.length === 2);
  assert.equal(f.turns.length, 0);
  await f.say('ok'); await until(() => f.turns.length === 1);
});

test('nothing arrives from a routine stopped after the notice, even by the message being answered', async (t) => {
  let stop;
  const f = await fixture(t, { run: async () => { await stop(); return { text: 'stopped' }; } });
  const news = await f.routine('News'); stop = news.stop;
  await news.hold('today'); await f.say('stop the news');
  await until(async () => f.sent.length === 1 && !(await f.pending()));
  assert.deepEqual(f.sent, ['stopped']);
});

test('the last delivery of a routine that ended on its own still arrives', async (t) => {
  const f = await fixture(t), once = await f.routine('Once');
  await once.stop(); await once.hold('the only one'); await f.say('hi');
  await until(() => f.sent.length === 2);
  assert.match(f.sent[1], /the only one/);
});

test('content waits for the answer to a message sent during the turn, and a refused send keeps it', async (t) => {
  const gate = deferred(), entered = deferred();
  const f = await fixture(t, { run: async (text) => { if (text === 'one') { entered.resolve(); await gate.promise; } return { text: `re: ${text}` }; } });
  const news = await f.routine('News'); await news.hold('today'); f.refuse(/today/);
  await f.say('one'); await entered.promise; await f.say('two'); gate.resolve();
  await until(() => f.sent.length === 2 && f.turns.length === 2);
  assert.deepEqual(f.sent, ['re: one', 're: two']);
  await until(async () => (await f.db.query('SELECT 1 FROM mtr_harness.whatsapp_held_messages WHERE sending_at IS NULL AND released_at IS NULL')).rows.length === 1);
  f.refuse(null); await f.say('three'); await until(() => f.sent.length === 4);
  assert.match(f.sent[3], /today/);
});

test('an approval card only a dropped delivery showed is closed; one still shown keeps waiting', async (t) => {
  const f = await fixture(t), news = await f.routine('News');
  const propose = async (n) => {
    await f.store.propose(f.scope, { name: 'gmail_send', args: { to: `r${n}@example.invalid` }, label: 'synthetic', confirmationText: `Synthetic card ${n}`, source: { channel: 'whatsapp' } });
    return (await f.store.list(f.scope)).at(-1);
  };
  const unseen = await propose(1), shown = await propose(2);
  await news.hold(`old\n\n${proposalCard(unseen)}`); await news.hold(`new\n\n${proposalCard(shown)}`);
  await f.say('hi'); await until(() => f.sent.length === 2);
  const state = async (row) => (await f.store.list(f.scope)).find((r) => r.id === row.id)?.state;
  assert.equal(await state(unseen), 'superseded');
  assert.equal(await state(shown), 'pending');
});
