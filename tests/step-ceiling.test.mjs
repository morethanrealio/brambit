// A turn that hits the step ceiling asks the person to say
// "continue", but the next turn restarted at the exact same ceiling, so a
// task bigger than one ceiling hit it again and repeated the identical
// message turn after turn (one person got it 4 times in 2 days).
//
// Two things are covered here:
//   1. web/step-ceiling.mjs's ceilingBudgetForTurn(): the bounded, self-resetting
//      escalation across a "say continue" streak (unit, no network/model).
//   2. core-proto/core.mjs's runAgent({ ceilingRetry }): once the caller reports
//      the bumped turn ALSO hit the ceiling, the closing message proposes
//      splitting the work instead of asking to "continue" again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ceilingBudgetForTurn } from '../web/step-ceiling.mjs';
import { runAgent, ToolRegistry } from '../core-proto/core.mjs';

test('no previous ceiling hit: base budget, no retry flag', () => {
  const r = ceilingBudgetForTurn([{ role: 'assistant', content: 'done' }], 22);
  assert.equal(r.maxSteps, 22);
  assert.equal(r.ceilingRetry, false);
});

test('empty history: base budget, no retry flag', () => {
  const r = ceilingBudgetForTurn([], 22);
  assert.equal(r.maxSteps, 22);
  assert.equal(r.ceilingRetry, false);
});

test('previous turn ended at the ceiling: budget bumps ONCE (capped) and ceilingRetry is on', () => {
  const r = ceilingBudgetForTurn([{ role: 'assistant', content: 'wip', termination: 'step_limit' }], 22);
  assert.equal(r.maxSteps, 44); // 22 * BUMP_FACTOR
  assert.equal(r.ceilingRetry, true);
});

test('bump respects the hard cap even for a larger base (livre mode)', () => {
  const r = ceilingBudgetForTurn([{ role: 'assistant', content: 'wip', termination: 'step_limit' }], 40);
  assert.equal(r.maxSteps, 60); // 40 * 2 = 80, capped at BUMP_CAP (60)
});

test('after the split proposal, the part the person sends is a new request: base budget, no second split', () => {
  const prev = { role: 'assistant', content: 'wip', termination: 'step_limit', stepCeilingEscalated: true };
  const r = ceilingBudgetForTurn([prev], 22);
  assert.equal(r.maxSteps, 22);
  assert.equal(r.ceilingRetry, false);
  // and if that part also hits the ceiling, its own "continue" gets the bump.
  const persisted = { role: 'assistant', content: 'wip' };
  r.annotate(persisted, 'step_limit');
  assert.equal(ceilingBudgetForTurn([persisted], 22).maxSteps, 44);
});

test('annotate marks the streak on the persisted message only when this turn also hit the ceiling', () => {
  const r = ceilingBudgetForTurn([{ role: 'assistant', content: 'wip', termination: 'step_limit' }], 22);
  const persisted = { role: 'assistant', content: 'ok' };
  r.annotate(persisted, 'step_limit');
  assert.equal(persisted.termination, 'step_limit');
  assert.equal(persisted.stepCeilingEscalated, true, 'the one bump is spent either way');
});

test('annotate leaves the message untouched when the turn closes fine: the streak resets on its own', () => {
  const r = ceilingBudgetForTurn([{ role: 'assistant', content: 'wip', termination: 'step_limit' }], 22);
  const persisted = { role: 'assistant', content: 'ok' };
  r.annotate(persisted, 'completed');
  assert.equal(persisted.termination, undefined);
  assert.equal(persisted.stepCeilingEscalated, undefined);
  // and the NEXT turn sees a clean history: no bump, no retry flag.
  const next = ceilingBudgetForTurn([persisted], 22);
  assert.equal(next.maxSteps, 22);
  assert.equal(next.ceilingRetry, false);
});

test('a non-ceiling termination (e.g. repeated_calls) does not start a streak', () => {
  const r = ceilingBudgetForTurn([{ role: 'assistant', content: 'wip', termination: 'repeated_calls' }], 22);
  assert.equal(r.maxSteps, 22);
  assert.equal(r.ceilingRetry, false);
});

// --- core.mjs integration: the closing message runAgent() produces when it hits the cap ---

// A tool that always succeeds; the provider varies its args every call so the
// anti-loop guard (3 identical calls in a row) never fires and the loop runs
// out the full step budget instead (termination: 'step_limit').
const tools = new ToolRegistry().add({ name: 'passo', description: 'x', parameters: {}, run: async () => 'ok' });
let n = 0;
const neverEndingProvider = {
  name: 'offline',
  complete: async () => ({ stop: 'tool', toolCalls: [{ id: `c${n}`, name: 'passo', args: { i: n++ } }] }),
};

test('ceilingRetry=false (first hit of a streak): closing message asks to say "continue"', async () => {
  n = 0;
  const r = await runAgent({ provider: neverEndingProvider, tools, system: 's', userInput: 'faz a tarefa toda', maxSteps: 2, ceilingRetry: false });
  assert.equal(r.termination, 'step_limit');
  assert.match(r.text, /continua/);
  assert.doesNotMatch(r.text, /dividir/);
});

test('ceilingRetry=true (bumped turn hit the ceiling again): closing message proposes splitting, not "say continue" again', async () => {
  n = 0;
  const r = await runAgent({ provider: neverEndingProvider, tools, system: 's', userInput: 'faz a tarefa toda', maxSteps: 2, ceilingRetry: true });
  assert.equal(r.termination, 'step_limit');
  assert.match(r.text, /dividir/);
  assert.doesNotMatch(r.text, /me diz "continua"/);
});

// Public support (offerContinue: false): a store's customer asked one thing, so the
// closing never asks to "continue"; with no salvage text the caller's own message is used.
test('offerContinue=false: closing delivers what was found and never asks to continue', async () => {
  n = 0;
  let wrapSystem = '';
  const provider = {
    name: 'offline',
    complete: async (req) => {
      if (!req.tools?.length) { wrapSystem = req.system; return { stop: 'end', text: 'Achei o protetor Aqua. O spray não encontrei.' }; }
      return neverEndingProvider.complete(req);
    },
  };
  const r = await runAgent({ provider, tools, system: 's', userInput: 'tem o spray?', maxSteps: 2, offerContinue: false });
  assert.equal(r.termination, 'step_limit');
  assert.equal(r.text, 'Achei o protetor Aqua. O spray não encontrei.');
  assert.match(wrapSystem, /never ask the person to continue/);
  assert.doesNotMatch(wrapSystem, /only needs to ask you to continue/);
});

test('offerContinue=false with an empty salvage: empty text, no "continue" fallback', async () => {
  n = 0;
  const r = await runAgent({ provider: neverEndingProvider, tools, system: 's', userInput: 'tem o spray?', maxSteps: 2, offerContinue: false });
  assert.equal(r.termination, 'step_limit');
  assert.equal(r.text, '');
});

// The closing call sometimes comes back as one more tool call and no text; the person
// then got only the fixed sentence. One more call, for text only, brings the real answer.
test('closing that comes back as a tool call is asked once more for text', async () => {
  n = 0;
  let closings = 0;
  const provider = {
    name: 'offline',
    complete: async (req) => {
      if (req.tools?.length || closings++ === 0) return neverEndingProvider.complete(req);
      return { stop: 'end', text: 'Corrigi janeiro. Falta fevereiro.' };
    },
  };
  const r = await runAgent({ provider, tools, system: 's', userInput: 'corrige a planilha', maxSteps: 2 });
  assert.equal(closings, 2);
  assert.equal(r.text, 'Corrigi janeiro. Falta fevereiro.');
  assert.doesNotMatch(JSON.stringify(r.messages), /não trouxe resposta em texto/);
});

test('closing with text beside the tool call: that text is the reply when the second call brings none', async () => {
  const second = {
    'another call': () => neverEndingProvider.complete({}),
    'no credit': async () => ({ creditStop: 'insufficient_credits', text: 'Sem saldo.', unavailable: true }),
    failure: async () => { throw Error('Synthetic failure'); },
  };
  for (const [name, answer] of Object.entries({ ...second, text: async () => ({ stop: 'end', text: 'Falta fevereiro.' }) })) {
    let closings = 0;
    const provider = {
      name: 'offline',
      complete: async (req) => {
        const call = await neverEndingProvider.complete(req);
        if (req.tools?.length) return call;
        return closings++ === 0 ? { ...call, text: 'Corrigi janeiro.' } : answer();
      },
    };
    const r = await runAgent({ provider, tools, system: 's', userInput: 'corrige a planilha', maxSteps: 2 });
    assert.equal(closings, 2, name);
    assert.equal(r.termination, 'step_limit', name);
    assert.equal(r.text, name in second ? 'Corrigi janeiro.' : 'Falta fevereiro.', name);
  }
});
