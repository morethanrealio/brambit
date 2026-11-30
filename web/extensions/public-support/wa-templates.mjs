// Message templates for WhatsApp campaigns (the panel's WhatsApp item, wa-panel.mjs).
// A business only starts a conversation on WhatsApp with a template Meta approved. The
// owner or an area admin writes one on the panel; it is created in the installation's
// WhatsApp Business account (WA_BUSINESS_ACCOUNT_ID) and Meta reviews it, which may take
// from minutes to a day. The panel lists only the templates created here: the account
// may be shared with other systems, whose templates are none of this assistant's business.
//
// A template here is a body with numbered variables ({{1}}, {{2}}...), an optional
// footer and an optional link button. sendWhatsAppTemplate (whatsapp.mjs) fills the
// body's variables; the footer and the button have none.

const GRAPH = 'https://graph.facebook.com/v21.0';
export const TEMPLATE_NAME = /^[a-z][a-z0-9_]{0,59}$/;
export const TEMPLATE_LANGUAGE = /^[a-z]{2,3}(_[A-Z]{2})?$/;
export const TEMPLATE_CATEGORIES = Object.freeze(['MARKETING', 'UTILITY']);
export const TEMPLATE_BODY_MAX = 1024;
export const TEMPLATE_FOOTER_MAX = 60;
export const TEMPLATE_BUTTON_MAX = 25;
export const TEMPLATE_URL_MAX = 2000;
export const TEMPLATE_EXAMPLE_MAX = 200;
export const TEMPLATE_VARIABLES_MAX = 10;
export const TEMPLATES_MAX = 200; // per assistant, deleted ones aside
// How long a status read from Meta is taken as current: one under review is asked
// again soon, a decided one (it may still be paused or disabled) now and then.
const PENDING_FRESH_MS = 20_000;
const DECIDED_FRESH_MS = 10 * 60_000;
const REFRESH_MAX = 10; // statuses asked of Meta per listing
const UNDECIDED = new Set(['PENDING', 'IN_APPEAL', 'PENDING_DELETION']);

// Inside esquemaDoAtendimento, after public_agents. A deleted template keeps its row
// (deleted_at): a campaign that used it still shows what was sent.
export const waTemplatesSchema = (S) => `
 CREATE TABLE IF NOT EXISTS ${S}.public_wa_templates (
   id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
   agent_id uuid NOT NULL REFERENCES ${S}.public_agents(agent_id) ON DELETE CASCADE,
   name text NOT NULL,
   language text NOT NULL,
   category text NOT NULL,
   body text NOT NULL,
   examples jsonb NOT NULL DEFAULT '[]',
   footer text,
   button_text text,
   button_url text,
   meta_id text,
   status text NOT NULL DEFAULT 'PENDING',
   rejected_reason text,
   created_by uuid REFERENCES ${S}.users(id) ON DELETE SET NULL,
   created_by_name text,
   created_at timestamptz NOT NULL DEFAULT now(),
   checked_at timestamptz,
   deleted_at timestamptz);
 CREATE UNIQUE INDEX IF NOT EXISTS public_wa_templates_name_idx ON ${S}.public_wa_templates(agent_id, name, language) WHERE deleted_at IS NULL;
`;

// The numbers of the body's variables, in the order they first appear.
export function templateVariables(body) {
  const seen = [];
  for (const m of String(body ?? '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)) if (!seen.includes(Number(m[1]))) seen.push(Number(m[1]));
  return seen;
}

// The body with each variable replaced by its value, as the contact reads it.
export function renderTemplate(body, values = []) {
  return String(body ?? '').replace(/\{\{\s*(\d+)\s*\}\}/g, (whole, n) => String(values[Number(n) - 1] ?? whole));
}

const oneLine = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

// What the form sends → { template } as it is stored and sent to Meta, or { error }
// naming the field that is wrong. Meta has more rules than these (wording, how much of
// the body is variables); what it refuses comes back with its own explanation.
export function readTemplate(b = {}) {
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!TEMPLATE_NAME.test(name)) return { error: 'name_invalid' };
  const language = typeof b.language === 'string' ? b.language.trim() : '';
  if (!TEMPLATE_LANGUAGE.test(language)) return { error: 'language_invalid' };
  if (!TEMPLATE_CATEGORIES.includes(b.category)) return { error: 'category_invalid' };
  const body = typeof b.body === 'string' ? b.body.replace(/\r\n?/g, '\n').trim() : '';
  if (!body || body.length > TEMPLATE_BODY_MAX) return { error: 'body_invalid' };
  // Only numbered variables, 1 to n with none skipped: Meta takes no other kind here.
  const variables = templateVariables(body);
  if (/\{\{|\}\}/.test(body.replace(/\{\{\s*\d+\s*\}\}/g, '')) || variables.length > TEMPLATE_VARIABLES_MAX
    || [...variables].sort((a, z) => a - z).some((n, i) => n !== i + 1)) return { error: 'variables_invalid' };
  const examples = (Array.isArray(b.examples) ? b.examples : []).map(oneLine);
  if (examples.length !== variables.length || examples.some((e) => !e || e.length > TEMPLATE_EXAMPLE_MAX)) return { error: 'examples_invalid' };
  const footer = oneLine(b.footer) || null;
  if (footer && (footer.length > TEMPLATE_FOOTER_MAX || /\{\{|\}\}/.test(footer))) return { error: 'footer_invalid' };
  const buttonText = oneLine(b.buttonText) || null, buttonUrl = typeof b.buttonUrl === 'string' && b.buttonUrl.trim() ? b.buttonUrl.trim() : null;
  if (!!buttonText !== !!buttonUrl) return { error: 'button_invalid' };
  if (buttonText) {
    let url = null;
    try { url = new URL(buttonUrl); } catch { /* not an address */ }
    if (buttonText.length > TEMPLATE_BUTTON_MAX || buttonUrl.length > TEMPLATE_URL_MAX || url?.protocol !== 'https:' || /\{\{|\}\}|\s/.test(buttonUrl)) return { error: 'button_invalid' };
  }
  return { template: { name, language, category: b.category, body, examples, footer, buttonText, buttonUrl } };
}

// The template as Meta's API takes it.
export function metaComponents(t) {
  const components = [{ type: 'BODY', text: t.body, ...(t.examples.length ? { example: { body_text: [t.examples] } } : {}) }];
  if (t.footer) components.push({ type: 'FOOTER', text: t.footer });
  if (t.buttonText) components.push({ type: 'BUTTONS', buttons: [{ type: 'URL', text: t.buttonText, url: t.buttonUrl }] });
  return components;
}

// Meta's side: the WhatsApp Business account's templates. A refusal throws an error
// with `refused` = Meta's explanation for the person who wrote the template (it says
// which rule the text broke); anything else (network, a 5xx) throws without it.
export function createMetaTemplates({ fetch = globalThis.fetch, token = () => process.env.WA_TOKEN, account = () => process.env.WA_BUSINESS_ACCOUNT_ID } = {}) {
  const accountId = () => { const id = String(account() ?? '').trim(); return /^\d{5,30}$/.test(id) ? id : null; };
  const call = async (method, path, body) => {
    const r = await fetch(`${GRAPH}/${path}`, { method, headers: { authorization: `Bearer ${token()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return j;
    const e = j?.error ?? {};
    const refused = r.status >= 400 && r.status < 500 && r.status !== 429 && r.status !== 401;
    throw Object.assign(new Error(`wa templates ${method}: ${e.message || 'HTTP ' + r.status}${e.error_subcode ? ` [subcode ${e.error_subcode}]` : ''}${e.fbtrace_id ? ` [fbtrace ${e.fbtrace_id}]` : ''}`),
      { status: r.status, ...(refused ? { refused: [e.error_user_title, e.error_user_msg].filter(Boolean).join(': ') || e.message || '' } : {}) });
  };
  return {
    // Whether templates can be created here: the channel's token and the account's id.
    ready: () => !!(token() && accountId()),
    // → { id, status, category } as Meta registered it (it may change the category).
    async create(t) {
      const j = await call('POST', `${accountId()}/message_templates`, { name: t.name, language: t.language, category: t.category, components: metaComponents(t) });
      return { id: String(j.id ?? ''), status: String(j.status || 'PENDING'), category: String(j.category || t.category) };
    },
    async status(metaId) {
      const j = await call('GET', `${encodeURIComponent(metaId)}?fields=status,category,rejected_reason`);
      return { status: String(j.status || 'PENDING'), category: j.category ? String(j.category) : null,
        rejectedReason: j.rejected_reason && j.rejected_reason !== 'NONE' ? String(j.rejected_reason) : null };
    },
    // Only this template: the name alone would delete it in every language.
    async remove({ metaId, name }) {
      await call('DELETE', `${accountId()}/message_templates?hsm_id=${encodeURIComponent(metaId)}&name=${encodeURIComponent(name)}`);
    },
  };
}

const view = (r) => ({ id: r.id, name: r.name, language: r.language, category: r.category, body: r.body, examples: r.examples ?? [], footer: r.footer, buttonText: r.button_text, buttonUrl: r.button_url,
  status: r.status, rejectedReason: r.rejected_reason, createdBy: r.created_by_name, createdAt: r.created_at, metaId: r.meta_id });
const COLUMNS = 'id, name, language, category, body, examples, footer, button_text, button_url, status, rejected_reason, created_by_name, created_at, meta_id, checked_at';

// meta = createMetaTemplates(); now() for the tests.
export function createWaTemplates(pool, { S = 'mtr_harness', meta = createMetaTemplates(), log = console, now = () => Date.now() } = {}) {
  const stale = (r) => !!r.meta_id && (!r.checked_at || now() - new Date(r.checked_at).getTime() > (UNDECIDED.has(r.status) ? PENDING_FRESH_MS : DECIDED_FRESH_MS));
  return {
    ready: () => meta.ready(),

    // The assistant's templates, newest first, each with the status Meta gives it now
    // (asked again only when what is stored is old). Meta not answering leaves the
    // stored status.
    async list(agentId) {
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM ${S}.public_wa_templates WHERE agent_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC, id`, [agentId]);
      if (meta.ready()) await Promise.all(rows.filter(stale).slice(0, REFRESH_MAX).map(async (r) => {
        try {
          const s = await meta.status(r.meta_id);
          Object.assign(r, { status: s.status, category: s.category ?? r.category, rejected_reason: s.rejectedReason });
          await pool.query(`UPDATE ${S}.public_wa_templates SET status = $2, category = $3, rejected_reason = $4, checked_at = now() WHERE id = $1`, [r.id, r.status, r.category, r.rejected_reason]);
        } catch (e) { log.error?.('[wa-templates] status:', e?.message ?? e); }
      }));
      return rows.map(view);
    },

    // One template of the assistant, as stored (the campaign reads it when it sends), or null.
    async get(agentId, id) {
      const { rows: [r] } = await pool.query(`SELECT ${COLUMNS} FROM ${S}.public_wa_templates WHERE agent_id = $1 AND id = $2 AND deleted_at IS NULL`, [agentId, id]);
      return r ? view(r) : null;
    },

    // t = what readTemplate gave; by = {id, name} of who creates it. The row is written
    // first, so a name taken is refused before Meta hears of it, and removed when Meta
    // refuses the template. → { template } or { error, detail? }.
    async create(agentId, t, by) {
      const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM ${S}.public_wa_templates WHERE agent_id = $1 AND deleted_at IS NULL`, [agentId]);
      if (n >= TEMPLATES_MAX) return { error: 'too_many' };
      const { rows: [row] } = await pool.query(
        `INSERT INTO ${S}.public_wa_templates (agent_id, name, language, category, body, examples, footer, button_text, button_url, created_by, created_by_name)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING id`,
        [agentId, t.name, t.language, t.category, t.body, JSON.stringify(t.examples), t.footer, t.buttonText, t.buttonUrl, by?.id ?? null, by?.name ?? null]);
      if (!row) return { error: 'name_taken' };
      let made;
      try { made = await meta.create(t); }
      catch (e) {
        await pool.query(`DELETE FROM ${S}.public_wa_templates WHERE id = $1`, [row.id]);
        if (e?.refused == null) throw e;
        return { error: 'meta_refused', detail: e.refused };
      }
      const { rows: [r] } = await pool.query(`UPDATE ${S}.public_wa_templates SET meta_id = $2, status = $3, category = $4, checked_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
        [row.id, made.id, made.status, made.category]);
      return { template: view(r) };
    },

    // Deletes it at Meta and here. One Meta no longer has is deleted here all the same.
    // → false when the assistant has no such template.
    async remove(agentId, id) {
      const { rows: [r] } = await pool.query(`SELECT id, name, meta_id FROM ${S}.public_wa_templates WHERE agent_id = $1 AND id = $2 AND deleted_at IS NULL`, [agentId, id]);
      if (!r) return false;
      if (r.meta_id) {
        try { await meta.remove({ metaId: r.meta_id, name: r.name }); }
        catch (e) { if (e?.refused == null) throw e; log.warn?.('[wa-templates] delete refused by Meta, removed here:', e.message); }
      }
      await pool.query(`UPDATE ${S}.public_wa_templates SET deleted_at = now() WHERE id = $1`, [r.id]);
      return true;
    },
  };
}
