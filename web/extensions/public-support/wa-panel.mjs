// The panel's WhatsApp item (public-support-panel.mjs): message templates for the
// installation's number (wa-templates.mjs), the lists of who a campaign goes to
// (wa-lists.mjs), the campaigns (wa-campaigns.mjs), the extra numbers the assistant
// answers (wa-numbers.mjs) and the automations (wa-automations.mjs). It is a panel template of the core's own,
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

const CHOICE_MAX = 8192; // a list form's choices, as list-count gets them
const json = (body) => { try { const j = JSON.parse(body?.toString('utf8') || '{}'); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch { return null; } };
const bad = (error, extra = {}) => ({ status: 400, body: { error, ...extra } });

// templates = createWaTemplates(); readTemplate from wa-templates.mjs; lists =
// createWaLists() and readList from wa-lists.mjs (without them, no list requests), readChoice
// from there for the form's counts;
// campaigns = createWaCampaigns() and readCampaign from wa-campaigns.mjs (the same);
// numbers = createWaNumbers() and readNumber from wa-numbers.mjs (the same);
// automations = createWaAutomations() and readAutomation from wa-automations.mjs (the same).
// → api(ctx) as a panel template's (see TEMPLATE_API_PATH).
export function waPanelApi({ templates, readTemplate, lists = null, readList = null, readChoice = null, campaigns = null, readCampaign = null, numbers = null, readNumber = null,
  automations = null, readAutomation = null }) {
  const who = (user) => ({ id: user?.id ?? null, name: user?.name || user?.email || null });
  const get = {
    // ready: false = the installation has no WhatsApp Business account set, so nothing can be created.
    templates: async ({ agentId }) => ({ body: { ready: templates.ready(), templates: await templates.list(agentId) } }),
  };
  const post = {
    'template-create': async ({ agentId, user }, b) => {
      if (!templates.ready()) return { status: 409, body: { error: 'account_missing' } };
      const { template, error } = readTemplate(b);
      if (error) return bad(error);
      const r = await templates.create(agentId, template, who(user));
      if (r.error) return { status: r.error === 'meta_refused' ? 422 : 409, body: r };
      return { body: { ok: true, template: r.template } };
    },
    'template-delete': async ({ agentId }, b) => {
      if (!UUID.test(String(b.id ?? ''))) return bad('id_invalid');
      return (await templates.remove(agentId, b.id)) ? { body: { ok: true } } : { status: 404, body: { error: 'not_found' } };
    },
  };
  if (lists && readList) {
    // The screen gets counts and a few masked numbers. Whole numbers and names come only page by page from
    // list-members, a POST so that only an owner or admin reaches it and the access log records it.
    get.lists = async ({ agentId }) => ({ body: { lists: await lists.list(agentId) } });
    get['list-sources'] = async ({ agentId, language }) => ({ body: { sources: await lists.sources(agentId, language), localNumbers: lists.localNumbers(),
      counts: Boolean(readChoice) && lists.counts() } });
    // How many the form's choices take now (?q= their JSON). A GET: the form asks at every
    // click, and only a change goes to the access log.
    if (readChoice) get['list-count'] = async ({ agentId, language, query }) => {
      const q = query.get('q') ?? '';
      const { choice, error } = q.length <= CHOICE_MAX ? readChoice(json(Buffer.from(q)) ?? {}) : { error: 'bad_request' };
      if (error) return bad(error);
      const r = await lists.count(agentId, choice, language);
      return !r ? { status: 409, body: { error: 'count_unavailable' } } : r.error ? bad(r.error) : { body: r };
    };
    get.list = async ({ agentId, query }) => {
      const r = UUID.test(query.get('id') ?? '') ? await lists.get(agentId, query.get('id')) : null;
      return r ? { body: r } : { status: 404, body: { error: 'not_found' } };
    };
    post['list-create'] = async ({ agentId, user, language }, b) => {
      const { list, error } = readList(b);
      if (error) return bad(error);
      const r = await lists.create(agentId, list, who(user), language);
      if (r.error) return { status: r.error === 'name_taken' || r.error === 'too_many' ? 409 : r.error === 'source_invalid' || r.error === 'filter_invalid' ? 400 : 422, body: r };
      return { body: { ok: true, ...r } };
    };
    post['list-members'] = async ({ agentId }, b) => {
      if (!UUID.test(String(b.id ?? ''))) return bad('id_invalid');
      const r = await lists.members(agentId, b.id, b.page);
      return r ? { body: r } : { status: 404, body: { error: 'not_found' } };
    };
    post['list-delete'] = async ({ agentId }, b) => {
      if (!UUID.test(String(b.id ?? ''))) return bad('id_invalid');
      return (await lists.remove(agentId, b.id)) ? { body: { ok: true } } : { status: 404, body: { error: 'not_found' } };
    };
  }
  if (campaigns && readCampaign) {
    const uuid = (v) => (UUID.test(String(v ?? '')) ? String(v) : null);
    const missing = { status: 404, body: { error: 'not_found' } };
    // live: false = campaigns here reach only the assistant's test contacts.
    get.campaigns = async ({ agentId }) => ({ body: { campaigns: await campaigns.list(agentId), live: campaigns.live() } });
    get.campaign = async ({ agentId, query }) => {
      const r = uuid(query.get('id')) ? await campaigns.get(agentId, query.get('id')) : null;
      return r ? { body: r } : missing;
    };
    // The extra numbers a campaign may leave through, and the one each list source was given.
    get['campaign-senders'] = async ({ agentId }) => ({ body: await campaigns.senders(agentId) });
    get['campaign-preview'] = async ({ agentId, query }) => {
      const number = query.get('number') || null;
      if (!uuid(query.get('waTemplate')) || !uuid(query.get('list')) || (number && !uuid(number))) return bad('bad_request');
      const r = await campaigns.preview(agentId, query.get('waTemplate'), query.get('list'), number);
      return r.error ? { status: 409, body: r } : { body: r };
    };
    post['campaign-create'] = async ({ agentId, user }, b) => {
      const { campaign, error } = readCampaign(b);
      if (error) return bad(error);
      const r = await campaigns.create(agentId, campaign, who(user));
      return r.error ? { status: 409, body: r } : { body: { ok: true, ...r } };
    };
    for (const act of ['pause', 'resume', 'cancel']) {
      post[`campaign-${act}`] = async ({ agentId }, b) => {
        if (!uuid(b.id)) return bad('id_invalid');
        if (await campaigns[act](agentId, b.id)) return { body: { ok: true } };
        return (await campaigns.get(agentId, b.id)) ? { status: 409, body: { error: 'campaign_state' } } : missing;
      };
    }
  }
  if (numbers && readNumber) {
    // A number's token goes in and never comes back: the screen learns only whether it has one.
    get.numbers = async ({ agentId }) => ({ body: { numbers: await numbers.list(agentId) } });
    post['number-create'] = async ({ agentId, user }, b) => {
      const { number, error } = readNumber(b);
      if (error) return bad(error);
      const r = await numbers.create(agentId, number, who(user));
      if (r.error) return { status: r.error === 'meta_refused' ? 422 : 409, body: r };
      return { body: { ok: true, number: r.number } };
    };
    post['number-delete'] = async ({ agentId }, b) => {
      if (!UUID.test(String(b.id ?? ''))) return bad('id_invalid');
      return (await numbers.remove(agentId, b.id)) ? { body: { ok: true } } : { status: 404, body: { error: 'not_found' } };
    };
  }
  if (numbers && lists) {
    // The plugin's list sources, each with the number it was given (null = the installation's).
    get['number-sources'] = async ({ agentId, language }) => {
      const given = await numbers.sources(agentId);
      return { body: { sources: (await lists.sources(agentId, language)).map((s) => ({ id: s.id, label: s.label, numberId: given[s.id] ?? null })) } };
    };
    post['number-source-set'] = async ({ agentId, language }, b) => {
      if (b.numberId != null && !UUID.test(String(b.numberId))) return bad('id_invalid');
      if (!(await lists.sources(agentId, language)).some((s) => s.id === b.source)) return bad('source_invalid');
      return (await numbers.setSource(agentId, b.source, b.numberId ?? null)) ? { body: { ok: true } } : { status: 404, body: { error: 'not_found' } };
    };
  }
  if (automations && readAutomation) {
    const uuid = (v) => (UUID.test(String(v ?? '')) ? String(v) : null);
    const missing = { status: 404, body: { error: 'not_found' } };
    // triggers = what the plugin offers this assistant (none = the screen shows no
    // automations); live: false = automations here reach only the assistant's test contacts.
    get.automations = async ({ agentId, language }) => ({ body: { automations: await automations.list(agentId), triggers: await automations.triggers(agentId, language),
      live: automations.live() } });
    // How many people a trigger names now: a count, never who.
    get['automation-due'] = async ({ agentId, language, query }) => {
      const r = await automations.due(agentId, query.get('trigger') ?? '', language);
      return r.error ? { status: r.error === 'trigger_invalid' ? 400 : 409, body: r } : { body: r };
    };
    post['automation-create'] = async ({ agentId, user, language }, b) => {
      const { automation, error } = readAutomation(b);
      if (error) return bad(error);
      const r = await automations.create(agentId, automation, who(user), language);
      return r.error ? { status: 409, body: r } : { body: { ok: true, ...r } };
    };
    for (const act of ['pause', 'resume']) {
      post[`automation-${act}`] = async ({ agentId }, b) => {
        if (!uuid(b.id)) return bad('id_invalid');
        if (await automations[act](agentId, b.id)) return { body: { ok: true } };
        return (await automations.get(agentId, b.id)) ? { status: 409, body: { error: 'automation_state' } } : missing;
      };
    }
    post['automation-delete'] = async ({ agentId }, b) => {
      if (!uuid(b.id)) return bad('id_invalid');
      return (await automations.remove(agentId, b.id)) ? { body: { ok: true } } : missing;
    };
  }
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
