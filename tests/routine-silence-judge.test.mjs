// The "nothing to deliver today" report of a routine that asks for silence.
// Offline: the judge is a stub, no Jev call, no LLM. Synthetic texts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeRoutineSilence, routineFinalText, ROUTINE_NO_NEWS } from '../web/routine-delivery.mjs';

const TASK = 'Consulte a fatura do cartão Azul. Se faltarem 2 dias, 1 dia ou for hoje o vencimento, mande um lembrete com o valor. Fora desses três momentos, não envie nada.';
const REPORT = 'Sem lembrete hoje: a fatura de novembro do cartão Azul venceu em 08/11, então não é um dos três momentos do aviso.';
const stub = (label) => {
  const judge = async (input) => { judge.inputs.push(input); return label; };
  judge.inputs = [];
  return judge;
};
const turn = { kind: 'routine', channel: 'whatsapp', task: TASK, completed: true, failed: false };

test('a report that there is nothing to deliver becomes the silence the task asked for', async () => {
  const judge = stub('nada_a_entregar');
  const text = await judgeRoutineSilence(REPORT, { ...turn, judge });
  assert.equal(text, ROUTINE_NO_NEWS);
  assert.equal(routineFinalText(text, turn), '');
  assert.deepEqual(judge.inputs, [{ task: TASK, text: REPORT }]);
});

test('content, a problem and no verdict are delivered as they came', async () => {
  for (const label of ['entrega', 'problema', null]) {
    assert.equal(await judgeRoutineSilence(REPORT, { ...turn, judge: stub(label) }), REPORT);
  }
});

test('the judge is not asked when silence was not requested or could hide something', async () => {
  const cases = {
    'task without a silence request': { task: 'Todo dia de manhã, liste as contas que vencem hoje.' },
    'chat turn': { kind: 'chat' },
    'no delivery channel': { channel: 'none' },
    'curation, email search or flight monitor': { ownControl: true },
    'nothing was checked': { completed: false },
    'a check failed': { failed: true },
  };
  for (const [name, change] of Object.entries(cases)) {
    const judge = stub('nada_a_entregar');
    assert.equal(await judgeRoutineSilence(REPORT, { ...turn, ...change, judge }), REPORT, name);
    assert.equal(judge.inputs.length, 0, name);
  }
  const judge = stub('nada_a_entregar');
  const long = `${REPORT} ${'Detalhe do relatório. '.repeat(40)}`;
  assert.equal(await judgeRoutineSilence(long, { ...turn, judge }), long);
  assert.equal(judge.inputs.length, 0);
  assert.equal(await judgeRoutineSilence(REPORT, { ...turn, judge: null }), REPORT, 'Jev off');
});

test('the request for silence is found in the three languages, and survives a long task', async () => {
  for (const request of ['Só me avise se cair.', 'Fique em silêncio se não mudar.', 'Se não for domingo, não faça nada.',
    'Message me only when it drops.', "If nothing changed, don't send anything.", 'Otherwise stay quiet.',
    'Avísame solo si baja.', 'Si no cambia, no me envíes mensajes.']) {
    const judge = stub('nada_a_entregar');
    await judgeRoutineSilence(REPORT, { ...turn, task: request, judge });
    assert.equal(judge.inputs.length, 1, request);
    const task = `${'Use o formato combinado para a lista. '.repeat(40)}Consulte o preço de hoje. ${request} ${'Assine como Lia. '.repeat(40)}`;
    await judgeRoutineSilence(REPORT, { ...turn, task, judge });
    assert.equal(judge.inputs[1].task, `Consulte o preço de hoje. ${request}`);
  }
});
