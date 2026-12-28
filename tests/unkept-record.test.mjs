// The core loop, the journal and the recording pass are the real ones; only the model is scripted.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ToolRegistry } from '../core-proto/core.mjs';
import { createActionJournal } from '../web/action-evidence.mjs';
import { recordWhatWasSaid } from '../web/unkept-record.mjs';

const call = (name, args = {}) => ({ stop:'tool', text:'You are right, saving now.', toolCalls:[{ id:`c-${name}`, name, args }] });
const done = { stop:'end', text:'OK' };

async function turn(reply, script, { outputs = {}, before = [] } = {}) {
  const ran = [], seen = [], usages = [], counted = [], journal = createActionJournal(), tools = new ToolRegistry();
  const out = { listar_lembretes:'[]', criar_lembrete:'{"ok":false,"error":"No channel here."}', memoria_ler:'- Likes tea', memoria_anotar:'Memória atualizada: add:perfil', enviar_mensagem:'sent', memoria_escrever:'Página "perfil" salva.', ...outputs };
  for (const name of Object.keys(out)) tools.add({ name, parameters:{ type:'object', properties:{} },
    run:async () => { ran.push(name); if (out[name] instanceof Error) throw out[name]; return out[name]; } });
  for (const [name, text] of before) journal.toolResult({ name, args:{} }, text);
  const provider = { name:'synthetic', complete:async input => {
    seen.push({ ...input, messages:[...input.messages] });
    const next = script[seen.length - 1] ?? done;
    if (next instanceof Error) throw next;
    return { ...next, usage:{ cost:1 } };
  } };
  const earlier = before.map(([name, content], i) => [{ role:'assistant', content:'', toolCalls:[{ id:`b${i}`, name, args:{} }] }, { role:'tool', toolCallId:`b${i}`, name, content }]);
  const messages = [{ role:'user', content:'I like coffee' }, ...earlier.flat(), { role:'assistant', content:reply }];
  const history = await recordWhatWasSaid(journal.unproven(reply), { provider, tools, system:'Synthetic', messages,
    transformToolResult:(c, o) => journal.toolResult(c, o), usages, settle:journal.settle, countTools:c => { counted.push(c); } });
  return { ran, seen, usages, counted, history, messages, text:journal.finish(reply) };
}

test('what the reply said it saved is saved, and the reply goes out as it was', async () => {
  const reply = 'Anotei que você gosta de café. Quer uma receita?';
  const r = await turn(reply, [call('memoria_ler'), call('memoria_anotar')]);
  assert.deepEqual(r.ran, ['memoria_ler', 'memoria_anotar']);
  assert.equal(r.text, reply);
  // History: the record comes before the reply that mentions it; the check itself leaves no words.
  assert.deepEqual(r.history.map(m => m.role), ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
  assert.equal(r.history.at(-1).content, reply);
  assert.doesNotMatch(JSON.stringify(r.history), /System check|You are right|"OK"/);
  assert.equal(r.usages.length, 3);
  assert.deepEqual(r.counted, [{ memoria_ler:1, memoria_anotar:1 }]);
  assert.match(r.seen[0].messages.at(-1).content, /- "Anotei que você gosta de café\."/);
});

test('without a record the sentence is still cut', async () => {
  const reply = 'Anotei que você gosta de café. Quer uma receita?';
  for (const [script, outputs] of [
    [[done]],
    [[Error('Synthetic provider failure')]],
    [[call('memoria_anotar')], { memoria_anotar:Error('Synthetic database failure') }],
    [[call('memoria_anotar')], { memoria_anotar:'Nada gravado (add:curto). Se a âncora não casou, leia a página com memoria_ler e use um trecho literal.' }],
  ]) {
    const r = await turn(reply, script, { outputs });
    assert.doesNotMatch(r.text, /Anotei/);
    assert.match(r.text, /Quer uma receita\?/);
  }
});

test('only the tools of the claim are within reach, never a message or a page rewrite', async () => {
  const r = await turn('Anotei que você gosta de café.', [call('enviar_mensagem'), call('memoria_escrever'), done]);
  assert.deepEqual(r.ran, []);
  assert.deepEqual(r.seen[0].tools.map(t => t.name), ['listar_lembretes', 'criar_lembrete', 'memoria_ler', 'memoria_anotar']);
  // Said to be in the memory: only the memory.
  assert.deepEqual((await turn('Anotei na memória: seu voo.', [done])).seen[0].tools.map(t => t.name), ['memoria_ler', 'memoria_anotar']);
  assert.equal(r.history, r.messages);
});

test('nothing runs when there is nothing to record', async () => {
  for (const [reply, before] of [
    ['Anotei que você gosta de café.', [['memoria_anotar', 'Memória atualizada: add:perfil']]],
    ['Anotado na rotina.', [['note_routine_adjustment', '{"ok":true}']]],
    ['Enviei a mensagem para a Ana.'],
    ['Criei o rascunho do e-mail.'],
    ['Salvei o arquivo na pasta.'],
    ['A lista de compras está salva.'],
    ['Quer que eu anote isso?'],
    ['Bom dia!'],
  ]) assert.equal((await turn(reply, [call('memoria_anotar')], { before })).seen.length, 0, reply);
});

test('a save the tool refused is done again, and its failure leaves the reply', async () => {
  const reply = 'Anotei que você gosta de café.';
  const before = [['memoria_atualizar', 'Nada gravado (definir:curto).']];
  assert.equal((await turn(reply, [call('memoria_anotar')], { before })).text, reply);
  assert.match((await turn(reply, [done], { before })).text, /não foi concluída/);
});

test('what was already recorded keeps the sentence, but only after looking', async () => {
  const reply = 'Anotado: você gosta de café.', already = { stop:'end', text:'ALREADY' };
  assert.equal((await turn(reply, [call('memoria_ler'), already])).text, reply);
  assert.notEqual((await turn(reply, [already])).text, reply);
  // The turn itself may have looked before it answered.
  assert.equal((await turn(reply, [already], { before:[['memoria_ler', '- Likes coffee']] })).text, reply);
});

test('words that also say other things start the check, and are cut only when it could not record', async () => {
  const other = { stop:'end', text:'OTHER' };
  for (const reply of ['Lembrete criado: marcar o exame amanhã às 9h.', 'Combinado: lembrete de marcar o exame amanhã às 9h.', 'Adicionei a consulta na sua memória.', 'Registrado: café sem açúcar.']) {
    assert.equal((await turn(reply, [other])).text, reply);
    assert.notEqual((await turn(reply, [{ stop:'end', text:'CANNOT' }])).text, reply, reply);
  }
  const refused = await turn('Lembrete criado: marcar o exame amanhã às 9h.', [call('criar_lembrete')]);
  assert.deepEqual(refused.ran, ['criar_lembrete']);
  assert.doesNotMatch(refused.text, /Lembrete criado/);
  for (const reply of ['Documento criado com a lista de convidados.', 'Registrei o pagamento de R$ 78 em 05/10.', 'O lembrete foi criado pela Ana.'])
    assert.equal((await turn(reply, [other])).seen.length, 0, reply);
  // Another tool of the turn may be where it was recorded.
  assert.equal((await turn('Registrado: R$ 30, estacionamento.', [other], { before:[['chamar_sistema', 'ok']] })).seen.length, 0);
});

test('when it could not be recorded, the person reads the reason once, and never another claim', async () => {
  const reason = 'Não criei o lembrete: este canal não entrega lembretes. Quer que eu mande pelo Telegram?';
  const reply = 'Lembrete criado: marcar o exame amanhã às 9h. Anotei na agenda: exame amanhã às 9h. Boa sorte!';
  const script = text => [call('criar_lembrete'), { stop:'end', text }];
  assert.equal((await turn(reply, script(`CANNOT: ${reason}`))).text, `${reason} Boa sorte!`);
  assert.equal((await turn('Anotei na memória: seu voo.', [{ stop:'end', text:'CANNOT: Não anotei o voo: faltou o horário. Qual é?' }])).text, 'Não anotei o voo: faltou o horário. Qual é?');
  // What the model writes around the word is for the check, not for the person.
  for (const text of [`Faltou o horário. CANNOT: ${reason}`, `CANNOT: ${reason} OK`, `CANNOT: ${reason} OK? A resposta é a frase acima.`]) {
    assert.equal((await turn(reply, script(text))).text, `${reason} Boa sorte!`, text);
  }
  for (const text of ['CANNOT', 'CANNOT: Anotei na memória o exame.']) {
    const r = (await turn(reply, script(text))).text;
    assert.doesNotMatch(r, /Lembrete criado|Anotei|CANNOT/, text);
  }
});
