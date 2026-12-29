// Memory between runs of the awaiting-reply email search routine: which run
// reports the whole list, which one only what changed, and when a run becomes
// "the last report". Fake pool and fake search: no network, no DB.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRoutineEmailSearch, pendingScope, reportedToday } from '../web/email-search-routine.mjs';
import { normalizeEmailSearchConfig } from '../web/email-search-config.mjs';

const TZ = 'America/Sao_Paulo';
const es = normalizeEmailSearchConfig({ days: 7, awaitingReply: true });

// One row per (user, scope), as the table keeps it.
function fakePool({ missing = false } = {}) {
  const rows = new Map();
  return {
    rows,
    async query(sql, args) {
      if (missing) throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
      const key = `${args[0]}|${args[1]}`;
      if (/^\s*SELECT/.test(sql)) return { rows: rows.has(key) ? [rows.get(key)] : [] };
      rows.set(key, { reported_at: args[2], threads: JSON.parse(args[3]) });
      return { rows: [] };
    },
  };
}

// The mailbox: conversation id -> id of its last message. The fake search does
// what the real one does with `reported`, through the real prompt block.
function harness({ pool = fakePool() } = {}) {
  const state = { now: new Date('2026-11-30T11:00:00Z'), mailbox: { a: 'a1', b: 'b1' }, answered: [], calls: [] };
  const item = (threadId, id, reported) => ({
    id, threadId, from: `${threadId}@x.com`, to: 'owner@x.com', cc: '', subject: `S ${threadId}`, date: 'd', ts: 1, waitingSince: 0,
    snippet: '', body: '', links: [], unread: false, attachments: [], link: '', messages: 1, ownerReplied: false, draft: false,
    ...(reported ? { change: !Object.hasOwn(reported.threads, threadId) ? 'new' : reported.threads[threadId] === id ? 'kept' : 'updated' } : {}),
  });
  const execute = async (c, { reported }) => {
    state.calls.push(reported);
    if (state.fail) throw new Error('401: invalid credentials');
    const items = Object.entries(state.mailbox).map(([t, id]) => item(t, id, reported));
    const answered = state.answered.map((t) => item(t, 'x'));
    return { provider: 'gmail', query: 'q', total: items.length, pages: 1, truncated: false, items, errors: [], partial: false, ms: 1, days: c.days, account: null,
      pending: { examined: items.length + answered.length, answered, ...(reported ? { since: reported.since, answeredSince: answered.filter((m) => Object.hasOwn(reported.threads, m.threadId)) } : {}) } };
  };
  const search = createRoutineEmailSearch({ pool, execute, now: () => state.now, log: { log() {}, warn() {} } });
  const turn = () => ({ searchCoverage: { observeEmail() {}, observe() {} }, routineCheck: {}, platformChecks: new Set() });
  // Each run has its own report object, as runRoutine gives it.
  const run = async (routineId, extra = {}) => {
    const t = turn();
    const report = {};
    const block = await search.run(es, { userId: 'u1', routineId, report, scheduled: true, tz: TZ, language: 'en', token: async () => 'T', account: 'owner@x.com', ...t, ...extra });
    return { block, report, commit: () => search.commit(report), ...t };
  };
  return { state, search, run, pool };
}

test('the first run of the day reports the whole list; a later one, from another routine with the same search, only what changed', async () => {
  const h = harness();
  const morning = await h.run('r-8h');
  assert.match(morning.block, /--- CONVERSATIONS AWAITING REPLY/); assert.doesNotMatch(morning.block, /FOLLOW-UP RUN/);
  assert.equal(morning.routineCheck.completed, true); assert.ok(morning.platformChecks.has('busca_email'));
  assert.equal(await morning.commit(), true);
  assert.equal(await morning.commit(), false); // a report is committed once

  // 12:00 local: b got a new message, c arrived, a was answered.
  h.state.now = new Date('2026-11-30T15:00:00Z');
  h.state.mailbox = { b: 'b2', c: 'c1', d: 'd1' }; h.state.answered = ['a'];
  h.pool.rows.forEach((row) => { row.threads.d = 'd1'; }); // d was already in the morning report
  const noon = await h.run('r-12h');
  assert.match(noon.block, /FOLLOW-UP RUN: .* in the report of 08:00 .* 2 new or with a new message, 1 still pending exactly as reported, 1 answered by the owner/);
  assert.match(noon.block, /--- NEW OR UPDATED SINCE 08:00[^]*S b \| Date: d \| new message since the last report[^]*S c \| Date: d \| new since the last report[^]*--- STILL PENDING, ALREADY REPORTED AT 08:00[^]*- From: d@x\.com \| Subject: S d[^]*--- ANSWERED BY THE OWNER SINCE 08:00 ---\n- From: a@x\.com \| Subject: S a/);
  await noon.commit();

  // Nothing moved until 16:00: one sentence, never silence.
  h.state.now = new Date('2026-11-30T19:00:00Z'); h.state.answered = [];
  const afternoon = await h.run('r-16h');
  assert.match(afternoon.block, /NOTHING changed since 12:00/); assert.match(afternoon.block, /NEVER reply \[ROTINA_SEM_NOVIDADES\]/);
  await afternoon.commit();

  // Next morning: the whole list again.
  h.state.now = new Date('2026-12-01T11:00:00Z');
  assert.doesNotMatch((await h.run('r-8h')).block, /FOLLOW-UP RUN/);
});

test('a run that did not end with a text is not a report: the next one repeats the whole list', async () => {
  const h = harness();
  await h.run('r-8h'); // never committed: the model failed after the search
  h.state.now = new Date('2026-11-30T15:00:00Z');
  const noon = await h.run('r-12h');
  assert.doesNotMatch(noon.block, /FOLLOW-UP RUN/);
  await noon.commit();
  // A search that fails leaves nothing to commit, and the report of 12:00 stands.
  h.state.now = new Date('2026-11-30T17:00:00Z'); h.state.fail = true;
  const failed = await h.run('r-14h');
  assert.ok(failed.block.startsWith('[BUSCA DE E-MAIL FALHOU]')); assert.equal(failed.routineCheck.failed, true); assert.equal(failed.report.failed, true);
  assert.equal(await failed.commit(), false);
  h.state.fail = false; h.state.now = new Date('2026-11-30T19:00:00Z');
  assert.match((await h.run('r-16h')).block, /in the report of 12:00/);
});

test('a run asked by hand and a missing table never use the memory', async () => {
  const h = harness();
  await (await h.run('r-8h')).commit();
  h.state.now = new Date('2026-11-30T15:00:00Z');
  const byHand = await h.run('r-8h', { scheduled: false });
  assert.doesNotMatch(byHand.block, /FOLLOW-UP RUN/);
  assert.equal(h.state.calls.at(-1), null);
  assert.equal(await byHand.commit(), false);

  const missing = harness({ pool: fakePool({ missing: true }) });
  const first = await missing.run('r-8h');
  assert.match(first.block, /--- CONVERSATIONS AWAITING REPLY/); assert.equal(first.routineCheck.completed, true);
  assert.equal(await first.commit(), false);
});

test('the memory is per search and per local day', () => {
  const other = normalizeEmailSearchConfig({ days: 14, awaitingReply: true });
  assert.notEqual(pendingScope(es, 'owner@x.com'), pendingScope(other, 'owner@x.com'));
  assert.notEqual(pendingScope(es, 'owner@x.com'), pendingScope(es, 'second@x.com'));
  assert.equal(pendingScope(es, 'owner@x.com'), pendingScope({ ...es }, 'owner@x.com'));
  // 23:30 and 00:30 in São Paulo are different days, though the same UTC date.
  const row = { reported_at: '2026-12-01T02:30:00Z', threads: {} };
  assert.equal(reportedToday(row, { now: new Date('2026-12-01T03:30:00Z'), tz: TZ }), null);
  assert.ok(reportedToday(row, { now: new Date('2026-12-01T02:50:00Z'), tz: TZ }));
});
