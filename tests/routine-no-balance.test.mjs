// A routine whose balance does not pay for the run, with credits still left: the
// allowance gate lets it through and the first call is refused.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoutineCreditNotice, ROUTINE_CREDIT_WARN_KEY, ROUTINE_CREDIT_WARN_MS } from '../web/routine-credit-notice.mjs';
import { routineCutResult } from '../web/routine-delivery.mjs';
import { avisoCreditoEsgotado } from '../web/turn-notices.mjs';

const LOW = { over: false, remaining: 12.7, franchise: 500, planName: 'Free', periodStart: '2026-12-01', periodEnd: '2027-01-01T12:00:00Z' };
const STOP = { kind: 'routine', scheduled: true, termination: 'credit_reservation_unavailable', nothingDone: true, userId: 'ana', language: 'pt-BR' };

function fixture({ credit = LOW } = {}) {
  const config = {}, clock = { at: Date.parse('2026-12-10T12:00:00Z') };
  const notice = createRoutineCreditNotice({
    getConfig: async (key) => structuredClone(config[key] ?? null), setConfig: async (key, value) => { config[key] = value; },
    readCredit: async () => credit, now: () => clock.at, log: { log() {}, error() {} },
    noBalanceText: async (c, { language }) => ({ texto: avisoCreditoEsgotado(c, { language, link: 'https://example.invalid/credits' }) }),
  });
  return { notice, config, clock };
}

test('a daily routine gives one notice a week, and another person still gets theirs', async () => {
  const { notice, clock } = fixture();
  const first = await notice.atStop(STOP);
  assert.match(first, /^⚠️ Não consegui rodar esta rotina por falta de saldo\. .*uma vez por semana\. Você ainda tem 12 créditos, mas não é o suficiente/);
  assert.match(first, /https:\/\/example\.invalid\/credits$/); // nothing glued to the link
  assert.equal(first.match(/⚠️/g).length, 1);
  for (let day = 1; day < 7; day++) { clock.at += 86400_000; assert.equal(await notice.atStop(STOP), ''); }
  assert.notEqual(await notice.atStop({ ...STOP, userId: 'bia' }), '');
  clock.at += ROUTINE_CREDIT_WARN_MS - 6 * 86400_000;
  assert.equal(await notice.atStop(STOP), first);
});

test('two routines of the same minute give one notice, shared with the allowance gate', async () => {
  const { notice, config } = fixture();
  assert.deepEqual((await Promise.all([notice.atStop(STOP), notice.atStop(STOP)])).map(Boolean), [true, false]);
  assert.equal(await notice.claim('ana', LOW.periodStart), false);
  assert.equal(config[ROUTINE_CREDIT_WARN_KEY].ana.period, LOW.periodStart);
});

test('"run now" always answers and does not use up the weekly notice', async () => {
  const { notice } = fixture();
  const now = { ...STOP, scheduled: false };
  assert.doesNotMatch(await notice.atStop(now), /uma vez por semana/);
  assert.notEqual(await notice.atStop(now), '');
  assert.notEqual(await notice.atStop(STOP), '');
});

test('conversations, work already done and other stops follow the usual path', async () => {
  const { notice, config } = fixture();
  for (const other of [{ kind: 'whatsapp' }, { nothingDone: false }, { termination: 'account_credit_reserved' }, { termination: 'provider_failure' }, { termination: 'completed' }])
    assert.equal(await notice.atStop({ ...STOP, ...other }), null, JSON.stringify(other));
  assert.deepEqual(config, {});
});

test('the notice is delivered without the "I had a problem" note, and still marked as no content', () => {
  assert.deepEqual(routineCutResult('No balance.', 'credit_reservation_unavailable', 'en', { noContent: true }), { text: 'No balance.', contentStatus: 'partial', noContent: true });
  assert.match(routineCutResult('Saved the list.', 'credit_reservation_unavailable', 'en').text, /I had a problem in this run/);
});

test('low balance is not described as used up, for a person or a company', () => {
  const org = { ...LOW, remaining: 1, account: { kind: 'org', orgName: 'Acme', role: 'member' } };
  const text = (credit, language) => avisoCreditoEsgotado(credit, { language, link: 'https://example.invalid/credits' });
  assert.equal(text(LOW, 'en'), '⚠️ You have 12 credits left, which is not enough to go on. The *Free* plan allowance renews on January 01. To keep going now, upgrade your plan or buy a credit pack at https://example.invalid/credits');
  assert.match(text(org, 'es'), /^⚠️ A la empresa \*Acme\* le queda 1 crédito, y no alcanza para continuar\. .*habla con el admin/);
  assert.match(text({ ...LOW, remaining: 0, over: true }, 'pt-BR'), /^⚠️ Você usou toda a franquia/);
  assert.match(text({ ...LOW, remaining: 0.4 }, 'pt-BR'), /^⚠️ Você usou toda a franquia/);
});

// Allowance released in steps: 750 of 3000 so far, 750 more on January 16.
const WEEKLY = { over: true, remaining: 0, franchise: 3000, extraAvailable: 0, planName: 'Basic', periodStart: '2027-01-09T00:00:00-03:00', periodEnd: '2027-02-09T15:00:00Z',
  weekly: { released: 750, since: '2027-01-09T15:00:00.000Z', nextAt: '2027-01-16T15:00:00.000Z', nextCredits: 750 } };

test('an allowance released in steps gives the date of the next release, not of the renewal', () => {
  const text = (credit, language) => avisoCreditoEsgotado(credit, { language, link: 'https://example.invalid/credits' });
  assert.equal(text(WEEKLY, 'pt-BR'), '⚠️ Você já usou os 750 créditos liberados até agora do plano *Basic*. Em 16 de janeiro liberam mais 750. Pra continuar agora, faça upgrade de plano ou compre um pacote de créditos em https://example.invalid/credits');
  for (const language of ['pt-BR', 'en', 'es']) for (const credit of [WEEKLY, { ...WEEKLY, extraAvailable: 1000 }, { ...WEEKLY, over: false, remaining: 12 }]) {
    const t = text(credit, language);
    assert.match(t, /16/); assert.match(t, /750/); assert.doesNotMatch(t, /09|3[.,]000/);
  }
});

test('whoever runs out again after a new release gets the notice, even within the week', async () => {
  const credit = structuredClone(WEEKLY);
  const { notice, clock } = fixture({ credit });
  assert.notEqual(await notice.atStop(STOP), '');
  clock.at += 86400_000;
  assert.equal(await notice.atStop(STOP), '');
  Object.assign(credit.weekly, { since: credit.weekly.nextAt, nextAt: '2027-01-23T15:00:00.000Z', released: 1500 });
  assert.match(await notice.atStop(STOP), /1\.500 créditos liberados até agora .*23 de janeiro/);
});
