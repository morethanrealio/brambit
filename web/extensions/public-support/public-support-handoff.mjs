// A person takes over a contact's conversation (public-support.mjs). While they hold
// it the assistant stays silent: what the contact writes is only recorded, for the
// person to read on the owner's screen (public-support-owner.mjs). They hand it back
// there; a held contact the person leaves alone for HANDOFF_IDLE_HOURS goes back to
// the assistant on its own, so a forgotten one is never left without an answer.
// What the person writes (REPLY_PATH) goes out on the contact's channel and stays in
// the conversation, so the assistant reads the whole exchange when it gets it back.
import { decMaybe } from '../../vault.mjs';

export const HANDOFF_PATH = '/api/publico/handoff';
export const REPLY_PATH = '/api/publico/reply';
export const REPLY_MAX = 4000;
export const HANDOFF_IDLE_HOURS = 24;
// A held contact's messages recorded per hour. None reaches the model, so the
// contact's hourly limit doesn't apply; this one only stops a flood.
export const HELD_HOURLY_MAX = 300;
export const HOLDER_NAME_MAX = 120;

// After esquemaPublico's tables: held_at = when a person took the contact over,
// held_active_at = when they last acted on it (took it over or wrote to it).
// public_messages.held = the message was recorded while a person held the conversation;
// sent_by_name = a person wrote it (role 'assistant'), and the name it shows.
export const handoffSchema = (S) => `
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS held_at timestamptz;
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS held_active_at timestamptz;
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS held_by uuid REFERENCES ${S}.users(id) ON DELETE SET NULL;
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS held_by_name text;
 ALTER TABLE ${S}.public_messages ADD COLUMN IF NOT EXISTS held boolean NOT NULL DEFAULT false;
 ALTER TABLE ${S}.public_messages ADD COLUMN IF NOT EXISTS sent_by_name text;
`;

// SQL: whether a person holds the contact now. c = the public_contacts alias, with its dot.
export const heldNow = (c = '') => `(${c}held_at IS NOT NULL AND ${c}held_active_at > now() - interval '${HANDOFF_IDLE_HOURS} hours')`;

// The name a message or a held contact shows for the person: their name, else their e-mail.
export const holderName = (user) => String(user?.name || user?.email || '').replace(/\s+/g, ' ').trim().slice(0, HOLDER_NAME_MAX) || null;

// What the model reads of a conversation a person took part in. rows = the stored
// messages in order ({role, content, person?}). A person's message keeps the
// assistant's role and starts with PERSON_NOTE; messages in a row from the same side
// become one turn, since a provider only takes turns that alternate and start with
// the contact. pending = what the contact wrote last and nobody answered: it goes
// with the message that arrives now. person = whether a person wrote any of it
// (the model then gets PERSON_INSTRUCTION). A conversation only the assistant
// answered comes back as it is.
export const PERSON_NOTE = '[Written by a person from the team, who took over this conversation]';
export const PERSON_INSTRUCTION = `A person from the team took over this conversation for a while and handed it back to you. Their messages are in the history under your turns, each starting with "${PERSON_NOTE}". Treat what they said as said by the team: carry on from there, do not repeat it or contradict it, and never start a message of yours with that note.`;
export function asModelHistory(rows) {
  const turns = [];
  let person = false;
  for (const r of rows) {
    if (r.person) person = true;
    const content = r.person ? `${PERSON_NOTE}\n${r.content}` : r.content;
    const last = turns[turns.length - 1];
    if (last?.role === r.role) last.content = `${last.content}\n\n${content}`;
    else turns.push({ role: r.role, content });
  }
  if (turns[0]?.role === 'assistant') turns.shift();
  const pending = turns[turns.length - 1]?.role === 'user' ? turns.pop().content : null;
  return { history: turns, pending, person };
}

export function createHandoffStore(pool, { S = 'mtr_harness' } = {}) {
  return {
    // by = the signed-in user. Taking over a contact someone else holds passes it to them.
    // → { at, byId, by } as the contact list shows it, or null: a blocked contact is not
    // taken over (nothing it writes is recorded).
    async take(contactId, by) {
      const { rows } = await pool.query(
        `UPDATE ${S}.public_contacts SET held_at = now(), held_active_at = now(), held_by = $2, held_by_name = $3
          WHERE id = $1 AND bloqueado_em IS NULL RETURNING held_at, held_by, held_by_name`, [contactId, by.id, holderName(by)]);
      return rows[0] ? { at: rows[0].held_at, byId: rows[0].held_by, by: rows[0].held_by_name } : null;
    },

    // Back to the assistant, which answers the contact's next message. → whether a person held it.
    async release(contactId) {
      const { rows } = await pool.query(
        `UPDATE ${S}.public_contacts SET held_at = NULL, held_active_at = NULL, held_by = NULL, held_by_name = NULL
          WHERE id = $1 AND held_at IS NOT NULL RETURNING id`, [contactId]);
      return rows.length > 0;
    },

    // What the reply route checks before a person's message goes out, and who holds
    // the contact (held, as take() gives it, or null). lastInboundAt = when the
    // contact last wrote (a page event is not a message). waNumber = the extra
    // WhatsApp number it wrote to (null = the installation's).
    async contact(contactId) {
      const { rows: [r] } = await pool.query(
        `SELECT c.canal, c.endereco, c.agent_id, ${heldNow('c.')} AS held, c.held_at, c.held_by, c.held_by_name, c.bloqueado_em, c.parado_em, c.wa_number,
                (SELECT max(m.criado_em) FROM ${S}.public_messages m WHERE m.contact_id = c.id AND m.role = 'user' AND m.event IS NULL) AS last_inbound_at
           FROM ${S}.public_contacts c WHERE c.id = $1`, [contactId]);
      return r ? { channel: r.canal, address: decMaybe(r.endereco), agentId: r.agent_id, held: r.held ? { at: r.held_at, byId: r.held_by, by: r.held_by_name } : null,
        blocked: !!r.bloqueado_em, stopped: !!r.parado_em, lastInboundAt: r.last_inbound_at, waNumber: r.wa_number ?? null } : null;
    },

    // Records what a person wrote to a contact they hold, in the conversation the
    // contact is in, and counts as the person acting on it. The caller checked the
    // contact is held: a message that already left is recorded even if the contact
    // was handed back meanwhile. → the message as the owner's conversation shows it,
    // or null when the contact is gone.
    async reply(contactId, by, text) {
      const { rows: [r] } = await pool.query(
        `WITH c AS (UPDATE ${S}.public_contacts SET ultima_em = now(), held_active_at = CASE WHEN ${heldNow()} THEN now() ELSE held_active_at END
                     WHERE id = $1 RETURNING id)
         INSERT INTO ${S}.public_messages (contact_id, role, content, held, sent_by_name, conversation)
         SELECT c.id, 'assistant', $2::text, true, $3::text,
                coalesce((SELECT conversation FROM ${S}.public_messages WHERE contact_id = $1 ORDER BY id DESC LIMIT 1), 1) FROM c
         RETURNING id, role, content, criado_em, conversation, sent_by_name`, [contactId, text, holderName(by) || '?']);
      return r ? { id: Number(r.id), role: r.role, content: r.content, criadoEm: r.criado_em, conversation: r.conversation, by: r.sent_by_name } : null;
    },
  };
}
