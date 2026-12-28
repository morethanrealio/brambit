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
// conversation received no reminder.
export function reminderReplyNote(rows = [], { timeZone } = {}) {
  if (!rows.length) return '';
  const when = value => new Date(value).toLocaleString('pt-BR', { timeZone, dateStyle: 'short', timeStyle: 'short' });
  const lines = rows.map(r => {
    const text = String(r.message || '').replace(/\s+/g, ' ').trim();
    return `- ${when(r.finished_at)}, "${text.length > MESSAGE_MAX_CHARS ? `${text.slice(0, MESSAGE_MAX_CHARS).trimEnd()}…` : text}": `
      + (r.status === 'pending'
        ? `repeats, next one ${when(r.run_at)} (id=${r.id}; quando_atual=${new Date(r.run_at).toISOString()}).`
        : 'one-time, already fired, no longer in the pending list.');
  });
  return `\n\n(System context: reminders delivered in this conversation in the last ${WINDOW_HOURS} hours, latest first:\n${lines.join('\n')}\n`
    + 'An answer that names no reminder ("done", "move this reminder to tomorrow") is about the latest one above, never about a pending one from listar_lembretes, unless the conversation after that delivery moved on to another reminder or subject. '
    + '"Done" needs no tool: acknowledge it and leave every scheduled reminder as it is. '
    + 'To deliver a one-time reminder again, create a new one with criar_lembrete with the same text and channel.)';
}
