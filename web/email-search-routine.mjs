// The busca_email search as a routine runs it: the platform executes the search,
// hands the list to the model as a block of the frame, and, for the
// awaiting-reply mode, remembers what it already reported.
//
// Memory between runs (email_pending_state): one row per person and search,
// with the conversations pending at the last report (conversation id -> id of
// its last message; no subject, sender or content is stored). The first
// scheduled run of the person's day reports the whole list. A later run on the
// same day gets the same search marked against that report: what is new, what
// got a new message, what stays as reported and what the owner answered since.
// The comparison is the platform's; the model only writes the report.
//
// The memory belongs to the person and the search, not to the routine, so
// routines that repeat the same search at other times of the day ("8h, 12h and
// 16h") continue one another's report.
//
// A run only becomes "the last report" when it ends with a text (commit); a run
// that failed leaves the memory as it was and the next one repeats, never
// skips. What a run listed travels in an object of that run alone (ctx.report),
// so a run that never reached the search has nothing to commit. A run asked by hand (not scheduled) neither reads nor writes it: it
// always shows the whole list.
//
// The table comes from migrations/2026-11-29-email-pending-state.sql, never from
// boot. Without it there is no memory and every run reports the whole list.
//
// No db connection/import here: the server injects the pool and tests pass a fake.
import { createHash } from 'node:crypto';
import { executeEmailSearch, emailSearchPromptBlock, emailSearchFailureBlock } from './email-search-runtime.mjs';
import { pendingSnapshot } from './email-search-pending.mjs';
import { emailSource } from './email-evidence.mjs';

const TABLE = 'mtr_harness.email_pending_state';
const UNDEFINED_TABLE = '42P01';
// Once per process.
let warnedMissing = false;

// The same search = the same memory: provider, mailbox and every filter.
export function pendingScope(c, account = '') {
  const key = [c.provider, c.account || account || '', c.terms || [], c.senders || [], c.days, !!c.unreadOnly, !!c.withAttachment];
  return createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32);
}

const localDay = (date, tz) => {
  const fmt = (timeZone) => new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone }).format(new Date(date));
  try { return fmt(tz || undefined); } catch { return fmt('UTC'); }
};

// What the last report means for this run: the base of a follow-up when it was
// made earlier on the same local day, nothing (whole list) otherwise.
export function reportedToday(row, { now, tz }) {
  if (!row?.reported_at || localDay(row.reported_at, tz) !== localDay(now, tz)) return null;
  return { since: new Date(row.reported_at), threads: row.threads || {} };
}

export function createRoutineEmailSearch({ pool, execute = executeEmailSearch, now = () => new Date(), log = console }) {
  // The memory failing costs a repeated list, never the run.
  const lost = (routineId, what, e) => {
    if (e?.code !== UNDEFINED_TABLE) log.warn(`[rotina busca_email] rotina=${routineId} ${what}: ${String(e?.code || e?.message || e).slice(0, 200)}`);
    else if (!warnedMissing) {
      warnedMissing = true;
      log.warn('[rotina busca_email] table missing (migrations/2026-11-29-email-pending-state.sql), every run reports the whole list');
    }
  };
  async function recall(userId, scope, tz) {
    const { rows } = await pool.query(`SELECT reported_at, threads FROM ${TABLE} WHERE user_id = $1 AND scope = $2`, [userId, scope]);
    return reportedToday(rows[0], { now: now(), tz });
  }

  // Runs the routine's search and returns the block for the frame. `ctx` carries
  // the turn's own objects (searchCoverage, routineCheck, platformChecks):
  // success marks the routine's check as completed (there is no tool call to
  // mark it); a failure marks it failed with partial coverage, and the model
  // warns instead of pretending. `ctx.report`, when given, receives what this
  // run listed, for commit(), or `failed` when the search could not be done.
  async function run(es, ctx) {
    const { userId, routineId, scheduled, tz, language, token, account = '', searchCoverage, routineCheck, platformChecks, report } = ctx;
    try {
      const remembers = !!(es.awaitingReply && scheduled && userId && report);
      const scope = remembers ? pendingScope(es, account) : '';
      let reported = null;
      if (remembers) reported = await recall(userId, scope, tz).catch((e) => { lost(routineId, 'memory not read, reporting the whole list', e); return null; });
      const r = await execute(es, { token, reported });
      searchCoverage.observeEmail(r.items.map((m) => emailSource(r.provider, m, { account: es.account || (r.provider === 'gmail' ? account : ''), read: !!m.body })));
      const block = emailSearchPromptBlock(es, r, { language, tz });
      routineCheck.completed = true;
      platformChecks.add('busca_email');
      if (r.partial) searchCoverage.observe(true);
      if (remembers) report.pending = { routineId, userId, scope, threads: pendingSnapshot(r.items), at: now() };
      log.log(`[rotina busca_email] rotina=${routineId || '?'} provider=${r.provider} q=${JSON.stringify(r.query)} n=${r.total} paginas=${r.pages} truncado=${r.truncated} erros=${r.errors.length} ms=${r.ms}${r.pending ? ` examined=${r.pending.examined} answered=${r.pending.answered.length}${r.pending.since ? ` since=${r.pending.since.toISOString()} changed=${r.items.filter((m) => m.change !== 'kept').length}` : ''}` : ''}`);
      return block;
    } catch (e) {
      routineCheck.failed = true;
      if (report) report.failed = true;
      searchCoverage.observe(true);
      log.warn(`[rotina busca_email] rotina=${routineId || '?'} FAILED: ${String(e?.message || e).slice(0, 300)}`);
      return emailSearchFailureBlock(es, e);
    }
  }

  // The run ended with a text: what it listed becomes the last report. Never
  // throws: losing the memory only makes the next run repeat the list.
  async function commit(report) {
    const w = report?.pending;
    if (!w) return false;
    report.pending = null;
    try {
      await pool.query(
        `INSERT INTO ${TABLE} (user_id, scope, reported_at, threads) VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (user_id, scope) DO UPDATE SET reported_at = EXCLUDED.reported_at, threads = EXCLUDED.threads`,
        [w.userId, w.scope, w.at.toISOString(), JSON.stringify(w.threads)]);
      return true;
    } catch (e) {
      lost(w.routineId, 'memory not saved', e);
      return false;
    }
  }

  return { run, commit };
}
