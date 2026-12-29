// Content held back from a scheduled WhatsApp delivery outside the 24h window.
//
// Outside the window WhatsApp only accepts an approved template, and a template
// parameter cannot carry line breaks: a list arrives squeezed into one line.
// Instead, the scheduled delivery (web/scheduled-delivery.mjs) sends a short
// notice through the template and keeps the formatted content here. The
// person's next message reopens the window; the WhatsApp handler answers it and
// then releases the content as a normal message, layout intact, and it enters
// the history. A message that only asks for the content ("ok") gets it directly.
//
// Of each routine only the latest delivery goes out: someone away for a week
// used to receive seven editions of the same summary in a row. A delivery that
// only says why there is no content (no credit, e-mail search that failed) does
// not take the place of the last one that has it: both go out. Nothing goes out
// from a routine the person stopped after it was held.

export const WA_HELD_SCHEMA = `
CREATE TABLE IF NOT EXISTS mtr_harness.whatsapp_held_messages (
 id bigserial PRIMARY KEY,
 user_id uuid NOT NULL REFERENCES mtr_harness.users(id) ON DELETE CASCADE,
 agent_id uuid REFERENCES mtr_harness.agents(id) ON DELETE CASCADE,
 phone text NOT NULL, body text NOT NULL, notice_wamid text,
 created_at timestamptz NOT NULL DEFAULT now(), sending_at timestamptz, released_at timestamptz);
-- dropped_at: never sent, a newer delivery of the routine took its place or the routine was stopped.
-- last_edition: the routine had already ended itself when this was held, so being off now stops nothing.
-- no_content: the body only says why this run brought nothing.
ALTER TABLE mtr_harness.whatsapp_held_messages ADD COLUMN IF NOT EXISTS routine_id uuid REFERENCES mtr_harness.routines(id) ON DELETE CASCADE;
ALTER TABLE mtr_harness.whatsapp_held_messages ADD COLUMN IF NOT EXISTS last_edition boolean NOT NULL DEFAULT false;
ALTER TABLE mtr_harness.whatsapp_held_messages ADD COLUMN IF NOT EXISTS no_content boolean NOT NULL DEFAULT false;
ALTER TABLE mtr_harness.whatsapp_held_messages ADD COLUMN IF NOT EXISTS dropped_at timestamptz;
-- Rows held before routine_id existed: the body opens with the routine's title. When it
-- was turned off is unknown for them, so a routine already off still delivers.
UPDATE mtr_harness.whatsapp_held_messages h SET routine_id = r.id, last_edition = NOT r.enabled FROM mtr_harness.routines r
 WHERE h.routine_id IS NULL AND h.released_at IS NULL AND h.dropped_at IS NULL
 AND r.user_id = h.user_id AND r.agent_id = h.agent_id AND starts_with(h.body, '*' || r.title || '*');
CREATE INDEX IF NOT EXISTS whatsapp_held_pending_idx ON mtr_harness.whatsapp_held_messages(phone) WHERE released_at IS NULL;
`;

// A reply after this long no longer releases the content: it is stale.
const HOLD_DAYS = 7;
// A claim older than this is taken as a process that died mid-send.
const STALE_CLAIM = '5 minutes';

// Detects "list-like" content (bullets, numbering or several line breaks), which
// a template parameter would flatten into one line.
export function isListishText(t) {
  const s = String(t || '');
  if (!/\n/.test(s)) return false;
  const bullety = /(^|\n)\s*(?:[•\-*]|\d+[.)])\s+/.test(s);
  const manyLines = (s.match(/\n/g) || []).length >= 2;
  return bullety || manyLines;
}

// Whether a closed-window delivery should be held instead of sent as a
// template: a list would be flattened, a long text would be cut.
export const needsHolding = (text, templateMax) => isListishText(text) || String(text || '').length > templateMax;

// A reply that only says "go ahead": once the content is released, it needs no
// turn of its own.
const ACK = /^\s*(?:ok(?:ay|ey)?|okk+|sim|pode(?: mandar| enviar)?|manda(?: a[ií])?|envia|blz|beleza|claro|yes|yep|sure|s[ií]|dale|vale|(?:👍|👌|✅|🙏)[\u{1F3FB}-\u{1F3FF}]?)[\s!.]*$/iu;
export const isGoAhead = (msg) => msg?.type === 'text' && ACK.test(msg.text?.body || '');

// What the model needs to know when it answers before the content goes out: the
// notice is in the history, the content is not there yet.
export function heldTurnNote(titles) {
  if (!titles.length) return null;
  return `(System context: right after your reply, the platform itself sends in this chat the content it had only announced: ${[...new Set(titles)].map((t) => `"${t}"`).join(', ')}. `
    + 'You do not have that text and must not write, summarize or generate it again; if the person asks for it, say it comes right below. A routine stopped in this turn is not sent.)';
}
const titleOf = (body) => String(body || '').split('\n')[0].replace(/^\*|\*$/g, '').trim().slice(0, 120);

// `persist(row, text)` writes released content into the conversation history.
// `withdrawCards(row, kept)` takes back the approval cards only a dropped row showed.
export function createWhatsAppHeldDelivery(pool, { persist = null, withdrawCards = null } = {}) {
  const T = 'mtr_harness.whatsapp_held_messages';
  const PENDING = `phone=$1 AND user_id=$2 AND released_at IS NULL AND dropped_at IS NULL AND created_at > now() - make_interval(days => ${HOLD_DAYS})`;
  const FREE = `(sending_at IS NULL OR sending_at < now() - interval '${STALE_CLAIM}')`;
  // Of the row aliased h: a newer delivery of the routine takes its place, or the person stopped the routine.
  const OUTDATED = `(EXISTS(SELECT 1 FROM ${T} n WHERE n.routine_id=h.routine_id AND n.phone=h.phone AND n.id>h.id AND (h.no_content OR NOT n.no_content))
    OR (NOT h.last_edition AND EXISTS(SELECT 1 FROM mtr_harness.routines r WHERE r.id=h.routine_id AND NOT r.enabled)))`;
  return {
    init: () => pool.query(WA_HELD_SCHEMA),
    async hold({ userId, agentId, routineId = null, phone, body, noContent = false }) {
      await pool.query(`DELETE FROM ${T} WHERE created_at < now() - interval '30 days'`);
      return (await pool.query(`INSERT INTO ${T}(user_id,agent_id,phone,body,routine_id,no_content,last_edition)
        VALUES($1,$2,$3,$4,$5,$6,COALESCE((SELECT NOT enabled FROM mtr_harness.routines WHERE id=$5),false)) RETURNING id`,
        [userId, agentId || null, phone, body, routineId, noContent])).rows[0].id;
    },
    attachNotice: (id, wamid) => pool.query(`UPDATE ${T} SET notice_wamid=$2 WHERE id=$1`, [id, wamid]),
    cancel: (id) => pool.query(`DELETE FROM ${T} WHERE id=$1 AND released_at IS NULL AND sending_at IS NULL`, [id]),
    // Whether the message only asks for held content: a bare "ok", or a reaction
    // on the notice itself (a reaction elsewhere is about something else).
    async asksForContent({ phone, userId, msg }) {
      if (isGoAhead(msg)) return true;
      if (msg?.type !== 'reaction' || !msg.reaction?.message_id) return false;
      return (await pool.query(`SELECT 1 FROM ${T} WHERE ${PENDING} AND notice_wamid=$3 LIMIT 1`,
        [phone, userId, msg.reaction.message_id])).rows.length > 0;
    },
    // Titles of what the next release would send, for the turn that comes before it.
    async upcoming({ phone, userId }) {
      return (await pool.query(`SELECT body FROM ${T} h WHERE ${PENDING} AND ${FREE} AND NOT ${OUTDATED} ORDER BY id`, [phone, userId])).rows.map((r) => titleOf(r.body));
    },
    // Sends what is held for this number through `send` (a session message: the
    // inbound that triggers this reopened the window), oldest first: what is not
    // outdated of each routine still on, and every reminder.
    // Never throws: a failure leaves the rest held for the next message.
    async release({ phone, userId, send }) {
      const released = [];
      try {
        const dropped = (await pool.query(`UPDATE ${T} h SET dropped_at=now() WHERE ${PENDING} AND ${FREE} AND ${OUTDATED}
          RETURNING user_id, agent_id, body`, [phone, userId])).rows;
        const rows = (await pool.query(`UPDATE ${T} SET sending_at=now()
          WHERE ${PENDING} AND ${FREE}
          RETURNING id, user_id, agent_id, body`, [phone, userId])).rows
          .sort((a, b) => Number(a.id) - Number(b.id));
        for (const row of dropped) try { await withdrawCards?.(row, rows.map((r) => r.body)); } catch { /* the card still expires on its own */ }
        for (const [i, row] of rows.entries()) {
          try {
            await send(row.body);
          } catch (error) {
            // A partly sent item is never resent; the untouched ones wait.
            const keep = error?.partial ? [row.id] : [];
            const untouched = rows.slice(i).map((r) => r.id).filter((id) => !keep.includes(id));
            if (keep.length) await pool.query(`UPDATE ${T} SET released_at=now() WHERE id=ANY($1::bigint[])`, [keep]);
            if (untouched.length) await pool.query(`UPDATE ${T} SET sending_at=NULL WHERE id=ANY($1::bigint[])`, [untouched]);
            console.error('[whatsapp-held] release:', error?.code || error?.message || 'error');
            break;
          }
          await pool.query(`UPDATE ${T} SET released_at=now() WHERE id=$1`, [row.id]);
          released.push(row);
          try { await persist?.(row, row.body); } catch { /* history is best-effort */ }
        }
      } catch (error) {
        console.error('[whatsapp-held] release:', error?.code || error?.message || 'error');
      }
      return released;
    },
  };
}
