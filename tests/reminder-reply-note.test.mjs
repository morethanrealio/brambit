// Real SQL on an embedded database, synthetic records only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ToolRegistry } from '../core-proto/core.mjs';
import { createActionJournal } from '../web/action-evidence.mjs';
import { createReminderStoreFixture } from '../test-support/reminders/store-fixture.mjs';
import { CHECKLIST_SCHEMA } from '../web/checklists.mjs';
import { deliveredReminders, keptForReminder, noteDeliveredReminders, reminderReplyNote } from '../web/reminder-reply-note.mjs';

test('the note names the reminders this conversation received, latest first', async t => {
  const f = await createReminderStoreFixture();
  t.after(() => f.db.close());
  await f.db.exec(`CREATE TABLE mtr_harness.messages(id bigserial, thread_id uuid, role text, content text, ts timestamptz DEFAULT now())`);
  const say = (content, threadId = f.threadId, role = 'assistant') =>
    f.db.query('INSERT INTO mtr_harness.messages(thread_id,role,content) VALUES($1,$2,$3)', [threadId, role, content]);
  const read = (over = {}) => deliveredReminders({ userId: f.userId, agentId: f.agentId, threadId: f.threadId, ...over }, f.db, 'mtr_harness');
  async function deliver(message, extra = {}, status = 'accepted') {
    const r = await f.create({ message, ...extra });
    const claim = await f.store.claim(r);
    await f.store.begin(claim);
    await f.store.finish(claim, status === 'accepted' ? { status, receipt: { id: randomUUID(), channel: 'whatsapp' } } : { status, errorCode: 'X' });
    return r;
  }

  assert.equal(reminderReplyNote(await read()), null);
  await f.create({ message: 'Still pending', runAt: new Date(Date.now() + 3_600_000).toISOString() });
  await deliver('Pay the bill');
  await say('⏰ Reminder: Pay the bill');
  const water = await deliver('Drink water\n', { repeatEveryMin: 1440 });
  await say('⏰ Reminder: Drink water');
  // Held behind a notice, refused, or written in another conversation: not in this one.
  await deliver('Shopping:\n• bread\n• milk');
  await say('Your reminder "Shopping:" is ready, reply to receive it.');
  await deliver('Refused', {}, 'failed');
  await deliver('Elsewhere');
  await say('⏰ Reminder: Elsewhere', randomUUID());
  await say('Elsewhere', f.threadId, 'user');

  const rows = await read();
  assert.deepEqual(rows.map(r => r.message.trim()), ['Drink water', 'Pay the bill']);
  const delivered = { role: 'assistant', content: '⏰ Reminder: Drink water' };
  const answering = reminderReplyNote(rows, { timeZone: 'America/Sao_Paulo', history: [delivered] });
  assert.match(answering.turn, new RegExp(`a scheduled reminder, "Drink water", .*id=${water.id} and quando_atual=.*one-time criar_lembrete with the text "Drink water".*Received before it: "Pay the bill", .*criar_lembrete`));
  assert.match(answering.list, new RegExp(`answering .*"Drink water", id=${water.id} in the list`));
  assert.doesNotMatch(answering.list, /Pay the bill/);
  // The conversation went on after the reminder: nothing says what the person means.
  const after = reminderReplyNote(rows, { history: [delivered, { role: 'user', content: 'Another subject' }, { role: 'assistant', content: 'Sure' }] });
  assert.match(after.turn, /went on after it: "Drink water"/);
  assert.doesNotMatch(after.turn, /is answering/);
  assert.equal(after.list, '');
  assert.deepEqual(await read({ userId: f.otherId }), []);
  assert.deepEqual(await read({ agentId: randomUUID() }), []);
  await f.db.query("UPDATE mtr_harness.reminder_occurrences SET scheduled_at = scheduled_at - interval '2 days'");
  assert.deepEqual(await read(), []);
});

test('a bare "done" is recorded where the person already keeps the subject of the reminder', async t => {
  const f = await createReminderStoreFixture();
  t.after(() => f.db.close());
  await f.db.exec(`${CHECKLIST_SCHEMA} CREATE TABLE mtr_harness.trackers(owner_user_id uuid, title text, kind text DEFAULT 'count', enabled boolean DEFAULT true, updated_at timestamptz DEFAULT now())`);
  const tracker = (title, { kind = 'count', enabled = true, owner = f.userId } = {}) => f.db.query('INSERT INTO mtr_harness.trackers(owner_user_id,title,kind,enabled) VALUES($1,$2,$3,$4)', [owner, title, kind, enabled]);
  const list = (title, items, finished = null) => f.db.query('INSERT INTO mtr_harness.checklists(id,user_id,title,name_key,revision,items,finalizada_em) VALUES($1,$2,$3,$3,3,$4,$5)',
    [randomUUID(), f.userId, title, JSON.stringify(items.map(([nome, concluido = false]) => ({ id: `id-${nome}`, nome, concluido }))), finished]);
  await tracker('Remédio da pressão');
  await tracker('Peso', { kind: 'quantity' });
  await tracker('Leite', { enabled: false });
  await tracker('Leite', { owner: f.otherId });
  await list('Mercado', [['leite'], ['leite de coco'], ['Ovo'], ['pão', true]]);
  await list('Mercado antigo', [['leite']], new Date());
  const kept = async message => (await keptForReminder({ userId: f.userId, message }, f.db, 'mtr_harness')).map(k => k.text);
  assert.deepEqual(await kept('Tomar o REMEDIO da pressão'), ['the tracker "Remédio da pressão": registrar_evento with tracker="Remédio da pressão"']);
  assert.deepEqual(await kept('Tomar o remédio do colesterol'), []);
  const shopping = await kept('Comprar leite, ovos e pão');
  assert.equal(shopping.length, 2);
  assert.match(shopping[0], /"leite" of the list "Mercado": editar_lista with lista="Mercado", versao=3, .*"id":"id-leite","concluido":true/);
  assert.match(shopping[1], /"id":"id-Ovo"/);

  const note = (registry, message = 'Comprar leite') =>
    noteDeliveredReminders(registry, { userId: f.userId, history: [{ role: 'assistant', content: `⏰ Lembrete: ${message}` }] },
      async () => [{ id: 'r', message, status: 'sent', channel: 'telegram', run_at: new Date(), finished_at: new Date() }], undefined, args => keptForReminder(args, f.db, 'mtr_harness'));
  assert.match(await note(new ToolRegistry().add({ name: 'editar_lista' })), /already keeps this in the open item "leite"/);
  // A tracker of a number is only asked about: "done" brings nothing to record.
  const both = new ToolRegistry().add({ name: 'editar_lista' }).add({ name: 'registrar_evento' });
  const weigh = await note(both, 'Anotar o peso');
  assert.match(weigh, /your whole reply is one short question asking for the number/);
  assert.doesNotMatch(weigh, /Record it there now/);
  assert.match(await note(both, 'Anotar o peso e comprar leite'), /Record it there now.* Besides that, .*"Peso".* end with one short question/);
  // A turn that cannot edit lists is not told to.
  assert.match(await note(new ToolRegistry()), /reply with a few friendly words and nothing else/);
});

test('a database failure leaves the turn without the note', async () => {
  const ids = { userId: 'u', agentId: 'a', threadId: 't' };
  assert.deepEqual(await keptForReminder({ userId: 'u', message: 'm' }, { query: async () => { throw Error('Synthetic failure'); } }, 's'), []);
  assert.deepEqual(await deliveredReminders(ids, { query: async () => { throw Error('Synthetic failure'); } }, 's'), []);
});

test('the list of reminders repeats which one the person is answering', async () => {
  const registry = new ToolRegistry().add({ name: 'listar_lembretes', run: async ({ full }) => `list ${full}` });
  const read = async () => [{ id: 'r', message: 'Pay the bill', status: 'sent', channel: 'telegram', run_at: new Date(), finished_at: new Date() }];
  const history = [{ role: 'assistant', content: '⏰ Reminder: Pay the bill' }];
  assert.match(await noteDeliveredReminders(registry, { history }, read, undefined, async () => []), /^\n\n\(System context: /);
  assert.match(await registry.run('listar_lembretes', { full: true }), /^list true\n\nThe person is answering .*"Pay the bill", which was one-time/);
  // Opened again, the list may already show the change: the note does not come back.
  assert.equal(await registry.run('listar_lembretes', { full: true }), 'list true');
  assert.equal(await noteDeliveredReminders(new ToolRegistry(), { history: [] }, async () => []), '');
});

test('changing a reminder the person did not name is refused once', async () => {
  const at = new Date(Date.now() + 3_600_000);
  const pending = [{ id: 'pill', message: 'Take the pill', status: 'pending', channel: 'telegram', run_at: at, finished_at: new Date() },
    { id: 'car', message: 'Renew the car insurance', status: 'pending', channel: 'telegram', run_at: at },
    { id: 'dentist', message: 'Call the dentist', status: 'pending', channel: 'telegram', run_at: at }];
  const changed = [];
  const turn = async (message, history = [{ role: 'assistant', content: '⏰ Reminder: Take the pill' }]) => {
    const registry = new ToolRegistry();
    for (const name of ['editar_lembrete', 'cancelar_lembrete']) registry.add({ name, run: async args => { changed.push(args.id || args.descricao); return '{"ok":true}'; } });
    await noteDeliveredReminders(registry, { history, message }, async () => pending.slice(0, 1), async () => pending, async () => []);
    return registry;
  };
  let tools = await turn('Tomorrow at 9 instead');
  const refusal = JSON.parse(await tools.run('editar_lembrete', { id: 'car' }));
  assert.equal(refusal.ok, false);
  assert.match(refusal.message, /"Renew the car insurance", which the person did not name.*"Take the pill".*id=pill/);
  // Nothing happened, so the reply carries no receipt of a failed action.
  assert.doesNotMatch(String(createActionJournal().toolResult({ name: 'editar_lembrete', args: {} }, JSON.stringify(refusal))), /action_evidence/);
  await tools.run('editar_lembrete', { id: 'pill' });
  await tools.run('editar_lembrete', { id: 'car' });
  assert.deepEqual(changed.splice(0), ['pill', 'car']);
  tools = await turn('Cancel the DENTÍST one');
  await tools.run('cancelar_lembrete', { descricao: 'dentist' });
  tools = await turn('Cancel them all');
  await tools.run('cancelar_lembrete', { id: 'car' });
  tools = await turn('Tomorrow at 9 instead', [{ role: 'assistant', content: 'Another subject' }]);
  await tools.run('editar_lembrete', { id: 'car' });
  assert.deepEqual(changed, ['dentist', 'car', 'car']);
});
