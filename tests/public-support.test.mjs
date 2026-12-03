// Public support: the turn of someone who is not the owner does not reach anything of the owner's
// and one contact does not reach another's. Real database (PGlite) and the real tool-loop of the
// core; only the model is fake, and it records everything it received.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { PGlite } from '@electric-sql/pglite';

process.env.VAULT_KEY = randomBytes(32).toString('base64');
const { createPublicoStore, createAtendimentoPublico, comAgora, INSTALLATION_PROMPT_DEFAULT, RESPOSTA_INDISPONIVEL, RESPOSTA_PARADO, RESPOSTA_VOLTOU, RESPOSTA_APAGADO, RESPOSTA_LIMITE, LAST_MESSAGE_MAX, readPace, PACE_PAUSE_MAX_MS } = await import('../web/extensions/public-support/public-support.mjs');
const { registrarRotasDoDono, AGENT_TEXTS_PATH, TEMPLATE_API_PATH } = await import('../web/extensions/public-support/public-support-owner.mjs');
const { createRotas } = await import('../web/routes.mjs');
const { createPublicWebStore, registerPublicWebRoutes, contactFromToken } = await import('../web/extensions/public-support/public-web.mjs');
const { criarAtendimentoDoServidor, esquemaDoAtendimento, clientAreasOn } = await import('../web/extensions/public-support/public-support-channel.mjs');
const { markVoiceInput } = await import('../web/voice-input.mjs');
const { createPromptStore, PROMPT_VERSIONS_KEPT } = await import('../web/extensions/public-support/public-support-prompts.mjs');
const { registerPublicSupportAdmin, INSTALLATION_PROMPT_PATH, PANEL_ITEMS_PATH, AGENT_DELETE_PATH } = await import('../web/extensions/public-support/public-support-admin.mjs');
const { panelSchema, createPanelStore, PANEL_MODULES, TEMPLATE_BODY_MAX } = await import('../web/extensions/public-support/public-support-panel.mjs');

const SEGREDO = 'SEGREDO-DO-DONO-' + randomUUID();

async function montar(t) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`CREATE SCHEMA mtr_harness;
    CREATE TABLE mtr_harness.users(id uuid PRIMARY KEY);
    CREATE TABLE mtr_harness.agents(id uuid PRIMARY KEY, user_id uuid REFERENCES mtr_harness.users(id) ON DELETE CASCADE,
      name text, instructions text, profile text, summary text, archived_at timestamptz);
    CREATE TABLE mtr_harness.usage_events(id bigserial PRIMARY KEY, ts timestamptz DEFAULT now(), agent_id uuid, kind text, cost_usd numeric(12,6));`);
  const dono = randomUUID(), outro = randomUUID(), ag = randomUUID(), ag2 = randomUUID();
  await db.query('INSERT INTO mtr_harness.users VALUES ($1), ($2)', [dono, outro]);
  await db.query(`INSERT INTO mtr_harness.agents VALUES ($1,$3,'Lia',$4,$4,$4,null), ($2,$3,'Bia',$4,$4,$4,null)`, [ag, ag2, dono, SEGREDO]);
  let fila = Promise.resolve();
  const query = (sql, v) => v ? db.query(sql, v) : db.exec(sql);
  const pool = { query, async connect() { const antes = fila; let soltar; fila = new Promise((r) => { soltar = r; }); await antes; return { query, release: soltar }; } };
  const store = createPublicoStore(pool); await store.init(); await store.init();
  return { db, pool, store, dono, outro, ag, ag2 };
}

// Fake model: records what it received; on the 1st call it may request a tool.
function modelo(roteiro = []) {
  const chamadas = [];
  return { chamadas, provider: () => ({ name: 'falso', async complete(input) {
    chamadas.push(structuredClone({ system: input.system, messages: input.messages, tools: input.tools.map((x) => x.name) }));
    const passo = roteiro.shift();
    if (passo) return { stop: 'tool', toolCalls: [{ id: randomUUID(), name: passo.name, args: passo.args }], usage: { in: 1, out: 1 } };
    return { stop: 'end', text: 'resposta ' + chamadas.length, usage: { in: 1, out: 1 } };
  } }) };
}

function atendimento(store, m, extra = {}) {
  const usos = [];
  const a = createAtendimentoPublico({ store, makeProvider: m.provider, recordUsage: async (u, d) => usos.push(d),
    saldo: async () => ({ over: false }), agora: () => 'segunda, 5 de outubro', log: { error() {} }, ...extra });
  return { ...a, usos };
}

test('public turn: nothing from the agent beyond the name, only the contact\'s tools and plugin tools with publico:true', async (t) => {
  const { store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true, instrucoes: 'Atenda clientes da loja.' });
  const plugin = { doTurno: ({ contato, lembrar }) => [
      { name: 'ver_pedido', publico: true, description: 'x', parameters: { type: 'object', properties: {} }, run: async () => { await lembrar('pedido', 'P1'); return 'pedido de ' + contato.endereco; } },
      { name: 'ler_email_do_dono', description: 'x', parameters: { type: 'object', properties: {} }, run: async () => SEGREDO },
      { name: 'consultar_contato', publico: true, description: 'sombra', parameters: { type: 'object', properties: {} }, run: async () => SEGREDO },
    ], vetar: () => null, instrucoes: (nomes) => [...nomes].map((n) => 'instrução ' + n) };
  const m = modelo([{ name: 'ver_pedido', args: {} }, { name: 'consultar_contato', args: {} }]);
  const a = atendimento(store, m, { ferramentas: plugin });
  const r = await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511999990000', mensagem: 'cadê meu pedido?' });
  assert.equal(r.text, 'resposta 3');
  const tudo = JSON.stringify(m.chamadas);
  assert.ok(!tudo.includes(SEGREDO), 'agent instructions/profile/summary leaked into the public turn');
  assert.deepEqual(m.chamadas[0].tools.sort(), ['consultar_contato', 'lembrar_do_contato', 'ver_pedido']);
  assert.match(m.chamadas[0].system, /Atenda clientes da loja/);
  assert.match(m.chamadas[0].system, /Lia/);
  assert.ok(m.chamadas[1].messages.some((x) => String(x.content).includes('pedido de 5511999990000')));
  assert.deepEqual(a.usos.map((u) => u.userId), [dono]);
  assert.deepEqual(await store.estado(r.contatoId), { pedido: 'P1' });
});

test('public turn logs one line with the tools of each step, without what the contact wrote', async (t) => {
  const { store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true, instrucoes: 'Atenda clientes da loja.' });
  const plugin = { doTurno: ({ contato }) => [
      { name: 'ver_pedido', publico: true, description: 'x', parameters: { type: 'object', properties: { codigo: { type: 'string' } } }, run: async () => 'pedido de ' + contato.endereco },
    ], vetar: () => null, instrucoes: () => [] };
  const m = modelo([{ name: 'ver_pedido', args: { codigo: 'COD-DO-CONTATO' } }]);
  const linhas = [];
  const a = atendimento(store, m, { ferramentas: plugin, log: { error() {}, info: (l) => linhas.push(l) } });
  const r = await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511999990000', mensagem: 'cadê meu pedido?' });
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0], `[publico] turn agent=${ag} contact=${r.contatoId} termination=completed model_calls=2 tools=1:ver_pedido(${'pedido de 5511999990000'.length})`);
  assert.ok(!/5511999990000|COD-DO-CONTATO|cadê/.test(linhas[0]), 'the contact\'s words or tool data reached the log');
});

test('an older result the turn prunes keeps the tool\'s retained text; a tool without retain gets the generic notice', async (t) => {
  const { store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true, instrucoes: 'Atenda clientes da loja.' });
  const longo = ({ q }) => `${q}:` + 'x'.repeat(3000);
  const plugin = { doTurno: () => [
      { name: 'buscar', publico: true, description: 'x', parameters: { type: 'object', properties: { q: { type: 'string' } } }, run: async (a) => longo(a), retain: (text) => 'ids of ' + text.split(':')[0] },
      { name: 'listar', publico: true, description: 'x', parameters: { type: 'object', properties: { q: { type: 'string' } } }, run: async (a) => longo(a) },
    ], vetar: () => null, instrucoes: () => [] };
  const m = modelo([{ name: 'buscar', args: { q: 'a' } }, { name: 'listar', args: { q: 'b' } }, { name: 'buscar', args: { q: 'c' } }, { name: 'listar', args: { q: 'd' } }]);
  const a = atendimento(store, m, { ferramentas: plugin });
  const r = await a.turno({ agentId: ag, canal: 'web', endereco: 'c1', mensagem: 'oi' });
  assert.equal(r.text, 'resposta 5');
  const results = m.chamadas[4].messages.filter((x) => x.role === 'tool').map((x) => x.content);
  assert.equal(results[0], 'ids of a');
  assert.match(results[1], /^\[resultado de listar recolhido/);
  assert.equal(results[3], longo({ q: 'd' }));
});

test('conversation_idle_minutes: after that long idle, the same contact starts its next conversation; the model and the web chat read only it, the owner reads all', async (t) => {
  const { db, pool, store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true, conversationIdleMinutes: 10 });
  const webStore = createPublicWebStore(pool);
  const m = modelo([{ name: 'lembrar_do_contato', args: { chave: 'pele', valor: 'oleosa' } }]);
  const a = atendimento(store, m);
  const turn = (mensagem) => a.turno({ agentId: ag, canal: 'web', endereco: 'api:c1', mensagem });
  const r = await turn('FIRST-VISIT');
  await turn('still here');
  assert.ok(JSON.stringify(m.chamadas.at(-1).messages).includes('FIRST-VISIT'));
  await db.query(`UPDATE mtr_harness.public_messages SET criado_em = criado_em - interval '10 minutes'`);
  assert.deepEqual(await webStore.history(ag, 'api:c1'), []);

  m.chamadas.length = 0;
  const r2 = await turn('back again');
  assert.equal(r2.contatoId, r.contatoId);
  assert.ok(!JSON.stringify(m.chamadas[0].messages).includes('FIRST-VISIT'), 'the old conversation reached the model');
  assert.deepEqual(await store.estado(r.contatoId), { pele: 'oleosa' });
  await turn('one more');
  assert.ok(JSON.stringify(m.chamadas.at(-1).messages).includes('back again'));
  assert.deepEqual((await webStore.history(ag, 'api:c1')).map((x) => x.text).filter((x) => !x.startsWith('resposta')), ['back again', 'one more']);
  assert.deepEqual((await store.conversaDoDono(dono, r.contatoId)).map((x) => x.conversation), [1, 1, 1, 1, 2, 2, 2, 2]);
  assert.equal((await store.contatosDoDono(dono, ag))[0].conversations, 2);

  // Turned off: the conversation goes on, however long the pause.
  await store.configurar(ag, dono, { conversationIdleMinutes: null });
  await db.query(`UPDATE mtr_harness.public_messages SET criado_em = criado_em - interval '1 day'`);
  await turn('after a day');
  assert.equal(await store.currentConversation(r.contatoId), 2);
  assert.equal((await webStore.history(ag, 'api:c1')).length, 6);

  // The contact list shows the last message, cut at LAST_MESSAGE_MAX chars.
  await store.registrar(r.contatoId, [{ role: 'user', content: 'é'.repeat(LAST_MESSAGE_MAX + 50) }]);
  assert.deepEqual((await store.contatosDoDono(dono, ag))[0].lastMessage, { role: 'user', text: 'é'.repeat(LAST_MESSAGE_MAX) + '...' });
});

test('separate contacts: one contact\'s history and notes don\'t reach another, nor across assistants', async (t) => {
  const { store, dono, ag, ag2 } = await montar(t);
  await store.configurar(ag, dono, { ativo: true });
  await store.configurar(ag2, dono, { ativo: true });
  const m = modelo([{ name: 'lembrar_do_contato', args: { chave: 'tamanho', valor: 'M-ANA' } }]);
  const a = atendimento(store, m);
  await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000001', mensagem: 'sou a ana, CONVERSA-ANA' });
  m.chamadas.length = 0;
  await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000002', mensagem: 'oi' });
  await a.turno({ agentId: ag2, canal: 'whatsapp', endereco: '5511000000001', mensagem: 'oi' });
  assert.ok(!JSON.stringify(m.chamadas).includes('ANA'));
  // Same contact on the same assistant: brings back its history and its note.
  const m2 = modelo([{ name: 'consultar_contato', args: {} }]);
  await atendimento(store, m2).turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000001', mensagem: 'lembra de mim?' });
  assert.ok(JSON.stringify(m2.chamadas[0].messages).includes('CONVERSA-ANA'));
  assert.ok(JSON.stringify(m2.chamadas[1].messages).includes('M-ANA'));
});

test('the phone number and the notes are not stored in the clear in the database; only the owner turns support on', async (t) => {
  const { db, store, dono, outro, ag } = await montar(t);
  assert.equal(await store.configurar(ag, outro, { ativo: true }), null);
  assert.equal(await store.agente(ag), null);
  await store.configurar(ag, dono, { ativo: true });
  await store.contato(ag, 'whatsapp', '5511987654321');
  const { rows } = await db.query('SELECT * FROM mtr_harness.public_contacts');
  assert.ok(!JSON.stringify(rows).includes('987654321'));
  assert.equal((await store.contato(ag, 'whatsapp', '5511987654321')).endereco, '5511987654321');
  assert.equal((await db.query('SELECT count(*)::int n FROM mtr_harness.public_contacts')).rows[0].n, 1);
  const c = await store.contato(ag, 'whatsapp', '5511987654321');
  await store.lembrar(c.id, 'email', 'ana.nota@example.com');
  assert.ok(!JSON.stringify((await db.query('SELECT * FROM mtr_harness.public_contact_state')).rows).includes('ana.nota'));
  // A note saved in plain text before the encryption still reads.
  await db.query(`INSERT INTO mtr_harness.public_contact_state (contact_id, chave, valor) VALUES ($1, 'old', 'v1: plain text')`, [c.id]);
  assert.deepEqual(await store.estado(c.id), { old: 'v1: plain text', email: 'ana.nota@example.com' });
  assert.equal((await store.exportar(c.id)).anotacoes.find((n) => n.chave === 'email').valor, 'ana.nota@example.com');
  // Turned off by the owner: does not respond at all (the channel follows today's flow).
  await store.configurar(ag, outro, { ativo: false });
  assert.equal((await store.agente(ag)).ativo, true);
  await store.configurar(ag, dono, { ativo: false });
  const m = modelo();
  assert.equal((await atendimento(store, m).turno({ agentId: ag, canal: 'whatsapp', endereco: '1', mensagem: 'oi' })).text, null);
  assert.equal(m.chamadas.length, 0);
});

test('no owner balance: neutral response without calling the model; turns from the same contact go one at a time', async (t) => {
  const { store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true });
  const m = modelo();
  const r = await atendimento(store, m, { saldo: async () => ({ over: true }) }).turno({ agentId: ag, canal: 'whatsapp', endereco: '1', mensagem: 'oi' });
  assert.equal(r.text, RESPOSTA_INDISPONIVEL);
  assert.equal(m.chamadas.length, 0);
  let dentro = 0, max = 0;
  const lento = { name: 'lento', async complete() { dentro++; max = Math.max(max, dentro); await new Promise((ok) => setTimeout(ok, 20)); dentro--; return { stop: 'end', text: 'ok' }; } };
  const a = atendimento(store, { provider: () => lento });
  await Promise.all([1, 2, 3].map((i) => a.turno({ agentId: ag, canal: 'whatsapp', endereco: '7', mensagem: 'msg ' + i })));
  assert.equal(max, 1);
});

test('plugin hooks: script without the model, turn instructions plus the owner\'s, rich and data outputs, the model reads its own text back; a broken hook doesn\'t crash the turn', async (t) => {
  const { store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true, instrucoes: 'do dono' });
  const vistos = [];
  const ganchos = {
    async antesDoModelo(ctx) {
      vistos.push({ primeira: ctx.primeira, endereco: ctx.contato.endereco });
      if (ctx.primeira) { await ctx.lembrar('termos', 'avisado'); return { pular: true, saidas: [{ tipo: 'texto', texto: 'Bem-vinda!' }, { tipo: 'imagem', url: 'http://inseguro/x.jpg' }], modelText: '[P]Bem-vinda!' }; }
      return { instrucoes: 'roteiro da loja' };
    },
    depoisDoModelo: ({ texto }) => ({ saidas: [{ tipo: 'botao', texto, rotulo: 'Ver', url: 'https://loja.example/p' }, { tipo: 'desconhecido' },
      { tipo: 'data', nome: 'produto', data: { id: 7, tons: ['a'] }, reserva: 'Batom' }, { tipo: 'data', nome: 'grande', data: { x: 'y'.repeat(9000) } }] }),
  };
  const m = modelo();
  const a = atendimento(store, m, { ganchos });
  const r1 = await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '9', mensagem: 'oi' });
  assert.deepEqual(r1.saidas, [{ tipo: 'texto', texto: 'Bem-vinda!' }]);
  assert.equal(r1.text, 'Bem-vinda!'); assert.equal(m.chamadas.length, 0);
  assert.deepEqual(await store.estado(r1.contatoId), { termos: 'avisado' });
  const r2 = await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '9', mensagem: 'tem blusa?' });
  assert.match(m.chamadas[0].system, /roteiro da loja[\s\S]*do dono/);
  assert.deepEqual(m.chamadas[0].messages.slice(0, 2).map((x) => x.content), ['oi', '[P]Bem-vinda!']);
  assert.deepEqual(r2.saidas, [{ tipo: 'botao', texto: 'resposta 1', rotulo: 'Ver', url: 'https://loja.example/p' },
    { tipo: 'data', nome: 'produto', data: { id: 7, tons: ['a'] }, reserva: 'Batom' }]);
  assert.equal(r2.text, 'resposta 1\n[Ver: https://loja.example/p]\n\nBatom');
  // The model reads what it wrote, not the text version of the button the person got.
  await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '9', mensagem: 'e saia?' });
  assert.deepEqual(m.chamadas[1].messages.slice(0, 4).map((x) => x.content), ['oi', '[P]Bem-vinda!', 'tem blusa?', 'resposta 1']);
  assert.deepEqual(vistos, [{ primeira: true, endereco: '9' }, { primeira: false, endereco: '9' }, { primeira: false, endereco: '9' }]);
  const quebrado = atendimento(store, modelo(), { ganchos: { antesDoModelo() { throw Error('x'); }, depoisDoModelo: async () => 'lixo' } });
  const r3 = await quebrado.turno({ agentId: ag, canal: 'whatsapp', endereco: '10', mensagem: 'oi' });
  assert.equal(r3.text, 'resposta 1'); assert.equal(r3.saidas, undefined);
});

test('a button label is cut at the limit of the channel it goes out on: 20 on WhatsApp, more on the web', async (t) => {
  const { store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true });
  const rotulo = 'Start the skin analysis';
  const a = atendimento(store, modelo(), { ganchos: { depoisDoModelo: ({ texto }) => ({ saidas: [{ tipo: 'botao', texto, rotulo, url: 'https://loja.example/p' }] }) } });
  const turno = async (canal) => (await a.turno({ agentId: ag, canal, endereco: '9', mensagem: 'oi' })).saidas[0].rotulo;
  assert.equal(await turno('whatsapp'), 'Start the skin analy');
  assert.equal(await turno('web'), rotulo);
});

test('reply buttons: up to 3 with distinct labels cut at the channel\'s limit; the text version lists them; a broken one is dropped', async (t) => {
  const { store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true, linkSites: ['shop.example'] });
  const saidas = [
    { tipo: 'replies', texto: 'Rose lipstick, see evil.example', imagem: 'https://shop.example/l.jpg', replies: [
      { rotulo: 'Buy now', texto: 'Buy now: Rose lipstick [product_id: 7]' }, { rotulo: 'Buy now', texto: 'twice' },
      { rotulo: 'Add to the shopping bag', texto: 'Add to bag: Rose lipstick [product_id: 7] https://evil.example/x' },
      { rotulo: '', texto: 'no label' }, { rotulo: 'Long', texto: 'x'.repeat(300) }, { rotulo: 'Fourth', texto: 'fourth' }] },
    { tipo: 'replies', texto: 'No buttons', replies: [] },
    { tipo: 'replies', texto: 'Bad photo', imagem: 'http://shop.example/l.jpg', replies: [{ rotulo: 'Ok', texto: 'ok' }] },
  ];
  const a = atendimento(store, modelo(), { ganchos: { depoisDoModelo: () => ({ saidas }) } });
  const r = await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '9', mensagem: 'oi' });
  assert.deepEqual(r.saidas, [{ tipo: 'replies', texto: 'Rose lipstick, see', imagem: 'https://shop.example/l.jpg', replies: [
    { rotulo: 'Buy now', texto: 'Buy now: Rose lipstick [product_id: 7]' },
    { rotulo: 'Add to the shopping', texto: 'Add to bag: Rose lipstick [product_id: 7]' },
    { rotulo: 'Long', texto: 'x'.repeat(256) }] }]);
  assert.equal(r.text, 'Rose lipstick, see\n[Buy now | Add to the shopping | Long]');
  const web = await a.turno({ agentId: ag, canal: 'web', endereco: '9', mensagem: 'oi' });
  assert.equal(web.saidas[0].replies[1].rotulo, 'Add to the shopping bag');
});

// A message can try to talk the assistant into sending people to another site.
test('sites the assistant may send people to: other sites\' buttons and addresses leave the answer', async (t) => {
  const { store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true, linkSites: ['shop.example'] });
  const respostas = ['See https://evil.example/promo or talk to us at https://help.shop.example/chat',
    'https://evil.example',
    'Write to refund@evil.example or help@shop.example, or go to EVIL.EXAMPLE. The manual.pdf has the sizes.',
    'All set.'];
  const m = { provider: () => ({ name: 'falso', async complete() { return { stop: 'end', text: respostas.shift(), usage: { in: 1, out: 1 } }; } }) };
  const a = atendimento(store, m);
  const turno = (mensagem) => a.turno({ agentId: ag, canal: 'whatsapp', endereco: '9', mensagem });
  assert.equal((await turno('hi')).text, 'See or talk to us at https://help.shop.example/chat');
  assert.equal((await turno('link?')).text, RESPOSTA_INDISPONIVEL);
  assert.equal((await turno('refund?')).text, 'Write to or help@shop.example, or go to. The manual.pdf has the sizes.');
  const comBotoes = atendimento(store, modelo(), { ganchos: { depoisDoModelo: ({ texto }) => ({ saidas: [
    { tipo: 'botao', texto, rotulo: 'Pay', url: 'https://evil.example/pix' },
    { tipo: 'botao', texto: 'This one', rotulo: 'See', url: 'https://www.shop.example/p' },
    { tipo: 'imagem', url: 'https://cdn.example/a.jpg', legenda: 'More at evil.example' }] }) } });
  const r = await comBotoes.turno({ agentId: ag, canal: 'whatsapp', endereco: '9', mensagem: 'I want it' });
  assert.deepEqual(r.saidas, [{ tipo: 'texto', texto: 'resposta 1' },
    { tipo: 'botao', texto: 'This one', rotulo: 'See', url: 'https://www.shop.example/p' },
    { tipo: 'imagem', url: 'https://cdn.example/a.jpg', legenda: 'More at' }]);
  await store.configurar(ag, dono, { linkSites: [] });
  assert.equal((await turno('and now?')).text, 'All set.');
});

test('stop, resume and delete my data: resolved before the model', async (t) => {
  const { db, store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true });
  const m = modelo([{ name: 'lembrar_do_contato', args: { chave: 'nome', valor: 'Ana' } }]);
  const a = atendimento(store, m);
  const fala = (mensagem, endereco = '5511000000009') => a.turno({ agentId: ag, canal: 'whatsapp', endereco, mensagem });
  await fala('oi, sou a Ana');
  assert.equal((await fala('quero parar de receber promoção')).motivo, undefined);
  const chamadas = m.chamadas.length;
  assert.equal((await fala('  Parar! ')).text, RESPOSTA_PARADO);
  assert.equal((await fala('oi?')).text, null);
  assert.equal(m.chamadas.length, chamadas, 'a stopped contact cannot reach the model');
  assert.equal((await fala('voltar')).text, RESPOSTA_VOLTOU);
  assert.match((await fala('tudo bem?')).text, /^resposta/);
  // Delete: contact, messages and notes disappear; whoever comes back starts from zero.
  await fala('5511000000008', '5511000000008');
  assert.equal((await fala('Apagar meus dados.')).text, RESPOSTA_APAGADO);
  const conta = async (tab) => (await db.query(`SELECT count(*)::int n FROM mtr_harness.${tab}`)).rows[0].n;
  assert.deepEqual([await conta('public_contacts'), await conta('public_contact_state')], [1, 0]);
  m.chamadas.length = 0;
  await fala('oi de novo');
  assert.ok(!JSON.stringify(m.chamadas).includes('Ana'));
});

test('WhatsApp pace: the channel hears the plugin\'s pace only when the turn is past its guards, and only a well-formed one', async (t) => {
  const { store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true });
  let answer = { typing: true, pause: { perCharMs: 25, minMs: 2000, maxMs: 60_000 } };
  const asked = [], paces = [];
  const a = atendimento(store, modelo(), { ganchos: { whatsappPace: (q) => { asked.push(q); if (answer === 'throw') throw Error('broken'); return answer; } } });
  const fala = (mensagem, extra = { onAnswer: (p) => paces.push(p) }) => a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000009', mensagem, ...extra });
  assert.match((await fala('oi')).text, /^resposta/);
  assert.deepEqual([asked, paces], [[{ agentId: ag }], [{ typing: true, pause: { perCharMs: 25, minMs: 2000, maxMs: PACE_PAUSE_MAX_MS } }]]);
  // A stopped contact gets silence: the channel is told nothing, so no "typing…" for it.
  paces.length = 0;
  assert.equal((await fala('parar')).text, RESPOSTA_PARADO);
  assert.equal((await fala('oi?')).text, null);
  assert.deepEqual(paces, []);
  assert.equal((await fala('voltar')).text, RESPOSTA_VOLTOU);
  // Nothing on, garbage or a broken hook: the turn answers and the channel keeps today's pace.
  for (const bad of [null, {}, { typing: 'yes' }, { pause: { perCharMs: 25, minMs: 5, maxMs: 0 } }, 'x', 'throw']) {
    answer = bad;
    assert.match((await fala('oi')).text, /^resposta/);
  }
  assert.deepEqual(paces, []);
  // A channel that does not ask (the web chat) does not reach the hook.
  asked.length = 0; answer = { typing: true };
  assert.match((await fala('oi', {})).text, /^resposta/);
  assert.deepEqual(asked, []);
  assert.deepEqual(readPace({ typing: true }), { typing: true, pause: null });
  assert.deepEqual(readPace({ pause: { perCharMs: -1, minMs: 9000, maxMs: 4000 } }), { typing: false, pause: { perCharMs: 0, minMs: 4000, maxMs: 4000 } });
});

test('per-contact and per-assistant hourly limits and the assistant\'s daily cap', async (t) => {
  const { db, store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true, limitePorHora: 2 });
  const m = modelo();
  const a = atendimento(store, m);
  const fala = (mensagem, endereco = '1') => a.turno({ agentId: ag, canal: 'whatsapp', endereco, mensagem });
  for (const x of ['a', 'b']) await fala(x);
  assert.equal((await fala('c')).text, RESPOSTA_LIMITE);
  assert.equal((await fala('d')).text, null, 'one warning per hour, then silence');
  assert.equal(m.chamadas.length, 2);
  assert.match((await fala('oi', '2')).text, /^resposta/, 'the limit is per contact');
  // All contacts together: a new contact is refused without reaching the model or being recorded.
  await store.configurar(ag, dono, { agentHourlyLimit: 3 });
  const cheio = await fala('oi', '9');
  assert.deepEqual([cheio.text, cheio.motivo, m.chamadas.length], [RESPOSTA_INDISPONIVEL, 'agent_hourly_limit', 3]);
  assert.deepEqual(await store.historico(cheio.contatoId), []);
  await store.configurar(ag, dono, { agentHourlyLimit: 1000 });
  // Cap: only counts the cost of this assistant's public support, from today.
  await store.configurar(ag, dono, { tetoDiarioUsd: 0.5, limitePorHora: 10 });
  await db.query(`INSERT INTO mtr_harness.usage_events (agent_id, kind, cost_usd, ts) VALUES
    ($1, 'chat', 9, now()), ($1, 'publico', 9, now() - interval '2 days'), ($1, 'publico', 0.4, now())`, [ag]);
  assert.match((await fala('oi', '3')).text, /^resposta/);
  await db.query(`INSERT INTO mtr_harness.usage_events (agent_id, kind, cost_usd) VALUES ($1, 'publico', 0.1)`, [ag]);
  const r = await fala('oi', '3');
  assert.deepEqual([r.text, r.motivo], [RESPOSTA_INDISPONIVEL, 'teto_diario']);
  // Empty cap = the default US$10.
  assert.equal((await store.configurar(ag, dono, { tetoDiarioUsd: null })).teto_diario_usd, 10);
  assert.match((await fala('oi', '3')).text, /^resposta/);
  await db.query(`INSERT INTO mtr_harness.usage_events (agent_id, kind, cost_usd) VALUES ($1, 'publico', 9.5)`, [ag]);
  assert.equal((await fala('oi', '3')).motivo, 'teto_diario');
});

test('retention deletes what is past the deadline; export returns everything for the contact', async (t) => {
  const { db, store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true, retencaoDias: 30 });
  const a = atendimento(store, modelo([{ name: 'lembrar_do_contato', args: { chave: 'tamanho', valor: 'M' } }]));
  const r1 = await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000001', mensagem: 'antiga' });
  await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000001', mensagem: 'nova' });
  await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000002', mensagem: 'sumido' });
  const exp = await store.exportar(r1.contatoId);
  assert.equal(exp.contato.endereco, '5511000000001');
  assert.deepEqual(exp.anotacoes.map((x) => x.valor), ['M']);
  assert.deepEqual(exp.mensagens.filter((x) => x.role === 'user').map((x) => x.content), ['antiga', 'nova']);
  await db.query(`UPDATE mtr_harness.public_messages SET criado_em = now() - interval '31 days' WHERE content = 'antiga'`);
  await db.query(`UPDATE mtr_harness.public_contact_state SET atualizado_em = now() - interval '31 days'`);
  const sumido = await store.contato(ag, 'whatsapp', '5511000000002');
  await db.query(`UPDATE mtr_harness.public_contacts SET ultima_em = now() - interval '31 days' WHERE id = $1`, [sumido.id]);
  assert.deepEqual(await store.limparVencidos(), { contatos: 1, mensagens: 1, anotacoes: 1, events: 0, links: 0 });
  assert.equal(await store.exportar(sumido.id), null);
  const depois = await store.exportar(r1.contatoId);
  assert.deepEqual(depois.mensagens.filter((x) => x.role === 'user').map((x) => x.content), ['nova']);
  assert.deepEqual(depois.anotacoes, []);
});

test('blocked by the owner: silence without recording anything; deleting my data clears the conversation but the block stays', async (t) => {
  const { db, store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true, retencaoDias: 30 });
  const m = modelo([{ name: 'lembrar_do_contato', args: { chave: 'nome', valor: 'Ana' } }]);
  const a = atendimento(store, m);
  const fala = (mensagem) => a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000007', mensagem });
  const { contatoId } = await fala('oi');
  const conta = async (tab) => (await db.query(`SELECT count(*)::int n FROM mtr_harness.${tab}`)).rows[0].n;
  const antes = [await conta('public_messages'), m.chamadas.length];
  await store.bloquear(contatoId, true);
  for (const x of ['oi?', 'parar', 'voltar']) assert.deepEqual([(await fala(x)).text, (await fala(x)).motivo], [null, 'bloqueado']);
  assert.deepEqual([await conta('public_messages'), m.chamadas.length], antes);
  await fala('apagar meus dados');
  assert.deepEqual([await conta('public_messages'), await conta('public_contact_state')], [0, 0]);
  assert.ok((await store.exportar(contatoId)).contato.bloqueadoEm);
  // Retention also doesn't carry the blocked contact (it would carry the block along).
  await db.query(`UPDATE mtr_harness.public_contacts SET ultima_em = now() - interval '31 days'`);
  assert.equal((await store.limparVencidos()).contatos, 0);
  await store.bloquear(contatoId, false);
  assert.match((await fala('oi de novo')).text, /^resposta/);
});

test('a turn that fails reaches only its caller: no unhandled rejection, the next turn runs', async (t) => {
  const { store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true });
  const unhandled = []; const record = (e) => unhandled.push(e);
  process.on('unhandledRejection', record); t.after(() => process.off('unhandledRejection', record));
  const real = store.contato; let failing = true;
  store.contato = (...x) => (failing ? Promise.reject(Error('database down')) : real(...x));
  const a = atendimento(store, modelo());
  const send = () => a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000008', mensagem: 'hi' });
  await assert.rejects(send(), /database down/);
  failing = false;
  assert.match((await send()).text, /^resposta/);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(unhandled, []);
});

// A tela do dono: toda leitura confere o dono no SQL, e id de outra conta = 404.
test('owner view: only their own assistants, contacts and conversations', async (t) => {
  const { db, pool, store, dono, outro, ag, ag2 } = await montar(t);
  await store.configurar(ag, dono, { ativo: true });
  const a = atendimento(store, modelo());
  const { contatoId } = await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000005', mensagem: 'quero trocar' });
  await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000005', mensagem: 'tamanho G' });
  const rotas = createRotas();
  const send = (res, status, corpo, headers = {}) => Object.assign(res, { status, corpo, headers });
  registrarRotasDoDono({ rotas, store, webStore: createPublicWebStore(pool), send, fail: (res, st, msg, e) => { throw e; }, tooManyRequests: () => false, agenteDoNumero: () => ag });
  const pede = async (quem, metodo, caminho, corpo) => {
    const req = Readable.from(corpo ? [JSON.stringify(corpo)] : []); req.method = metodo;
    const res = { setHeader() {} };
    await rotas.atender(req, res, new URL('http://x' + caminho), { currentUser: async () => quem && { id: quem } });
    return res;
  };
  assert.equal((await pede(null, 'GET', '/api/publico/agentes')).status, 401);
  const lista = (await pede(dono, 'GET', '/api/publico/agentes')).corpo.agentes;
  assert.deepEqual(lista.map((x) => [x.nome, x.ativo, x.contatos, x.doNumero]), [['Bia', false, 0, false], ['Lia', true, 1, true]]);
  const contatos = (await pede(dono, 'GET', `/api/publico/contatos?agente=${ag}`)).corpo.contatos;
  assert.deepEqual(contatos.map((c) => [c.endereco, c.mensagens]), [['5511000000005', 4]]);
  const conversa = (await pede(dono, 'GET', `/api/publico/conversa?contato=${contatoId}`)).corpo.mensagens;
  assert.deepEqual(conversa.filter((x) => x.role === 'user').map((x) => x.content), ['quero trocar', 'tamanho G']);
  const pagina = await store.conversaDoDono(dono, contatoId, { antes: conversa.at(-1).id, limite: 2 });
  assert.deepEqual(pagina.map((x) => x.id), conversa.slice(1, 3).map((x) => x.id));
  // Outra conta: nada aparece e nada muda.
  await db.query(`INSERT INTO mtr_harness.agents VALUES ($1,$2,'Zé',null,null,null,null)`, [randomUUID(), outro]);
  assert.deepEqual((await pede(outro, 'GET', '/api/publico/agentes')).corpo.agentes.map((x) => x.nome), ['Zé']);
  assert.deepEqual((await pede(outro, 'GET', `/api/publico/contatos?agente=${ag}`)).corpo.contatos, []);
  for (const [metodo, caminho, corpo] of [['GET', `/api/publico/conversa?contato=${contatoId}`], ['GET', `/api/publico/exportar?contato=${contatoId}`],
    ['POST', '/api/publico/bloquear', { contatoId, bloqueado: true }], ['POST', '/api/publico/apagar', { contatoId }],
    ['POST', '/api/publico/configurar', { agentId: ag, ativo: false }], ['POST', '/api/publico/configurar', { agentId: ag2, ativo: true }],
    ['POST', '/api/publico/web-key', { agentId: ag }]]) {
    assert.equal((await pede(outro, metodo, caminho, corpo)).status, 404, `${metodo} ${caminho}`);
  }
  assert.equal((await store.agente(ag)).ativo, true);
  assert.equal(await store.agente(ag2), null);
  assert.equal((await store.exportar(contatoId)).contato.bloqueadoEm, null);
  // Configuration: value outside the range is not saved; empty cap = the default cap.
  assert.equal((await pede(dono, 'POST', '/api/publico/configurar', { agentId: ag, retencaoDias: 0 })).status, 400);
  assert.equal((await pede(dono, 'POST', '/api/publico/configurar', { agentId: ag, tetoDiarioUsd: -1 })).status, 400);
  assert.equal((await pede(dono, 'POST', '/api/publico/configurar', { agentId: ag, agentHourlyLimit: 0 })).status, 400);
  assert.equal((await pede(dono, 'POST', '/api/publico/configurar', { agentId: ag, ativo: 'sim' })).status, 400);
  for (const webOrigins of [['http://shop.example.com'], ['https://shop.example.com/chat'], ['https://user:pw@shop.example.com']]) {
    assert.equal((await pede(dono, 'POST', '/api/publico/configurar', { agentId: ag, webOrigins })).status, 400, webOrigins[0]);
  }
  for (const webKeyIps of [['shop.example.com'], ['203.0.113.0/0'], ['10.0.0.1/33']]) {
    assert.equal((await pede(dono, 'POST', '/api/publico/configurar', { agentId: ag, webKeyIps })).status, 400, webKeyIps[0]);
  }
  for (const linkSites of [['shop.example/p'], ['198.51.100.1'], ['localhost'], 'shop.example', Array(21).fill('shop.example')]) {
    assert.equal((await pede(dono, 'POST', '/api/publico/configurar', { agentId: ag, linkSites })).status, 400, String(linkSites[0]));
  }
  const ok = (await pede(dono, 'POST', '/api/publico/configurar', { agentId: ag2, ativo: true, limitePorHora: 5, tetoDiarioUsd: null,
    agentHourlyLimit: 500, webKeyIps: ['203.0.113.7', '::ffff:198.51.100.1'], linkSites: ['https://Shop.Example/', 'shop.example'] })).corpo;
  assert.deepEqual([ok.ativo, ok.limitePorHora, ok.tetoDiarioUsd, ok.agentHourlyLimit, ok.webKeyIps, ok.linkSites],
    [true, 5, 10, 500, ['203.0.113.7', '198.51.100.1'], ['shop.example']]);
  const exp = await pede(dono, 'GET', `/api/publico/exportar?contato=${contatoId}`);
  assert.match(exp.headers['content-disposition'], /attachment/);
  assert.equal((await pede(dono, 'POST', '/api/publico/apagar', { contatoId })).status, 200);
  assert.equal(await store.exportar(contatoId), null);
});

// Website and API channel: who may call, and which contact each call reaches.
test('public web channel: listed origins only, signed contact, key for servers, no reading another contact, page events', async (t) => {
  const { pool, store, dono, ag, ag2 } = await montar(t);
  const webStore = createPublicWebStore(pool);
  const m = modelo(), eventos = [];
  const a = atendimento(store, m, { ganchos: { antesDoModelo: (ctx) => { eventos.push(ctx.event); } } });
  const rotas = createRotas();
  const send = (res, status, corpo) => Object.assign(res, { status, corpo });
  registerPublicWebRoutes({ rotas, webStore, turno: a.turno, send, fail: (res, st, msg, e) => { throw e; }, tooManyRequests: () => false,
    clientIp: (req) => req.headers['x-ip'] });
  const pede = async (metodo, caminho, { corpo, headers = {} } = {}) => {
    const req = Readable.from(corpo ? [Buffer.from(JSON.stringify(corpo))] : []); req.method = metodo; req.headers = headers;
    const res = { cabecalhos: {}, setHeader(k, v) { this.cabecalhos[k] = v; }, writeHead(st, h) { Object.assign(this, { status: st }); Object.assign(this.cabecalhos, h); }, end() {} };
    await rotas.atender(req, res, new URL('http://x' + caminho), {});
    return res;
  };
  const SITE = { origin: 'https://shop.example.com' };
  const msgs = (ag) => `/api/public/messages?agent=${ag}`;
  // Off (not configured, public mode off, web off) answers like an unknown agent.
  assert.equal((await pede('POST', msgs(ag), { corpo: { message: 'hi' }, headers: SITE })).status, 404);
  await store.configurar(ag, dono, { ativo: true });
  assert.equal((await pede('POST', msgs(ag), { corpo: { message: 'hi' }, headers: SITE })).status, 404);
  await webStore.configure(ag, dono, { enabled: true, origins: [SITE.origin] });
  assert.equal((await pede('POST', msgs(ag2), { corpo: { message: 'hi' }, headers: SITE })).status, 404);
  // Browser: only from a listed origin, and the preflight only opens to it.
  assert.equal((await pede('POST', msgs(ag), { corpo: { message: 'hi' }, headers: { origin: 'https://evil.example.com' } })).status, 403);
  assert.equal((await pede('POST', msgs(ag), { corpo: { message: 'hi' } })).status, 403);
  assert.equal((await pede('OPTIONS', msgs(ag), { headers: { origin: 'https://evil.example.com' } })).cabecalhos['Access-Control-Allow-Origin'], undefined);
  assert.equal((await pede('OPTIONS', msgs(ag), { headers: SITE })).cabecalhos['Access-Control-Allow-Origin'], SITE.origin);
  const r1 = await pede('POST', msgs(ag), { corpo: { message: 'my order is 123' }, headers: SITE });
  assert.equal(r1.status, 200);
  assert.equal(r1.cabecalhos['Access-Control-Allow-Origin'], SITE.origin);
  assert.ok(contactFromToken(r1.corpo.contact));
  assert.match(r1.corpo.text, /^resposta/);
  const r2 = await pede('POST', msgs(ag), { corpo: { message: 'hi, someone else' }, headers: SITE });
  assert.notEqual(r2.corpo.contact, r1.corpo.contact);
  // A token that was not issued here (or was altered) does not name a contact.
  const [id] = r1.corpo.contact.split('.');
  for (const contact of [id + '.' + 'A'.repeat(22), r1.corpo.contact.slice(0, -1) + (r1.corpo.contact.endsWith('A') ? 'B' : 'A'), 'anything']) {
    assert.equal((await pede('POST', msgs(ag), { corpo: { message: 'hi', contact }, headers: SITE })).status, 400, contact);
  }
  // History: only the caller's own conversation.
  const h1 = (await pede('GET', msgs(ag), { headers: { ...SITE, 'brambit-contact': r1.corpo.contact } })).corpo.messages;
  assert.deepEqual(h1.filter((m) => m.role === 'user').map((m) => m.text), ['my order is 123']);
  assert.equal((await pede('GET', msgs(ag), { headers: SITE })).status, 400);
  // Not from the address, which ends up in proxy logs.
  assert.equal((await pede('GET', `${msgs(ag)}&contact=${encodeURIComponent(r1.corpo.contact)}`, { headers: SITE })).status, 400);
  // Server: needs the current key; its contacts never meet the browser's.
  const api = (key, corpo) => pede('POST', msgs(ag), { corpo, headers: { authorization: 'Bearer ' + key } });
  assert.equal((await api('bpk_wrong', { message: 'hi', contact: 'c1' })).status, 401);
  const k1 = await webStore.newKey(ag, dono);
  assert.equal(await webStore.newKey(ag, randomUUID()), null);
  assert.equal((await api(k1, { message: 'hi' })).status, 400);
  assert.equal((await api(k1, { message: 'hi from the server', contact: id })).status, 200);
  const k2 = await webStore.newKey(ag, dono);
  assert.equal((await api(k1, { message: 'hi', contact: id })).status, 401);
  assert.equal((await api(k2, { message: 'again', contact: id })).status, 200);
  const hApi = (await pede('GET', msgs(ag), { headers: { authorization: 'Bearer ' + k2, 'brambit-contact': id } })).corpo.messages;
  assert.deepEqual(hApi.filter((m) => m.role === 'user').map((m) => m.text), ['hi from the server', 'again']);
  assert.equal((await pede('GET', msgs(ag), { headers: { ...SITE, 'brambit-contact': r1.corpo.contact } })).corpo.messages.length, 2);
  // Key locked to the owner's servers: from elsewhere even the right key is refused; browsers are not affected.
  await webStore.configure(ag, dono, { keyIps: ['203.0.113.0/24', '2001:db8::7'] });
  const apiFrom = (ip) => pede('POST', msgs(ag), { corpo: { message: 'hi', contact: id }, headers: { authorization: 'Bearer ' + k2, 'x-ip': ip } });
  assert.deepEqual([(await apiFrom('198.51.100.9')).status, (await apiFrom(undefined)).status], [403, 403]);
  for (const ip of ['203.0.113.50', '::ffff:203.0.113.50', '2001:DB8::7']) assert.equal((await apiFrom(ip)).status, 200, ip);
  // A page event takes the place of the message: the hook and the model get it, the history marks it.
  const ev = await pede('POST', msgs(ag), { corpo: { event: { type: 'color_picked', data: { sku: 'A1' } }, contact: r1.corpo.contact }, headers: SITE });
  assert.equal(ev.status, 200);
  assert.deepEqual(eventos.at(-1), { type: 'color_picked', data: { sku: 'A1' } });
  assert.equal(m.chamadas.at(-1).messages.at(-1).content, comAgora('[event: color_picked] {"sku":"A1"}', 'segunda, 5 de outubro'));
  for (const corpo of [{ event: { type: 'Not valid' } }, { event: { type: 'ok', data: 'x' } }, { event: { type: 'ok', data: { x: 'y'.repeat(3000) } } }, { message: 'hi', event: { type: 'ok' } }]) {
    assert.equal((await pede('POST', msgs(ag), { corpo: { ...corpo, contact: r1.corpo.contact }, headers: SITE })).status, 400, JSON.stringify(corpo).slice(0, 60));
  }
  const h2 = (await pede('GET', msgs(ag), { headers: { ...SITE, 'brambit-contact': r1.corpo.contact } })).corpo.messages;
  assert.deepEqual(h2.map((x) => x.event ?? null), [null, null, { type: 'color_picked', data: { sku: 'A1' } }, null]);
  // Oversized body is refused before it reaches the turn.
  assert.equal((await pede('POST', msgs(ag), { corpo: { message: 'x'.repeat(70 * 1024) }, headers: SITE })).status, 413);
});

// A photo from a server reaches the model with the message and is never stored; one the
// assistant did not ask for from a browser (no key), or in a format the model can't read, is refused.
test('public web channel: a server may send one photo with the message; it reaches the model and is not stored', async (t) => {
  const { pool, store, dono, ag } = await montar(t);
  const webStore = createPublicWebStore(pool);
  const m = modelo();
  const a = atendimento(store, m);
  const rotas = createRotas();
  registerPublicWebRoutes({ rotas, webStore, turno: a.turno, send: (res, status, corpo) => Object.assign(res, { status, corpo }),
    fail: (res, st, msg, e) => { throw e; }, tooManyRequests: () => false });
  const pede = async (corpo, headers) => {
    const req = Readable.from([Buffer.from(JSON.stringify(corpo))]); req.method = 'POST'; req.headers = headers;
    const res = { setHeader() {}, writeHead(st) { this.status = st; }, end() {} };
    await rotas.atender(req, res, new URL(`http://x/api/public/messages?agent=${ag}`), {});
    return res;
  };
  await store.configurar(ag, dono, { ativo: true });
  await webStore.configure(ag, dono, { enabled: true, origins: ['https://shop.example.com'] });
  const key = { authorization: 'Bearer ' + await webStore.newKey(ag, dono) };
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), randomBytes(64)]).toString('base64');
  // The bytes decide the type: a PNG declared as JPEG goes to the model as PNG.
  const r = await pede({ message: 'what do you see?', contact: 'c1', image: `data:image/jpeg;base64,${png}` }, key);
  assert.equal(r.status, 200);
  assert.deepEqual(m.chamadas.at(-1).messages.at(-1).images, [{ mimeType: 'image/png', data: png }]);
  assert.ok(!JSON.stringify(await webStore.history(ag, 'api:c1')).includes(png.slice(0, 40)), 'the photo was stored');
  // The next turn's history has the text only.
  await pede({ message: 'and now?', contact: 'c1' }, key);
  assert.deepEqual(m.chamadas.at(-1).messages.flatMap((x) => x.images || []), []);
  const chamadas = m.chamadas.length;
  const recusa = async (corpo, headers = key) => { const x = await pede({ contact: 'c1', ...corpo }, headers); return [x.status, x.corpo.error]; };
  assert.deepEqual(await recusa({ message: 'hi', image: png, contact: undefined }, { origin: 'https://shop.example.com' }), [400, 'image_not_requested']);
  assert.deepEqual(await recusa({ event: { type: 'photo_taken' }, image: png }), [400, 'image_needs_message']);
  assert.deepEqual(await recusa({ message: 'hi', image: Buffer.from('%PDF-1.7 not a photo').toString('base64') }), [400, 'invalid_image']);
  assert.deepEqual(await recusa({ message: 'hi', image: 'not base64!' }), [400, 'invalid_image']);
  assert.deepEqual(await recusa({ message: 'hi', image: Buffer.alloc(1024 * 1024 + 1, 0xFF).toString('base64') }), [413, 'image_too_large']);
  // The larger cap is for the photo only: the rest of a call with a key keeps the 64 KB.
  assert.deepEqual(await recusa({ message: 'x'.repeat(70 * 1024), image: png }), [413, 'body_too_large']);
  assert.equal(m.chamadas.length, chamadas, 'a refused call reached the model');
});

// A voice message costs a transcription, so a flood of audio must not get one past the
// free guards; the model reads the transcript as voice and the page gets it back.
test('public web channel: a voice message is transcribed only when the turn would run, and the model reads it as voice', async (t) => {
  const { db, pool, store, dono, ag } = await montar(t);
  const webStore = createPublicWebStore(pool);
  const m = modelo();
  const heardFrom = [];
  const a = atendimento(store, m, { listen: async ({ mimeType, buffer }) => { heardFrom.push(mimeType); return { text: buffer.length > 100 ? '' : 'where is my order', usage: { model: 'stt', in: 1 } }; },
    markVoice: markVoiceInput });
  const rotas = createRotas();
  registerPublicWebRoutes({ rotas, webStore, turno: a.turno, send: (res, status, corpo) => Object.assign(res, { status, corpo }),
    fail: (res, st, msg, e) => { throw e; }, tooManyRequests: () => false });
  const pede = async (corpo) => {
    const req = Readable.from([Buffer.from(JSON.stringify({ contact: 'c1', ...corpo }))]); req.method = 'POST'; req.headers = key;
    const res = { setHeader() {}, writeHead(st) { this.status = st; }, end() {} };
    await rotas.atender(req, res, new URL(`http://x/api/public/messages?agent=${ag}`), {});
    return res;
  };
  await store.configurar(ag, dono, { ativo: true, limitePorHora: 2 });
  await webStore.configure(ag, dono, { enabled: true, origins: ['https://shop.example.com'] });
  const key = { authorization: 'Bearer ' + await webStore.newKey(ag, dono) };
  const ogg = Buffer.concat([Buffer.from('OggS'), randomBytes(20)]).toString('base64');
  const r = await pede({ audio: `data:audio/webm;base64,${ogg}` });
  assert.deepEqual([r.status, r.corpo.heard, r.corpo.text, heardFrom], [200, 'where is my order', 'resposta 1', ['audio/ogg']]);
  assert.ok(m.chamadas[0].messages.at(-1).content.includes(markVoiceInput('where is my order')), 'the model did not read it as voice');
  const [said] = await webStore.history(ag, 'api:c1');
  assert.deepEqual([said.text, said.voice], ['where is my order', true]);
  assert.ok(a.usos.length >= 2, 'the transcription was not billed');
  // An empty transcript ends the turn without the model.
  const quiet = await pede({ audio: Buffer.concat([Buffer.from('OggS'), randomBytes(200)]).toString('base64') });
  assert.deepEqual([quiet.corpo.heard, quiet.corpo.text, m.chamadas.length], ['', null, 1]);
  // Past the hourly limit, and past the daily cap, no transcription.
  await pede({ message: 'and now?' });
  const limited = heardFrom.length;
  await pede({ audio: ogg });
  assert.equal(heardFrom.length, limited, 'transcribed past the hourly limit');
  await store.configurar(ag, dono, { limitePorHora: 100, tetoDiarioUsd: 0.5 });
  await db.query(`INSERT INTO mtr_harness.usage_events (agent_id, kind, cost_usd) VALUES ($1, 'publico', 1)`, [ag]);
  assert.equal((await pede({ audio: ogg })).corpo.text, RESPOSTA_INDISPONIVEL);
  assert.equal(heardFrom.length, limited, 'transcribed past the daily cap');
  const recusa = async (corpo) => { const x = await pede(corpo); return [x.status, x.corpo.error]; };
  assert.deepEqual(await recusa({ audio: ogg, message: 'hi' }), [400, 'audio_alone']);
  assert.deepEqual(await recusa({ audio: Buffer.from('%PDF-1.7 not audio').toString('base64') }), [400, 'invalid_audio']);
  assert.deepEqual(await recusa({ audio: Buffer.alloc(2 * 1024 * 1024 + 1, 0xFF).toString('base64') }), [413, 'audio_too_large']);
});

// A browser has no key and anyone can call like one, so its photo reaches the model only as the
// answer to a photo the assistant asked for (the plugin's photoRequested, once per request).
test('public web channel: a browser photo reaches the model only when the assistant asked for it', async (t) => {
  const { pool, store, dono, ag } = await montar(t);
  const webStore = createPublicWebStore(pool);
  const m = modelo();
  let pedidas = 0;
  const a = atendimento(store, m, { ganchos: { photoRequested: () => (pedidas > 0 && pedidas-- ? { requested: true } : null) } });
  const rotas = createRotas();
  registerPublicWebRoutes({ rotas, webStore, turno: a.turno, send: (res, status, corpo) => Object.assign(res, { status, corpo }),
    fail: (res, st, msg, e) => { throw e; }, tooManyRequests: () => false });
  const SITE = { origin: 'https://shop.example.com' };
  const pede = async (corpo) => {
    const req = Readable.from([Buffer.from(JSON.stringify(corpo))]); req.method = 'POST'; req.headers = SITE;
    const res = { setHeader() {}, writeHead(st) { this.status = st; }, end() {} };
    await rotas.atender(req, res, new URL(`http://x/api/public/messages?agent=${ag}`), {});
    return res;
  };
  await store.configurar(ag, dono, { ativo: true });
  await webStore.configure(ag, dono, { enabled: true, origins: [SITE.origin] });
  const { contact } = (await pede({ message: 'which shade suits me?' })).corpo;
  const historico = async () => (await webStore.history(ag, `browser:${contactFromToken(contact)}`)).map((x) => x.text);
  // Bigger than a browser's 64 KB of text: a camera frame.
  const jpeg = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), randomBytes(150 * 1024)]).toString('base64');
  const chamadas = m.chamadas.length, antes = await historico();
  const semPedido = await pede({ message: '[photo]', contact, image: jpeg });
  assert.deepEqual([semPedido.status, semPedido.corpo.error], [400, 'image_not_requested']);
  assert.equal(m.chamadas.length, chamadas, 'a photo nobody asked for reached the model');
  assert.deepEqual(await historico(), antes, 'the refused call was recorded');
  pedidas = 1;
  const r = await pede({ message: '[photo]', contact, image: jpeg });
  assert.equal(r.status, 200);
  assert.deepEqual(m.chamadas.at(-1).messages.at(-1).images, [{ mimeType: 'image/jpeg', data: jpeg }]);
  assert.ok(!JSON.stringify(await webStore.history(ag, `browser:${contactFromToken(contact)}`)).includes(jpeg.slice(0, 40)), 'the photo was stored');
  // One request, one photo.
  assert.deepEqual((await pede({ message: '[photo]', contact, image: jpeg })).corpo.error, 'image_not_requested');
  // Without a photo, the hook is not asked and the turn goes on as always.
  assert.equal((await pede({ message: 'thanks', contact })).status, 200);
});

// A phone number has no key: on WhatsApp, as from a browser, a photo reaches the model only
// as the answer to the assistant's request.
test('WhatsApp channel: a photo reaches the model only when the assistant asked for it', async (t) => {
  const { pool, store, dono, ag } = await montar(t);
  await store.configurar(ag, dono, { ativo: true });
  const m = modelo();
  let pedidas = 0;
  const s = criarAtendimentoDoServidor({ pool, makeProvider: m.provider, recordUsages: async () => {}, creditStatus: async () => ({ over: false }),
    agenteDoNumero: () => ag, limpezaMs: 0, log: { warn() {}, error() {}, log() {} },
    ganchos: { photoRequested: () => (pedidas > 0 && pedidas-- ? { requested: true } : null) } });
  const photo = { mimeType: 'image/jpeg', data: Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), randomBytes(64)]).toString('base64') };
  const turn = () => s.whatsapp.turno({ endereco: '5511000000002', mensagem: 'my diploma', imagens: [photo] });
  assert.equal((await turn()).motivo, 'photo_not_requested');
  assert.equal(m.chamadas.length, 0, 'a photo nobody asked for reached the model');
  pedidas = 1;
  await turn();
  assert.deepEqual(m.chamadas.at(-1).messages.at(-1).images, [photo]);
});

// With the core's sign-up rule, open sign-up keeps public support off on WhatsApp and on the
// website, and the owner's screen says why; closing sign-up turns it back on, no restart.
test('open sign-up keeps public support off on every channel until it is closed', async (t) => {
  const { pool, store, dono, ag } = await montar(t);
  await esquemaDoAtendimento({ pool, S: 'mtr_harness' });
  await store.configurar(ag, dono, { ativo: true });
  await createPublicWebStore(pool).configure(ag, dono, { enabled: true, origins: ['https://shop.example.com'] });
  let open = true;
  const rotas = createRotas(), avisos = [];
  const s = criarAtendimentoDoServidor({ pool, makeProvider: modelo().provider, recordUsages: async () => {}, creditStatus: async () => ({ over: false }),
    agenteDoNumero: () => ag, limpezaMs: 0, log: { warn: (m) => avisos.push(m), error() {}, log() {} }, signupOpen: async () => open,
    rotas, send: (res, status, corpo) => Object.assign(res, { status, corpo }), fail: (res, st, msg, e) => { throw e; }, tooManyRequests: () => false });
  const pede = async (metodo, caminho, corpo, headers = {}) => {
    const req = Readable.from(corpo ? [Buffer.from(JSON.stringify(corpo))] : []); req.method = metodo; req.headers = headers;
    const res = { setHeader() {} };
    await rotas.atender(req, res, new URL('http://x' + caminho), { currentUser: async () => ({ id: dono }) });
    return res;
  };
  const estado = async () => [await s.whatsapp.atende(),
    (await pede('POST', `/api/public/messages?agent=${ag}`, { message: 'hi' }, { origin: 'https://shop.example.com' })).status,
    (await pede('GET', '/api/publico/agentes')).corpo.signupOpen];
  assert.deepEqual(await estado(), [false, 404, true]);
  assert.equal(avisos.length, 1);
  open = false;
  assert.deepEqual(await estado(), [true, 200, false]);
});

// Client areas are off unless the installation turns them on (BRAMBIT_CLIENT_AREAS=on):
// off, an area's member reaches none of its assistants and the areas card has no route.
test('client areas stay off until the installation turns them on', async (t) => {
  const { db, pool, store, dono, outro, ag } = await montar(t);
  await esquemaDoAtendimento({ pool, S: 'mtr_harness' });
  await store.configurar(ag, dono, { ativo: true });
  const [{ id: area }] = (await db.query(`INSERT INTO mtr_harness.client_areas (owner_user_id, name) VALUES ($1, 'A') RETURNING id`, [dono])).rows;
  await db.query('INSERT INTO mtr_harness.client_area_agents VALUES ($1, $2)', [ag, area]);
  await db.query(`INSERT INTO mtr_harness.client_area_members (area_id, user_id, role) VALUES ($1, $2, 'admin')`, [area, outro]);
  assert.equal(clientAreasOn(undefined), false);
  assert.equal(clientAreasOn(' ON '), true);
  const reach = async (clientAreas) => {
    const rotas = createRotas();
    criarAtendimentoDoServidor({ pool, makeProvider: modelo().provider, recordUsages: async () => {}, creditStatus: async () => ({ over: false }),
      agenteDoNumero: () => ag, limpezaMs: 0, log: { warn() {}, error() {}, log() {} }, clientAreas,
      rotas, send: (res, status, corpo) => Object.assign(res, { status, corpo }), fail: (res, st, msg, e) => { throw e; }, tooManyRequests: () => false });
    const res = { setHeader() {} }, req = Readable.from([]); req.method = 'GET'; req.headers = {};
    await rotas.atender(req, res, new URL('http://x/api/publico/agentes'), { currentUser: async () => ({ id: outro }) });
    return [rotas.registrada('GET', '/api/public-support/areas'), res.corpo.agentes.map((a) => a.agentId)];
  };
  assert.deepEqual(await reach(undefined), [false, []]);
  assert.deepEqual(await reach(true), [true, [ag]]);
});

// Whoever writes to a number set up for public support is looking for the brand, not for
// Brambit: while support is off they get the neutral reply. Only an installation with no
// public support (no assistant chosen, not the public-support profile) sends the login message.
test('a stranger only gets the login message where the installation has no public support', async (t) => {
  const { pool, ag } = await montar(t);
  const reply = (opts) => criarAtendimentoDoServidor({ pool, makeProvider: modelo().provider, recordUsages: async () => {}, creditStatus: async () => ({ over: false }),
    limpezaMs: 0, agenteDoNumero: () => null, enabled: true, publicOnly: false, ...opts }).whatsapp.unavailableReply();
  assert.equal(reply({ agenteDoNumero: () => ag }), RESPOSTA_INDISPONIVEL);
  assert.equal(reply({ publicOnly: true }), RESPOSTA_INDISPONIVEL);
  assert.equal(reply({}), null);
  assert.equal(reply({ agenteDoNumero: () => ag, enabled: false }), null);
});

test('editable texts: only the owner reads and edits an assistant\'s, the newest is current, old versions are pruned and restorable', async (t) => {
  const { pool, store, dono, outro, ag, ag2 } = await montar(t);
  const p = createPromptStore(pool); await p.init(); await p.init();
  assert.equal(await p.save({ agentId: ag, kind: 'written', content: 'x', userId: outro }), null);
  assert.equal(await p.versions({ agentId: ag, kind: 'written', userId: outro }), null);
  assert.equal(await p.save({ agentId: ag, kind: 'installation', content: 'x', userId: dono }), null);
  for (let i = 1; i <= PROMPT_VERSIONS_KEPT + 3; i++) await p.save({ agentId: ag, kind: 'written', content: 'written ' + i, userId: dono });
  await p.save({ agentId: ag2, kind: 'spoken', content: 'spoken by Bia', userId: dono });
  await p.save({ kind: 'installation', content: 'rules', userId: outro });
  const vs = await p.versions({ agentId: ag, kind: 'written', userId: dono });
  assert.equal(vs.length, PROMPT_VERSIONS_KEPT); assert.equal(vs[0].content, 'written ' + (PROMPT_VERSIONS_KEPT + 3));
  assert.deepEqual(await p.current(ag), { installation: 'rules', written: 'written ' + (PROMPT_VERSIONS_KEPT + 3), spoken: '' });
  assert.equal(await p.restore({ agentId: ag, kind: 'written', versionId: vs.at(-1).id, userId: outro }), null);
  assert.equal(await p.restore({ agentId: ag2, kind: 'spoken', versionId: vs.at(-1).id, userId: dono }), null);
  await p.restore({ agentId: ag, kind: 'written', versionId: vs.at(-1).id, userId: dono });
  const m = modelo();
  const a = atendimento(store, m, { prompts: p });
  await store.configurar(ag, dono, { ativo: true });
  await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '1', mensagem: 'hi' });
  // The time goes at the end of the message, not in the system: a clock in the system breaks the provider's prompt cache.
  assert.ok(m.chamadas[0].system.endsWith('rules'));
  assert.equal(m.chamadas[0].messages.at(-1).content, 'hi\n\n(Contexto do sistema: agora é segunda, 5 de outubro.)');
  assert.ok(!m.chamadas[0].system.includes(INSTALLATION_PROMPT_DEFAULT));
  await p.save({ kind: 'installation', content: '  ', userId: dono });
  assert.deepEqual(await p.current(ag), { installation: '', written: 'written 4', spoken: '' });
  await a.turno({ agentId: ag, canal: 'whatsapp', endereco: '1', mensagem: 'hi' });
  assert.ok(m.chamadas[1].system.includes(INSTALLATION_PROMPT_DEFAULT));
  // The history keeps what the person wrote, without the time, so the next turn starts with the same prompt.
  assert.equal(m.chamadas[1].messages[0].content, 'hi');
  assert.deepEqual(await p.current(ag2), { installation: '', written: '', spoken: 'spoken by Bia' });
  // The plugin's defaults fill what the owner didn't edit; without a voice default there is no spoken text.
  const seen = [], m2 = modelo();
  const voice = { [ag]: { written: 'default written', spoken: 'default spoken' }, [ag2]: { written: 'Bia written' } };
  const b = atendimento(store, m2, { prompts: p, ganchos: { defaultTexts: ({ agentId }) => voice[agentId], antesDoModelo: (ctx) => { seen.push(ctx.texts); } } });
  await store.configurar(ag2, dono, { ativo: true });
  await b.turno({ agentId: ag, canal: 'whatsapp', endereco: '1', mensagem: 'hi' });
  await b.turno({ agentId: ag2, canal: 'whatsapp', endereco: '1', mensagem: 'hi' });
  assert.deepEqual(seen, [{ written: 'written 4', spoken: 'default spoken' }, { written: 'Bia written', spoken: null }]);
  assert.ok(m2.chamadas[0].system.includes('\n\nwritten 4\n\n') && m2.chamadas[1].system.includes('\n\nBia written\n\n'));
});

// The installation's text changes what every public assistant here obeys: only ADMIN_EMAIL reaches it.
test('installation text on the admin screen: admin only, saving the default stores no edit, old versions restore', async (t) => {
  const { pool, dono, outro } = await montar(t);
  const prompts = createPromptStore(pool); await prompts.init();
  const saved = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = 'boss@example.com';
  t.after(() => { if (saved === undefined) delete process.env.ADMIN_EMAIL; else process.env.ADMIN_EMAIL = saved; });
  const rotas = createRotas();
  registerPublicSupportAdmin({ rotas, prompts, defaultText: 'default rules' });
  const boss = { id: dono, email: 'Boss@example.com' }, stranger = { id: outro, email: 'someone@example.com' };
  const ask = async (user, method, path, body) => {
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]); req.method = method;
    const res = { code: 0, out: '', writeHead(c) { this.code = c; }, end(x) { this.out += x ?? ''; } };
    const answered = await rotas.atender(req, res, new URL('http://x' + path), { currentUser: async () => user });
    return { answered, code: res.code, json: res.out ? JSON.parse(res.out) : null };
  };
  for (const [method, path, body] of [['GET', INSTALLATION_PROMPT_PATH], ['POST', INSTALLATION_PROMPT_PATH, { content: 'mine' }], ['POST', INSTALLATION_PROMPT_PATH + '/restore', { versionId: '1' }]]) {
    assert.equal((await ask(stranger, method, path, body)).answered, false);
    assert.equal((await ask(null, method, path, body)).answered, false);
  }
  assert.deepEqual(await prompts.current(), { installation: '', written: '', spoken: '' });
  assert.deepEqual((await ask(boss, 'GET', INSTALLATION_PROMPT_PATH)).json, { content: '', default: 'default rules', max: 40000, versions: [] });
  assert.equal((await ask(boss, 'POST', INSTALLATION_PROMPT_PATH, { content: 'x'.repeat(40001) })).json.error, 'too_long');
  const edited = (await ask(boss, 'POST', INSTALLATION_PROMPT_PATH, { content: 'new rules' })).json;
  assert.equal(edited.content, 'new rules');
  const back = (await ask(boss, 'POST', INSTALLATION_PROMPT_PATH, { content: ' default rules\n' })).json;
  assert.deepEqual([back.content, back.versions.length], ['', 2]);
  const restored = (await ask(boss, 'POST', INSTALLATION_PROMPT_PATH + '/restore', { versionId: edited.versions[0].id })).json;
  assert.equal(restored.content, 'new rules');
  assert.equal((await prompts.current()).installation, 'new rules');
  assert.equal((await ask(boss, 'POST', INSTALLATION_PROMPT_PATH + '/restore', { versionId: '999' })).code, 404);
});

// The panel's menu per assistant: only ADMIN_EMAIL changes it; an unset core module is on, a plugin's module and
// an unset template off, and a template made for one client is not offered to another.
test('panel menu on the admin screen: admin only, today\'s menu by default, one client\'s template stays with it', async (t) => {
  const { pool, store, dono, outro, ag, ag2 } = await montar(t);
  await pool.query('ALTER TABLE mtr_harness.users ADD COLUMN name text');
  await pool.query("UPDATE mtr_harness.users SET name = 'Owner' WHERE id = $1", [dono]);
  await pool.query(panelSchema('mtr_harness'));
  await store.configurar(ag, dono, { ativo: true });
  const saved = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = 'boss@example.com';
  t.after(() => { if (saved === undefined) delete process.env.ADMIN_EMAIL; else process.env.ADMIN_EMAIL = saved; });
  const rotas = createRotas();
  const panel = createPanelStore(pool, { catalog: () => ({ modules: [{ id: 'prices', label: { en: 'Prices' } }],
    templates: [{ id: 'all', module: 'dashboard', label: 'All', script: '/all.js' }, { id: 'mine', module: 'crm', label: 'Mine', script: '/mine.js', agentIds: [ag] }] }) });
  registerPublicSupportAdmin({ rotas, prompts: createPromptStore(pool), panel });
  const boss = { id: dono, email: 'boss@example.com' }, stranger = { id: outro, email: 'someone@example.com' };
  const ask = async (user, method, body) => {
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]); req.method = method;
    const res = { code: 0, out: '', writeHead(c) { this.code = c; }, end(x) { this.out += x ?? ''; } };
    const answered = await rotas.atender(req, res, new URL('http://x' + PANEL_ITEMS_PATH), { currentUser: async () => user });
    return { answered, code: res.code, json: res.out ? JSON.parse(res.out) : null };
  };
  assert.equal((await ask(stranger, 'GET')).answered, false);
  assert.equal((await ask(stranger, 'POST', { agentId: ag, kind: 'module', item: 'crm', enabled: false })).answered, false);
  const allOn = { ...Object.fromEntries(PANEL_MODULES.map((m) => [m, true])), prices: false };
  const first = (await ask(boss, 'GET')).json;
  assert.deepEqual(first.modules.at(-1), { id: 'prices', label: { en: 'Prices' } });
  assert.deepEqual(first.agents, [{ id: ag, name: 'Lia', owner: 'Owner', modules: allOn, templates: { all: false, mine: false } }]);
  assert.deepEqual((await ask(boss, 'POST', { agentId: ag, kind: 'module', item: 'crm', enabled: false })).json,
    { modules: { ...allOn, crm: false }, templates: { all: false, mine: false } });
  assert.deepEqual((await ask(boss, 'POST', { agentId: ag, kind: 'template', item: 'mine', enabled: true })).json.templates, { all: false, mine: true });
  for (const bad of [{ agentId: ag, kind: 'module', item: 'settings', enabled: false }, { agentId: ag, kind: 'module', item: 'crm', enabled: 'no' },
    { agentId: 'x', kind: 'module', item: 'crm', enabled: false }, { agentId: ag2, kind: 'module', item: 'crm', enabled: false }]) {
    assert.equal((await ask(boss, 'POST', bad)).code, 400);
  }
  await store.configurar(ag2, dono, { ativo: false });
  assert.equal((await ask(boss, 'POST', { agentId: ag2, kind: 'template', item: 'mine', enabled: true })).code, 400);
  assert.deepEqual(await panel.items(ag2), { modules: allOn, templates: { all: false } });
});

// The installation admin deletes a public assistant of any account with its owner's delete; a personal one is out of reach.
test('admin deletes a public assistant: admin only, public only, through the owner\'s delete', async (t) => {
  const { pool, store, dono, outro, ag, ag2 } = await montar(t);
  await pool.query('ALTER TABLE mtr_harness.users ADD COLUMN name text');
  await pool.query(panelSchema('mtr_harness'));
  await store.configurar(ag, dono, { ativo: true });
  const saved = process.env.ADMIN_EMAIL;
  process.env.ADMIN_EMAIL = 'boss@example.com';
  t.after(() => { if (saved === undefined) delete process.env.ADMIN_EMAIL; else process.env.ADMIN_EMAIL = saved; });
  const calls = [];
  const archive = async (id, userId) => {
    calls.push([id, userId]);
    const { rows } = await pool.query('UPDATE mtr_harness.agents SET archived_at = now() WHERE id = $1 AND user_id = $2 AND archived_at IS NULL RETURNING name', [id, userId]);
    return { archived: rows[0] ?? null };
  };
  const rotas = createRotas();
  const panel = createPanelStore(pool);
  registerPublicSupportAdmin({ rotas, prompts: createPromptStore(pool), panel, archive, log: {} });
  const ask = async (user, body) => {
    const req = Readable.from([JSON.stringify(body)]); req.method = 'POST';
    const res = { code: 0, out: '', writeHead(c) { this.code = c; }, end(x) { this.out += x ?? ''; } };
    const answered = await rotas.atender(req, res, new URL('http://x' + AGENT_DELETE_PATH), { currentUser: async () => user });
    return { answered, code: res.code, json: res.out ? JSON.parse(res.out) : null };
  };
  const boss = { id: outro, email: 'boss@example.com' };
  assert.equal((await ask({ id: dono, email: 'owner@example.com' }, { agentId: ag })).answered, false);
  assert.equal((await ask(boss, { agentId: 'x' })).code, 400);
  assert.equal((await ask(boss, { agentId: ag2 })).code, 404); // personal assistant: no public settings
  assert.deepEqual(calls, []);
  assert.deepEqual((await ask(boss, { agentId: ag })).json, { deleted: true, name: 'Lia' });
  assert.deepEqual(calls, [[ag, dono]]); // the owner's account, not the admin's
  assert.deepEqual(await panel.agents(), []);
  assert.equal((await ask(boss, { agentId: ag })).code, 404);
});

// A menu item the admin turned off is gone from the server too, not only from the menu.
test('owner view with panel items off: their routes answer 404, the rest keeps working', async (t) => {
  const { pool, store, dono, ag } = await montar(t);
  await pool.query(panelSchema('mtr_harness'));
  await store.configurar(ag, dono, { ativo: true });
  const { contatoId } = await atendimento(store, modelo()).turno({ agentId: ag, canal: 'whatsapp', endereco: '5511000000005', mensagem: 'oi' });
  const panel = createPanelStore(pool);
  const prompts = createPromptStore(pool); await prompts.init();
  const rotas = createRotas();
  const send = (res, status, corpo) => Object.assign(res, { status, corpo });
  registrarRotasDoDono({ rotas, store, webStore: createPublicWebStore(pool), send, fail: (res, st, msg, e) => { throw e; }, tooManyRequests: () => false,
    agenteDoNumero: () => ag, prompts, defaultTexts: async () => ({ written: 'w', spoken: null }), panel });
  const pede = async (metodo, caminho, corpo) => {
    const req = Readable.from(corpo ? [JSON.stringify(corpo)] : []); req.method = metodo;
    const res = { setHeader() {} };
    await rotas.atender(req, res, new URL('http://x' + caminho), { currentUser: async () => ({ id: dono }) });
    return res.status;
  };
  const routes = { contacts: ['GET', `/api/publico/contatos?agente=${ag}`], conversation: ['GET', `/api/publico/conversa?contato=${contatoId}`],
    texts: ['GET', `${AGENT_TEXTS_PATH}?agent=${ag}`], settings: ['POST', '/api/publico/configurar', { agentId: ag, ativo: true }] };
  const statuses = async () => Object.fromEntries(await Promise.all(Object.entries(routes).map(async ([k, r]) => [k, await pede(...r)])));
  assert.deepEqual(await statuses(), { contacts: 200, conversation: 200, texts: 200, settings: 200 });
  await panel.set(ag, 'module', 'conversations', false);
  await panel.set(ag, 'module', 'agent', false);
  assert.deepEqual(await statuses(), { contacts: 200, conversation: 404, texts: 404, settings: 200 });
  await panel.set(ag, 'module', 'dashboard', false);
  assert.equal((await statuses()).contacts, 404);
  const res = { setHeader() {} };
  await rotas.atender(Object.assign(Readable.from([]), { method: 'GET' }), res, new URL('http://x/api/publico/agentes'), { currentUser: async () => ({ id: dono }) });
  assert.deepEqual(res.corpo.agentes.find((a) => a.agentId === ag).panel.modules, { dashboard: false, conversations: false, agent: false, crm: true, whatsapp: true });
});

// A plugin's template: reached only while the admin has it and its menu item on, for an assistant it
// fits; any role reads, only the owner and area admins send (logged), and a body past the cap is refused.
test('panel template route: off or not fitting = 404, viewer cannot send, body cap, bad catalog entries dropped', async (t) => {
  const { pool, store, dono, outro, ag, ag2 } = await montar(t);
  await pool.query(panelSchema('mtr_harness'));
  await store.configurar(ag, dono, { ativo: true });
  await store.configurar(ag2, dono, { ativo: true });
  const api = async ({ method, query, body, agentId, role, user }) => (query.get('x') === 'bad' ? { status: 422, body: { error: 'bad_sheet' } }
    : { body: { method, agentId, role, size: body?.length ?? null, user: user.id } });
  const warned = [];
  const panel = createPanelStore(pool, { log: { warn: (m) => warned.push(m) }, catalog: () => ({
    modules: [{ id: 'prices', label: 'Prices' }, { id: 'settings', label: 'x' }],
    templates: [{ id: 'check', module: 'prices', label: 'Check', script: '/varejo/check.js', agentIds: [ag], api, wide: true },
      { id: 'far', module: 'prices', label: 'Far', script: 'https://example.com/x.js' }, { id: 'lost', module: 'nowhere', label: 'Lost', script: '/x.js' }] }) });
  assert.deepEqual([panel.modules().at(-1).id, panel.catalog().map((x) => x.id), warned.length], ['prices', ['check'], 3]);
  const logged = [];
  const areas = { agentAccess: async (uid, agentId) => (uid === dono ? { ownerId: dono, role: 'owner', agentId } : uid === outro ? { ownerId: dono, role: 'viewer', agentId } : null),
    areaOfAgents: async () => new Map(), memberAgents: async () => [], isPanelAccount: async () => false };
  const rotas = createRotas();
  const send = (res, status, json) => Object.assign(res, { status, json });
  registrarRotasDoDono({ rotas, store, webStore: createPublicWebStore(pool), send, fail: (res, st, msg, e) => { throw e; }, tooManyRequests: () => false,
    agenteDoNumero: () => ag, areas, panel, activity: { record: async (x) => { logged.push(x.action + ':' + x.detail.template); } } });
  const ask = async (who, method, query, body, headers = {}) => {
    const req = Readable.from(body ? [body] : []); Object.assign(req, { method, headers });
    const res = { setHeader() {} };
    await rotas.atender(req, res, new URL('http://x' + TEMPLATE_API_PATH + '?template=check&' + query), { currentUser: async () => ({ id: who }) });
    return res;
  };
  assert.equal((await ask(dono, 'GET', 'agent=' + ag)).status, 404);
  await panel.set(ag, 'template', 'check', true);
  assert.equal((await ask(dono, 'GET', 'agent=' + ag)).status, 404, 'its menu item is still off');
  await panel.set(ag, 'module', 'prices', true);
  assert.deepEqual((await ask(outro, 'GET', 'agent=' + ag)).json, { method: 'GET', agentId: ag, role: 'viewer', size: null, user: outro });
  assert.equal((await ask(outro, 'POST', 'agent=' + ag, Buffer.from('xlsx'))).status, 403);
  assert.deepEqual((await ask(dono, 'POST', 'agent=' + ag, Buffer.from('xlsx'))).json, { method: 'POST', agentId: ag, role: 'owner', size: 4, user: dono });
  assert.deepEqual((await ask(dono, 'GET', 'agent=' + ag + '&x=bad')).json, { error: 'bad_sheet' });
  assert.equal((await ask(dono, 'POST', 'agent=' + ag, Buffer.from('x'), { 'content-length': String(TEMPLATE_BODY_MAX + 1) })).status, 413);
  assert.deepEqual(logged, ['template_used:check']);
  assert.equal(await panel.set(ag2, 'template', 'check', true), false, 'one client\'s template');
  await panel.set(ag2, 'module', 'prices', true);
  assert.equal((await ask(dono, 'GET', 'agent=' + ag2)).status, 404);
  const res = { setHeader() {} };
  await rotas.atender(Object.assign(Readable.from([]), { method: 'GET' }), res, new URL('http://x/api/publico/agentes'), { currentUser: async () => ({ id: dono }) });
  const page = res.json.agentes.find((a) => a.agentId === ag).panel;
  assert.deepEqual([page.custom, page.mounts], [[{ id: 'prices', label: 'Prices' }], [{ id: 'check', module: 'prices', label: 'Check', script: '/varejo/check.js', wide: true }]]);
});

// An assistant's texts on /public-support: only its owner, and spoken only where the plugin has a voice text.
test('assistant texts on the owner screen: another account gets 404, the plugin default comes prefilled, no spoken text without voice', async (t) => {
  const { pool, store, dono, outro, ag, ag2 } = await montar(t);
  const prompts = createPromptStore(pool); await prompts.init();
  const defaults = { [ag]: { written: 'default written', spoken: 'default spoken' }, [ag2]: { written: 'Bia written', spoken: null } };
  const rotas = createRotas();
  const send = (res, status, json) => Object.assign(res, { status, json });
  registrarRotasDoDono({ rotas, store, webStore: createPublicWebStore(pool), send, fail: (res, st, msg, e) => { throw e; }, tooManyRequests: () => false,
    agenteDoNumero: () => ag, prompts, defaultTexts: async (id) => defaults[id] ?? { written: '', spoken: null } });
  const ask = async (who, method, path, body) => {
    const req = Readable.from(body ? [JSON.stringify(body)] : []); req.method = method;
    const res = { setHeader() {} };
    await rotas.atender(req, res, new URL('http://x' + path), { currentUser: async () => ({ id: who }) });
    return res;
  };
  for (const [method, path, body] of [['GET', `${AGENT_TEXTS_PATH}?agent=${ag}`], ['POST', AGENT_TEXTS_PATH, { agentId: ag, kind: 'written', content: 'mine' }],
    ['POST', AGENT_TEXTS_PATH + '/restore', { agentId: ag, kind: 'written', versionId: '1' }]]) {
    assert.equal((await ask(outro, method, path, body)).status, 404, `${method} ${path}`);
  }
  assert.equal((await ask(dono, 'POST', AGENT_TEXTS_PATH, { agentId: ag2, kind: 'spoken', content: 'voice' })).status, 404);
  assert.deepEqual(await prompts.current(ag), { installation: '', written: '', spoken: '' });
  const both = (await ask(dono, 'GET', `${AGENT_TEXTS_PATH}?agent=${ag}`)).json;
  assert.deepEqual([both.written.content, both.written.default, both.spoken.default, both.spoken.max], ['', 'default written', 'default spoken', 40000]);
  assert.equal((await ask(dono, 'GET', `${AGENT_TEXTS_PATH}?agent=${ag2}`)).json.spoken, null);
  const edited = (await ask(dono, 'POST', AGENT_TEXTS_PATH, { agentId: ag, kind: 'spoken', content: 'short answers' })).json;
  assert.equal(edited.content, 'short answers');
  assert.equal((await ask(dono, 'POST', AGENT_TEXTS_PATH, { agentId: ag, kind: 'spoken', content: 'default spoken ' })).json.content, '');
  assert.equal((await ask(dono, 'POST', AGENT_TEXTS_PATH + '/restore', { agentId: ag, kind: 'spoken', versionId: edited.versions[0].id })).json.content, 'short answers');
  assert.deepEqual(await prompts.current(ag), { installation: '', written: '', spoken: 'short answers' });
});

// Isolation is by construction: the module must not start importing whatever reads
// the owner's data (memory, connectors, channels, routines). A new import here = review it.
test('public-support.mjs only imports the tool loop, the vault, the health rule, the outputs, the events, the test contacts, the handoff and the locale rules', () => {
  const src = fs.readFileSync(new URL('../web/extensions/public-support/public-support.mjs', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/^\s*import[^'"]*['"]([^'"]+)['"]/gm)].map((x) => x[1]).sort();
  assert.deepEqual(imports, ['../../../core-proto/core.mjs', '../../health-guardrail.mjs', '../../locale.mjs', '../../vault.mjs', './public-support-events.mjs', './public-support-handoff.mjs', './public-support-outputs.mjs', './public-support-test-contacts.mjs']);
});
