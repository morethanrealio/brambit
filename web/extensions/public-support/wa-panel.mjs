// The panel's WhatsApp item (public-support-panel.mjs): message templates for the
// installation's number (wa-templates.mjs). It is a panel template of the core's own,
// so it goes through the same gate as a plugin's (TEMPLATE_API_PATH in
// public-support-owner.mjs): the installation's admin turns it on per assistant on
// /admin/settings, every role reads, only the owner and area admins change, and each
// change is in the access log. It fits one assistant: the one that answers the
// installation's number. Without the channel or that assistant the catalog has no entry
// and the item keeps its "soon" note.
// The screen is public/wa-campaigns.js; its requests carry ?op=.
export const WA_PANEL_TEMPLATE = 'wa-campaigns';
const SCRIPT = '/wa-campaigns.js';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const json = (body) => { try { const j = JSON.parse(body?.toString('utf8') || '{}'); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch { return null; } };
const bad = (error, extra = {}) => ({ status: 400, body: { error, ...extra } });

// templates = createWaTemplates(); readTemplate from wa-templates.mjs.
// → api(ctx) as a panel template's (see TEMPLATE_API_PATH).
export function waPanelApi({ templates, readTemplate }) {
  const get = {
    // ready: false = the installation has no WhatsApp Business account set, so nothing can be created.
    templates: async ({ agentId }) => ({ body: { ready: templates.ready(), templates: await templates.list(agentId) } }),
  };
  const post = {
    'template-create': async ({ agentId, user }, b) => {
      if (!templates.ready()) return { status: 409, body: { error: 'account_missing' } };
      const { template, error } = readTemplate(b);
      if (error) return bad(error);
      const r = await templates.create(agentId, template, { id: user?.id ?? null, name: user?.name || user?.email || null });
      if (r.error) return { status: r.error === 'meta_refused' ? 422 : 409, body: r };
      return { body: { ok: true, template: r.template } };
    },
    'template-delete': async ({ agentId }, b) => {
      if (!UUID.test(String(b.id ?? ''))) return bad('id_invalid');
      return (await templates.remove(agentId, b.id)) ? { body: { ok: true } } : { status: 404, body: { error: 'not_found' } };
    },
  };
  return async (ctx) => {
    const op = ctx.query.get('op') ?? '';
    if (ctx.method === 'GET') return Object.hasOwn(get, op) ? get[op](ctx) : { status: 404, body: { error: 'not_found' } };
    if (!Object.hasOwn(post, op)) return { status: 404, body: { error: 'not_found' } };
    const b = json(ctx.body);
    return b ? post[op](ctx, b) : bad('bad_request');
  };
}

// The core's entry in the panel catalog, before the plugin's (readPanelCatalog).
// label = one text per language; agentOfNumber() = the assistant that answers the number.
export function waPanelCatalog({ enabled, agentOfNumber, label, api }) {
  const agentId = enabled() ? agentOfNumber() : null;
  return agentId ? [{ id: WA_PANEL_TEMPLATE, module: 'whatsapp', label, script: SCRIPT, agentIds: [agentId], api }] : [];
}

// The plugin's catalog with the core's templates first. A plugin's template with the
// same id is dropped by readPanelCatalog (the first one stays).
export const withCoreTemplates = (core, raw) => ({ modules: raw?.modules ?? [], templates: [...core, ...(Array.isArray(raw?.templates) ? raw.templates : [])] });
