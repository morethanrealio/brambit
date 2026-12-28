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
      `SELECT r.id, r.message, r.status, r.run_at, o.finished_at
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

// Returns the note already with the separation ('\n\n...') or '' when the
// conversation received no reminder. It names the latest reminder in each
// instruction: with a general rule about "the latest one", the model still
// moved the reminder it found in the pending list.
export function reminderReplyNote(rows = [], { timeZone } = {}) {
  if (!rows.length) return '';
  const when = value => new Date(value).toLocaleString('pt-BR', { timeZone, dateStyle: 'short', timeStyle: 'short' });
  const quote = r => {
    const text = String(r.message || '').replace(/\s+/g, ' ').trim();
    return `"${text.length > MESSAGE_MAX_CHARS ? `${text.slice(0, MESSAGE_MAX_CHARS).trimEnd()}…` : text}"`;
  };
  const state = r => r.status === 'pending'
    ? `repeats, next one ${when(r.run_at)}, id=${r.id}, quando_atual=${new Date(r.run_at).toISOString()}`
    : 'one-time, already fired, so listar_lembretes does not show it and editar_lembrete cannot move it';
  const [last, ...before] = rows, name = quote(last);
  return `\n\n(System context: at ${when(last.finished_at)} this conversation received the reminder ${name} (${state(last)}). `
    + (before.length ? `Before it: ${before.map(r => `${when(r.finished_at)}, ${quote(r)} (${state(r)})`).join('; ')}. ` : '')
    + `When the person says "this reminder", "it", "done" or "remind me again" without naming a reminder, they mean ${name}, not a pending one, unless the conversation has moved on to something else since then. `
    + `"Done": just acknowledge it, with no tool; every scheduled reminder stays as it is. `
    + (last.status === 'pending'
      ? `Another time for the next notice: editar_lembrete with the id and quando_atual above.)`
      : `Another time ("move it to tomorrow", "again in an hour"): criar_lembrete with the text ${name}, on the same channel.)`);
}
