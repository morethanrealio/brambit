import assert from 'node:assert/strict';
import test from 'node:test';
import { createActionJournal } from '../web/action-evidence.mjs';
import { updateAnswer } from '../web/wiki.mjs';

// Shapes taken from the "ja_fiz_sem_prova" cuts of 2026-09-30 to 2026-10-11,
// rewritten with neutral data. A sentence that only describes, denies or asks
// stays; a sentence that asserts our own completed action without a receipt
// is still removed.
const kept = text => assert.equal(createActionJournal().finish(text), text, text);
const cut = text => assert.notEqual(createActionJournal().finish(text), text, text);
const reminder = j => j.toolResult({ name:'criar_lembrete', args:{ mensagem:'levar a toalha' } },
  JSON.stringify({ ok:true, action_evidence:{ version:1, state:'scheduled', id:'r-1', target:'WhatsApp', at:'09/10/2026, 07:00', subject:'levar a toalha' } }));

test('participles that describe an email, an event or a result are not claims', () => {
  for (const text of [
    'Você recebeu 3 mensagens enviadas pela escola.',
    '• **Papelaria Exemplo** (NF-e 120, enviada por Carlos Souza) — vencimento 30/10, conforme o e-mail.',
    'A reunião (convite enviado 29/09) segue de pé.',
    'O boleto foi enviado por e-mail pela empresa em 10/09.',
    'O pedido da loja foi faturado e enviado em 02/10.',
    'A demanda da equipe de vendas está registrada no quadro deles.',
    'O arquivo guardado na pasta tem 2 páginas.',
    'Entrega: relatório final com o material guardado e as evidências enviadas.',
    'A consulta aos enviados devolveu 1 mensagem desde 04/10.',
    'O e-mail da Ana diz: "Oi, tudo bem? Te mandei uma mensagem pelo WhatsApp ontem."',
  ]) kept(text);
});

test('negated, conditional and question clauses are not claims', () => {
  for (const text of [
    'Não mandei nenhum lembrete hoje.',
    'As alterações não estão salvas na memória.',
    'Nada foi criado ou guardado na memória ainda.',
    'Ou prefere que a lista fique guardada como está?',
    'Confira se o lembrete foi cancelado no aplicativo.',
    'Os pagamentos sem comprovante registrado ficam na lista de pendências.',
  ]) kept(text);
});

test('a state without the memory noun is not a memory claim; with it, it is', () => {
  kept('Isso é seu, está anotado como regra da casa.');
  cut('Isso está anotado na sua memória de saúde, pra eu lembrar você antes da consulta.');
});

test('restating what a read tool returned is not a claim', () => {
  const text = 'As alterações estão **salvas no rascunho**, mas ainda **não publiquei** essa versão.';
  const j = createActionJournal();
  j.toolResult({ name:'consultar_programacao', args:{} }, JSON.stringify({ ok:true, text:'As alterações desta etapa estão salvas. Ainda não publiquei essa versão.' }));
  assert.equal(j.finish(text), text);
  cut(text);
});

test('a record claim naming another place is proven by a real record receipt', () => {
  for (const text of ['Anotado: **sexta, 09/10, às 7h** no WhatsApp.', 'Anotei: amanhã às 7h, pelo WhatsApp, levar a toalha.', 'Prontinho: alarme das 7h agora vai pro WhatsApp (cancelei o do Telegram).']) {
    const j = createActionJournal();
    reminder(j);
    // The receipt takes the claim's place instead of the claim being dropped.
    const out = j.finish(`${text} Qualquer coisa me avisa.`);
    assert.match(out, /^Lembrete agendado[^]*Qualquer coisa me avisa\.$/, text);
  }
  // A send claim is not a record: a scheduled reminder does not prove it.
  const j = createActionJournal();
  reminder(j);
  assert.doesNotMatch(j.finish('Enviei a mensagem no WhatsApp.'), /Enviei/);
});

test('own claims and done headlines without a receipt are still removed', () => {
  for (const text of [
    'Anotado o que mudou: ontem sem blocos, hoje sem espaço.',
    'Anotei: **13/10 (terça)**, início do curso.',
    'Obrigado, anotei que o hotel já está pago.',
    'Kkkk boa, anotado: você já tem isso.',
    'Já anotei mentalmente o destino da viagem.',
    'Os itens básicos da lista entraram na revisão que foi enviada ao fornecedor hoje às 20h.',
    'Certo, Ana, anotado.',
    'Mensagem enviada pelo WhatsApp.',
    'O e-mail para a Ana foi enviado.',
    'Seu lembrete das 9h está agendado.',
    'Deixei anotado na memória.',
    'Lembrete agendado e mensagem enviada.',
    'Os 3 lembretes foram cancelados.',
    // Claims about an earlier turn: this turn has no receipt for them.
    '- **Agendei** o lembrete das 19h de ontem.',
  ]) cut(text);
});

// "Registrei isso no roadmap do time." passed untouched next to a refused
// enviar_sugestao_time: the team was only recognized as a destination ("para o
// time"), not as the owner of the record.
test('our own record on the team roadmap or backlog is a support claim', () => {
  for (const text of ['Registrei isso no roadmap do time.', 'Já anotei no backlog da equipe.', 'I have registered this on the team roadmap.']) {
    const j = createActionJournal();
    j.toolResult({ name:'enviar_sugestao_time', args:{ sugestao:'fixture' } }, { ok:false, error:'explicit request required' });
    const out = j.finish(text);
    assert.match(out, /A ação não foi concluída/, text);
    assert.doesNotMatch(out, /roadmap|backlog/, text);
    cut(text);
  }
  // Someone else's roadmap, or the person's own one with a real save, stays.
  kept('O item está registrado no roadmap da equipe de vendas.');
  const j = createActionJournal();
  j.toolResult({ name:'memoria_anotar', args:{ pagina:'projeto' } }, 'Memória atualizada: projeto');
  assert.equal(j.finish('Anotei no roadmap do projeto.'), 'Anotei no roadmap do projeto.');
});

// A memory save has no time or recipient to get wrong: the model's own words stay
// and no receipt is appended. Before 2026-10-13, "Informação salva na memória
// permanente" went into 142 replies in 14 days and the model started copying it.
test('a proven memory save keeps the model words and adds no receipt', () => {
  const save = j => JSON.parse(j.toolResult({ name:'memoria_anotar', args:{ pagina:'perfil' } }, 'Memória atualizada: perfil'));
  const j = createActionJournal();
  const out = save(j);
  assert.equal(out.confirmation_ref, undefined);
  assert.equal(out.confirmation, undefined);
  assert.equal(j.finish('Anotei que seu aniversário é 12/03.'), 'Anotei que seu aniversário é 12/03.');
  assert.equal(j.finish('Pronto.'), 'Pronto.');
  // Never silence: an empty answer still says what happened.
  assert.equal(j.finish(''), 'Informação salva na memória permanente.');
  // A reminder in the same turn keeps its receipt.
  const mixed = createActionJournal();
  save(mixed); reminder(mixed);
  const text = mixed.finish('Anotei e agendei o lembrete.');
  assert.match(text, /Lembrete agendado/);
  assert.doesNotMatch(text, /memória permanente/);
  // Without the save, "anotei" is still removed.
  cut('Anotei que seu aniversário é 12/03.');
});

// The memory answers "Já estava anotado" when the information is already on a
// page. Read as "unknown", it appended the doubt sentence to a reply whose other
// step had finished, with nothing the person could act on.
test('a note the memory already had is a stable success, not a doubt', () => {
  for (const [name, out] of [['memoria_anotar', 'Já estava anotado (add:ja_existe(perfil)). Nada a gravar.'],
    ['memoria_atualizar', 'Já estava anotado (definir:ja_existe(perfil)).']]) {
    const j = createActionJournal();
    reminder(j); j.toolResult({ name, args:{ pagina:'perfil' } }, out);
    assert.doesNotMatch(j.finish('Pronto.'), /Não consegui confirmar/);
    assert.equal(j.entries[1].state, 'already_saved');
  }
  // Any other answer that wrote nothing still proves nothing.
  const j = createActionJournal();
  reminder(j); j.toolResult({ name:'memoria_anotar', args:{ pagina:'perfil' } }, 'Nada gravado (corrigir:ancora).');
  assert.match(j.finish('Pronto.'), /Não consegui confirmar/);
});

// The reconciler may correct the line of the fact instead of redefining the key:
// the page is written and no key comes back. The tool answered "Nada gravado" and
// the reply said it could not confirm a memory that was there (2026-12-17).
test('a fact corrected in place on its page counts as saved', () => {
  const state = (res) => {
    const j = createActionJournal();
    j.toolResult({ name:'memoria_atualizar', args:{ assunto:'corrida_domingo' } }, updateAnswer({ feitas:[], puladas:[], fatos:[], ...res }));
    return j.entries[0].state;
  };
  assert.equal(state({ feitas:['fix(perfil)'] }), 'saved');
  assert.equal(state({ feitas:['add(perfil)'], fatos:['corrida_domingo'] }), 'saved');
  // Another line changed, the fact itself did not.
  assert.equal(state({ feitas:['fix(casa)'], puladas:['definir:nao_gravado(corrida_domingo)'] }), 'unknown');
  assert.equal(state({ puladas:['fix:ancora_nao_encontrada'] }), 'unknown');
});

// 2026-11-30: "Registrei a correção no log" with no tool call went out as is.
test('a record claim that names where records are kept needs proof', () => {
  for (const text of [
    'Registrei a correção no log para não repetir isso no próximo fechamento.',
    'Registramos o ajuste no histórico.',
    'Registrei isso nas suas anotações.',
  ]) cut(text);
  for (const text of [
    'Registrei o pagamento de R$ 198,45 em 08/09.',
    'O ajuste está registrado no histórico do sistema deles.',
  ]) kept(text);
  // Another tool of the turn may keep that log: nothing says the claim is false.
  const j = createActionJournal();
  j.toolResult({ name:'run_command', args:{} }, 'appended');
  assert.equal(j.finish('Registrei a correção no log.'), 'Registrei a correção no log.');
});

// 2026-12-19: the note on the routine was real and "Anotado" was cut anyway.
test('tools that keep what the person said without a receipt prove the claim', () => {
  const text = 'Anotado no fechamento do planner.';
  for (const [name, out] of [
    ['note_routine_adjustment', JSON.stringify({ ok:true, routine:'Fechamento' })],
    ['jornada_anotar', JSON.stringify({ saved:true })],
    ['lembrar', 'Anotado na lista "Para lembrar".'],
  ]) {
    const j = createActionJournal();
    j.toolResult({ name, args:{} }, out);
    assert.equal(j.finish(text), text, name);
    assert.equal(j.entries.length, 0);
    // It proves a note, not a message to somebody.
    assert.notEqual(j.finish('Enviei a mensagem para a Ana.'), 'Enviei a mensagem para a Ana.');
  }
  const refused = createActionJournal();
  refused.toolResult({ name:'jornada_anotar', args:{} }, JSON.stringify({ saved:false, reason:'Limit' }));
  assert.notEqual(refused.finish(text), text);
});

// A failed editar_lista whose retry succeeds in the same turn must not leave the
// "A ação não foi concluída" receipt next to the success. The failure receipt's
// subject is the list id (args.lista) and the success receipt's is the list
// name, so they only join by the list id both now carry (RSI 2026-10-30).
test('a list edit failure redone successfully in the same turn is suppressed', () => {
  const listFail = j => j.toolResult({ name:'editar_lista', args:{ lista:'list-9f3a' } }, JSON.stringify({ ok:false }));
  const listOk = j => j.toolResult({ name:'editar_lista', args:{ lista:'list-9f3a' } },
    JSON.stringify({ ok:true, lista:{ id:'list-9f3a', nome:'Compras', versao:2, itens:[] } }));
  const j = createActionJournal();
  listFail(j); listOk(j);
  const out = j.finish('Pronto, atualizei a lista.');
  assert.doesNotMatch(out, /não foi concluída/i);
  assert.doesNotMatch(out, /list-9f3a/);
  // Not over-suppressed: a failure on one list is not hidden by a success on a
  // different list (different id), so the match stays scoped to the same list.
  const g = createActionJournal();
  listFail(g);
  g.toolResult({ name:'editar_lista', args:{ lista:'list-other' } },
    JSON.stringify({ ok:true, lista:{ id:'list-other', nome:'Mercado', versao:1, itens:[] } }));
  assert.match(g.finish(''), /não foi concluída/i);
});

// The model copied the list id wrong on the first call (same head, garbled
// tail): no list has that id, the retry with the right id saved, and the reply
// showed "A ação não foi concluída. Ação: <wrong id>" next to the success.
test('a list edit sent to a miscopied id and redone on the right list is suppressed', () => {
  const id = '11111111-aaaa-4bbb-8ccc-222222222222', miscopied = '11111111-aaaa-4b0b-9ddd-3333-444444444444';
  const notFound = (j, lista) => j.toolResult({ name:'editar_lista', args:{ lista, versao:2 } },
    JSON.stringify({ ok:false, code:'NOT_FOUND', error:'Lista não encontrada para esta conta.' }));
  const saved = j => j.toolResult({ name:'editar_lista', args:{ lista:id, versao:2 } },
    JSON.stringify({ ok:true, lista:{ id, nome:'Mercado', versao:3, itens:[] } }));
  const j = createActionJournal();
  notFound(j, miscopied); saved(j);
  assert.doesNotMatch(j.finish('Pronto, atualizei a lista.'), /não foi concluída|4b0b/i);
  // Not over-suppressed: another list that was not found (a different id, or a
  // name) is a real failure and stays, and a raw id never shows as the action.
  for (const other of ['99999999-dddd-4eee-8fff-000000000000', 'Feira']) {
    const g = createActionJournal();
    notFound(g, other); saved(g);
    const out = g.finish('');
    assert.match(out, /não foi concluída/i);
    assert.doesNotMatch(out, /99999999/);
  }
});
