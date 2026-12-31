import { tagIdioma } from './locale.mjs';
import { CREDIT_STOP_REASONS } from './execution-credit-errors.mjs';
import { BALANCE_STOPS } from './routine-credit-notice.mjs';
// Window of one scheduler tick (60s): protects only the immediate delivery of the
// execution on the SAME channel, not future reminders nor action routines (none).
export const ROUTINE_DELIVERY_WINDOW_MS = 60_000;
export const ROUTINE_NO_NEWS = '[ROTINA_SEM_NOVIDADES]';
const CHANNELS = { whatsapp: 'WhatsApp', telegram: 'Telegram', email: 'e-mail' };
export function routineExecutionFrame({ kind, title = '', channel } = {}) {
  if (kind !== 'routine') return '';
  const base = `[ROUTINE EXECUTION] The routine${title ? ` "${title}"` : ''} is firing NOW. The text below is the TASK you must carry out right now, not a request to schedule something: the cadence (days and time) is already scheduled by the platform and does not depend on you. Carry out the task and return the finished RESULT. Do not describe the routine, do not ask for confirmation to activate it, do not say it "is already set up" and do not change its configuration. If the task cannot be done right now, state the concrete reason. If you greet, the greeting follows the local time in the "System context" at the end of this message (good morning until 12:00, good afternoon until 18:00, good evening after that, in the person's language), never the one from earlier deliveries in this conversation.`;
  const condition = `\n\n[CONDITIONAL DELIVERY] Only if the task explicitly asks for silence when there is nothing new, and you completed the check successfully, reply EXACTLY ${ROUTINE_NO_NEWS} in that case, with no other sentence. The platform will interpret this as delivering no message. Do not send \"no updates\". Never use this signal when there is a failure, a partial search, denied access or doubt: report the limitation. Do not use silence for a routine that asks for a report even when there is nothing new.`;
  if (!CHANNELS[channel]) return base + condition + '\n\n[ACTION ROUTINE] There is no automatic delivery in this mode. Only use sending tools if the task explicitly asks for it; do not send extra receipts or notices. The result of one action does not authorize another message.';
  return base + condition + `\n\n[ENTREGA AUTOMÁTICA] The platform will forward your final answer directly to the user via ${CHANNELS[channel]}. Your answer IS the content to deliver, not a sending receipt. If the task says "send a reminder", write the reminder directly. Do not say "I sent it", "sent successfully" or "I will send it". Do not create drafts in Gmail/Outlook or send emails through tools: the platform already delivers the result. Do not call enviar_mensagem or criar_lembrete to repeat/postpone the delivery itself (not even to the next minute); that is already the platform's responsibility. FUTURE reminders independent of the current delivery are still allowed, when the task really asks for them. There is no need to recreate the recurrence: the scheduler will run this same routine on the next configured days/times.`;
}

// A free-text routine (menu, suggestions, week plan) always runs on the
// same thread and with the same request. Without a notice, the model reads the previous
// deliveries in the history and returns the same thing (2026-10-02 case: the
// same 5-dish menu on three Fridays in a row). Curation, flight monitor
// and email search have their own control and don't go through here. Deliveries go
// in the frame, not just in the history, because compaction summarizes the history and the
// items disappear from it. Who decides whether the task needs variety is still the
// model: a fixed reminder and a new-data report repeat the structure on purpose.
const ENTREGAS_ANTERIORES = 3;
const ENTREGA_MAX_CHARS = 1500;
// Returns the block already with the separation ('\n\n...') or '' when it doesn't apply.
export function routineVarietyBlock(history = [], { kind, ownControl = false } = {}) {
  if (kind !== 'routine' || ownControl) return '';
  const entregas = [];
  for (let i = history.length - 1; i >= 0 && entregas.length < ENTREGAS_ANTERIORES; i--) {
    const m = history[i];
    if (m?.role !== 'assistant' || typeof m.content !== 'string' || !m.content.trim()) continue;
    const t = m.content.trim();
    entregas.push(t.length > ENTREGA_MAX_CHARS ? t.slice(0, ENTREGA_MAX_CHARS) + ' [...]' : t);
  }
  if (!entregas.length) return '';
  return `\n\n[PREVIOUS DELIVERIES OF THIS ROUTINE] Below is what this routine delivered in its last ${entregas.length} run(s), from most recent to oldest. If the task asks for new content on each run (menu, recipes, suggestions, ideas, plan, reading list), do NOT repeat the items already delivered: bring different options, unless the task or the person asked to keep them. If the task is a fixed reminder or a report of the day's data (calendar, quotes, emails), repeating the structure is expected; what changes is today's data. Never copy a previous delivery as your answer.\n`
    + entregas.map((t, i) => `--- delivery ${i + 1} ---\n${t}`).join('\n');
}

export function routineReminderDeliveryConflict({ kind, channel, reminderChannel, whenMs, nowMs = Date.now() }) {
  if (kind !== 'routine' || !CHANNELS[channel] || reminderChannel !== channel || !Number.isFinite(whenMs)) return false;
  const delta = whenMs - nowMs;
  return delta >= -60_000 && delta <= ROUTINE_DELIVERY_WINDOW_MS;
}

export const ROUTINE_REMINDER_CONFLICT = 'NÃO criei outro lembrete: esta rotina já terá a resposta entregue automaticamente neste canal. Dentro do próximo minuto, devolva o texto do lembrete diretamente como resposta final, sem dizer que já enviou e sem tentar adiar a própria entrega. Esta trava não altera a recorrência da rotina. Lembretes futuros independentes, fora dessa janela, continuam disponíveis.';

// Exit protocol, not a semantic novelty detector: the decision about the
// task's condition stays with the model (judgeRoutineSilence, below, only reads
// a report that says so). It only consumes an EXACT signal in the
// routine context. A known partial coverage prevents silence.
export function routineFinalText(text, { kind, completed = false, failed = false, language } = {}) {
  const s = String(text ?? '');
  if (kind !== 'routine' || s.trim() !== ROUTINE_NO_NEWS) return s;
  if (!completed || failed) return ({
    en: 'I could not confirm that there are no updates: this run has no successful check or encountered an error/limit.',
    es: 'No pude confirmar que no haya novedades: esta ejecución no tiene una comprobación exitosa o encontró un error/límite.',
  })[tagIdioma(language)] || 'Não pude confirmar que não há novidades: esta execução não tem uma verificação bem-sucedida ou encontrou erro/limite.';
  return ''; // The mandatory coverage notice is applied afterward, including here.
}

// The task says that in some case nothing should be sent (pt/en/es). Broad on
// purpose: it only decides whether the judge below is asked.
const SILENCE_HINT = /sil[êe]nci|silen(?:t|ce)|quiet|\bnada\b|\bnothing\b|\b(?:n[ãa]o|nunca|no)\s+(?:me\s+|te\s+|l[ea]s?\s+)?(?:envi|env[íi]|mand|avis|entreg|notifi|chame|escrev|escrib|responda|fale|fa[çc]a|hagas|digas?)|\b(?:s[óo]|somente|apenas|solo|s[óo]lamente|only)\s+(?:me\s+)?(?:envi|env[íi]|mand|avis|av[íi]s|entreg|notif|cham|escrev|escrib|respond|fal|send|message|tell|alert|text|ping|write|if|when|se|si|quando|cuando)|\b(?:message|notify|tell|alert|text|ping|write)\s+me\s+only|\b(?:do\s+not|don['’]?t|never)\s+(?:send|message|notify|tell|alert|text|ping|write|reply)/iu;
// A no-op report is a couple of sentences; longer text is content.
const NO_OP_MAX_CHARS = 600;
const TASK_MAX_CHARS = 700;

// What the judge reads of the task: all of it, or, in a long one, the
// sentences about silence with the sentence before each (it holds the case).
function silenceRequest(task) {
  const whole = String(task ?? '').replace(/\s+/g, ' ').trim();
  if (!SILENCE_HINT.test(whole)) return '';
  if (whole.length <= TASK_MAX_CHARS) return whole;
  const sentences = whole.split(/(?<=[.!?;])\s+/);
  const about = sentences.map((s) => SILENCE_HINT.test(s));
  return sentences.filter((_, i) => about[i] || about[i + 1]).join(' ').slice(0, TASK_MAX_CHARS);
}

// The model sometimes ignores the protocol above and delivers the report that
// there was nothing to deliver ("No reminder today: ..."), against a task that
// asks for silence in that case. Real case of 2026-12-16 and 23: 2 of the 26 runs
// of one daily routine, with nothing wrong in those turns. Only a report
// with nothing else becomes the signal; content, a problem, a doubt or no
// verdict is delivered as it came. `judge` is null when Jev is off.
export async function judgeRoutineSilence(text, { kind, channel, ownControl = false, task, completed = false, failed = false, judge = null } = {}) {
  const value = String(text ?? '').trim();
  if (!judge || kind !== 'routine' || !CHANNELS[channel] || ownControl || !completed || failed) return text;
  if (!value || value === ROUTINE_NO_NEWS || value.length > NO_OP_MAX_CHARS) return text;
  const request = silenceRequest(task);
  if (!request || await judge({ task: request, text: value }) !== 'nada_a_entregar') return text;
  return ROUTINE_NO_NEWS;
}

// A routine turn the loop had to salvage (loop_break / step limit / truncated
// output) did not finish cleanly: with no clean finish the model tends to echo a
// previous delivery, and the text can be stale or incomplete (RSI 2026-10-27: a
// cut delivered the previous week's shopping list as this week's review, recorded
// as complete). On a cut we keep the greeting and the result the model produced,
// append a plain honest note at the end, and return an envelope the executor
// records as 'partial' (never 'complete'), so a cut is never passed off as a
// finished run. A clean finish (no termination, or the core's 'completed')
// changes nothing.
// `noContent` marks a run whose text only says why it brought nothing: a credit
// stop, a cut with no text, or what the caller already knows (the no-balance
// notice, an e-mail search that failed). Held on WhatsApp, it does not replace
// the last delivery that has content (whatsapp-held-delivery.mjs).
const ROUTINE_CUT_NOTE_PT = 'Tive um problema nesta execução. Se a resposta estiver incompleta me avisa que eu faço uma dupla checagem.';
const ROUTINE_CUT_NOTE = {
  en: 'I had a problem in this run. If the answer looks incomplete, let me know and I will double-check it.',
  es: 'Tuve un problema en esta ejecución. Si la respuesta parece incompleta, avísame y hago una doble verificación.',
};
export function routineCutResult(text, termination, language, { noContent = false } = {}) {
  if (!termination || termination === 'completed') return noContent && text ? { text, noContent } : text;
  const body = String(text ?? '').trim();
  // The no-balance notice already says the routine did not run and why.
  if (body && noContent && BALANCE_STOPS.has(termination)) return { text: body, contentStatus: 'partial', noContent };
  const note = ROUTINE_CUT_NOTE[tagIdioma(language)] || ROUTINE_CUT_NOTE_PT;
  return { text: body ? `${body}\n\n${note}` : note, contentStatus: 'partial',
    ...(noContent || !body || CREDIT_STOP_REASONS.has(termination) ? { noContent: true } : {}) };
}
