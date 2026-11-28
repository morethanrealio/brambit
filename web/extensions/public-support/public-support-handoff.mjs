// A person takes over a contact's conversation (public-support.mjs). While they hold
// it the assistant stays silent: what the contact writes is only recorded, for the
// person to read on the owner's screen (public-support-owner.mjs). They hand it back
// there; a held contact the person leaves alone for HANDOFF_IDLE_HOURS goes back to
// the assistant on its own, so a forgotten one is never left without an answer.
export const HANDOFF_PATH = '/api/publico/handoff';
export const HANDOFF_IDLE_HOURS = 24;
// A held contact's messages recorded per hour. None reaches the model, so the
// contact's hourly limit doesn't apply; this one only stops a flood.
export const HELD_HOURLY_MAX = 300;
export const HOLDER_NAME_MAX = 120;

// After esquemaPublico's tables: held_at = when a person took the contact over,
// held_active_at = when they last acted on it (took it over or wrote to it).
// public_messages.held = the message was recorded while a person held the conversation.
export const handoffSchema = (S) => `
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS held_at timestamptz;
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS held_active_at timestamptz;
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS held_by uuid REFERENCES ${S}.users(id) ON DELETE SET NULL;
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS held_by_name text;
 ALTER TABLE ${S}.public_messages ADD COLUMN IF NOT EXISTS held boolean NOT NULL DEFAULT false;
`;

// SQL: whether a person holds the contact now. c = the public_contacts alias, with its dot.
export const heldNow = (c = '') => `(${c}held_at IS NOT NULL AND ${c}held_active_at > now() - interval '${HANDOFF_IDLE_HOURS} hours')`;

// The name a message or a held contact shows for the person: their name, else their e-mail.
export const holderName = (user) => String(user?.name || user?.email || '').replace(/\s+/g, ' ').trim().slice(0, HOLDER_NAME_MAX) || null;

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
  };
}
