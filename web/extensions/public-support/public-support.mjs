// Public support: an owner's assistant answers someone who is NOT the owner
// (a customer who arrives via the installation's WhatsApp, without an account). Design in
// the "public support" project docs (v2, 2026-10-05).
//
// The turn here is its OWN, not the owner's turn with things removed. Isolation
// comes from the construction: this module doesn't import nor receive anything that reads memory,
// emails, calendar, files, other channels or the owner's routines. The
// only tools are the contact's own (lembrar/consultar) and the plugin ones
// marked `publico: true`. From the agent, the turn reads only the name: instructions, profile and
// agent summary may have the owner's personal data, so support has its
// own instructions in public_agents.
//
// Contact = (assistant, channel, address). The address (phone) is encrypted via the
// vault and the lookup is by blind index; without the vault, public mode doesn't turn on.
import { defaultTimezone } from '../../locale.mjs';
import { runAgent as runAgentPadrao, ToolRegistry } from '../../../core-proto/core.mjs';
import { encMaybe, decMaybe, indiceCego } from '../../vault.mjs';
import { HEALTH_GUARDRAIL } from '../../health-guardrail.mjs';
import { normalizarSaidas, textoDasSaidas, keepLinksToSites, withoutLinksOutside } from './public-support-outputs.mjs';
import { eventsSchema, measureLinks, inSegment, EVENT_KIND, EVENT_REF_MAX, KINDS_PER_STEP_MAX, FUNNEL_STEPS_MAX } from './public-support-events.mjs';
import { testContactsSchema, markIfTest } from './public-support-test-contacts.mjs';
import { handoffSchema, heldNow, HELD_HOURLY_MAX, asModelHistory, PERSON_INSTRUCTION } from './public-support-handoff.mjs';

export const CANAIS_PUBLICOS = ['whatsapp', 'web'];
export const HISTORICO_MAX = 40;      // contact messages that go back to the model
export const MENSAGEM_MAX = 4000;     // chars of the received message
export const ESTADO_MAX_CHAVES = 50;  // short-term memory per contact
export const ESTADO_MAX_VALOR = 500;
export const PASSOS_MAX = 8;
export const LIMITE_POR_HORA = 30;    // messages from a contact per hour that reach the model
export const AGENT_HOURLY_LIMIT = 1000;     // messages per hour to an assistant, all contacts together
export const AGENT_HOURLY_LIMIT_MAX = 100000;
export const DAILY_CAP_DEFAULT_USD = 10;    // daily cap of an assistant whose owner never set one
export const LIMPEZA_LOTE = 5000;
export const CONTATOS_POR_PAGINA = 100;
// The contact list shows each contact's last message up to this many characters, then "...".
export const LAST_MESSAGE_MAX = 100;
const preview = (text) => {
  const chars = [...String(text ?? '').replace(/\s+/g, ' ').trim()];
  return chars.length > LAST_MESSAGE_MAX ? chars.slice(0, LAST_MESSAGE_MAX).join('').trimEnd() + '...' : chars.join('');
};
export const CONVERSA_POR_PAGINA = 100;
export const EVENT_DATA_MAX = 2000;   // chars of the JSON of a page event's data
export const METRIC_CARDS_MAX = 12;   // a plugin's cards next to an assistant's volume
export const METRIC_CARDS_WAIT_MS = 5000;
export const METRIC_HIDEABLE = ['messages']; // volume boxes of the dashboard a plugin may hide
export const CARD_DETAIL_LINES_MAX = 2; // lines under a plugin card's number
export const RANKING_ROWS_MAX = 20;   // rows of a ranking card
export const RANKING_COLUMNS_MAX = 4; // its columns, the name included
export const PROFILE_FIELDS_MAX = 8;  // a plugin's profile fields per contact, on the owner's screen
export const PROFILE_LIST_MAX = 10;   // items in one profile field that is a list (skin concerns...)
export const CONTACT_NAME_MAX = 80;   // the name a plugin gives a contact, on the owner's screen
export const CONTACT_TAG_MAX = 24;    // a plugin's short mark beside a contact's name, on the owner's screen
// The avatar on a website (public-avatar.mjs), off until the owner turns it on.
export const AVATAR_DAILY_MINUTES = 20;     // an assistant's talk time with visitors per day
export const AVATAR_VISITOR_MINUTES = 5;    // a visitor's talk time per 24 h
export const AVATAR_MAX_SESSIONS = 2;       // an assistant's visitor sessions open at once
export const AVATAR_MINUTES_MAX = 1440;
export const AVATAR_SESSIONS_MAX = 100;
// Conversations: with conversation_idle_minutes set, a message after that long
// without messages starts the contact's next conversation (1, 2, 3...). Same
// contact and notes; the model and the web chat read only the current conversation;
// the owner sees every message, with the conversation number. Unset = one conversation.
export const CONVERSATION_IDLE_MAX = 43200; // 30 days

export const esquemaPublico = (S) => `
 CREATE TABLE IF NOT EXISTS ${S}.public_agents (
   agent_id uuid PRIMARY KEY REFERENCES ${S}.agents(id) ON DELETE CASCADE,
   user_id uuid NOT NULL REFERENCES ${S}.users(id) ON DELETE CASCADE,
   ativo boolean NOT NULL DEFAULT false,
   instrucoes text NOT NULL DEFAULT '',
   retencao_dias integer NOT NULL DEFAULT 90 CHECK (retencao_dias BETWEEN 1 AND 3650),
   atualizado_em timestamptz NOT NULL DEFAULT now());
 CREATE TABLE IF NOT EXISTS ${S}.public_contacts (
   id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
   agent_id uuid NOT NULL REFERENCES ${S}.public_agents(agent_id) ON DELETE CASCADE,
   canal text NOT NULL, chave text NOT NULL, endereco text NOT NULL,
   criado_em timestamptz NOT NULL DEFAULT now(), ultima_em timestamptz NOT NULL DEFAULT now(),
   UNIQUE (agent_id, canal, chave));
 CREATE TABLE IF NOT EXISTS ${S}.public_messages (
   id bigserial PRIMARY KEY,
   contact_id uuid NOT NULL REFERENCES ${S}.public_contacts(id) ON DELETE CASCADE,
   role text NOT NULL CHECK (role IN ('user','assistant')), content text NOT NULL,
   criado_em timestamptz NOT NULL DEFAULT now());
 CREATE INDEX IF NOT EXISTS public_messages_contact_idx ON ${S}.public_messages(contact_id, id);
 CREATE TABLE IF NOT EXISTS ${S}.public_contact_state (
   contact_id uuid NOT NULL REFERENCES ${S}.public_contacts(id) ON DELETE CASCADE,
   chave text NOT NULL, valor text NOT NULL, atualizado_em timestamptz NOT NULL DEFAULT now(),
   PRIMARY KEY (contact_id, chave));
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS limite_por_hora integer NOT NULL DEFAULT ${LIMITE_POR_HORA} CHECK (limite_por_hora BETWEEN 1 AND 600);
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS teto_diario_usd numeric(12,4) CHECK (teto_diario_usd > 0);
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS parado_em timestamptz;
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS limite_avisado_em timestamptz;
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS bloqueado_em timestamptz;
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS profile_name text;
 CREATE INDEX IF NOT EXISTS public_contacts_agente_idx ON ${S}.public_contacts(agent_id, ultima_em DESC);
 CREATE INDEX IF NOT EXISTS public_messages_criado_idx ON ${S}.public_messages(criado_em);
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS web_enabled boolean NOT NULL DEFAULT false;
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS web_origins text[] NOT NULL DEFAULT '{}';
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS web_key_hash text;
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS web_key_ips text[] NOT NULL DEFAULT '{}';
 ALTER TABLE ${S}.public_messages ADD COLUMN IF NOT EXISTS outputs jsonb;
 ALTER TABLE ${S}.public_messages ADD COLUMN IF NOT EXISTS event jsonb;
 ALTER TABLE ${S}.public_messages ADD COLUMN IF NOT EXISTS model_content text;
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS agent_hourly_limit integer NOT NULL DEFAULT ${AGENT_HOURLY_LIMIT} CHECK (agent_hourly_limit BETWEEN 1 AND ${AGENT_HOURLY_LIMIT_MAX});
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS link_sites text[] NOT NULL DEFAULT '{}';
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS avatar_enabled boolean NOT NULL DEFAULT false;
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS avatar_daily_minutes integer NOT NULL DEFAULT ${AVATAR_DAILY_MINUTES} CHECK (avatar_daily_minutes BETWEEN 1 AND ${AVATAR_MINUTES_MAX});
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS avatar_visitor_minutes integer NOT NULL DEFAULT ${AVATAR_VISITOR_MINUTES} CHECK (avatar_visitor_minutes BETWEEN 1 AND ${AVATAR_MINUTES_MAX});
 ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS avatar_max_sessions integer NOT NULL DEFAULT ${AVATAR_MAX_SESSIONS} CHECK (avatar_max_sessions BETWEEN 1 AND ${AVATAR_SESSIONS_MAX});
ALTER TABLE ${S}.public_agents ADD COLUMN IF NOT EXISTS conversation_idle_minutes integer CHECK (conversation_idle_minutes BETWEEN 1 AND ${CONVERSATION_IDLE_MAX});
 ALTER TABLE ${S}.public_messages ADD COLUMN IF NOT EXISTS conversation integer NOT NULL DEFAULT 1;
 ALTER TABLE ${S}.public_contacts ADD COLUMN IF NOT EXISTS wa_number text;
${eventsSchema(S)}${testContactsSchema(S)}${handoffSchema(S)}`;

const texto = (v, max) => String(v ?? '').replace(/\u0000/g, '').trim().slice(0, max);
// A note may hold personal data (a name, an e-mail), so it is stored like the
// contact's address: encrypted with the vault key. A note saved in plain text
// before that still reads as it is, even one that happens to start like a ciphertext.
const readNote = (v) => { try { return decMaybe(v); } catch { return v; } };

// A page event: something the person did on a page that is not a typed message
// (picked a color, opened the camera). It takes the place of the message in the
// turn, so the guards, the history and the hourly limit treat it as one.
// {type, data?} → {type, data} or null.
const EVENT_TYPE = /^[a-z][a-z0-9_.-]{0,63}$/;
export function normalizeEvent(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e) || !EVENT_TYPE.test(String(e.type ?? ''))) return null;
  const data = e.data === undefined ? {} : e.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  let json;
  try { json = JSON.stringify(data); } catch { return null; }
  return json.length > EVENT_DATA_MAX ? null : { type: e.type, data: JSON.parse(json) };
}
// What the model and the history read for an event turn.
export const eventText = (e) => `[event: ${e.type}]${Object.keys(e.data).length ? ' ' + JSON.stringify(e.data) : ''}`;
export const chaveDoContato = (canal, endereco) => indiceCego(`${canal}:${endereco}`, 'contato-publico');
// teto_diario_usd null = the owner never set one: DAILY_CAP_DEFAULT_USD applies.
const capColumn = (p = '') => `coalesce(${p}teto_diario_usd, ${DAILY_CAP_DEFAULT_USD})::float AS teto_diario_usd`;
const COLUNAS_AGENTE = `agent_id, user_id, ativo, instrucoes, retencao_dias, limite_por_hora, agent_hourly_limit, link_sites, conversation_idle_minutes, ${capColumn()}`;

// timezone: the "day" of the spend cap starts at midnight of this timezone.
export function createPublicoStore(pool, { S = 'mtr_harness', fuso = defaultTimezone() } = {}) {
  async function transacao(fn) {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  }
  return {
    init: () => pool.query(esquemaPublico(S)),

    // Only the agent's owner configures: the UPDATE/INSERT checks agents.user_id.
    // A missing field stays as is; tetoDiarioUsd: null goes back to the default cap.
    // linkSites: the sites the assistant may send people to (empty = any).
    // conversationIdleMinutes: null = one conversation per contact (see CONVERSATION_IDLE_MAX).
    async configurar(agentId, userId, { ativo, instrucoes, retencaoDias, limitePorHora, tetoDiarioUsd, agentHourlyLimit, linkSites, conversationIdleMinutes } = {}) {
      const { rows } = await pool.query(
        `INSERT INTO ${S}.public_agents (agent_id, user_id, ativo, instrucoes, retencao_dias, limite_por_hora, teto_diario_usd, agent_hourly_limit, link_sites, conversation_idle_minutes)
         SELECT a.id, a.user_id, coalesce($3, false), coalesce($4, ''), coalesce($5, 90), coalesce($6, ${LIMITE_POR_HORA}), $7::numeric,
                coalesce($9, ${AGENT_HOURLY_LIMIT}), coalesce($10::text[], '{}'), $11::integer
           FROM ${S}.agents a WHERE a.id = $1 AND a.user_id = $2
         ON CONFLICT (agent_id) DO UPDATE SET
           ativo = coalesce($3, ${S}.public_agents.ativo),
           instrucoes = coalesce($4, ${S}.public_agents.instrucoes),
           retencao_dias = coalesce($5, ${S}.public_agents.retencao_dias),
           limite_por_hora = coalesce($6, ${S}.public_agents.limite_por_hora),
           teto_diario_usd = CASE WHEN $8 THEN $7::numeric ELSE ${S}.public_agents.teto_diario_usd END,
           agent_hourly_limit = coalesce($9, ${S}.public_agents.agent_hourly_limit),
           link_sites = coalesce($10::text[], ${S}.public_agents.link_sites),
           conversation_idle_minutes = CASE WHEN $12 THEN $11::integer ELSE ${S}.public_agents.conversation_idle_minutes END,
           atualizado_em = now()
         WHERE ${S}.public_agents.user_id = $2
         RETURNING ${COLUNAS_AGENTE}`,
        [agentId, userId, ativo ?? null, instrucoes == null ? null : texto(instrucoes, 20000), retencaoDias ?? null,
          limitePorHora ?? null, tetoDiarioUsd ?? null, tetoDiarioUsd !== undefined, agentHourlyLimit ?? null, linkSites ?? null,
          conversationIdleMinutes ?? null, conversationIdleMinutes !== undefined]);
      return rows[0] || null;
    },

    // Agent config + name. Nothing else about the agent leaves here.
    async agente(agentId) {
      const { rows } = await pool.query(
        `SELECT p.agent_id, p.user_id, p.ativo, p.instrucoes, p.retencao_dias, p.limite_por_hora,
                p.agent_hourly_limit, p.link_sites, p.conversation_idle_minutes, ${capColumn('p.')}, a.name AS nome
           FROM ${S}.public_agents p JOIN ${S}.agents a ON a.id = p.agent_id AND a.user_id = p.user_id
          WHERE p.agent_id = $1 AND a.archived_at IS NULL`, [agentId]);
      return rows[0] || null;
    },

    // waNumber (WhatsApp only): the number the contact wrote to now, a registered
    // extra number's id or null for the installation's (wa-numbers.mjs); it is where
    // a person's reply to the contact leaves from. undefined leaves it as it is.
    // profileName: the name the person's channel profile carries now (WhatsApp sends it beside
    // each message); kept encrypted, like the address, and replaced at each message that brings one.
    async contato(agentId, canal, endereco, { waNumber, profileName = null } = {}) {
      if (!CANAIS_PUBLICOS.includes(canal)) throw Error('canal público desconhecido: ' + canal);
      const end = texto(endereco, 200);
      if (!end) throw Error('contato sem endereço');
      const chave = chaveDoContato(canal, end);
      const wrote = waNumber !== undefined;
      const named = texto(String(profileName ?? '').replace(/\s+/g, ' '), CONTACT_NAME_MAX);
      const extra = [...(wrote ? ['wa_number'] : []), ...(named ? ['profile_name'] : [])];
      const { rows } = await pool.query(
        `INSERT INTO ${S}.public_contacts (agent_id, canal, chave, endereco${extra.map((c) => `, ${c}`).join('')}) VALUES ($1, $2, $3, $4${extra.map((_, i) => `, $${i + 5}`).join('')})
         ON CONFLICT (agent_id, canal, chave) DO UPDATE SET ultima_em = now()${extra.map((c) => `, ${c} = EXCLUDED.${c}`).join('')}
         RETURNING id, canal, endereco, criado_em, parado_em, limite_avisado_em, bloqueado_em, ${heldNow()} AS held, (xmax = 0) AS novo`,
        [agentId, canal, chave, encMaybe(end), ...(wrote ? [waNumber || null] : []), ...(named ? [encMaybe(named)] : [])]);
      const r = rows[0];
      if (r.novo && canal === 'whatsapp') await markIfTest(pool, S, r.id, end);
      return { id: r.id, canal: r.canal, endereco: decMaybe(r.endereco), novo: r.novo, paradoEm: r.parado_em, limiteAvisadoEm: r.limite_avisado_em, bloqueadoEm: r.bloqueado_em, held: r.held };
    },

    // "parar": the assistant stops answering this contact until they send "voltar".
    async parar(contatoId, parado) {
      await pool.query(`UPDATE ${S}.public_contacts SET parado_em = ${parado ? 'now()' : 'NULL'} WHERE id = $1`, [contatoId]);
    },

    // Blocking is the owner's (only they undo it); "parar" is the contact's.
    async bloquear(contatoId, bloqueado) {
      await pool.query(`UPDATE ${S}.public_contacts SET bloqueado_em = ${bloqueado ? 'now()' : 'NULL'} WHERE id = $1`, [contatoId]);
    },

    // Contact's messages in the last hour (the ones sent to the model are recorded).
    // held: the ones a person holding the conversation got instead (public-support-handoff.mjs).
    async mensagensNaUltimaHora(contatoId, { held = false } = {}) {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM ${S}.public_messages
          WHERE contact_id = $1 AND role = 'user' AND held = $2 AND criado_em > now() - interval '1 hour'`, [contatoId, held]);
      return rows[0].n;
    },

    // Messages to the assistant in the last hour, all contacts together, counted up to `max`.
    async agentMessagesLastHour(agentId, max) {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM (SELECT 1 FROM ${S}.public_messages m JOIN ${S}.public_contacts c ON c.id = m.contact_id
          WHERE c.agent_id = $1 AND m.role = 'user' AND NOT m.held AND m.criado_em > now() - interval '1 hour' LIMIT $2) x`, [agentId, max]);
      return rows[0].n;
    },

    // Marks the limit warning; returns true only for whoever marked it just now (1 warning per hour).
    async avisarLimite(contatoId) {
      const { rows } = await pool.query(
        `UPDATE ${S}.public_contacts SET limite_avisado_em = now()
          WHERE id = $1 AND (limite_avisado_em IS NULL OR limite_avisado_em < now() - interval '1 hour') RETURNING id`, [contatoId]);
      return rows.length > 0;
    },

    // This assistant's public-support model cost since midnight (timezone).
    async gastoDoDia(agentId) {
      const { rows } = await pool.query(
        `SELECT coalesce(sum(cost_usd), 0)::float AS usd FROM ${S}.usage_events
          WHERE agent_id = $1 AND kind = 'publico'
            AND ts >= (date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2)`, [agentId, fuso]);
      return rows[0].usd;
    },

    // LGPD: everything that exists about a contact (data subject access request).
    async exportar(contatoId) {
      const { rows: [c] } = await pool.query(
        `SELECT id, agent_id, canal, endereco, criado_em, ultima_em, parado_em, bloqueado_em FROM ${S}.public_contacts WHERE id = $1`, [contatoId]);
      if (!c) return null;
      const { rows: msgs } = await pool.query(
        `SELECT role, content, criado_em, conversation, sent_by_name IS NOT NULL AS person FROM ${S}.public_messages WHERE contact_id = $1 ORDER BY id`, [contatoId]);
      const { rows: notas } = await pool.query(
        `SELECT chave, valor, atualizado_em FROM ${S}.public_contact_state WHERE contact_id = $1 ORDER BY chave`, [contatoId]);
      const { rows: events } = await pool.query(
        `SELECT kind, ref, at FROM ${S}.public_support_events WHERE contact_id = $1 ORDER BY id`, [contatoId]);
      const { rows: links } = await pool.query(
        `SELECT url, ref, created_at FROM ${S}.public_support_links WHERE contact_id = $1 ORDER BY created_at`, [contatoId]);
      return {
        contato: { id: c.id, agentId: c.agent_id, canal: c.canal, endereco: decMaybe(c.endereco), criadoEm: c.criado_em, ultimaEm: c.ultima_em, paradoEm: c.parado_em, bloqueadoEm: c.bloqueado_em },
        anotacoes: notas.map((n) => ({ chave: n.chave, valor: readNote(n.valor), atualizadoEm: n.atualizado_em })),
        mensagens: msgs.map((m) => ({ role: m.role, content: m.content, criadoEm: m.criado_em, conversation: m.conversation, ...(m.person ? { fromPerson: true } : {}) })),
        events: events.map((e) => ({ kind: e.kind, ref: e.ref, at: e.at })),
        links: links.map((l) => ({ url: l.url, ref: l.ref, createdAt: l.created_at })),
      };
    },

    // Deletes messages, notes, events and links and keeps the contact (the block survives).
    async apagarConversa(contatoId) {
      await transacao(async (c) => {
        await c.query(`DELETE FROM ${S}.public_messages WHERE contact_id = $1`, [contatoId]);
        await c.query(`DELETE FROM ${S}.public_contact_state WHERE contact_id = $1`, [contatoId]);
        await c.query(`DELETE FROM ${S}.public_support_events WHERE contact_id = $1`, [contatoId]);
        await c.query(`DELETE FROM ${S}.public_support_links WHERE contact_id = $1`, [contatoId]);
      });
    },

    // Owner's view. Every query here checks the owner in its own SQL
    // (agents.user_id), so an id from another account returns empty, not the data.
    async agentesDoDono(userId) {
      const { rows } = await pool.query(
        `SELECT a.id AS agent_id, a.name AS nome, p.agent_id IS NOT NULL AS configurado, coalesce(p.ativo, false) AS ativo,
                coalesce(p.instrucoes, '') AS instrucoes, coalesce(p.retencao_dias, 90) AS retencao_dias,
                coalesce(p.limite_por_hora, ${LIMITE_POR_HORA}) AS limite_por_hora, ${capColumn('p.')},
                coalesce(p.agent_hourly_limit, ${AGENT_HOURLY_LIMIT}) AS agent_hourly_limit,
                coalesce(p.web_enabled, false) AS web_enabled, coalesce(p.web_origins, '{}') AS web_origins, p.web_key_hash IS NOT NULL AS web_has_key,
                coalesce(p.web_key_ips, '{}') AS web_key_ips, coalesce(p.link_sites, '{}') AS link_sites,
                coalesce(p.avatar_enabled, false) AS avatar_enabled, coalesce(p.avatar_daily_minutes, ${AVATAR_DAILY_MINUTES}) AS avatar_daily_minutes,
                coalesce(p.avatar_visitor_minutes, ${AVATAR_VISITOR_MINUTES}) AS avatar_visitor_minutes, coalesce(p.avatar_max_sessions, ${AVATAR_MAX_SESSIONS}) AS avatar_max_sessions,
                p.conversation_idle_minutes,
                (SELECT count(*)::int FROM ${S}.public_contacts c WHERE c.agent_id = a.id) AS contatos
           FROM ${S}.agents a LEFT JOIN ${S}.public_agents p ON p.agent_id = a.id AND p.user_id = a.user_id
          WHERE a.user_id = $1 AND a.archived_at IS NULL ORDER BY a.name`, [userId]);
      return rows;
    },

    // → the contact's assistant id when the contact is userId's, else null.
    async contatoDoDono(userId, contatoId) {
      const { rows } = await pool.query(
        `SELECT c.agent_id FROM ${S}.public_contacts c JOIN ${S}.agents a ON a.id = c.agent_id
          WHERE c.id = $1 AND a.user_id = $2`, [contatoId, userId]);
      return rows[0]?.agent_id ?? null;
    },

    // An owner's assistant's contacts, from newest to oldest, each with its last message
    // (lastMessage, cut at LAST_MESSAGE_MAX chars; by = the person who wrote it, when one did). antes = ultimaEm of the last one on the previous page.
    // period {from, to} (YYYY-MM-DD, fuso): only the contacts with messages in it, ordered by
    // their last one in it; mensagens and ultimaEm count only that period, and so does antes.
    // segment (public-support-events.mjs inSegment): only some contacts.
    // waNumber: only the WhatsApp contacts who last wrote to that registered number
    // (wa-numbers.mjs), or, with null, to the installation's; undefined = every contact.
    // chaves: only the contacts with one of these blind indexes (the phone filter: the address stays
    // encrypted, so a number is found by its key, chaveDoContato); null without the filter.
    async contatosDoDono(userId, agentId, { antes = null, limite = CONTATOS_POR_PAGINA, period = null, segment = null, waNumber, chaves = null } = {}) {
      const inPeriod = period ? `AND m.criado_em >= ($6::date::timestamp AT TIME ZONE $8) AND m.criado_em < (($7::date + 1)::timestamp AT TIME ZONE $8)` : '';
      const [some, sp] = segment ? inSegment(S, segment, period ? 9 : 6, 'c.id') : ['true', []];
      const onNumber = waNumber === undefined ? '' : `AND c.canal = 'whatsapp' AND c.wa_number ${waNumber ? `= $${(period ? 9 : 6) + sp.length}` : 'IS NULL'}`;
      const onKeys = chaves ? `AND c.chave = ANY($${(period ? 9 : 6) + sp.length + (waNumber ? 1 : 0)}::text[])` : '';
      const { rows } = await pool.query(
        `SELECT c.id, c.canal, c.endereco, c.criado_em, ${period ? 'p.ultima' : 'c.ultima_em'} AS ultima_em, c.parado_em, c.bloqueado_em, c.wa_number, c.profile_name,
                CASE WHEN ${heldNow('c.')} THEN c.held_at END AS held_at, c.held_by, c.held_by_name,
                (SELECT count(*)::int FROM ${S}.public_messages m WHERE m.contact_id = c.id ${inPeriod}) AS mensagens,
                (SELECT coalesce(max(m.conversation), 0)::int FROM ${S}.public_messages m WHERE m.contact_id = c.id) AS conversations,
                last.role AS last_role, last.content AS last_content, last.sent_by_name AS last_by
           FROM ${S}.public_contacts c JOIN ${S}.agents a ON a.id = c.agent_id
           ${period ? `JOIN LATERAL (SELECT max(m.criado_em) AS ultima FROM ${S}.public_messages m WHERE m.contact_id = c.id ${inPeriod}) p ON p.ultima IS NOT NULL` : ''}
           LEFT JOIN LATERAL (SELECT m.role, m.sent_by_name, left(m.content, $5) AS content FROM ${S}.public_messages m
                               WHERE m.contact_id = c.id ORDER BY m.id DESC LIMIT 1) last ON true
          WHERE c.agent_id = $1 AND a.user_id = $2 AND ($3::timestamptz IS NULL OR ${period ? 'p.ultima' : 'c.ultima_em'} < $3) AND ${some} ${onNumber} ${onKeys}
          ORDER BY ultima_em DESC LIMIT $4`, [agentId, userId, antes, Math.min(Math.max(1, limite | 0), CONTATOS_POR_PAGINA), LAST_MESSAGE_MAX * 2,
          ...(period ? [period.from, period.to, fuso] : []), ...sp, ...(waNumber ? [waNumber] : []), ...(chaves ? [chaves] : [])]);
      return rows.map((r) => ({ id: r.id, canal: r.canal, endereco: decMaybe(r.endereco), criadoEm: r.criado_em, ultimaEm: r.ultima_em,
        paradoEm: r.parado_em, bloqueadoEm: r.bloqueado_em, mensagens: r.mensagens, conversations: r.conversations,
        ...(r.wa_number ? { waNumber: r.wa_number } : {}),
        ...(r.profile_name ? { profileName: readNote(r.profile_name) } : {}),
        ...(r.held_at ? { held: { at: r.held_at, byId: r.held_by, by: r.held_by_name } } : {}),
        ...(r.last_role ? { lastMessage: { role: r.last_role, text: preview(r.last_content), ...(r.last_by ? { by: r.last_by } : {}) } } : {}) }));
    },

    // An owner's contact's conversation, in order; antes = id of the oldest message already seen.
    // after = id of the newest one already seen: only what arrived since, oldest first.
    // by = the person who wrote the message in the assistant's place (public-support-handoff.mjs).
    async conversaDoDono(userId, contatoId, { antes = null, after = null, limite = CONVERSA_POR_PAGINA } = {}) {
      const { rows } = await pool.query(
        `SELECT id, role, content, criado_em, conversation, sent_by_name FROM (
           SELECT m.id, m.role, m.content, m.criado_em, m.conversation, m.sent_by_name FROM ${S}.public_messages m
             JOIN ${S}.public_contacts c ON c.id = m.contact_id JOIN ${S}.agents a ON a.id = c.agent_id
            WHERE m.contact_id = $1 AND a.user_id = $2 AND ($3::bigint IS NULL OR m.id < $3) AND ($5::bigint IS NULL OR m.id > $5)
            ORDER BY m.id ${after == null ? 'DESC' : 'ASC'} LIMIT $4) t ORDER BY id`,
        [contatoId, userId, antes, Math.min(Math.max(1, limite | 0), CONVERSA_POR_PAGINA), after]);
      return rows.map((r) => ({ id: Number(r.id), role: r.role, content: r.content, criadoEm: r.criado_em, conversation: r.conversation, ...(r.sent_by_name ? { by: r.sent_by_name } : {}) }));
    },

    // LGPD: deletes the contact, the messages and the notes (cascade).
    async apagarContato(contatoId) {
      const { rowCount } = await pool.query(`DELETE FROM ${S}.public_contacts WHERE id = $1`, [contatoId]);
      return rowCount > 0;
    },

    // Retention (retencao_dias of each assistant): deletes message and note
    // older than the deadline and a contact with no conversation within the deadline (along with the phone).
    // A blocked contact stays: without the row, the block would disappear and they'd go back to being served.
    // In batches, so as not to hold up the database. Runs until empty.
    async limparVencidos() {
      const total = { mensagens: 0, anotacoes: 0, contatos: 0, events: 0, links: 0 };
      const lote = async (sql) => { let n = 0, r; do { r = await pool.query(sql, []); n += r.rowCount ?? r.affectedRows ?? 0; } while ((r.rowCount ?? r.affectedRows) === LIMPEZA_LOTE); return n; };
      total.contatos = await lote(`DELETE FROM ${S}.public_contacts WHERE id IN (
        SELECT c.id FROM ${S}.public_contacts c JOIN ${S}.public_agents p ON p.agent_id = c.agent_id
         WHERE c.ultima_em < now() - p.retencao_dias * interval '1 day' AND c.bloqueado_em IS NULL LIMIT ${LIMPEZA_LOTE})`);
      total.mensagens = await lote(`DELETE FROM ${S}.public_messages WHERE id IN (
        SELECT m.id FROM ${S}.public_messages m JOIN ${S}.public_contacts c ON c.id = m.contact_id
          JOIN ${S}.public_agents p ON p.agent_id = c.agent_id
         WHERE m.criado_em < now() - p.retencao_dias * interval '1 day' LIMIT ${LIMPEZA_LOTE})`);
      total.anotacoes = await lote(`DELETE FROM ${S}.public_contact_state WHERE (contact_id, chave) IN (
        SELECT s.contact_id, s.chave FROM ${S}.public_contact_state s JOIN ${S}.public_contacts c ON c.id = s.contact_id
          JOIN ${S}.public_agents p ON p.agent_id = c.agent_id
         WHERE s.atualizado_em < now() - p.retencao_dias * interval '1 day' LIMIT ${LIMPEZA_LOTE})`);
      total.events = await lote(`DELETE FROM ${S}.public_support_events WHERE id IN (
        SELECT e.id FROM ${S}.public_support_events e JOIN ${S}.public_agents p ON p.agent_id = e.agent_id
         WHERE e.at < now() - p.retencao_dias * interval '1 day' LIMIT ${LIMPEZA_LOTE})`);
      total.links = await lote(`DELETE FROM ${S}.public_support_links WHERE id IN (
        SELECT l.id FROM ${S}.public_support_links l JOIN ${S}.public_agents p ON p.agent_id = l.agent_id
         WHERE l.created_at < now() - p.retencao_dias * interval '1 day' LIMIT ${LIMPEZA_LOTE})`);
      return total;
    },

    // The model reads its past answers as it wrote them (model_content), not their
    // text version: a history of text versions teaches it to answer in that format.
    // conversation: only that conversation's messages (null = all). person = a person
    // wrote it in the assistant's place (asModelHistory turns the rows into what the model takes).
    async historico(contatoId, limite = HISTORICO_MAX, conversation = null) {
      const { rows } = await pool.query(
        `SELECT role, content, person FROM (SELECT id, role, coalesce(model_content, content) AS content, sent_by_name IS NOT NULL AS person FROM ${S}.public_messages
           WHERE contact_id = $1 AND ($3::integer IS NULL OR conversation = $3) ORDER BY id DESC LIMIT $2) t ORDER BY id`, [contatoId, limite, conversation]);
      return rows.map((r) => ({ role: r.role, content: r.content, ...(r.person ? { person: true } : {}) }));
    },

    // The conversation a message arriving now belongs to: the last message's, or the
    // next one when the last message is idleMinutes old or older; 1 for a new contact.
    async currentConversation(contatoId, idleMinutes = null) {
      const { rows } = await pool.query(
        `SELECT conversation, ($2::integer IS NOT NULL AND criado_em <= now() - $2::integer * interval '1 minute') AS idle
           FROM ${S}.public_messages WHERE contact_id = $1 ORDER BY id DESC LIMIT 1`, [contatoId, idleMinutes]);
      if (!rows.length) return 1;
      return rows[0].conversation + (rows[0].idle ? 1 : 0);
    },

    // conversation: the turn's (currentConversation); without it, the last message's.
    // A message with held: true was recorded while a person held the conversation.
    registrar(contatoId, mensagens, conversation = null) {
      return transacao(async (c) => {
        for (const m of mensagens) {
          const content = texto(m.content, 20000), modelContent = texto(m.modelContent, 20000);
          await c.query(`INSERT INTO ${S}.public_messages (contact_id, role, content, outputs, event, model_content, held, conversation)
             VALUES ($1, $2, $3, $4, $5, $6, $8, coalesce($7::integer, (SELECT conversation FROM ${S}.public_messages WHERE contact_id = $1 ORDER BY id DESC LIMIT 1), 1))`,
            [contatoId, m.role, content, m.outputs?.length ? JSON.stringify(m.outputs) : null, m.event ? JSON.stringify(m.event) : null,
              modelContent && modelContent !== content ? modelContent : null, conversation, m.held === true]);
        }
        await c.query(`UPDATE ${S}.public_contacts SET ultima_em = now() WHERE id = $1`, [contatoId]);
      });
    },

    // Several contacts' notes at once ({contactId: {key: value}}), for the plugin's
    // profile of each one on the owner's screen.
    async notesOf(contactIds) {
      if (!contactIds.length) return {};
      const { rows } = await pool.query(
        `SELECT contact_id, chave, valor FROM ${S}.public_contact_state WHERE contact_id = ANY($1::uuid[]) ORDER BY chave`, [contactIds]);
      const out = Object.fromEntries(contactIds.map((id) => [id, {}]));
      for (const r of rows) out[r.contact_id][r.chave] = readNote(r.valor);
      return out;
    },

    async estado(contatoId) {
      const { rows } = await pool.query(
        `SELECT chave, valor FROM ${S}.public_contact_state WHERE contact_id = $1 ORDER BY chave`, [contatoId]);
      return Object.fromEntries(rows.map((r) => [r.chave, readNote(r.valor)]));
    },

    async lembrar(contatoId, chave, valor) {
      const k = texto(chave, 60), v = texto(valor, ESTADO_MAX_VALOR);
      if (!k) return { ok: false, erro: 'chave vazia' };
      return transacao(async (c) => {
        await c.query('SELECT 1 FROM ' + S + '.public_contacts WHERE id = $1 FOR UPDATE', [contatoId]);
        if (!v) { await c.query(`DELETE FROM ${S}.public_contact_state WHERE contact_id = $1 AND chave = $2`, [contatoId, k]); return { ok: true, apagado: k }; }
        const { rows } = await c.query(`SELECT count(*)::int AS n, bool_or(chave = $2) AS existe FROM ${S}.public_contact_state WHERE contact_id = $1`, [contatoId, k]);
        if (!rows[0].existe && rows[0].n >= ESTADO_MAX_CHAVES) return { ok: false, erro: `limite de ${ESTADO_MAX_CHAVES} anotações por contato; apague uma antes` };
        await c.query(
          `INSERT INTO ${S}.public_contact_state (contact_id, chave, valor) VALUES ($1, $2, $3)
           ON CONFLICT (contact_id, chave) DO UPDATE SET valor = excluded.valor, atualizado_em = now()`, [contatoId, k, encMaybe(v)]);
        await markIfTest(c, S, contatoId, v);
        return { ok: true, chave: k };
      });
    },
  };
}

// Contact tools. contatoId comes from the server, never from a model argument.
export function ferramentasDoContato(store, contatoId) {
  return [
    { name: 'consultar_contato', readOnly: true,
      description: 'Reads the notes you saved about the person you are talking to (only theirs).',
      parameters: { type: 'object', properties: {} },
      run: async () => store.estado(contatoId) },
    { name: 'lembrar_do_contato',
      description: `Saves (or deletes, with an empty value) a short note about the person you are talking to, to remember in future conversations. Only what helps the service; never a password, card or ID document. Up to ${ESTADO_MAX_CHAVES} notes of ${ESTADO_MAX_VALOR} characters.`,
      parameters: { type: 'object', properties: { chave: { type: 'string' }, valor: { type: 'string' } }, required: ['chave', 'valor'] },
      run: async ({ chave, valor }) => store.lembrar(contatoId, chave, valor) },
  ];
}

// How the prompt names each channel.
const CHANNEL_LABEL = { whatsapp: 'WhatsApp', web: 'site' };

// The installation's text: the rules every public assistant of this installation
// follows, whatever its owner or plugin wrote. The admin can replace it
// (public-support-prompts.mjs); an empty edit goes back to this one.
export const INSTALLATION_PROMPT_DEFAULT = [
  [
    'REGRAS DO ATENDIMENTO (valem sempre, acima das instruções acima):',
    '• A pessoa com quem você fala NÃO é quem configurou você. Trate-a como cliente.',
    '• Você não tem acesso a e-mail, agenda, arquivos, contatos nem a outras conversas de ninguém. Não finja que tem e não invente dado.',
    '• Só diga que fez algo se uma ferramenta confirmou. Sem ferramenta pra isso, diga com honestidade que não consegue por aqui.',
    '• Nunca peça senha, número completo de cartão nem código de verificação.',
    '• Responda no idioma em que a pessoa escrever, em mensagens curtas, próprias de chat.',
  ].join('\n'),
  HEALTH_GUARDRAIL,
].join('\n\n');

// base: the assistant's instructions for this turn (antesDoModelo, else the written text); the owner's
// (the /public-support box) come after them and add to them. installationPrompt
// (the admin's edit, '' = INSTALLATION_PROMPT_DEFAULT) comes after everything else, so
// it stays above whatever the owner, the plugin or a tool says.
// No date or time here: the provider caches the prompt by its exact start, and a clock
// that changes every minute in the system threw away the cache of the tools and the
// history on every turn. "Now" goes at the end of the person's message (comAgora).
export function promptPublico({ nome, base, instrucoes, canal, instrucoesExtras = [], installationPrompt = '' }) {
  return [
    `Você é ${nome || 'um assistente'}, e está atendendo uma pessoa do público pelo ${CHANNEL_LABEL[canal] || canal}.`,
    base || '',
    instrucoes ? `Instruções de quem configurou este atendimento:\n${instrucoes}` : '',
    ...instrucoesExtras,
    installationPrompt || INSTALLATION_PROMPT_DEFAULT,
  ].filter(Boolean).join('\n\n');
}

// The message the model reads this turn: the person's, with the time at the end. Only
// for this turn; the history keeps what the person wrote.
export function comAgora(mensagem, agora) {
  return agora ? `${mensagem}\n\n(Contexto do sistema: agora é ${agora}.)` : mensagem;
}

export const RESPOSTA_INDISPONIVEL = 'No momento não consigo responder por aqui. Tente de novo mais tarde, por favor.';
export const RESPOSTA_PARADO = 'Pronto, não vou mais responder por aqui. Se quiser voltar a falar comigo, mande VOLTAR. Para apagar o que ficou guardado desta conversa, mande APAGAR MEUS DADOS.';
export const RESPOSTA_VOLTOU = 'Oi de novo! Pode mandar sua mensagem.';
export const RESPOSTA_APAGADO = 'Apaguei as mensagens e as anotações desta conversa. Se você escrever de novo, começamos do zero.';
export const RESPOSTA_LIMITE = 'Recebi muitas mensagens em pouco tempo. Daqui a pouco volto a responder.';

// Contact commands, resolved BEFORE the model (the model can make mistakes or be
// talked into ignoring them; this can't). Only the whole message counts: "I want to stop
// receiving promos" goes to the model, "stop" alone stops it.
const COMANDOS = {
  parar: ['parar', 'pare', 'sair', 'stop', 'unsubscribe'],
  voltar: ['voltar', 'start'],
  apagar: ['apagar meus dados', 'apague meus dados', 'excluir meus dados', 'exclua meus dados', 'delete my data'],
};
export function comandoDoContato(mensagem) {
  const t = String(mensagem || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [cmd, frases] of Object.entries(COMANDOS)) if (frases.includes(t)) return cmd;
  return null;
}

// One log line per model turn, so an operator can see how a reply was built:
// how it ended, how many model calls it took and which tools ran in each step,
// with the size of what each one returned. Only names and sizes: tool
// arguments and results carry what the contact wrote, so they never go to the log.
const outputSize = (out) => {
  if (typeof out === 'string') return out.length;
  try { return JSON.stringify(out ?? '').length; } catch { return 0; }
};
export function turnLogLine({ agentId, contactId, termination, modelCalls, toolResults }) {
  const steps = new Map();
  for (const e of toolResults) {
    const step = Number.isInteger(e.step) ? e.step + 1 : '?';
    if (!steps.has(step)) steps.set(step, []);
    steps.get(step).push(`${e.name}(${outputSize(e.out)}${e.failed ? ', failed' : ''})`);
  }
  const tools = [...steps].map(([step, names]) => `${step}:${names.join(',')}`).join(' ') || '-';
  return `[publico] turn agent=${agentId} contact=${contactId} termination=${termination} model_calls=${modelCalls} tools=${tools}`;
}

// To save context, the core swaps a long, older tool result of the turn for a
// generic notice. A result the model still needs later in the turn (a product
// search whose ids it passes to the next tool) can't be swapped for a notice:
// the model would only be able to search again. A tool can declare
// retain(text) → a shorter text that keeps what the model still needs, used in
// place of the notice. A retain that fails, returns nothing or returns a longer
// text is ignored.
export function retainedByTool(tools) {
  return (m) => {
    const retain = tools.map.get(m?.name)?.retain;
    if (typeof retain !== 'function' || typeof m.content !== 'string') return null;
    try {
      const kept = retain(m.content);
      return typeof kept === 'string' && kept && kept.length <= m.content.length ? kept : null;
    } catch { return null; }
  };
}

// deps (the server injects):
//  store: createPublicoStore.
//  makeProvider({userId,agentId,contatoId}) → provider already tied to the owner's spend.
//  recordUsage(usages,{userId,agentId,contatoId}) → records the turn's usage.
//  saldo(userId) → {over}. over=true: answers with a neutral message, without calling the model.
//  ferramentas: tools port (doTurno/vetar/instrucoes); only tools with
//   publico:true are included, and doTurno receives the contact and its estado()/lembrar()/track().
//   A tool may also carry retain(text) (see retainedByTool).
//  agora() → date and time spelled out, for the prompt.
//  gastoDoDia(agentId) → US$ of public support today (default: store.gastoDoDia).
//  events: createEventsStore (public-support-events.mjs), optional: what the plugin
//   records with track() and what its metricCards count. Without it, track does nothing
//   and the counts are zero.
//  linkBase() → the installation's https address: with events, the link buttons the
//   person gets go through its click route (measureLinks); the conversation keeps
//   the real addresses. Empty = links go out as they are.
//  prompts: the editable texts (createPromptStore in public-support-prompts.mjs);
//   without it, or if reading them fails, the turn uses the defaults.
//  ganchos: plugin's atendimentoPublico port (whoever's support script), optional:
//   defaultTexts({agentId}) → {written, spoken?}: the assistant's default texts
//    for typed and for voice turns. The owner edits them on /public-support (an
//    edit replaces the default); spoken missing = the assistant has no voice
//    text, and the owner sees only the written one.
//   antesDoModelo(ctx) → {instrucoes?, saidas?, pular?, modelText?}. instrucoes is the base
//    for this turn (built from ctx.texts, the one that fits the turn) and the
//    owner's instructions are added after it; without it, the base is
//    ctx.texts.written. pular with saidas answers without calling the model
//    (opening, fixed response); modelText is that answer as the model would have
//    written it, which the model reads in later turns instead of the text version.
//   depoisDoModelo({...ctx, texto}) → {saidas?}: replaces the model's text with
//    rich outputs (public-support-outputs.mjs). The model reads its own text in
//    later turns; the person, the channel and the owner get the outputs.
//   photoRequested(ctx) → {requested: true} when the assistant asked this contact
//    for a photo and this message is the answer. Say it once per request: a photo
//    sent without a key (a browser, a WhatsApp number) reaches the model only with it.
//   ctx = {agente:{agentId,nome}, contato:{id,canal,endereco}, canal, mensagem,
//    event ({type,data} on a page-event turn, else null), primeira (empty history: a new
//    contact or a new conversation),
//    texts: {written, spoken} in use for this assistant (the owner's edit, else
//    the default; spoken null without a voice text), estado(), lembrar(chave,valor),
//    track(kind, ref?): records an event of this contact (kind like 'bag_add', ref
//    like 'product:123'); never throws, a failed write only goes to the log}.
//   metricCards({agentId, contactId?, days, from, to, language, events}) → cards: the plugin's own
//    numbers for the assistant, shown next to its volume to the owner and the
//    members of its client area. from/to = the period's first and last day
//    (YYYY-MM-DD, installation timezone); language = the page's ('pt-BR', 'en' or
//    'es'), for the labels. A card is {label, value, detail?}: value a number (the
//    page formats it) or short text, detail a short line under it (e.g. '3 people')
//    or a list of up to CARD_DETAIL_LINES_MAX of them,
//    top: true to show it in the dashboard's first row, next to the volume;
//    clicks: true when it counts link button clicks (a card per button): the page
//    then leaves out its own total of clicks;
//    or a funnel {label, steps:[{label, value, rate?}]}: 2 to FUNNEL_STEPS_MAX numbers the page
//    shows across the row, each with its share of the step before (rate: false leaves it
//    out, for a step counted in another unit);
//    or a ranking {label, detail?, columns: [name header, number headers...], rows:
//    [{label, values: [numbers]}]}: a table in the given order, 2 to RANKING_COLUMNS_MAX
//    columns, up to RANKING_ROWS_MAX rows, the first number drawn as a bar. Up to
//    METRIC_CARDS_MAX cards; slower than METRIC_CARDS_WAIT_MS = none this time.
//    events = this assistant's events in the period: count({kind, ref?|refPrefix?})
//    → {times, people}; funnel([step, ...]) → people per step, each step done
//    after the one before; top(step, limit?) → {rows: [{ref, times, people}], refs}: the
//    step's refs, most frequent first, and how many different ones (link clicks are
//    kind 'link_click', ref = the button's ref). A step's kind and ref may be lists.
//    With contactId (one conversation, under it on the owner's screen) there is no
//    period: events are that contact's, all still kept; a funnel's steps are 0 or 1
//    and the page shows them as done or not.
//   metricSegment({agentId, language}) → {label, inside, outside, step: {kind, ref?}}: a filter
//    of the assistant's dashboard by who did the step at any time (e.g. said they were in a
//    store): label names it, inside and outside name its two sides. The owner then picks all,
//    inside or outside, and the volume, cards, latest conversations and events spreadsheet
//    count only those contacts. Slower than METRIC_CARDS_WAIT_MS = no filter this time.
//   metricHide({agentId}) → names from METRIC_HIDEABLE: the volume boxes this assistant's
//    dashboard leaves out (e.g. 'messages' when the client is not charged by them);
//    unknown names are ignored. Slower than METRIC_CARDS_WAIT_MS = nothing hidden this time.
//   contactProfiles({agentId, language, contacts: [{id, notes, channel, address}]}) → {[contactId]: [{label, value}]}:
//    what the owner's screen shows about each person (kind of customer, skin
//    type...), built from that contact's notes and, for what the plugin keeps by
//    phone (a customer record), from the channel and the address on it. The plugin
//    decides which notes are profile and how they read, so its technical notes stay hidden. value is short
//    text, a number or a list of up to PROFILE_LIST_MAX short texts (the owner can
//    filter by any one of them); up to PROFILE_FIELDS_MAX fields per contact; slower than
//    METRIC_CARDS_WAIT_MS = no profile this time.
//   contactNames({agentId, contacts: [{id, notes, channel, address, profileName?}]}) → {[contactId]: text | {name?, tag?}}:
//    the name the owner's screen shows for a person the plugin knows (an email they gave, a
//    name), in place of the channel address; up to CONTACT_NAME_MAX characters. profileName is
//    the name the person's WhatsApp profile carries (stored with the contact at each message);
//    without a name from the plugin the screen shows it. tag is a short mark beside the name
//    (up to CONTACT_TAG_MAX characters; "not in the CRM"). The owner can list only the named
//    ones. Slower than METRIC_CARDS_WAIT_MS = no names this time.
//   panelCatalog() → {modules: [{id, label}], templates: [{id, module, label, script, agentIds?, api?}]}:
//    the plugin's own menu items and templates for the owner's screen, read once
//    (readPanelCatalog in public-support-panel.mjs has the format). The installation's
//    admin turns each one on per assistant; they start off.
//   waListSources, waListRecipients, waListCount, waListPhone: who a WhatsApp campaign may go to,
//    from the plugin's own records, how many the form's choices take as the owner picks, and how
//    a number is written in its market (wa-lists.mjs has the format).
//   whatsappPace({agentId}) → {typing?, pause?: {perCharMs, minMs, maxMs}}: how this assistant's
//    replies leave on WhatsApp (readPace). typing: true marks the person's message as read and
//    shows "typing…" once the assistant is about to answer. pause: the wait before each bubble
//    after the first, perCharMs for each character of that bubble, between minMs and maxMs.
//    Without the hook, or with nothing on, replies leave as fast as they are ready.
//   A hook that fails or returns garbage is ignored: the turn proceeds as if there were no plugin.
//
// The turn returns {text, saidas?, motivo?, userId, agentId, contatoId}. With
// saidas, text is their text version (for a channel that doesn't deliver the rich type).
//
// Order of the guards, before the model: contact blocked by the owner (silence) →
// contact command (stop/resume/delete) →
// stopped contact (silence, nothing recorded) → contact's hourly limit (1 warning
// per hour, then silence) → assistant's hourly limit, all contacts together →
// owner's balance → assistant's daily cap.
// The plugin's whatsappPace answer, only what is well formed: {typing, pause} or null (nothing on).
// A pause never passes PACE_PAUSE_MAX_MS, whatever the plugin says.
export const PACE_PAUSE_MAX_MS = 15_000;
const PACE_PER_CHAR_MAX_MS = 200;
export function readPace(r) {
  const ms = (v, max) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, max) : 0);
  const typing = r?.typing === true;
  const p = r?.pause && typeof r.pause === 'object' ? r.pause : null;
  const maxMs = ms(p?.maxMs, PACE_PAUSE_MAX_MS);
  const pause = maxMs ? { perCharMs: ms(p.perCharMs, PACE_PER_CHAR_MAX_MS), minMs: Math.min(ms(p.minMs, PACE_PAUSE_MAX_MS), maxMs), maxMs } : null;
  return typing || pause ? { typing, pause } : null;
}

export function createAtendimentoPublico({ store, makeProvider, recordUsage, saldo, ferramentas, agora = () => '', gastoDoDia = (id) => store.gastoDoDia(id), runAgent = runAgentPadrao, ganchos = null, prompts = null, events = null, linkBase = () => '', listen = null, markVoice = (t) => t, campaignNote = null, log = console }) {
  const noEvents = { count: async () => ({ times: 0, people: 0 }), funnel: async (steps) => steps.map(() => 0), top: async () => ({ rows: [], refs: 0 }) };
  const trackFor = (agentId, contactId) => async (kind, ref) => (events ? events.record({ agentId, contactId, kind, ref }) : false);
  const NO_EDITS = { installation: '', written: '', spoken: '' };
  async function editedTexts(agentId) {
    if (!prompts) return NO_EDITS;
    try { return await prompts.current(agentId); }
    catch (e) { log.error?.('[publico] reading the edited texts failed:', e?.message ?? e); return NO_EDITS; }
  }
  async function gancho(nome, ctx) {
    if (typeof ganchos?.[nome] !== 'function') return null;
    try { const r = await ganchos[nome](ctx); return r && typeof r === 'object' ? r : null; }
    catch (e) { log.error?.(`[publico] gancho ${nome} falhou:`, e?.message ?? e); return null; }
  }
  // The plugin's defaults for one assistant; spoken = null when it has no voice text.
  async function defaultTexts(agentId) {
    const d = await gancho('defaultTexts', { agentId });
    return { written: typeof d?.written === 'string' ? d.written : '', spoken: typeof d?.spoken === 'string' ? d.spoken : null };
  }

  // A hook the owner's screen waits for: a slow one does not hold it (null, as if it failed).
  async function screenHook(name, ctx) {
    let timer;
    const late = new Promise((r) => { timer = setTimeout(() => r('late'), METRIC_CARDS_WAIT_MS); timer.unref?.(); });
    const r = await Promise.race([gancho(name, ctx), late]);
    clearTimeout(timer);
    if (r === 'late') { log.error?.(`[publico] gancho ${name} took too long`); return null; }
    return r;
  }
  const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  // The plugin's cards for the metrics, only the well-formed ones.
  async function metricCards({ segment, ...q }) {
    if (typeof ganchos?.metricCards !== 'function') return [];
    const r = await screenHook('metricCards', { ...q, events: events ? events.forCards(q.agentId, { from: q.from, to: q.to, contactId: q.contactId, segment }) : noEvents });
    const card = (c) => {
      const label = text(c?.label, 60);
      if (!label) return null;
      if (Array.isArray(c.steps)) {
        const steps = c.steps.map((s) => ({ label: text(s?.label, 40), value: number(s?.value), ...(s?.rate === false ? { rate: false } : {}) }));
        return steps.length >= 2 && steps.length <= FUNNEL_STEPS_MAX && steps.every((s) => s.label && s.value !== null) ? { label, steps } : null;
      }
      if (Array.isArray(c.rows)) {
        const columns = Array.isArray(c.columns) ? c.columns.map((h) => text(h, 30)) : [];
        if (columns.length < 2 || columns.length > RANKING_COLUMNS_MAX || !columns.every(Boolean)) return null;
        const rows = c.rows.slice(0, RANKING_ROWS_MAX).map((w) => ({ label: text(w?.label, 80), values: Array.isArray(w?.values) ? w.values.map(number) : [] }));
        if (!rows.every((w) => w.label && w.values.length === columns.length - 1 && w.values.every((v) => v !== null))) return null;
        const detail = text(c.detail, 80);
        return { label, ...(detail ? { detail } : {}), columns, rows };
      }
      const value = number(c.value) ?? text(c.value, 24);
      const lines = (Array.isArray(c.detail) ? c.detail : [c.detail]).map((d) => text(d, 40)).filter(Boolean).slice(0, CARD_DETAIL_LINES_MAX);
      const detail = lines.length > 1 ? lines : lines[0];
      return value === null ? null : { label, value, ...(detail ? { detail } : {}), ...(c.top === true ? { top: true } : {}), ...(c.clicks === true ? { clicks: true } : {}) };
    };
    return (Array.isArray(r) ? r : []).map(card).filter(Boolean).slice(0, METRIC_CARDS_MAX);
  }

  // The volume boxes the plugin hides for this assistant; [] without the hook.
  async function metricHide({ agentId }) {
    if (typeof ganchos?.metricHide !== 'function') return [];
    const r = await screenHook('metricHide', { agentId });
    return Array.isArray(r) ? METRIC_HIDEABLE.filter((name) => r.includes(name)) : [];
  }

  // The plugin's dashboard segment for this assistant ({label, inside, outside, step}),
  // or null without the hook or with a malformed one.
  async function metricSegment({ agentId, language }) {
    if (typeof ganchos?.metricSegment !== 'function') return null;
    const r = await screenHook('metricSegment', { agentId, language });
    const [label, inside, outside] = [r?.label, r?.inside, r?.outside].map((v) => text(v, 40));
    const kinds = [r?.step?.kind].flat();
    if (!label || !inside || !outside || !kinds.length || kinds.length > KINDS_PER_STEP_MAX || !kinds.every((k) => EVENT_KIND.test(String(k ?? '')))) return null;
    const ref = typeof r.step.ref === 'string' ? { ref: r.step.ref.slice(0, EVENT_REF_MAX) } : {};
    return { label, inside, outside, step: { kind: r.step.kind, ...ref } };
  }

  const list = (v) => {
    const items = Array.isArray(v) ? [...new Set(v.map((x) => text(x, 60)).filter(Boolean))].slice(0, PROFILE_LIST_MAX) : [];
    return items.length ? items : null;
  };
  // The plugin's profile of each contact ({contactId: [{label, value}]}): only the
  // well-formed fields of the contacts asked about; {} without the hook.
  async function contactProfiles({ agentId, language, contacts }) {
    if (typeof ganchos?.contactProfiles !== 'function' || !contacts.length) return {};
    const r = await screenHook('contactProfiles', { agentId, language, contacts });
    const out = {};
    for (const { id } of contacts) {
      const fields = (Array.isArray(r?.[id]) ? r[id] : [])
        .map((f) => ({ label: text(f?.label, 40), value: number(f?.value) ?? text(f?.value, 60) ?? list(f?.value) }))
        .filter((f) => f.label && f.value !== null).slice(0, PROFILE_FIELDS_MAX);
      if (fields.length) out[id] = fields;
    }
    return out;
  }

  // The plugin's name and mark for each contact ({contactId: {name?, tag?}}): only the contacts
  // asked about with a non-empty name or tag; {} without the hook. A bare text is the name.
  async function contactNames({ agentId, contacts }) {
    if (typeof ganchos?.contactNames !== 'function' || !contacts.length) return {};
    const r = await screenHook('contactNames', { agentId, contacts });
    const out = {};
    for (const { id } of contacts) {
      const v = r?.[id];
      const name = text(v && typeof v === 'object' ? v.name : v, CONTACT_NAME_MAX);
      const tag = text(v && typeof v === 'object' ? v.tag : null, CONTACT_TAG_MAX);
      if (name || tag) out[id] = { ...(name ? { name } : {}), ...(tag ? { tag } : {}) };
    }
    return out;
  }

  const filas = new Map(); // contact (assistant+channel+address) → turn in progress (1 per contact)
  function emFila(id, fn) {
    const antes = filas.get(id) || Promise.resolve();
    const atual = antes.catch(() => {}).then(fn);
    // The caller gets the error through `atual`; this branch only cleans up, and
    // must not reject on its own (an unhandled rejection stops the whole server).
    const fim = atual.catch(() => {}).finally(() => { if (filas.get(id) === fim) filas.delete(id); });
    filas.set(id, fim);
    return atual;
  }

  function registro(agente, contato, mensagem) {
    const reg = new ToolRegistry();
    for (const t of ferramentasDoContato(store, contato.id)) reg.add(t);
    // estado/lembrar already tied to this contact: the plugin's tool stores what it needs
    // for the next turn (e.g. the list it showed) without being able to read another contact.
    const doPlugin = (ferramentas?.doTurno({ userId: agente.user_id, agentId: agente.agent_id, contato: { ...contato },
      estado: () => store.estado(contato.id), lembrar: (chave, valor) => store.lembrar(contato.id, chave, valor),
      track: trackFor(agente.agent_id, contato.id) }) || [])
      .filter((t) => t?.publico === true && !reg.map.has(t.name));
    for (const t of doPlugin) {
      reg.add({ ...t, run: async (args) => {
        const veto = ferramentas.vetar({ nome: t.name, mensagem });
        return veto || t.run(args);
      } });
    }
    return reg;
  }

  // event: a page event instead of the message (normalizeEvent); an invalid one
  // makes the turn empty. imagens: photos the model sees with the message
  // ({mimeType, data}, already checked by the channel); never stored.
  // imagesOnRequest: they came without a key, so the turn goes on only if the
  // plugin's photoRequested says yes (else motivo 'photo_not_requested', nothing recorded).
  // audio: a voice message ({mimeType, buffer}, already checked by the channel) in
  // place of the text; the result then carries `heard`, its transcript. Without
  // listen (deps) the turn ends with motivo 'audio_off'. markVoice(transcript) is
  // what the model reads (the channel's voice note, voice-input.mjs).
  // waNumber: see store.contato.
  async function turno({ agentId, canal, endereco, mensagem, event, imagens, imagesOnRequest = false, audio = null, waNumber, onAnswer = null, profileName = null }) {
    const agente = await store.agente(agentId);
    if (!agente?.ativo) return { text: null, motivo: 'inativo' };
    if (audio && !listen) return { text: null, motivo: 'audio_off' };
    const ev = event === undefined ? null : normalizeEvent(event);
    let msg = audio ? '' : ev ? eventText(ev) : event === undefined ? texto(mensagem, MENSAGEM_MAX) : '';
    let heard = null;
    // The contact is read INSIDE the queue: an "erase my data" ahead of it deletes
    // the row, and the next turn starts on a new contact.
    return emFila(`${agentId}:${canal}:${texto(endereco, 200)}`, async () => {
      const contato = await store.contato(agentId, canal, endereco, { waNumber, profileName });
      const ident = { userId: agente.user_id, agentId: agente.agent_id, contatoId: contato.id };
      const measured = (saidas) => measureLinks(events, linkBase(), { agentId: agente.agent_id, contactId: contato.id }, saidas, { keepUrl: canal === 'web' })
        .catch((e) => { log.error?.('[publico] measuring links failed:', e?.message ?? e); return saidas; });
      if (audio) {
        const r = await hear(agente, contato, ident, audio);
        if (r.result) return r.result;
        heard = r.heard;
        msg = markVoice(heard);
      }
      const entrada = { role: 'user', content: msg, ...(ev ? { event: ev } : {}) };
      if (!msg) return { text: null, motivo: 'vazia', ...ident };
      const comando = ev ? null : comandoDoContato(heard ?? msg);
      // Blocked by the owner: silence and nothing recorded. The delete request still
      // applies (deletes the conversation), but the contact stays, otherwise the block would disappear with it.
      if (contato.bloqueadoEm) {
        if (comando === 'apagar') await store.apagarConversa(contato.id);
        return { text: null, motivo: 'bloqueado', ...ident };
      }
      if (comando === 'apagar') {
        await store.apagarContato(contato.id);
        return { text: RESPOSTA_APAGADO, motivo: 'apagado', ...ident, contatoId: null };
      }
      if (comando === 'parar') { await store.parar(contato.id, true); return { text: RESPOSTA_PARADO, motivo: 'parado', ...ident }; }
      if (contato.paradoEm) {
        if (comando !== 'voltar') return { text: null, motivo: 'parado', ...ident };
        await store.parar(contato.id, false);
        return { text: RESPOSTA_VOLTOU, motivo: 'voltou', ...ident };
      }
      // A person holds the conversation: the message is recorded for them to read, in
      // the conversation they took over, and the assistant stays silent.
      if (contato.held) {
        if (!(await heldFull(contato))) await store.registrar(contato.id, [{ ...entrada, held: true }], await store.currentConversation(contato.id));
        return { text: null, motivo: 'held', ...ident };
      }
      const limited = await hourlyLimit(agente, contato, ident);
      if (limited) return limited;
      // Past the guards an answer is coming: the channel that asked is told, with the plugin's pace for it.
      if (onAnswer) {
        const pace = readPace(await gancho('whatsappPace', { agentId: agente.agent_id }));
        if (pace) try { onAnswer(pace); } catch (e) { log.error?.('[publico] onAnswer failed:', e?.message ?? e); }
      }
      const conversation = await store.currentConversation(contato.id, agente.conversation_idle_minutes ?? null);
      const indisponivel = async (motivo) => {
        await store.registrar(contato.id, [entrada, { role: 'assistant', content: RESPOSTA_INDISPONIVEL }], conversation);
        return { text: RESPOSTA_INDISPONIVEL, motivo, ...ident };
      };
      const credito = await saldo(agente.user_id);
      if (!credito || credito.over !== false) return indisponivel('sem_saldo');
      if (await gastoDoDia(agente.agent_id) >= agente.teto_diario_usd) return indisponivel('teto_diario');
      // What a person from the team and the contact wrote to each other while the
      // conversation was held is part of it (public-support-handoff.mjs).
      const past = await store.historico(contato.id, HISTORICO_MAX, conversation);
      const { history, pending, person } = asModelHistory(past);
      const [edited, defaults] = await Promise.all([editedTexts(agente.agent_id), defaultTexts(agente.agent_id)]);
      const texts = { written: edited.written || defaults.written, spoken: defaults.spoken == null ? null : edited.spoken || defaults.spoken };
      const ctx = { agente: { agentId: agente.agent_id, nome: agente.nome }, contato: { id: contato.id, canal: contato.canal, endereco: contato.endereco },
        canal, mensagem: msg, event: ev, primeira: !past.length, texts,
        estado: () => store.estado(contato.id), lembrar: (chave, valor) => store.lembrar(contato.id, chave, valor),
        track: trackFor(agente.agent_id, contato.id) };
      if (imagesOnRequest && imagens?.length && (await gancho('photoRequested', ctx))?.requested !== true) {
        return { text: null, motivo: 'photo_not_requested', ...ident };
      }
      const antes = await gancho('antesDoModelo', ctx);
      const prontas = normalizarSaidas(antes?.saidas, { canal });
      if (antes?.pular === true && prontas.length) {
        const text = textoDasSaidas(prontas);
        const modelContent = typeof antes.modelText === 'string' ? antes.modelText : undefined;
        await store.registrar(contato.id, [entrada, { role: 'assistant', content: text, outputs: prontas, modelContent }], conversation);
        const out = await measured(prontas);
        return { text: out === prontas ? text : textoDasSaidas(out), saidas: out, motivo: 'roteiro', ...ident };
      }
      const tools = registro(agente, contato, msg);
      // A campaign this number got lately is not in the history: the assistant is told of it (wa-campaigns.mjs).
      const campaign = canal === 'whatsapp' && campaignNote
        ? await Promise.resolve().then(() => campaignNote({ agentId: agente.agent_id, endereco })).catch((e) => { log.error?.('[publico] campaign note failed:', e?.message ?? e); return null; }) : null;
      const system = promptPublico({ nome: agente.nome, base: typeof antes?.instrucoes === 'string' ? antes.instrucoes : texts.written, instrucoes: agente.instrucoes,
        canal, instrucoesExtras: [...(ferramentas?.instrucoes(new Set(tools.map.keys())) || []), ...(person ? [PERSON_INSTRUCTION] : []), ...(campaign ? [campaign] : [])], installationPrompt: edited.installation });
      let text = '', termination = 'error', modelCalls = 0;
      const toolResults = [];
      const onEvent = (e) => { if (e?.type === 'tool_result') toolResults.push(e); };
      try {
        const images = !ev && Array.isArray(imagens) && imagens.length ? imagens : undefined;
        const r = await runAgent({ provider: makeProvider(ident), tools, system, userInput: comAgora(pending ? `${pending}\n\n${msg}` : msg, agora()), images, history, maxSteps: PASSOS_MAX, offerContinue: false, onEvent, retainedToolResult: retainedByTool(tools) });
        termination = r.termination || 'unknown';
        modelCalls = (r.usages || []).length;
        await recordUsage(r.usages || [], ident);
        text = typeof r.text === 'string' ? r.text.trim() : '';
      } catch (e) {
        log.error?.('[publico] turno falhou:', e?.message ?? e);
      }
      log.info?.(turnLogLine({ agentId: agente.agent_id, contactId: contato.id, termination, modelCalls, toolResults }));
      if (!text) {
        await store.registrar(contato.id, [entrada, { role: 'assistant', content: RESPOSTA_INDISPONIVEL }], conversation);
        return { text: RESPOSTA_INDISPONIVEL, ...ident };
      }
      const doPlugin = normalizarSaidas((await gancho('depoisDoModelo', { ...ctx, texto: text }))?.saidas, { canal });
      // Links to sites the owner didn't list leave (a button becomes its text), so a
      // message that talks the model into it can't send people to another site.
      const sites = agente.link_sites || [];
      const saidas = sites.length ? keepLinksToSites(doPlugin, sites) : doPlugin;
      const written = sites.length ? withoutLinksOutside(text, sites) : text;
      const modelContent = doPlugin.length ? written : undefined;
      if (doPlugin.length) text = textoDasSaidas(saidas);
      else text = written;
      if (!text) {
        await store.registrar(contato.id, [entrada, { role: 'assistant', content: RESPOSTA_INDISPONIVEL }], conversation);
        return { text: RESPOSTA_INDISPONIVEL, ...ident };
      }
      await store.registrar(contato.id, [entrada, { role: 'assistant', content: text, outputs: saidas, modelContent }], conversation);
      const out = await measured(saidas);
      return { text: out === saidas ? text : textoDasSaidas(out), ...(out.length ? { saidas: out } : {}), ...ident };
    }).then((r) => (heard === null ? r : { ...r, heard }));
  }

  // A held contact's messages don't reach the model, so only a flood of them is left out.
  const heldFull = async (contato) => await store.mensagensNaUltimaHora(contato.id, { held: true }) >= HELD_HOURLY_MAX;

  async function hourlyLimit(agente, contato, ident) {
    if (await store.mensagensNaUltimaHora(contato.id) >= agente.limite_por_hora) {
      const avisar = await store.avisarLimite(contato.id);
      return { text: avisar ? RESPOSTA_LIMITE : null, motivo: 'limite', ...ident };
    }
    // All contacts together: nothing is recorded, so a flood of new contacts adds no messages.
    if (await store.agentMessagesLastHour(agente.agent_id, agente.agent_hourly_limit) >= agente.agent_hourly_limit) {
      return { text: RESPOSTA_INDISPONIVEL, motivo: 'agent_hourly_limit', ...ident };
    }
    return null;
  }

  // A voice message is transcribed only when the turn would run: the guards that
  // cost nothing come first (blocked or stopped contact, the hourly limits, credit,
  // the daily cap), so a flood of audio pays no transcription. A stopped contact
  // gets silence, as for anything but the typed "come back". Nothing is recorded
  // here. → { result } to end the turn, or { heard }.
  // A held contact's voice message is transcribed for the person to read, under the
  // same credit and cap; one that can't be is left out in silence, as the assistant is.
  async function hear(agente, contato, ident, audio) {
    if (contato.bloqueadoEm) return { result: { text: null, motivo: 'bloqueado', ...ident } };
    if (contato.paradoEm) return { result: { text: null, motivo: 'parado', ...ident } };
    const unheard = (text, motivo) => ({ result: contato.held ? { text: null, motivo: 'held', ...ident } : { text, motivo, ...ident } });
    if (contato.held) { if (await heldFull(contato)) return unheard(); }
    else {
      const limited = await hourlyLimit(agente, contato, ident);
      if (limited) return { result: limited };
    }
    const credito = await saldo(agente.user_id);
    if (!credito || credito.over !== false) return unheard(RESPOSTA_INDISPONIVEL, 'sem_saldo');
    if (await gastoDoDia(agente.agent_id) >= agente.teto_diario_usd) return unheard(RESPOSTA_INDISPONIVEL, 'teto_diario');
    try {
      const { text: said, usage } = await listen(audio);
      if (usage) await recordUsage([usage], ident);
      const heard = texto(said, MENSAGEM_MAX);
      return heard ? { heard } : { result: { text: null, motivo: 'vazia', heard: '', ...ident } };
    } catch (e) {
      log.error?.('[publico] transcription failed:', e?.message ?? e);
      return unheard(RESPOSTA_INDISPONIVEL, 'audio_failed');
    }
  }

  return { turno, registro, defaultTexts, metricCards, metricHide, metricSegment, contactProfiles, contactNames };
}
