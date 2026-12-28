// "Done" or "move this reminder to tomorrow" names no reminder. The delivered
// text is in the conversation (scheduled-delivery.mjs), but a one-time reminder
// leaves the pending list when it fires, so the assistant looked at that list,
// found ANOTHER reminder there and moved or cancelled it. This note tells the
// turn which reminders this conversation has just received and what can still
// be done with each. It goes only to the model, for one turn, and is not saved.
import { pool, S } from './db.mjs';

const WINDOW_HOURS = 24;
const MAX_REMINDERS = 3;
const MESSAGE_MAX_CHARS = 160;

// Reminders whose text the conversation received, latest first. Matching on the
// conversation itself covers the three channels and leaves out a reminder that
// is still held behind a WhatsApp notice. Best-effort: never stops the turn.
export async function deliveredReminders({ userId, agentId, threadId }, db = pool, schema = S) {
  if (!userId || !agentId || !threadId) return [];
  try {
    const { rows } = await db.query(
      `SELECT r.id, r.message, r.status, r.run_at, r.channel, o.finished_at
         FROM ${schema}.reminder_occurrences o
         JOIN ${schema}.reminders r ON r.id = o.reminder_id
        WHERE o.user_id = $1 AND r.agent_id = $2 AND o.status = 'accepted'
          AND o.scheduled_at > now() - make_interval(hours => $4)
          AND EXISTS (SELECT 1 FROM ${schema}.messages m
                       WHERE m.thread_id = $3 AND m.role = 'assistant' AND m.ts >= o.delivery_started_at
                         AND strpos(m.content, btrim(r.message, E' \\n\\r\\t')) > 0)
        ORDER BY o.finished_at DESC LIMIT $5`,
      [userId, agentId, threadId, WINDOW_HOURS, MAX_REMINDERS],
    );
    return rows;
  } catch (e) { console.error('[reminder reply]', e?.message ?? e); return []; }
}

// Returns { turn, list } or null when the conversation received no reminder.
// `turn` goes with the person's message. When the reminder is the last thing in
// the history, the person is answering it, and the note says so with no
// exception: the model took the delivered text for a mistake of its own (the
// history has no times) and used any "unless" to go back to a pending reminder.
// `list` repeats it under the list of pending reminders, because the model read
// the note, opened the list and then chose from the list alone. It has no time,
// because the list may be opened after a change. When the conversation went on
// after the reminder, the note only informs.
export function reminderReplyNote(rows = [], { timeZone, history = [] } = {}) {
  if (!rows.length) return null;
  const when = value => new Date(value).toLocaleString('pt-BR', { timeZone, dateStyle: 'short', timeStyle: 'short' });
  const quote = r => {
    const text = String(r.message || '').replace(/\s+/g, ' ').trim();
    return `"${text.length > MESSAGE_MAX_CHARS ? `${text.slice(0, MESSAGE_MAX_CHARS).trimEnd()}…` : text}"`;
  };
  const state = r => r.status === 'pending'
    ? `It repeats, next one ${when(r.run_at)}: another time for that one is editar_lembrete with id=${r.id} and quando_atual=${new Date(r.run_at).toISOString()}. Once more before it ("again in 1 hour") is a new one-time criar_lembrete with the text ${quote(r)} and canal ${r.channel}, because moving the next one would leave its own time without a notice.`
    : `It was one-time and has fired, so it is no longer scheduled: another time for it is a new criar_lembrete with the text ${quote(r)} and canal ${r.channel}.`;
  const about = r => `${quote(r)}, delivered at ${when(r.finished_at)} by ${r.channel}. ${state(r)}`;
  const [last, ...before] = rows, end = history.at(-1);
  const earlier = before.length ? ` Received before it: ${before.map(about).join(' ')}` : '';
  if (end?.role !== 'assistant' || !String(end.content).includes(String(last.message).trim())) {
    return { turn: `(System context: this conversation received a reminder and went on after it: ${about(last)}${earlier} Take which reminder the person means from the latest messages.)`, list: '' };
  }
  return {
    turn: `(System context: the last message above is not a reply of yours to what came before it: it is a scheduled reminder, ${about(last)} The person is answering that reminder.${earlier} Any other pending reminder is another subject: do not change it unless the person names it. If the person only says it is done, reply with a few friendly words and nothing else: no tool, no other reminder, no next time, and not "noted", because nothing is recorded.)`,
    list: `The person is answering the reminder this conversation has just received, ${quote(last)}, ${last.status === 'pending' ? `id=${last.id} in the list above` : 'which was one-time, has fired and so is not in the list above'}. "Esse lembrete" is that one: do not change another from the list above in its place.`,
  };
}

// The one call the turn makes: puts the note in the tool that lists reminders
// (first time it is opened, before any change) and returns the text for the
// person's message, already with the separation.
export async function noteDeliveredReminders(registry, { userId, agentId, threadId, timeZone, history }, read = deliveredReminders) {
  const note = reminderReplyNote(await read({ userId, agentId, threadId }), { timeZone, history });
  if (!note) return '';
  const tool = registry.map.get('listar_lembretes');
  let list = note.list && `\n\n${note.list}`;
  if (tool && list) registry.add({ ...tool, run: async args => { const out = await tool.run(args), once = list; list = ''; return out + once; } });
  return `\n\n${note.turn}`;
}
