// Owner's view of public support (public-support.mjs): configuring an assistant's
// public mode, viewing contacts and conversations (read-only), blocking,
// exporting and deleting a contact. The screen is web/public/public-support.html (/public-support).
//
// Every route requires a session. Who reaches an assistant is decided once, by access():
// its owner, or a member of the client area it is in (client-areas.mjs), with that member's
// role. The store is then called with the owner's id, so the owner check in its SQL
// (agents.user_id) stays as a second lock. A contact or assistant nobody let you into
// responds with 404, same as an id that doesn't exist; one you see but your role can't
// change responds with 403. The ones that change state are POST and go through the server's global CSRF.
import { readBody } from '../../http-body.mjs';
import { webFieldsFromBody } from './public-web.mjs';
import { AGENT_HOURLY_LIMIT_MAX, CONTATOS_POR_PAGINA, CONVERSATION_IDLE_MAX, chaveDoContato } from './public-support.mjs';
import { waPhoneVariants } from '../../wa-phone.mjs';
import { AGENT_PROMPT_KINDS, PROMPT_MAX, asEdit, textState } from './public-support-prompts.mjs';
import { LINK_SITES_MAX, normalizeSite } from '../../links.mjs';
import { METRICS_PATH, METRIC_DAYS, METRIC_RANGE_MAX, metricRange, todayIn } from './public-support-metrics.mjs';
import { ACTIVITY_PATH } from './client-area-activity.mjs';
import { EVENTS_PATH, eventsCsv, csvCell } from './public-support-events.mjs';
import { normalizaIdioma, defaultLanguage } from '../../locale.mjs';
import { TEST_CONTACTS_PATH, TEST_CONTACTS_MAX, normalizeTestContact } from './public-support-test-contacts.mjs';
import { TEMPLATE_BODY_MAX } from './public-support-panel.mjs';
import { HANDOFF_PATH, REPLY_PATH, REPLY_MAX } from './public-support-handoff.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v) => (UUID.test(String(v || '')) ? String(v) : null);
const inteiro = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : undefined);
const TETO_MAX_USD = 100000;
export const AGENT_TEXTS_PATH = '/api/public-support/texts';
// A panel template's requests (public-support-panel.mjs): ?agent=&template=, then the template's own.
export const TEMPLATE_API_PATH = '/api/public-support/template';
// The profile fields and values the assistant's contacts have (the filter's options),
// and the contacts' profiles as a spreadsheet.
export const PROFILES_PATH = '/api/public-support/profiles';
export const PROFILES_CSV_PATH = '/api/public-support/profiles.csv';
// Contacts a filter or the spreadsheet goes through, newest first; older ones stay out.
export const PROFILE_SCAN_MAX = 5000;
const PROFILE_VALUES_MAX = 50; // a field's values offered in the filter, most common first
// What a client area's admin may send to /api/publico/configurar; anything else is the owner's.
const CLIENT_ADMIN_FIELDS = new Set(['agentId', 'instrucoes', 'linkSites']);
const canEdit = (role) => role === 'owner' || role === 'admin';
// A profile field's values as texts: one, or each item when the field is a list.
const fieldValues = (f) => (Array.isArray(f.value) ? f.value : [String(f.value)]);
// ?field=&value= and ?named=1 (only the contacts the plugin names) → which contacts
// the filter keeps, or null without a filter.
const profileFilter = (url) => {
  const field = url.searchParams.get('field');
  const named = url.searchParams.get('named') === '1';
  if (!field && !named) return null;
  const value = url.searchParams.get('value') ?? '';
  return (c) => (!named || !!c.name) && (!field || c.profile.some((f) => f.label === field && fieldValues(f).includes(value)));
};
// ?number= (the WhatsApp number the contact last wrote to): a registered number's id,
// or `own` for the installation's → what store.contatosDoDono takes as waNumber;
// undefined without the filter.
const numberFilter = (url) => {
  const n = url.searchParams.get('number');
  return n === 'own' ? null : /^\d{5,30}$/.test(n ?? '') ? n : undefined;
};
// ?phone= (a WhatsApp number, as typed: with or without the country code, the ninth digit
// and punctuation) → the contact keys store.contatosDoDono takes as chaves, null without the
// filter. The address is encrypted, so the number is looked up by its blind index, exact only.
const phoneFilter = (url) => {
  const digits = String(url.searchParams.get('phone') ?? '').replace(/\D/g, '');
  if (!digits) return null;
  const numbers = new Set([digits]);
  if (!digits.startsWith('55') && (digits.length === 10 || digits.length === 11)) numbers.add(`55${digits}`);
  return [...new Set([...numbers].flatMap(waPhoneVariants).map((n) => chaveDoContato('whatsapp', n)))];
};
// ?days= or ?from=&to= (metricRange) → the period store.contatosDoDono takes, null without
// one, false when it is not a period the server takes.
const periodFilter = (url) => (['days', 'from', 'to'].some((k) => url.searchParams.has(k)) ? metricRange(url.searchParams, todayIn()) ?? false : null);
const profilesCsv = (contatos) => {
  const labels = [...new Set(contatos.flatMap((c) => c.profile.map((f) => f.label)))];
  const head = ['contact', 'name', 'channel', 'first_contact', 'last_message', 'messages', 'conversations', ...labels];
  const row = (c) => {
    const by = new Map(c.profile.map((f) => [f.label, fieldValues(f).join(', ')]));
    return [c.endereco, c.name ?? '', c.canal, iso(c.criadoEm), iso(c.ultimaEm), c.mensagens, c.conversations, ...labels.map((l) => by.get(l) ?? '')];
  };
  return [head, ...contatos.map(row)].map((line) => line.map(csvCell).join(',')).join('\r\n') + '\r\n';
};
const iso = (d) => (d ? new Date(d).toISOString() : '');
// A template's request body as it came (a spreadsheet, JSON), or null past max.
export function readTemplateBody(req, max = TEMPLATE_BODY_MAX) {
  if (Number(req.headers['content-length'] || 0) > max) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= max) chunks.push(c); else chunks.length = 0; });
    req.once('end', () => resolve(size > max ? null : Buffer.concat(chunks)));
    req.once('error', reject);
    req.once('aborted', () => reject(Object.assign(new Error('request aborted'), { code: 'REQUEST_BODY_INTERRUPTED' })));
  });
}

// What comes from the form becomes store.configurar fields; a missing field stays
// as is. Returns {erro} if any value is invalid.
export function camposDaConfig(b = {}) {
  const c = {};
  if (b.ativo !== undefined) { if (typeof b.ativo !== 'boolean') return { erro: 'ativo precisa ser verdadeiro ou falso.' }; c.ativo = b.ativo; }
  if (b.instrucoes !== undefined) { if (typeof b.instrucoes !== 'string') return { erro: 'Instruções inválidas.' }; c.instrucoes = b.instrucoes; }
  if (b.retencaoDias !== undefined) {
    c.retencaoDias = inteiro(b.retencaoDias, 1, 3650);
    if (c.retencaoDias === undefined) return { erro: 'A retenção vai de 1 a 3650 dias.' };
  }
  if (b.limitePorHora !== undefined) {
    c.limitePorHora = inteiro(b.limitePorHora, 1, 600);
    if (c.limitePorHora === undefined) return { erro: 'O limite por hora vai de 1 a 600 mensagens.' };
  }
  if (b.tetoDiarioUsd !== undefined) {
    const t = b.tetoDiarioUsd;
    if (t !== null && !(typeof t === 'number' && Number.isFinite(t) && t > 0 && t <= TETO_MAX_USD)) return { erro: 'server.public_daily_cap_invalid' };
    c.tetoDiarioUsd = t;
  }
  if (b.agentHourlyLimit !== undefined) {
    c.agentHourlyLimit = inteiro(b.agentHourlyLimit, 1, AGENT_HOURLY_LIMIT_MAX);
    if (c.agentHourlyLimit === undefined) return { erro: 'server.public_agent_hourly_limit_invalid' };
  }
  if (b.conversationIdleMinutes !== undefined) {
    c.conversationIdleMinutes = b.conversationIdleMinutes === null ? null : inteiro(b.conversationIdleMinutes, 1, CONVERSATION_IDLE_MAX);
    if (c.conversationIdleMinutes === undefined) return { erro: 'server.public_conversation_idle_invalid' };
  }
  if (b.linkSites !== undefined) {
    if (!Array.isArray(b.linkSites) || b.linkSites.length > LINK_SITES_MAX) return { erro: 'server.public_link_sites_too_many' };
    const sites = b.linkSites.map(normalizeSite);
    if (sites.some((s) => !s)) return { erro: 'server.public_link_site_invalid' };
    c.linkSites = [...new Set(sites)];
  }
  return { campos: c };
}

// deps: routes (routes.mjs), store (createPublicoStore), send/fail/tooManyRequests
// from the server, agenteDoNumero() = id of the assistant that serves the installation's number,
// webStore (public-web.mjs) = the website and API channel's settings, available() → false
// while the installation keeps public support off (the screen then says why).
// prompts (public-support-prompts.mjs) + defaultTexts(agentId) → {written, spoken}
// (the plugin's texts, public-support.mjs) = the assistant's editable texts.
// avatar (public-avatar.mjs) = the face on the web channel, when the server has avatars.
// areas (client-areas.mjs) = who else reaches an assistant; null = only its owner.
// metrics (public-support-metrics.mjs) = the assistant's volume, for every role, with
// metricCards({agentId, contactId?, days, from, to, language}) → the plugin's cards (public-support.mjs); language = the page's (?lang).
// metricHide({agentId}) → the volume boxes the plugin hides for that assistant (public-support.mjs).
// metricSegment({agentId, language}) → the plugin's dashboard filter or null (public-support.mjs).
// contactProfiles({agentId, language, contacts: [{id, notes, channel, address}]}) → the plugin's profile of each contact (public-support.mjs).
// contactNames({agentId, contacts: [{id, notes, channel, address, profileName?}]}) → the plugin's name and mark ({name?, tag?}) for each contact it knows (public-support.mjs).
// activity (client-area-activity.mjs) = the access log; each route below records its action there.
// events (public-support-events.mjs) = what the plugin recorded and the link clicks, as a spreadsheet
// and as the metrics' click count.
// testContacts (public-support-test-contacts.mjs) = who the metrics leave out, kept by the owner and area admins.
// panel (public-support-panel.mjs) = the menu items and templates each assistant's panel shows; a route of
// an item that is off answers 404, as for an assistant you cannot reach. null = every item on, no templates.
// handoff (public-support-handoff.mjs) = a person takes a contact's conversation over from the assistant.
// whatsappReply = { enabled(), windowMs, send(to, text, {userId, agentId}) }: how what that person writes
// reaches a contact on the installation's number; null = it can't.
// numbers(agentId) → [{phoneId, label}] = the extra WhatsApp numbers the assistant answers (wa-numbers.mjs):
// with any, the contact list filters by the number each contact wrote to.
export function registrarRotasDoDono({ rotas, store, webStore, send, fail, tooManyRequests, agenteDoNumero, available = async () => true,
  prompts = null, defaultTexts = async () => ({ written: '', spoken: null }), avatar = null, areas = null, metrics = null, metricCards = async () => [], metricHide = async () => [], metricSegment = async () => null, contactProfiles = async () => ({}), contactNames = async () => ({}), activity = null, events = null, testContacts = null, panel = null, handoff = null, whatsappReply = null, numbers = async () => [] }) {
  // Wraps each route: session, no cache, request limit and no-detail error.
  const rota = (metodo, caminho, tratar) => rotas.registrar(metodo, caminho, async (req, res, url, ctx) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = await ctx.currentUser?.();
    if (!user) return send(res, 401, { error: 'Faça login pra ver o atendimento ao público.' });
    if (tooManyRequests(req, res, 'publico-dono', 120, 60_000)) return;
    try { return await tratar({ req, res, url, user }); }
    catch (e) { return fail(res, 500, 'Falha no atendimento ao público.', e); }
  });
  const naoAchei = (res) => send(res, 404, { error: 'Não encontrado.' });
  const forbidden = (res) => send(res, 403, { error: 'forbidden' });
  // → { ownerId, role } of the assistant or contact in the request, or null (= 404).
  const agentAccess = async (user, id) => {
    const agentId = uuid(id);
    if (!agentId) return null;
    return areas ? areas.agentAccess(user.id, agentId) : { ownerId: user.id, role: 'owner', agentId };
  };
  // A contact is opened under Conversations, so it answers only while that item is on.
  const contatoDoPedido = async (user, id) => {
    const c = uuid(id);
    const acc = c && (areas ? await areas.contactAccess(user.id, c) : { ownerId: user.id, role: 'owner' });
    const agentId = acc && (await store.contatoDoDono(acc.ownerId, c));
    return agentId && (await moduleOn({ agentId }, 'conversations')) ? { ...acc, agentId, contatoId: c } : null;
  };
  // acc = what agentAccess or contatoDoPedido resolved.
  const record = (user, acc, action, detail = null) => activity?.record({ ownerId: acc.ownerId, actorId: user.id,
    agentId: acc.agentId ?? null, areaId: acc.areaId ?? null, action, detail });
  // Contacts with each one's profile, name and mark, as the plugin reads their notes (in the page's
  // language). Without a name from the plugin, the name the person's channel profile carries, when
  // the contact has one; the stored profile name itself never leaves the server.
  const withProfiles = async (acc, language, contatos) => {
    const notes = await store.notesOf(contatos.map((c) => c.id));
    const contacts = contatos.map((c) => ({ id: c.id, notes: notes[c.id], channel: c.canal, address: c.endereco, ...(c.profileName ? { profileName: c.profileName } : {}) }));
    const [profiles, names] = await Promise.all([contactProfiles({ agentId: acc.agentId, language, contacts }),
      contactNames({ agentId: acc.agentId, contacts })]);
    return contatos.map(({ profileName, ...c }) => {
      const name = names[c.id]?.name || profileName, tag = names[c.id]?.tag;
      return { ...c, profile: profiles[c.id] || [], ...(name ? { name } : {}), ...(tag ? { tag } : {}) };
    });
  };
  // The assistant's contacts from the newest (or from before `antes`), page by page,
  // with their profiles: those `keep` takes, up to `max`, out of at most PROFILE_SCAN_MAX.
  // period, waNumber, chaves: see store.contatosDoDono.
  const scanProfiles = async (acc, language, { antes = null, keep = () => true, max = Infinity, period = null, waNumber, chaves = null } = {}) => {
    const out = [];
    for (let seen = 0, cursor = antes; out.length < max && seen < PROFILE_SCAN_MAX;) {
      const page = await store.contatosDoDono(acc.ownerId, acc.agentId, { antes: cursor, period, waNumber, chaves });
      for (const c of await withProfiles(acc, language, page)) if (keep(c) && out.length < max) out.push(c);
      if (page.length < CONTATOS_POR_PAGINA) break;
      seen += page.length; cursor = new Date(page.at(-1).ultimaEm).toISOString();
    }
    return out;
  };
  // Whether any of these menu items is on for the assistant acc resolved.
  const moduleOn = async (acc, ...modules) => {
    if (!panel) return true;
    const on = (await panel.items(acc.agentId)).modules;
    return modules.some((m) => on[m]);
  };
  const pageLanguage = (url) => normalizaIdioma(url.searchParams.get('lang')) ?? defaultLanguage();

  rota('GET', '/api/publico/agentes', async ({ res, user }) => {
    const doNumero = agenteDoNumero();
    const areaOf = areas ? await areas.areaOfAgents(user.id) : new Map();
    const agentes = (await store.agentesDoDono(user.id)).map((a) => ({
      agentId: a.agent_id, nome: a.nome, configurado: a.configurado, ativo: a.ativo, instrucoes: a.instrucoes,
      retencaoDias: a.retencao_dias, limitePorHora: a.limite_por_hora, tetoDiarioUsd: a.teto_diario_usd, agentHourlyLimit: a.agent_hourly_limit,
      linkSites: a.link_sites, contatos: a.contatos, doNumero: a.agent_id === doNumero, conversationIdleMinutes: a.conversation_idle_minutes,
      webEnabled: a.web_enabled, webOrigins: a.web_origins, webHasKey: a.web_has_key, webKeyIps: a.web_key_ips,
      ...(avatar ? avatar.view(a) : {}),
      role: 'owner', ...(areaOf.get(a.agent_id) || { areaId: null, areaName: null, areaTheme: null }),
    }));
    // The face is set in the assistant's settings; this screen only says whether it is ready.
    const avatarAvailable = !!avatar?.available();
    if (avatarAvailable) for (const a of agentes) a.avatarFace = await avatar.face(a.agentId, user.id);
    // A member sees what their role uses: no spend, limits or website channel settings.
    const asMember = areas ? await areas.memberAgents(user.id) : [];
    // Opening the panel as a member goes in each owner's log, once per sign-in and area.
    const signedIn = new Map(asMember.map((m) => [m.ownerId + m.areaId, m]));
    for (const m of signedIn.values()) await activity?.recordSignIn({ ownerId: m.ownerId, actorId: user.id, areaId: m.areaId, since: user.session_started_at ?? null });
    for (const ownerId of new Set(asMember.map((m) => m.ownerId))) {
      const ofOwner = new Map(asMember.filter((m) => m.ownerId === ownerId).map((m) => [m.agentId, m]));
      for (const a of await store.agentesDoDono(ownerId)) {
        const m = ofOwner.get(a.agent_id);
        if (m) agentes.push({ agentId: a.agent_id, nome: a.nome, configurado: a.configurado, ativo: a.ativo, instrucoes: a.instrucoes,
          linkSites: a.link_sites, contatos: a.contatos, doNumero: a.agent_id === doNumero, role: m.role, areaId: m.areaId, areaName: m.areaName, areaTheme: m.areaTheme });
      }
    }
    if (panel) for (const a of agentes) a.panel = await panel.page(a.agentId);
    // panelAccount: the person has only this screen (client-areas.mjs), so it offers no way back to the app.
    return send(res, 200, { agentes, signupOpen: !(await available()), avatarAvailable, panelAccount: !!(await areas?.isPanelAccount(user.id)) });
  });

  rota('POST', '/api/publico/configurar', async ({ req, res, user }) => {
    const b = await readBody(req);
    const acc = await agentAccess(user, b.agentId);
    if (!acc) return naoAchei(res);
    const agentId = acc.agentId;
    if (acc.role !== 'owner' && (acc.role !== 'admin' || Object.keys(b).some((k) => !CLIENT_ADMIN_FIELDS.has(k)))) return forbidden(res);
    const { campos, erro } = camposDaConfig(b);
    if (acc.role !== 'owner') {
      if (!(await moduleOn(acc, 'agent'))) return naoAchei(res);
      if (erro) return send(res, 400, { error: erro });
      const r = await store.configurar(agentId, acc.ownerId, campos);
      if (!r) return naoAchei(res);
      await record(user, acc, 'settings_changed');
      return send(res, 200, { ok: true, agentId: r.agent_id, instrucoes: r.instrucoes, linkSites: r.link_sites });
    }
    const web = webFieldsFromBody(b);
    const face = avatar ? avatar.fields(b) : { campos: {} };
    if (erro || web.erro || face.erro) return send(res, 400, { error: erro || web.erro || face.erro });
    const r = await store.configurar(agentId, user.id, campos);
    if (!r) return naoAchei(res);
    const w = await webStore.configure(agentId, user.id, web.campos);
    if (!w) return naoAchei(res);
    const v = avatar && (await avatar.configure(agentId, user.id, face.campos));
    if (avatar && !v) return naoAchei(res);
    // Sessions the new settings no longer allow end now.
    if (avatar) avatar.agentChanged(agentId).catch((e) => console.error('[publico] avatar:', e?.message ?? e));
    await record(user, acc, 'settings_changed');
    return send(res, 200, { ...(v ? avatar.view(v) : {}), ok: true, agentId: r.agent_id, ativo: r.ativo, instrucoes: r.instrucoes, retencaoDias: r.retencao_dias,
      limitePorHora: r.limite_por_hora, tetoDiarioUsd: r.teto_diario_usd, agentHourlyLimit: r.agent_hourly_limit, linkSites: r.link_sites,
      conversationIdleMinutes: r.conversation_idle_minutes,
      webEnabled: w.web_enabled, webOrigins: w.web_origins, webHasKey: w.web_has_key, webKeyIps: w.web_key_ips });
  });

  // New server key for the website and API channel. It is shown only in this reply.
  rota('POST', '/api/publico/web-key', async ({ req, res, user }) => {
    const acc = await agentAccess(user, (await readBody(req)).agentId);
    if (!acc) return naoAchei(res);
    if (acc.role !== 'owner') return forbidden(res);
    const key = await webStore.newKey(acc.agentId, user.id);
    if (!key) return naoAchei(res);
    await record(user, acc, 'web_key_created');
    return send(res, 200, { ok: true, key });
  });

  // Newest first, a page at a time; ?limit= for a shorter page (the dashboard's latest ones),
  // ?days= or ?from=&to= (metricRange) for only the contacts with messages in that period,
  // ?segment= (segmentOf) for only one side of the plugin's filter, ?number= (numberFilter)
  // for only who wrote to one WhatsApp number, ?phone= (phoneFilter) for one number's contact.
  rota('GET', '/api/publico/contatos', async ({ res, url, user }) => {
    const acc = await agentAccess(user, url.searchParams.get('agente'));
    if (!acc || !(await moduleOn(acc, 'dashboard', 'conversations'))) return naoAchei(res);
    const antes = url.searchParams.get('antes');
    const quando = antes && !Number.isNaN(Date.parse(antes)) ? new Date(antes).toISOString() : null;
    const language = pageLanguage(url), keep = profileFilter(url), waNumber = numberFilter(url), chaves = phoneFilter(url);
    const period = periodFilter(url);
    if (period === false) return badPeriod(res);
    const { segment } = await segmentOf(acc, url, language);
    // With a profile filter, a page is the next contacts it keeps.
    const contatos = keep ? await scanProfiles(acc, language, { antes: quando, keep, max: CONTATOS_POR_PAGINA, period, waNumber, chaves })
      : await withProfiles(acc, language, await store.contatosDoDono(acc.ownerId, acc.agentId, { antes: quando, limite: Number(url.searchParams.get('limit')) || undefined, period, segment, waNumber, chaves }));
    // Who wrote to an extra number carries the name people here gave it.
    const labels = contatos.some((c) => c.waNumber) ? new Map((await numbers(acc.agentId)).map((n) => [n.phoneId, n.label])) : null;
    return send(res, 200, { contatos: contatos.map(({ waNumber: on, ...c }) => (labels?.get(on) ? { ...c, numberLabel: labels.get(on) } : c)) });
  });

  // The filter's options: each profile field the contacts have, with its values, most common
  // first, and how many contacts the plugin names (the "named only" box shows when any).
  // numbers = the assistant's extra WhatsApp numbers, when it has any (the ?number= filter).
  rota('GET', PROFILES_PATH, async ({ res, url, user }) => {
    const acc = await agentAccess(user, url.searchParams.get('agent'));
    if (!acc || !(await moduleOn(acc, 'conversations'))) return naoAchei(res);
    const fields = new Map();
    let named = 0;
    for (const c of await scanProfiles(acc, pageLanguage(url))) {
      if (c.name) named++;
      for (const f of c.profile) {
        const counts = fields.get(f.label) ?? fields.set(f.label, new Map()).get(f.label);
        for (const v of fieldValues(f)) counts.set(v, (counts.get(v) ?? 0) + 1);
      }
    }
    const extra = (await numbers(acc.agentId)).map((n) => ({ id: n.phoneId, label: n.label }));
    return send(res, 200, { named, fields: [...fields].map(([label, counts]) => ({ label,
      values: [...counts].sort((a, b) => b[1] - a[1]).slice(0, PROFILE_VALUES_MAX).map(([value, count]) => ({ value, count })) })),
      ...(extra.length ? { numbers: extra } : {}) });
  });

  // The contacts' profiles as a spreadsheet (only those the filters keep, when there are any,
  // the period among them): personal data, so only for who can edit, and it goes in the access log.
  rota('GET', PROFILES_CSV_PATH, async ({ res, url, user }) => {
    const acc = await agentAccess(user, url.searchParams.get('agent'));
    if (!acc || !(await moduleOn(acc, 'conversations'))) return naoAchei(res);
    if (!canEdit(acc.role)) return forbidden(res);
    const keep = profileFilter(url), waNumber = numberFilter(url), period = periodFilter(url), chaves = phoneFilter(url);
    if (period === false) return badPeriod(res);
    const contatos = await scanProfiles(acc, pageLanguage(url), { ...(keep ? { keep } : {}), period, waNumber, chaves });
    await record(user, acc, 'profiles_exported', { rows: contatos.length, filtered: !!keep || !!period || waNumber !== undefined || !!chaves });
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="profiles-${acc.agentId}.csv"` });
    return res.end('\ufeff' + profilesCsv(contatos));
  });

  rota('GET', '/api/publico/conversa', async ({ res, url, user }) => {
    const c = await contatoDoPedido(user, url.searchParams.get('contato'));
    if (!c) return naoAchei(res);
    const antes = Number(url.searchParams.get('antes'));
    const after = Number(url.searchParams.get('after'));
    const since = Number.isSafeInteger(after) && after > 0 ? after : null;
    // Opening it is the first page; paging back through it, or asking what arrived
    // since (after), is the same opening.
    if (!url.searchParams.has('antes') && since == null) await record(user, c, 'conversation_opened');
    // held = who holds the conversation now, for the open one to follow it.
    return send(res, 200, { mensagens: await store.conversaDoDono(c.ownerId, c.contatoId, { antes: Number.isSafeInteger(antes) && antes > 0 ? antes : null, after: since }),
      ...(handoff ? { held: (await handoff.contact(c.contatoId))?.held ?? null } : {}) });
  });

  rota('POST', '/api/publico/bloquear', async ({ req, res, user }) => {
    const b = await readBody(req);
    const c = await contatoDoPedido(user, b.contatoId);
    if (!c) return naoAchei(res);
    if (!canEdit(c.role)) return forbidden(res);
    const { contatoId } = c;
    if (typeof b.bloqueado !== 'boolean') return send(res, 400, { error: 'bloqueado precisa ser verdadeiro ou falso.' });
    await store.bloquear(contatoId, b.bloqueado);
    if (b.bloqueado) avatar?.contactClosed(contatoId);
    await record(user, c, b.bloqueado ? 'contact_blocked' : 'contact_unblocked');
    return send(res, 200, { ok: true, bloqueado: b.bloqueado });
  });

  // A person takes the contact's conversation over from the assistant (held: true) or
  // hands it back (public-support-handoff.mjs).
  if (handoff) rota('POST', HANDOFF_PATH, async ({ req, res, user }) => {
    const b = await readBody(req);
    const c = await contatoDoPedido(user, b.contactId);
    if (!c) return naoAchei(res);
    if (!canEdit(c.role)) return forbidden(res);
    if (typeof b.held !== 'boolean') return send(res, 400, { error: 'held_required' });
    if (!b.held) {
      if (await handoff.release(c.contatoId)) await record(user, c, 'conversation_released');
      return send(res, 200, { ok: true, held: null });
    }
    const held = await handoff.take(c.contatoId, user);
    if (!held) return send(res, 409, { error: 'contact_blocked' });
    avatar?.contactClosed(c.contatoId);
    await record(user, c, 'conversation_taken');
    return send(res, 200, { ok: true, held });
  });

  // What the person holding a conversation writes to the contact. It leaves on the
  // contact's channel first and is recorded once it left. On WhatsApp a free text
  // only reaches a contact who wrote within whatsappReply.windowMs: Meta takes a
  // later one and drops it, so it is refused here. On the web the visitor's page
  // reads it from the conversation.
  if (handoff) rota('POST', REPLY_PATH, async ({ req, res, user }) => {
    const b = await readBody(req);
    const c = await contatoDoPedido(user, b.contactId);
    if (!c) return naoAchei(res);
    if (!canEdit(c.role)) return forbidden(res);
    const text = typeof b.text === 'string' ? b.text.trim() : '';
    if (!text || text.length > REPLY_MAX) return send(res, 400, { error: 'text_invalid' });
    const contact = await handoff.contact(c.contatoId);
    if (!contact) return naoAchei(res);
    if (contact.blocked) return send(res, 409, { error: 'contact_blocked' });
    if (contact.stopped) return send(res, 409, { error: 'contact_stopped' });
    if (!contact.held) return send(res, 409, { error: 'not_held' });
    let partial = false;
    if (contact.channel === 'whatsapp') {
      // The reply leaves through the number the contact wrote to: an extra number of
      // this assistant that is still registered, or the installation's.
      const number = contact.waNumber ? whatsappReply?.number?.(contact.waNumber, c.agentId) ?? null : null;
      if (!whatsappReply?.enabled() || (contact.waNumber ? !number : agenteDoNumero() !== c.agentId)) return send(res, 409, { error: 'channel_unavailable' });
      if (!contact.lastInboundAt || Date.now() - new Date(contact.lastInboundAt).getTime() >= whatsappReply.windowMs) return send(res, 409, { error: 'window_closed' });
      try { await whatsappReply.send(contact.address, text, { userId: c.ownerId, agentId: c.agentId, ...(number ? { number } : {}) }); }
      catch (e) {
        // A long text goes out in parts: when some left, the contact read them, so it is recorded.
        if (!e?.wamids?.length) return fail(res, 502, 'not_delivered', e);
        partial = true;
      }
    }
    const message = await handoff.reply(c.contatoId, user, text);
    if (!message) return naoAchei(res);
    await record(user, c, 'reply_sent');
    return send(res, 200, { ok: true, message, ...(partial ? { partial: true } : {}) });
  });

  rota('POST', '/api/publico/apagar', async ({ req, res, user }) => {
    const c = await contatoDoPedido(user, (await readBody(req)).contatoId);
    if (!c) return naoAchei(res);
    if (!canEdit(c.role)) return forbidden(res);
    const { contatoId } = c;
    await store.apagarContato(contatoId);
    avatar?.contactClosed(contatoId);
    await record(user, c, 'contact_deleted');
    return send(res, 200, { ok: true });
  });

  // Data subject access request (LGPD): the owner downloads everything that exists about the contact.
  rota('GET', '/api/publico/exportar', async ({ res, url, user }) => {
    const c = await contatoDoPedido(user, url.searchParams.get('contato'));
    if (!c) return naoAchei(res);
    if (!canEdit(c.role)) return forbidden(res);
    const { contatoId } = c;
    const dados = await store.exportar(contatoId);
    if (!dados) return naoAchei(res);
    await record(user, c, 'contact_exported');
    return send(res, 200, dados, { 'content-disposition': `attachment; filename="contato-${contatoId}.json"` });
  });

  // ?days= one of METRIC_DAYS, or ?from=&to= (metricRange).
  const badPeriod = (res) => send(res, 400, { error: 'bad_days', allowed: METRIC_DAYS, maxDays: METRIC_RANGE_MAX });
  // ?segment=in|out: one side of the plugin's dashboard filter (metricSegment). → {offer: what
  // the page shows ({label, inside, outside}, or null), segment: what the queries take, or
  // null for everyone (no filter, no value, or a filter the assistant doesn't have).
  async function segmentOf(acc, url, language) {
    const s = await metricSegment({ agentId: acc.agentId, language });
    const side = url.searchParams.get('segment');
    if (!s) return { offer: null, segment: null };
    return { offer: { label: s.label, inside: s.inside, outside: s.outside }, segment: side === 'in' || side === 'out' ? { step: s.step, has: side === 'in' } : null };
  }
  if (metrics) rota('GET', METRICS_PATH, async ({ res, url, user }) => {
    const language = normalizaIdioma(url.searchParams.get('lang')) ?? defaultLanguage();
    // ?contact: one conversation's cards, whoever can open it sees them.
    if (url.searchParams.has('contact')) {
      const c = await contatoDoPedido(user, url.searchParams.get('contact'));
      if (!c) return naoAchei(res);
      return send(res, 200, { cards: await metricCards({ agentId: c.agentId, contactId: c.contatoId, language }) });
    }
    const acc = await agentAccess(user, url.searchParams.get('agent'));
    if (!acc || !(await moduleOn(acc, 'dashboard'))) return naoAchei(res);
    const range = metricRange(url.searchParams, todayIn());
    if (!range) return badPeriod(res);
    const { offer, segment } = await segmentOf(acc, url, language);
    const [volume, hide] = await Promise.all([metrics.volume(acc.ownerId, acc.agentId, range, { segment }), metricHide({ agentId: acc.agentId })]);
    if (!volume.daily.length) return send(res, 200, { ...volume, cards: [], clicks: null, hide, segment: offer });
    const { from, to, days } = range;
    // clicks = the link buttons pressed in the period (/go); null without events or when
    // a plugin card already counts them button by button (clicks: true).
    const [cards, clicks] = await Promise.all([metricCards({ agentId: acc.agentId, days, from, to, language, segment }),
      events ? events.count(acc.agentId, { from, to, segment }, { kind: 'link_click' }) : null]);
    return send(res, 200, { ...volume, cards, clicks: cards.some((c) => c.clicks) ? null : clicks, hide, segment: offer });
  });

  // The period's events as a spreadsheet, for everyone who sees the metrics.
  if (events && metrics) rota('GET', EVENTS_PATH, async ({ res, url, user }) => {
    const acc = await agentAccess(user, url.searchParams.get('agent'));
    if (!acc || !(await moduleOn(acc, 'dashboard'))) return naoAchei(res);
    const range = metricRange(url.searchParams, todayIn());
    if (!range) return badPeriod(res);
    const { segment } = await segmentOf(acc, url, pageLanguage(url));
    const rows = await events.list(acc.ownerId, acc.agentId, { ...range, segment });
    if (!rows) return naoAchei(res);
    await record(user, acc, 'events_exported', { from: range.from, to: range.to, rows: rows.length, ...(segment ? { segment: segment.has ? 'in' : 'out' } : {}) });
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="events-${acc.agentId}-${range.from}-${range.to}.csv"` });
    return res.end('\ufeff' + eventsCsv(rows));
  });

  // The access log: only the owner of the assistants reads it; an area's members get 403.
  if (activity) rota('GET', ACTIVITY_PATH, async ({ res, url, user }) => {
    const acc = await agentAccess(user, url.searchParams.get('agent'));
    if (!acc) return naoAchei(res);
    if (acc.role !== 'owner') return forbidden(res);
    const before = Number(url.searchParams.get('before'));
    return send(res, 200, { lines: await activity.list({ ownerId: acc.ownerId, before: Number.isSafeInteger(before) && before > 0 ? before : null }) });
  });

  // The assistant's test contacts: one e-mail or phone number per entry. Only the owner
  // and an area admin see and change them (they are people's addresses).
  if (testContacts) rota('GET', TEST_CONTACTS_PATH, async ({ res, url, user }) => {
    const acc = await agentAccess(user, url.searchParams.get('agent'));
    if (!acc || !(await moduleOn(acc, 'agent'))) return naoAchei(res);
    if (!canEdit(acc.role)) return forbidden(res);
    const entries = await testContacts.list(acc.agentId, acc.ownerId);
    return entries ? send(res, 200, { entries }) : naoAchei(res);
  });
  if (testContacts) rota('POST', TEST_CONTACTS_PATH, async ({ req, res, user }) => {
    const b = await readBody(req);
    const acc = await agentAccess(user, b.agentId);
    if (!acc || !(await moduleOn(acc, 'agent'))) return naoAchei(res);
    if (!canEdit(acc.role)) return forbidden(res);
    if (!Array.isArray(b.entries) || b.entries.length > TEST_CONTACTS_MAX) return send(res, 400, { error: 'server.public_test_contacts_too_many' });
    const entries = b.entries.map(normalizeTestContact);
    if (entries.some((e) => !e)) return send(res, 400, { error: 'server.public_test_contact_invalid' });
    const r = await testContacts.save(acc.agentId, acc.ownerId, [...new Set(entries)]);
    if (!r) return naoAchei(res);
    await record(user, acc, 'test_contacts_changed', { count: r.entries.length });
    return send(res, 200, { ok: true, ...r });
  });

  // A template's requests: GET for every role, POST (an upload, a check that costs) for the owner and
  // area admins, logged. Off, not fitting this assistant, or its module off = 404. The template's
  // api({method, query, body, agentId, ownerId, role, language, user}) → {status?, body}: body is the JSON
  // answer, status 200 or a 4xx; a throw is a 500 with no detail. user = {id, name, email} of who asks
  // (e.g. to record who sent an upload).
  for (const method of ['GET', 'POST']) {
    if (panel) rota(method, TEMPLATE_API_PATH, async ({ req, res, url, user }) => {
      const tpl = panel.template(url.searchParams.get('template'));
      const acc = tpl?.api && (await agentAccess(user, url.searchParams.get('agent')));
      if (!acc) return naoAchei(res);
      const on = await panel.items(acc.agentId);
      if (!on.templates[tpl.id] || !on.modules[tpl.module]) return naoAchei(res);
      if (method === 'POST' && !canEdit(acc.role)) return forbidden(res);
      const body = method === 'POST' ? await readTemplateBody(req) : null;
      if (method === 'POST' && !body) return send(res, 413, { error: 'too_large', max: TEMPLATE_BODY_MAX });
      if (method === 'POST') await record(user, acc, 'template_used', { template: tpl.id });
      const r = await tpl.api({ method, query: url.searchParams, body, agentId: acc.agentId, ownerId: acc.ownerId, role: acc.role, language: pageLanguage(url),
        user: { id: user.id, name: user.name ?? null, email: user.email ?? null } });
      const status = Number.isInteger(r?.status) && r.status >= 200 && r.status < 500 ? r.status : 200;
      return send(res, status, r?.body ?? null);
    });
  }

  if (prompts) registerAgentTexts();

  // The assistant's written and spoken texts: the plugin's default prefilled, the
  // owner's edits with their versions. Spoken exists only when the plugin has a
  // default for it (the assistant answers voice). Written stays off the screen
  // (null) while there is neither a default nor an edit: the extra instructions
  // already cover an assistant without a plugin text.
  function registerAgentTexts() {
    const notFound = (res) => send(res, 404, { error: 'not_found' });
    const key = (agentId, kind, acc) => ({ agentId, kind, userId: acc.ownerId });
    const fallbackOf = (d, kind) => (kind === 'spoken' ? d.spoken : d.written);

    rota('GET', AGENT_TEXTS_PATH, async ({ res, url, user }) => {
      const acc = await agentAccess(user, url.searchParams.get('agent'));
      if (!acc || !(await moduleOn(acc, 'agent'))) return notFound(res);
      const { agentId } = acc;
      const d = await defaultTexts(agentId);
      const written = await textState(prompts, key(agentId, 'written', acc), d.written);
      if (!written) return notFound(res);
      const spoken = d.spoken == null ? null : await textState(prompts, key(agentId, 'spoken', acc), d.spoken);
      return send(res, 200, { written: d.written || written.content ? written : null, spoken });
    });

    // Body { agentId, kind, content? | versionId? }. Resolves who may edit and the
    // text's default: null = 404 (no access, or that text can't be edited here),
    // { forbidden } = a role that only reads.
    const editable = async (b, user) => {
      const acc = await agentAccess(user, b?.agentId);
      if (!acc || !AGENT_PROMPT_KINDS.includes(b.kind) || !(await moduleOn(acc, 'agent'))) return null;
      if (!canEdit(acc.role)) return { forbidden: true };
      const fallback = fallbackOf(await defaultTexts(acc.agentId), b.kind);
      return fallback == null ? null : { agentId: acc.agentId, kind: b.kind, fallback, acc };
    };

    // { content }: '' or the default itself = back to the default.
    rota('POST', AGENT_TEXTS_PATH, async ({ req, res, user }) => {
      const b = await readBody(req);
      const text = await editable(b, user);
      if (!text) return notFound(res);
      if (text.forbidden) return forbidden(res);
      if (typeof b.content !== 'string') return send(res, 400, { error: 'bad_request' });
      if (b.content.trim().length > PROMPT_MAX) return send(res, 400, { error: 'too_long', max: PROMPT_MAX });
      const k = key(text.agentId, text.kind, text.acc);
      if (!(await prompts.save({ ...k, content: asEdit(b.content, text.fallback) }))) return notFound(res);
      await record(user, text.acc, 'text_changed', { kind: text.kind });
      return send(res, 200, await textState(prompts, k, text.fallback));
    });

    rota('POST', AGENT_TEXTS_PATH + '/restore', async ({ req, res, user }) => {
      const b = await readBody(req);
      const text = await editable(b, user);
      if (text?.forbidden) return forbidden(res);
      const k = text && key(text.agentId, text.kind, text.acc);
      if (!k || !(await prompts.restore({ ...k, versionId: b.versionId }))) return notFound(res);
      await record(user, text.acc, 'text_restored', { kind: text.kind });
      return send(res, 200, await textState(prompts, k, text.fallback));
    });
  }
}
