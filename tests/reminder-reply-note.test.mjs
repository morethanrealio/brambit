// Real SQL on an embedded database, synthetic records only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createReminderStoreFixture } from '../test-support/reminders/store-fixture.mjs';
import { deliveredReminders, reminderReplyNote } from '../web/reminder-reply-note.mjs';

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

  assert.equal(reminderReplyNote(await read()), '');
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
  const note = reminderReplyNote(rows, { timeZone: 'America/Sao_Paulo' });
  assert.match(note, new RegExp(`received the reminder "Drink water" \\(repeats, next one .*id=${water.id}, quando_atual=.*they mean "Drink water"`));
  assert.match(note, /Before it: [^"]*"Pay the bill" \(one-time, already fired/);
  assert.deepEqual(await read({ userId: f.otherId }), []);
  assert.deepEqual(await read({ agentId: randomUUID() }), []);
  await f.db.query("UPDATE mtr_harness.reminder_occurrences SET scheduled_at = scheduled_at - interval '2 days'");
  assert.deepEqual(await read(), []);
});

test('a database failure leaves the turn without the note', async () => {
  const ids = { userId: 'u', agentId: 'a', threadId: 't' };
  assert.deepEqual(await deliveredReminders(ids, { query: async () => { throw Error('Synthetic failure'); } }, 's'), []);
});
