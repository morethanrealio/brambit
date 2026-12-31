import { productI18n } from './i18n.mjs';
import { tagIdioma } from './locale.mjs';

// ── Cadence of the "your credits ran out" notice INSIDE a scheduled routine ──
// Rule (09/09/2026): 1 notice per WEEK and per PERSON, not per routine and not
// per run. Before it was one notice per trigger, so whoever had a daily
// routine got one a day until topping up (42 notices in 30 days in the base).
// In silenced runs the routine still runs and costs nothing: the allowance
// gate stops the model before any call.
// The window is per PERSON: someone with 4 routines gets ONE notice a week, not
// four. Only the SCHEDULED run stays silent: whoever taps "run now" is watching
// the screen, and an empty answer there would look like a broken routine.
// Lives outside plans.mjs because it doesn't depend on a plan: it applies to
// any spend port that says "ran out" (credits in a plugin, USD cap in the core).
export const ROUTINE_CREDIT_WARN_MS = 7 * 86400_000;

// Decides whether the scheduled routine should DELIVER the warning now. `marca` is what's
// stored for this person ({ at, period }) or null/{} the first time.
// Warns when: it never warned, the marker is corrupted, the window has passed, or
// the credit cycle turned over (whoever renewed and ran out again days later needs
// to know, even within the 7 days).
export function deveAvisarRotinaSemCredito({ marca, periodStart = null, agora = Date.now(), janelaMs = ROUTINE_CREDIT_WARN_MS } = {}) {
  const at = Date.parse(marca?.at || '');
  if (!Number.isFinite(at)) return true;
  if (periodStart && marca?.period !== periodStart) return true;
  return agora - at >= janelaMs;
}

// The period the marker belongs to: the cycle, or the current release of an allowance
// that comes in steps (`weekly`). Whoever runs out of the next release is told again.
export const creditPeriod = (credit) => credit?.weekly?.since || credit?.periodStart || null;

// app_config key, its own so the low-credit notice of a plugin and this one never
// reset each other. Value: { [userId]: { at, period } }.
export const ROUTINE_CREDIT_WARN_KEY = 'routine_credit_warned';

// Stops that mean the balance does not pay for the run. The allowance gate only
// catches a balance of zero: with a few credits left the turn passes it and the
// first call is refused (2 people got 31 notices in 30 days this way, 2026-12-30).
// `account_credit_reserved` stays out: it is a call in flight, not lack of balance.
export const BALANCE_STOPS = new Set(['account_credit_exhausted', 'credit_reservation_unavailable']);

// The spend port says what happened to the balance; the person also needs to know
// that the routine is what did not run, and that the silence after this is expected.
export function routineNoCreditText(reason, language, { scheduled = false } = {}) {
  const t = (key) => productI18n().t(`delivery.routine_no_credit.${key}`, tagIdioma(language));
  // The reason goes last: it ends in a link, and nothing may be glued to a link.
  return [`⚠️ ${t('not_run')}`, scheduled ? t('meanwhile') : '', String(reason || '').replace(/^⚠️\s*/, '').trim()].filter(Boolean).join(' ');
}

export function createRoutineCreditNotice({ getConfig, setConfig, readCredit, noBalanceText, now = Date.now, log = console }) {
  // One at a time: two routines of the same minute must not both read "never notified".
  let queue = Promise.resolve();
  // True when this run delivers the notice. The date is saved BEFORE the delivery,
  // so a routine that fires right after already falls into silence.
  const claim = (userId, periodStart = null) => (queue = queue.then(async () => {
    const notified = (await getConfig(ROUTINE_CREDIT_WARN_KEY).catch(() => null)) || {};
    const marca = notified[userId] || null;
    if (!deveAvisarRotinaSemCredito({ marca, periodStart, agora: now() })) {
      log.log(`[rotina] user ${userId} out of credit, notice already given at ${marca?.at} — running silently`);
      return false;
    }
    const nova = { at: new Date(now()).toISOString(), period: periodStart };
    try { await setConfig(ROUTINE_CREDIT_WARN_KEY, { ...notified, [userId]: nova }); }
    catch (e) { log.error('[rotina] could not save the credit notice date:', e?.message ?? e); }
    return true;
  }));
  return {
    claim,
    // A routine turn that stopped for lack of balance with nothing done. Null: not
    // this case, the turn goes on as usual. '': already notified, stay silent.
    async atStop({ kind, scheduled, termination, nothingDone, userId, language, appClient = false }) {
      if (kind !== 'routine' || !nothingDone || !BALANCE_STOPS.has(termination)) return null;
      const credit = await readCredit(userId);
      if (scheduled && !await claim(userId, creditPeriod(credit))) return '';
      const { texto } = await noBalanceText(credit, { userId, language, appClient });
      return routineNoCreditText(texto, language, { scheduled });
    },
  };
}
