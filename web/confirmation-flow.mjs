import { gateTool, isConfirmation, confirmsPending, isReactionConfirmable, userSaid,
  confirmacaoComRessalva, setOwnerText, setThreadLanguage, renderConfirmed } from './confirm.mjs';
import { confirmationFingerprint, validConfirmationReference } from './confirmation-store.mjs';
import { standaloneRefusal } from './turn-claim-guard.mjs';
import { actionEvidenceFor } from './action-evidence.mjs';
import { tagIdioma } from './locale.mjs';
import { frameText } from './confirm-sentences.mjs';
import { reconsider, secondReading } from './consent-reader.mjs';
import { buttonSelection } from './confirmation-buttons.mjs';

// Texts the OWNER reads in this flow. They come out in the language recorded in
// the request itself (row.language, the same one that already picks the card's
// "May I proceed?"), otherwise an English "cancel" got back "Cancelei a ação
// de..." in Portuguese.
//
// A refusal repeats the card's request as "I won't <request>": only its first
// line and without the warning after " — " (the payment cards carry "this is
// real money..."), so it reads as one plain sentence.
const refusedAction = label => String(label || '').split('\n')[0].split(' — ')[0].trim().replace(/[.:;,]\s*$/, '');
const TEXTOS = {
  'pt-BR': {
    none: 'Não há nenhuma ação aguardando confirmação.',
    onePending: 'Esta é a ação que está pendente:',
    whichOne: 'Qual dessas ações você quer confirmar, alterar ou cancelar? Pode indicar pelo nome ou horário.',
    unknown: 'Não consegui identificar a ação. Qual destas você quis dizer?',
    unseen: 'Confira primeiro os detalhes e me diga se posso seguir.',
    doubleCheck: 'Antes de fazer, preciso confirmar com você, porque isso não dá para desfazer depois:',
    recovered: 'Recuperei este pedido. Confira os detalhes e confirme pelo número.',
    textOnlyOne: 'Essa ação exige confirmação por texto. Responda ao pedido indicando que confirma.',
    textOnlyMany: 'Para essas ações, preciso da sua confirmação por texto.',
    canceledOne: l => `Tudo bem, não vou ${refusedAction(l)}. Nada foi alterado.`,
    canceledMany: n => `Tudo bem, não vou fazer essas ${n} ações. Nada foi alterado.`,
    groupNotStarted: l => `Não iniciei essas ações: não consegui revalidar os detalhes de ${l}. Vou precisar conferir esse item antes de continuar.`,
    groupUncertain: l => `Não consegui confirmar o resultado de ${l}. Não vou repetir essa ação automaticamente.`,
    notExecuted: l => `Não executei a ação de ${l}: não consegui revalidar os mesmos detalhes e permissões. Precisamos conferir os detalhes novamente.`,
    uncertain: l => `O resultado de ${l} não pôde ser confirmado. Não vou executar novamente automaticamente; confira o serviço antes de pedir outra tentativa.`,
    terminal: (l, st) => `A ação de ${l} está ${st}.`,
    status: { canceled: 'cancelada', superseded: 'substituída por uma nova proposta', expired: 'expirada',
      invalidated: 'invalidada porque seus dados ou permissões mudaram', executing: 'em execução; aguarde o resultado',
      uncertain: 'com resultado incerto; confira o que aconteceu antes de pedir nova execução', other: 'encerrada' },
  },
  en: {
    none: 'There is no action waiting for confirmation.',
    onePending: 'This is the pending action:',
    whichOne: 'Which of these actions do you want to confirm, change or cancel? You can point to it by name or time.',
    unknown: 'I could not tell which action you meant. Which of these is it?',
    unseen: 'Please check the details first and tell me if I may proceed.',
    doubleCheck: 'Before I do this, I need to check with you, because it can\'t be undone afterwards:',
    recovered: 'I recovered this request. Check the details and confirm it by its number.',
    textOnlyOne: 'This action needs a written confirmation. Reply to the request saying you confirm.',
    textOnlyMany: 'For these actions I need your confirmation in writing.',
    canceledOne: l => `OK, I won't ${refusedAction(l)}. Nothing was changed.`,
    canceledMany: n => `OK, I won't do these ${n} actions. Nothing was changed.`,
    groupNotStarted: l => `I did not start these actions: I could not revalidate the details of ${l}. I need to check that item before going on.`,
    groupUncertain: l => `I could not confirm the result of ${l}. I will not repeat this action automatically.`,
    notExecuted: l => `I did not run the action ${l}: I could not revalidate the same details and permissions. We need to check the details again.`,
    uncertain: l => `The result of ${l} could not be confirmed. I will not run it again automatically; please check the service before asking for another try.`,
    terminal: (l, st) => `The action ${l} is ${st}.`,
    status: { canceled: 'canceled', superseded: 'replaced by a new proposal', expired: 'expired',
      invalidated: 'invalidated because its data or permissions changed', executing: 'running; please wait for the result',
      uncertain: 'with an uncertain result; check what happened before asking to run it again', other: 'closed' },
  },
  es: {
    none: 'No hay ninguna acción esperando confirmación.',
    onePending: 'Esta es la acción pendiente:',
    whichOne: '¿Cuál de estas acciones quieres confirmar, cambiar o cancelar? Puedes indicarla por el nombre o la hora.',
    unknown: 'No pude identificar la acción. ¿Cuál de estas quisiste decir?',
    unseen: 'Revisa primero los detalles y dime si puedo seguir.',
    doubleCheck: 'Antes de hacerlo, necesito confirmarlo contigo, porque esto no se puede deshacer después:',
    recovered: 'Recuperé esta solicitud. Revisa los detalles y confírmala por su número.',
    textOnlyOne: 'Esta acción necesita confirmación por escrito. Responde a la solicitud diciendo que confirmas.',
    textOnlyMany: 'Para estas acciones necesito tu confirmación por escrito.',
    canceledOne: l => `De acuerdo, no voy a ${refusedAction(l)}. No se cambió nada.`,
    canceledMany: n => `De acuerdo, no voy a hacer estas ${n} acciones. No se cambió nada.`,
    groupNotStarted: l => `No inicié estas acciones: no pude volver a validar los detalles de ${l}. Tengo que revisar ese punto antes de seguir.`,
    groupUncertain: l => `No pude confirmar el resultado de ${l}. No voy a repetir esta acción automáticamente.`,
    notExecuted: l => `No ejecuté la acción ${l}: no pude volver a validar los mismos detalles y permisos. Tenemos que revisar los detalles de nuevo.`,
    uncertain: l => `No se pudo confirmar el resultado de ${l}. No lo voy a ejecutar de nuevo automáticamente; revisa el servicio antes de pedir otro intento.`,
    terminal: (l, st) => `La acción ${l} está ${st}.`,
    status: { canceled: 'cancelada', superseded: 'sustituida por una nueva propuesta', expired: 'vencida',
      invalidated: 'invalidada porque sus datos o permisos cambiaron', executing: 'en ejecución; espera el resultado',
      uncertain: 'con resultado incierto; revisa qué pasó antes de pedir que se ejecute de nuevo', other: 'cerrada' },
  },
};
export const textosConfirmacao = lang => TEXTOS[tagIdioma(lang)] || TEXTOS['pt-BR'];
const txRows = rows => textosConfirmacao(rows?.find(r => r?.language)?.language);

const numberPattern = /\b(?:pedido|request|solicitud)\s*#?\s*(\d+)\b/giu;
const folded = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const amendment = text => !text.trim().endsWith('?') && (confirmacaoComRessalva(text) || /^(?:(?:nao|no)[, ]+)?(?:por favor[, ]+)?(?:altera|altere|alterar|muda|mude|mudar|troca|troque|trocar|ajusta|ajuste|ajustar|corrige|corrij[ae]|corrigir|change|edit|modify|cambia|cambie|modifica)\b/.test(folded(text)));
const refusalEnEs = text => /^(?:no[, ]+)?(?:never ?mind|forget it|don'?t|do not|don'?t do (?:it|that)|do not do (?:it|that)|no thanks|no thank you|not now|hold off|no lo hagas|no hace falta|mejor no|olvidalo|cancelalo|dejalo|no gracias|ahora no|todavia no)(?:[, ]+(?:thanks|gracias))?[.! ]*$/.test(folded(String(text).trim()).replace(/[’]/g, "'"));
const cancellation = text => standaloneRefusal(text) || refusalEnEs(text) || /^(?:por favor[, ]+)?(?:cancele?|cancelar|cancela|cancel|stop|cancela|cancele)(?:\s+(?:esse|este|o|this|the|esta|la|el))?[.! ]*$/i.test(folded(text));

// Every card states, in the platform's words, that nothing has happened yet:
// the assistant's own text around it said "done" in 20 of 408 replies sent
// while a card waited (production, 2026-10-21). Cards sent before this line
// existed are still matched in the history (legacy).
const notDoneYet = lang => `${frameText('not_done_yet', {}, lang === 'en' || lang === 'es' ? lang : 'pt-BR')} `;
function card(row, legacy) {
  const lang = row.language;
  const question = lang === 'en' ? 'May I proceed?' : lang === 'es' ? '¿Puedo seguir?' : 'Posso seguir?';
  const reaction = isReactionConfirmable(row.name) ? ' 👍' : '';
  if (/\?\s*(?:👍)?\s*$/.test(row.confirmationText)) return row.confirmationText;
  return `${row.confirmationText}\n\n${legacy ? '' : notDoneYet(lang)}${question}${reaction}`;
}
export const proposalCard = row => card(row, false);

// Exact prepared details remain the authority; prose and internal request IDs
// are not a language the person needs to learn.
function presentation(rows, legacy) {
  if (!rows.length) return '';
  if (rows.length === 1) return card(rows[0], legacy);
  const lang = rows[0].language;
  const question = lang === 'en' ? 'May I proceed with these actions?'
    : lang === 'es' ? '¿Puedo realizar estas acciones?' : 'Posso realizar essas ações?';
  return `${rows.map(r => `• ${r.confirmationText}`).join('\n\n')}\n\n${legacy ? '' : notDoneYet(lang)}${question}`;
}
export const proposalPresentation = rows => presentation(rows, false);
// The model copies the card it saw in the history into its own answer, usually
// with its own closing question ("Posso aplicar?"), and the real card comes right
// below it (2026-10-08 case: the routine change shown twice). Paragraphs equal to
// a paragraph of the card go, along with a lone question right after one of them.
export function withProposalCard(text, card) {
  const key = p => p.trim().replace(/^[•*-]\s+/, '');
  const question = p => /^[^\n.!?]{1,60}\?\s*(?:👍)?$/.test(p.trim());
  const body = new Set(String(card).split(/\n\s*\n/).filter(p => !question(p)).map(key).filter(Boolean));
  let echoed = false;
  const kept = String(text || '').split(card).join('').split(/\n\s*\n/).filter(p => {
    const drop = body.has(key(p)) || (echoed && question(p));
    echoed = drop;
    return !drop;
  });
  return [kept.join('\n\n').trim(), card].filter(Boolean).join('\n\n');
}
export function confirmationTargetsInMessage(rows, text) {
  const value = String(text || '');
  const candidates = rows.filter(r => r.confirmationText && value.includes(r.confirmationText));
  if (candidates.length > 1 && [false, true].some(legacy => value.includes(presentation(candidates, legacy)))) return candidates.map(r => r.id);
  const cards = rows.filter(r => value.includes(card(r, false)) || value.includes(card(r, true)));
  // Identical visible text cannot prove which immutable payload was shown.
  if (new Set(cards.map(proposalCard)).size !== cards.length) return [];
  return cards.map(r => r.id);
}
// The cards in the assistant's last message are the ones a reply without a
// number or a quote is about; the reader also gets that message as context.
export function bindShownCards(session, history) {
  const last = history?.at(-1);
  const ids = last?.role === 'assistant' ? confirmationTargetsInMessage(session.pending(), last.content) : [];
  session.implicitTargetIds = ids;
  session.implicitTargetId = ids.length === 1 ? ids[0] : null;
  session.lastAssistantText = last?.role === 'assistant' && typeof last.content === 'string' ? last.content : '';
  session.recentTurns = (history || []).slice(-12)
    .filter(m => ['user', 'assistant'].includes(m?.role) && typeof m.content === 'string' && m.content.trim()).slice(-6);
  // A side question in between: its answer doesn't show the card again, so "No,
  // leave it" right after had no card to refer to and the card expired unanswered
  // (dev test, 2026-10-21). The cards of the latest earlier message that shows
  // one, within the turns the reader sees, go to the reader only, never to the
  // rules, and a yes to them doesn't run anything (consent-reader.mjs).
  session.earlierShownIds = ids.length ? [] : [...session.recentTurns].reverse()
    .filter(m => m.role === 'assistant').map(m => confirmationTargetsInMessage(session.pending(), m.content)).find(found => found.length) || [];
}

export function proposalList(rows, prefix, lang) {
  const t = lang ? textosConfirmacao(lang) : txRows(rows);
  if (!rows.length) return {text:t.none,attachments:[],proposalIds:[]};
  const lead = prefix || (rows.length === 1 ? t.onePending : t.whichOne);
  return { text: `${lead}\n\n${proposalPresentation(rows)}`, attachments: [], proposalIds: rows.map(r => r.id) };
}

const displayedRows = (rows, ids) => ids.map(id => rows.find(r => r.id === id)).filter(Boolean);
const sameRequest = rows => rows.length > 1 && !!rows[0].source?.ownerText
  && rows.every(r => r.source?.ownerText === rows[0].source.ownerText);
// "realizar", "executar" and "ser" are included because the card itself asks
// "Posso realizar essas ações?": "pode realizar sim" turned into "which ones?"
// (case from 2026-10-03).
const consentAtom = '(?:pode(?: sim| seguir| fazer| criar| enviar| mandar| realizar| executar| prosseguir| ser)?|sim|confirma|confirme|confirmar|confirmo|confirmado|autorizo|aprovo|aprovado|ok(?:ay)?|claro|beleza|blz|bora|manda|envia|envie|isso(?: mesmo)?|ta certo|esta certo|exactly|correct|that[\'’]?s (?:right|correct)|exacto|correct[oa]|eso(?: es)?|asi es|go ahead|yes(?: please)?|sure|confirm|approve|si|adelante|dale|perfecto|(?:yes|yeah|yep|ok)?[, ]*(?:do it|send it|go ahead|please do|proceed)|yeah|yep|yup|confirmed|sounds good|looks good|de acuerdo|esta bien|me parece bien|vale|(?:si|yes)[, ]+(?:por favor|please)|puede(?:s)?(?: hacerlo| seguir| continuar| hacer| crear| guardar| enviar| realizar| proceder)?)';
// "Ok, pode seguir." and "isso, pode fazer" are the same yes as "pode": up to
// three pure-consent terms in a row, nothing beyond them.
const plainConsentPattern = new RegExp(`^${consentAtom}(?:[, ]+${consentAtom}){0,2}[.! ]*$`);
const plainConsent = text => plainConsentPattern.test(folded(text).trim())
  || esConsent(text);
// Spanish imperative with an attached pronoun only counts WITH an accent, same as
// confirm.mjs's STRONG_ES: without the accent "mandalo"/"envialo" is the crooked
// spelling of Portuguese's "mandá-lo"/"enviá-lo". That's why this part looks at
// the original text, not the duplicated one.
const esConsent = text => /^(?:s[íi][, ]+)?(?:hazlo|házlo|hágalo|envíalo|mándalo|publícalo|súbelo|créalo)(?:[, ]+por favor)?[.! ]*$/iu.test(String(text).trim());
const naturalApproval = text => /^(?:por favor[, ]+)?(?:confirmo|confirma|confirme|confirmar|autorizo|aprovo|pode|sim|ok|yes|confirm|approve|go ahead|si|adelante)\b/.test(folded(text))
  && !/\b(?:se|if|caso|quando|when|menos|exceto|except|unless|talvez|maybe)\b/.test(folded(text));
const QUANT = '(?:os dois|as duas|ambos|ambas|todos|todas|both|all|los dos|las dos)';
const quantPattern = new RegExp(`\\b(?:as |os )?${QUANT}(?: (?:as |os )?(?:acoes|coisas|actions|acciones))?\\b`);
// Linking verb attached to the quantifier: "do both", "go ahead with both", "haz las dos".
const quantWithLink = new RegExp(`(?:\\b(?:do|with|haz|con)\\s+)?${quantPattern.source}`);
// "as duas"/"todas" plus a pure yes, in any order: "pode ser as duas",
// "sim, as duas", "confirmo os dois". Any other word ("menos o B", "sem
// convidados", "se der") still stays out, because the rest has to be a pure yes.
const allConsent = text => {
  const clean = folded(text).trim();
  if (!quantPattern.test(clean)) return false;
  const rest = clean.replace(quantWithLink, ' ').replace(/\b(?:por favor|please)\b/g, ' ').replace(/^[, ]+|[, ]+(?=[.! ]*$)/g, '').trim();
  return !rest.replace(/[.! ]/g, '') || plainConsent(rest);
};
// Reply with only the quantifier ("as duas", "ambas") to the card that asks
// "Posso realizar essas ações?".
const bareAll = text => new RegExp(`^${quantPattern.source}[.! ]*$`).test(folded(text).trim());

// The person points at the action by the beginning of the CARD ITSELF, which is
// platform text: "pode criar a rotina", "salvar o arquivo". The rest of the
// sentence has to be just yes/filler; any word outside the card breaks the
// match, so a new condition ("a rotina às 8h") never approves the old request.
const phraseLead = /^(?:(?:agora|entao|ok|okay|beleza|tambem|e|por favor|pode|sim|isso|confirmo|confirma|confirme|autorizo|aprovo|yes|yeah|yep|sure|please|go ahead and|and|then|now|also|si|vale|dale|adelante|y|ahora|puedes|puede)\s+)*/;
const phraseWords = text => folded(String(text || '')).replace(/["“”'‘’,:;.!]/g, ' ').replace(/\s+/g, ' ').trim();
function phraseSelection(rows, text) {
  const said = String(text || '').trim();
  if (!said || said.endsWith('?')) return null;
  const whole = phraseWords(said);
  const lead = whole.match(phraseLead)[0];
  const words = whole.slice(lead.length).split(' ').filter(Boolean);
  if (words.length < 2) return null;
  const found = rows.filter(row => {
    const card = phraseWords(row.confirmationText).split(' ');
    return card.length >= words.length
      && words.every((w, i) => w === card[i] || (i === 0 && card[0] === `${w}r`));
  });
  if (!found.length) return null;
  return { rows: found, consent: /\b(?:pode|sim|isso|ok|okay|beleza|confirmo|confirma|confirme|autorizo|aprovo|yes|yeah|yep|sure|please|go ahead|si|vale|dale|adelante|puedes|puede)\b/.test(lead), bare: !lead.trim() };
}
// A card whose own action is cancelling or stopping something collides with the
// refusal words: "cancel", "stop" and "pare" also mean "don't do it". "Pode
// cancelar sim", "Yes, cancel it" and "Sí, cancélala" in reply to "permanently
// cancel the routine X" fell through as small talk, and the model then said it had
// cancelled while the routine stayed on (dev test of 0.3.0, 2026-10-18). On these
// cards the card's own leading verb is part of the yes: the rest has to be pure
// consent, the card's own words or a pronoun. The verb alone ("Cancela.", "Stop
// it.") can mean either the action or "drop this request", so it shows the card again.
const OWN_VERBS = [
  { lead: /^cancel(?:ar)?$/, forms: /^cancel[a-z]*$/ },
  { lead: /^stop$/, forms: /^stop(?:ped|ping)?$/ },
  { lead: /^parar$/, forms: /^par(?:ar|e|a)$/ },
  { lead: /^detener$/, forms: /^det(?:en|ien)[a-z]*$/ },
];
const OWN_VERB_FILLER = new Set(['it','this','that','them','now','and','then','please','thanks','thank','you','valeu','obrigado','obrigada','gracias','por','favor','e','y','entao','agora','ahora',
  'o','a','os','as','lo','la','los','las','el','ela','ele','isso','isto','esse','essa','este','esta','eso','esto']);
const NEGATION_WORD = /^(?:nao|no|not|nope|nem|never|nunca|jamais|nada|ninguna|ninguno|dont|cant|wont|didnt|doesnt|shouldnt)$|n't$/;
const wordsOf = text => folded(String(text || '')).replace(/[’‘`]/g, "'").match(/[a-z0-9']+/g) || [];
const cardWords = row => wordsOf(String(row.confirmationText || '').split(/\n\s*\n/)[0]);
const cardLead = row => cardWords(row).find(w => !/^(?:permanently|definitivamente)$/.test(w)) || '';
const ownVerbFamily = rows => rows.length ? OWN_VERBS.find(f => rows.every(r => f.lead.test(cardLead(r)))) : undefined;
// Any other card: its own leading verb is a plain yes too. "Yes, go ahead and
// create it" and "Sí, créala" in reply to "create the event X" showed the card
// again (dev test of 0.3.0, 2026-10-18), because only fixed yes words counted.
// Forms: the verb as printed and, for a pt/es infinitive, its imperative (cria,
// crie, apague, publique); the Spanish attached pronoun (créala, bórralo) only
// with its accent, same as esConsent. Here the verb alone ("Create it.", "Cria.")
// is a yes. "leave", "deixar" and "dejar" also mean "drop it", so those cards
// keep needing a yes word.
const NO_VERB_FAMILY = /^(?:leave|deixar|dejar)$/;
const ES_PRONOUN = /^(?:lo|la|los|las|me|nos)$/;
function leadVerbFamily(lead) {
  if (!/^[a-z]{3,}$/.test(lead) || NO_VERB_FAMILY.test(lead)) return undefined;
  const stem = lead.length >= 5 && /(?:ar|er|ir)$/.test(lead) ? lead.slice(0, -2) : '';
  const bases = new Set(stem ? [stem + 'a', stem + 'e', stem.replace(/c$/, 'qu') + 'e', stem.replace(/g$/, 'gu') + 'e'] : []);
  const pronounForm = w => [...bases].some(b => w.startsWith(b) && ES_PRONOUN.test(w.slice(b.length)));
  return { test: (w, accented) => w === lead || bases.has(w) || (accented && pronounForm(w)), bare: 'consent' };
}
function cardVerbFamily(rows) {
  const own = ownVerbFamily(rows);
  if (own) return { test: w => own.forms.test(w), bare: 'bare' };
  const lead = rows.length ? cardLead(rows[0]) : '';
  return rows.every(r => cardLead(r) === lead) ? leadVerbFamily(lead) : undefined;
}
// Words of what the person said, each with whether it carried an accent.
const spokenWords = text => (String(text || '').replace(/[’‘`]/g, "'").match(/[\p{L}\p{N}']+/gu) || [])
  .flatMap(raw => wordsOf(raw).map(w => ({ w, accented: folded(raw) !== raw.toLowerCase() })));
// The card's verb under a negation is the refusal: "No, don't cancel it" and "No,
// no la canceles" fell through as small talk and left the card open (dev test of
// 0.3.0, 2026-10-19). The negation has to sit in the verb's own clause, so "No,
// cancel it" stays out.
const negatedVerb = (said, isVerb) => said.split(/[,;.!:]/).some(clause => {
  const words = spokenWords(clause);
  const at = words.findIndex(isVerb);
  return at > 0 && words.slice(0, at).some(t => NEGATION_WORD.test(t.w));
});
function ownVerbConsent(text, rows) {
  const said = String(text || '').trim();
  if (!rows.length || !said || said.endsWith('?')) return null;
  const family = cardVerbFamily(rows);
  const tokens = spokenWords(said);
  const isVerb = t => family.test(t.w, t.accented);
  if (!family || !tokens.some(isVerb)) return null;
  // The how-to-confirm line ("responda “pode”") is not part of the card's subject.
  const card = new Set(rows.flatMap(cardWords).filter(w => !plainConsent(w)));
  const rest = tokens.filter(t => !isVerb(t) && !card.has(t.w) && !OWN_VERB_FILLER.has(t.w) && !NEGATION_WORD.test(t.w)).map(t => t.w).join(' ');
  if (tokens.some(t => NEGATION_WORD.test(t.w))) return /^(?:do)?$/.test(rest) && negatedVerb(said, isVerb) ? 'refuse' : null;
  return !rest ? family.bare : plainConsent(rest) ? 'consent' : null;
}
// Whether a message talks about what the cards do: their own leading verb, or a word
// of their subject (compared by its first five letters, so "cancela" meets "cancelar").
function mentionsCards(text, rows) {
  const family = ownVerbFamily(rows);
  const stems = new Set(rows.flatMap(cardWords).filter(w => w.length >= 5 && !plainConsent(w)).map(w => w.slice(0, 5)));
  return wordsOf(text).some(w => family?.forms.test(w) || (w.length >= 5 && stems.has(w.slice(0, 5))));
}
function approvalOfTargets(text, rows) {
  if (!naturalApproval(text)) return false;
  let rest = folded(text);
  for (const row of rows) {
    const title = proposalTitle(row);
    if (title) rest = rest.replace(folded(String(title)), '');
    if (title && / [a-z]$/.test(folded(String(title)))) rest = rest.replace(new RegExp(`\\b(?:o|evento|teste) ${folded(String(title)).slice(-1)}\\b`),'');
  }
  const times = [...rest.matchAll(/\b(\d{1,2})(?:h(?:(\d{2}))?|:(\d{2}))\b/g)]
    .map(m => `${m[1].padStart(2,'0')}:${m[2] || m[3] || '00'}`);
  const approvedTimes = rows.flatMap(row => [row.args?.start || row.args?.inicio || row.binding?.event?.start?.dateTime,
    row.args?.end || row.args?.fim || row.binding?.event?.end?.dateTime].filter(Boolean).map(value => String(value).slice(11,16)));
  if (times.some(time => !approvedTimes.includes(time))) return false;
  rest = rest.replace(/\b\d{1,2}(?:h(?:\d{2})?|:\d{2})\b/g,'')
    .replace(/\b(?:primeir[oa]|segund[oa]|terceir[oa]|first|second|third)\b/g,'')
    .replace(/\b(?:apenas|so|somente|o|a|as|das|dos|de|evento|teste|por favor)\b/g,'')
    .replace(/["“”'‘’,]/g,'').replace(/\s+/g,' ').trim();
  return plainConsent(rest) || /^(?:confirma|confirme)[.! ]*$/.test(rest)
    || /^(?:confirmo|confirma|confirmar|confirm|approve)(?: apenas| so)?\s+(?:o |a )?\d+[.! ]*$/.test(folded(text));
}
const proposalTitle = row => row.args?.title || row.args?.summary || row.args?.titulo || row.args?.nome || row.args?.name || row.args?.subject || row.binding?.event?.summary;
function naturalTargets(rows, text, positions = true) {
  const clean = folded(text);
  const titled = rows.filter(row => {
    const title = proposalTitle(row);
    if (!title || String(title).length < 3) return false;
    const subject = folded(String(title));
    return clean.includes(subject)
      || (/\b(?:evento|teste)\b/.test(subject) && / [a-z]$/.test(subject)
        && new RegExp(`\\b(?:o|evento|teste) ${subject.slice(-1)}\\b`).test(clean));
  });
  if (titled.length) return titled;
  const time = clean.match(/\b(?:d[oa]s? |as? )?(\d{1,2})(?:h(?:(\d{2}))?|:(\d{2}))\b/);
  if (time) {
    const hm = `${time[1].padStart(2,'0')}:${time[2] || time[3] || '00'}`;
    return rows.filter(r => String(r.args?.start || r.args?.inicio || '').slice(11,16) === hm);
  }
  if (!positions) return [];
  const position = clean.match(/\b(primeir[oa]|segund[oa]|terceir[oa]|first|second|third)\b/);
  if (position) {
    const index = /^(primeir|first)/.test(position[1]) ? 0 : /^(segund|second)/.test(position[1]) ? 1 : 2;
    return rows[index] ? [rows[index]] : [];
  }
  const numeric = clean.match(/^(?:confirmo|confirma|confirmar|confirm|approve|cancela|cancele|cancel)(?: apenas| so)?\s+(?:o |a )?(\d+)[.! ]*$/);
  return numeric && rows[Number(numeric[1])-1] ? [rows[Number(numeric[1])-1]] : [];
}

// Only owner text and authenticated transport metadata can authorize a set.
// A previous assistant message establishes the visible scope, never a model ID.
export function selectConfirmation(rows, message, target, viaReaction = false, inputId = null, implicitId = null, implicitIds = []) {
  const said = userSaid(message);
  const pending = rows.filter(r => r.state === 'pending');
  const prior = inputId && rows.find(r => r.decisionKey === inputId);
  if (prior) return { kind:'replay', row:prior,
    ...(prior.decisionGroup ? {rows:rows.filter(r => r.decisionGroup === prior.decisionGroup)} : {}) };
  const explicit = [...new Set([...said.matchAll(numberPattern)].map(m => Number(m[1])))];
  // Without a pending proposal, "pode ir na seção de supermercado" is a normal
  // turn's topic. Broad consent signals can't swallow a new request. Explicit
  // references and reactions still need validation/replay.
  if (!pending.length && !explicit.length && target === undefined && !viaReaction) return {kind:'continue'};
  const body = said.replace(numberPattern, '').replace(/\s+/g, ' ').trim();
  const confirm = isConfirmation(body) || /^(?:confirma|confirme|confirmar|confirm|approve)[.! ]*$/i.test(body)
    || (/^(?:confirma|confirme)\b/.test(folded(body)) && naturalApproval(body));
  const edit = amendment(body);
  const naturalCancel = !body.trim().endsWith('?') && /^(?:por favor[, ]+)?(?:cancela|cancele|cancelar|cancel)\b/i.test(folded(body));
  const plainCancel = cancellation(body);
  const cancel = plainCancel || naturalCancel;
  const visible = displayedRows(rows, implicitIds.length ? implicitIds : implicitId ? [implicitId] : []);
  const referenced = target === undefined ? [] : rows.filter(r => r.messageRefs?.some(ref => ref.channel === target?.channel && ref.messageId === target?.messageId));
  const verbScope = [referenced, visible, pending].map(s => s.filter(r => r.state === 'pending')).find(s => s.length) || [];
  const verbConsent = viaReaction || edit || explicit.length ? null : ownVerbConsent(body, verbScope);
  if (verbConsent === 'bare') return {kind:'ambiguous',rows:verbScope};
  const consentOnly = plainConsent(body) || verbConsent === 'consent';
  let decision = viaReaction ? (confirm ? 'confirm' : 'cancel') : edit ? 'edit' : confirm || verbConsent === 'consent' ? 'confirm' : cancel || verbConsent === 'refuse' ? 'cancel' : null;
  const discoveryConsent = visible.length === 1 && visible[0].name === 'jornada_configurar' && confirmsPending(visible[0],said);
  if (!decision && discoveryConsent) decision = 'confirm';
  let selected = explicit.map(n => rows.find(r => r.number === n)).filter(Boolean);
  if (explicit.length !== selected.length) return {kind:'unknown',rows:pending};
  if (explicit.length && decision === 'confirm' && !plainConsent(explicit.length > 1 ? body.replace(/\b(?:e|and|y)\b/g,'').replace(/\s+/g,' ').trim() : body)
      && !/^(?:confirma|confirme)[.! ]*$/.test(folded(body))) return {kind:'ambiguous',rows:pending};
  let matches = [];
  if (target !== undefined) {
    matches = referenced;
    if (viaReaction && !pending.length && !matches.length) return {kind:'ignore'};
    // With nothing pending, a quote that names no card is a normal turn: "pode
    // parar" quoting a routine's message went unanswered with "no action
    // waiting for confirmation" and the routine kept running (2026-12-09).
    const nothingToDecide = !pending.length && !explicit.length;
    if (!validConfirmationReference(target)) return {kind:(decision || explicit.length) && !nothingToDecide ? 'unknown' : 'continue',rows:pending};
    if (!matches.length && (!decision || nothingToDecide) && !explicit.length) return {kind:'continue'};
    if (explicit.length && selected.some(r => !matches.some(m => m.id === r.id))) return {kind:'unknown',rows:pending};
    // A quote/reply naming no row and no number still gets the generic "unknown"
    // unless it's a reaction with something pending to fall back to (below).
    if (!matches.length && !explicit.length && !(viaReaction && pending.length)) return {kind:'unknown',rows:pending};
    if (matches.length || explicit.length) {
      selected = explicit.length ? selected : matches;
      if (!explicit.length && !viaReaction && decision === 'confirm') {
        const named = naturalTargets(rows,said,false);
        if (named.some(r => !matches.some(m => m.id === r.id))) return {kind:'unknown',rows:pending};
        if (matches.length === 1 && !consentOnly && !approvalOfTargets(said,matches)
            && !(phraseSelection(matches,said)?.consent)
            && !(matches[0].name === 'jornada_configurar' && confirmsPending(matches[0],said))) return {kind:'ambiguous',rows:matches};
      }
      if (!explicit.length && !viaReaction && matches.length > 1) {
        const phrased = !plainCancel && decision === 'confirm' ? phraseSelection(matches,said) : null;
        const narrowed = plainCancel ? [] : phrased?.consent ? phrased.rows : naturalTargets(matches,said);
        if (narrowed.length) {
          if (narrowed.length > 1) return {kind:'ambiguous',rows:narrowed};
          if (decision === 'confirm' && !phrased?.consent && !approvalOfTargets(said,narrowed)) return {kind:'ambiguous',rows:matches};
          selected = narrowed;
        }
        else if (decision === 'confirm' && !consentOnly
          && !allConsent(body)) {
          return {kind:'ambiguous',rows:matches};
        }
      }
    }
    // A reaction/reply pointing at something we no longer track (expired, or
    // simply not ours) carries no usable target: fall through and resolve it
    // like a plain, targetless decision instead of the generic "which one".
  }
  if (!selected.length) {
    // A full refusal ("não precisa fazer nada") doesn't name by name an event
    // called "Nada". Only visible context or an explicit reference links it.
    const candidates = visible.length ? visible : pending;
    const phrased = plainCancel || (decision && decision !== 'confirm') ? null : phraseSelection(candidates, said);
    // Without a yes word, the beginning of the card only approves the card the
    // person just saw ("salvar o arquivo" in reply to the list).
    if (phrased?.rows.length === 1 && !decision && phrased.bare && visible.some(v => v.id === phrased.rows[0].id)) decision = 'confirm';
    if (!decision && (bareAll(body) || allConsent(body)) && visible.length > 1) decision = 'confirm';
    const matched = plainCancel ? [] : phrased && decision === 'confirm' && (phrased.consent || phrased.bare)
      ? phrased.rows : naturalTargets(candidates, said,visible.length > 0);
    if (matched.length) {
      if (matched.length > 1) return {kind:'ambiguous',rows:matched};
      if (decision === 'confirm' && !(phrased && matched === phrased.rows) && !approvalOfTargets(said,matched)) return {kind:'ambiguous',rows:pending};
      selected = matched;
    }
    else if (/\b(?:os dois|as duas|ambos|ambas|todos|todas|both|all|los dos|las dos|ambos)\b/.test(folded(body)) && decision) {
      if (decision === 'confirm' && !allConsent(body) && !bareAll(body)) return {kind:'ambiguous',rows:pending};
      if (!visible.length || (/\b(?:os dois|as duas|both|los dos|las dos)\b/.test(folded(body)) && visible.length !== 2)) return {kind:'ambiguous',rows:pending};
      selected = visible;
    } else if (decision) {
      // A reaction's decision already came from the tap itself (positive/negative),
      // not from matching free text, so the plain-consent phrase check below does
      // not apply to it; it still needs a usable row to land on, same as any other.
      if (decision === 'confirm' && !viaReaction && !consentOnly && !discoveryConsent) return {kind:'ambiguous',rows:pending};
      // Simple consent goes to the single card the person just saw, even with
      // older requests still pending; those stay open. A targetless refusal
      // still requires a single pending one.
      if (visible.length === 1 && visible[0].state === 'pending' && (pending.length === 1 || decision === 'confirm')) selected = visible;
      else if (visible.length > 1 && sameRequest(visible) && decision === 'confirm') selected = visible;
      // Everything still open came from the one same request (e.g. a reaction
      // that lost its specific target): one "yes" covers all of it, same as
      // it already does when the grouped card is the thing being replied to.
      else if (pending.length > 1 && sameRequest(pending) && decision === 'confirm') selected = pending;
      else if (pending.length) return {kind:'ambiguous',rows:pending};
    }
  }
  if (!selected.length) return {kind:'continue'};
  // Same test a genuinely targetless message gets: an untracked target (the
  // reaction/reply above fell through to here) carries no more weight than none.
  const noUsableTarget = target === undefined || (!matches.length && !explicit.length);
  if (selected.length > 1 && (!decision || decision === 'edit' || (!explicit.length && noUsableTarget
      && !/\b(?:os dois|as duas|ambos|ambas|todos|todas|both|all|los dos|las dos)\b/.test(folded(body)) && !sameRequest(selected)))) return {kind:'ambiguous',rows:selected};
  if (selected.some(r => r.state !== 'pending')) return selected.every(r => r.state !== 'pending')
    ? {kind:'replay',row:selected[0],rows:selected} : {kind:'ambiguous',rows:selected};
  if (selected.some(r => !r.presented)) return {kind:'unseen',rows:selected};
  // Selecting by name alone is a question/continuation, never consent.
  if (!decision) return target !== undefined ? {kind:'inspect',row:selected[0]} : {kind:'continue'};
  return {kind:decision,row:selected[0],...(selected.length > 1 ? {rows:selected} : {})};
}

export function terminalConfirmation(row) {
  if (row.state === 'completed' && row.result?.text) return { text: row.result.text, attachments: row.result.attachments || [], replay: true };
  const t = textosConfirmacao(row.language);
  return { text: t.terminal(row.label, t.status[row.state] || t.status.other), attachments: [], replay: true };
}

async function prepareRow(session, row, resolveTool) {
  const adapter = await resolveTool(row);
  if (!adapter?.confirmationTool) throw Error('A ferramenta não está disponível com as permissões atuais.');
  setThreadLanguage(session.scope.threadId, row.language);
  setOwnerText(session.scope.threadId, row.source?.ownerHistory || '', row.source?.ownerText || '');
  const prepared = await gateTool(adapter.confirmationTool, session.scope.threadId, {
    ...adapter.confirmationOptions, confirmationPreview:true,
    ...(row.binding && adapter.confirmationTool.restoreConfirmation ? {restoreDescriptor:row.binding} : {}),
  }).run(row.args);
  if (typeof prepared?.run !== 'function') throw Error('O alvo deixou de estar disponível.');
  const fingerprint = confirmationFingerprint({name:prepared.name,args:prepared.args,binding:prepared.binding,
    context:session.context,label:prepared.label,confirmationText:prepared.confirmationText});
  if (fingerprint !== row.fingerprint) throw Error('Os detalhes ou as permissões mudaram.');
  if (adapter.executeConfirmed) {
    const run = prepared.run; prepared.run = args => adapter.executeConfirmed(() => run(args));
  }
  return {prepared,adapter};
}

function replayRows(rows) {
  return {text:rows.map(r => terminalConfirmation(r).text).join('\n\n'),
    attachments:rows.flatMap(r => r.result?.attachments || []),replay:true};
}

async function handleGroup(session, rows, {decision, viaReaction, inputId, resolveTool, afterComplete, heartbeatMs}) {
  if (decision === 'cancel') {
    const done = await session.store.closeMany(session.scope,rows.map(r => r.id),inputId);
    await session.refresh();
    return done ? {text:txRows(rows).canceledMany(rows.length),attachments:[]}
      : replayRows(rows.map(r => session.rows.find(current => current.id === r.id) || r));
  }
  if (viaReaction && rows.some(r => !isReactionConfirmable(r.name))) return proposalList(rows,txRows(rows).textOnlyMany);
  const plans = [];
  for (const row of rows) {
    try { plans.push({...await prepareRow(session,row,resolveTool),row}); }
    catch {
      await session.close(row,'invalidated',inputId);
      return {text:txRows(rows).groupNotStarted(row.label),attachments:[]};
    }
  }
  const claims = await session.store.claimMany(session.scope,rows.map(r => ({id:r.id,fingerprint:r.fingerprint})),inputId);
  if (!claims) {
    await session.refresh();
    return replayRows(rows.map(r => session.rows.find(current => current.id === r.id) || r));
  }
  const active = new Map(claims.map(c => [c.id,c]));
  const timer = setInterval(() => {for (const claim of active.values()) void session.store.heartbeat(session.scope,claim).catch(() => {});},heartbeatMs);
  timer.unref?.();
  const replies = [], attachments = [];
  try {
    for (const {row,prepared,adapter} of plans) {
      const claim = active.get(row.id);
      try {
        const rawResult = await prepared.run(prepared.args);
        const text = renderConfirmed(row,rawResult), files = adapter.confirmedAttachments?.() || [];
        const result = {text,rawResult:rawResult ?? null,attachments:files};
        const evidence = actionEvidenceFor(row.name,row.args,rawResult);
        if (!await session.store.finish(session.scope,claim,result,evidence?.state === 'unknown' ? 'uncertain' : 'completed')) throw Error('Result not recorded');
        await session.refresh();
        await afterComplete(session.rows.find(r => r.id === row.id)).catch(() => {});
        replies.push(text);attachments.push(...files);
      } catch {
        const text = txRows([row]).groupUncertain(row.label);
        await session.store.finish(session.scope,claim,{text},'uncertain').catch(() => {});
        replies.push(text);
      } finally {active.delete(row.id);}
    }
    await session.refresh();
    return {text:replies.join('\n\n'),attachments,executed:true};
  } finally {clearInterval(timer);}
}

// A refusal or change the reader found goes back to the model as a note instead
// of a fixed reply: the same message often carries something else ("Actually we
// won't take him to school. Remind me at 1:50 pm to...", real reply of 2026-09-23),
// which the fixed "OK, I won't..." dropped. A change keeps the card until the model
// proposes the same tool again, so a misread leaves the card as it was.
async function readerDecision(session, selected, inputId) {
  const rows = selected.rows || [selected.row];
  const list = rows.map(r => `${r.number}. ${r.label}`).join('; ');
  if (selected.kind === 'edit') {
    const row = rows[0];
    session.replaceOnPropose = new Set([row.id]);
    return { note: `[SYSTEM: the owner's message may change pending card ${list}. It is still waiting and was NOT executed. If the message asks for that same action with different details, call ${row.name} again with the corrected arguments, starting from ${JSON.stringify(row.args)}; the new card replaces card ${row.number}. If the message is about something else, just answer it and card ${row.number} stays waiting. Never say or imply it was done. Do not repeat this block.]` };
  }
  let done;
  if (rows.length > 1) {
    done = await session.store.closeMany(session.scope, rows.map(r => r.id), inputId);
    await session.refresh();
  } else done = await session.close(rows[0], 'canceled', inputId);
  if (!done) return replayRows(rows.map(r => session.rows.find(c => c.id === r.id) || r));
  return { note: `[SYSTEM: canceled at the owner's request, nothing was executed: ${list}. Say so in one short sentence and answer the rest of the message, if there is more. Do not propose it again unless the owner asks. Do not repeat this block.]` };
}

// A card nobody answered expires and nothing happens, while the person often
// believes it was done. The next reply that goes through the model says so once,
// in the conversation the card was in; nothing is sent on its own.
export async function handleConfirmation(session, options = {}) {
  const resolution = await resolveConfirmation(session, options);
  if (resolution?.text !== undefined || resolution?.ignore) return resolution;
  const expired = await session.store?.takeExpired(session.scope) || [];
  if (!expired.length) return resolution;
  const notice = `[SYSTEM: these confirmation cards expired without the owner's answer, so they were NOT done: ${expired.map(r => r.label).join('; ')}. Mention it once, in one short sentence, and offer to do it again; then answer the message as usual. Never say or imply it was done. Do not repeat this block.]`;
  return { ...resolution, note: [resolution?.note, notice].filter(Boolean).join('\n\n') };
}

async function resolveConfirmation(session, { message, target, viaReaction = false, inputId = null,
  resolveTool, afterComplete = async () => {}, heartbeatMs = 30_000, read, consent, button = null } = {}) {
  const shownIds = session.implicitTargetIds?.length ? session.implicitTargetIds : session.implicitTargetId ? [session.implicitTargetId] : [];
  const said = userSaid(message);
  const earlierIds = shownIds.length ? [] : session.earlierShownIds || [];
  const context = { rows: session.rows, said, viaReaction, shownIds, earlierIds, assistantText: session.lastAssistantText || '', recent: session.recentTurns || [] };
  // A pressed button names its card: none of the readers below get a say.
  const selected = button ? buttonSelection(session.rows, button, inputId) : await secondReading(await reconsider(
    selectConfirmation(session.rows, message, target, viaReaction, inputId, session.implicitTargetId, session.implicitTargetIds || []),
    { ...context, target, read }), { ...context, consent });
  if (selected.kind === 'continue') {
    // A card was on screen and this message was not taken as a decision on it. Without
    // saying so, the model answered "Yes, cancel it" with "the routine is cancelled"
    // while it was still on (dev test of 0.3.0, 2026-10-18).
    const shown = (shownIds.length ? shownIds : earlierIds).map(id => session.rows.find(r => r.id === id)).filter(r => r?.state === 'pending' && r.presented);
    if (!shown.length || !(naturalApproval(said) || mentionsCards(said, shown))) return null;
    return { note: `[SYSTEM: still waiting for the owner's confirmation and NOT executed: ${shown.map(r => `${r.number}. ${r.label}`).join('; ')}. This message was not taken as a decision on it, so never say or imply it was done. If the owner wants it done, call the same tool again with the same arguments and the confirmation card is shown again; otherwise just answer the message. Do not repeat this block.]` };
  }
  if (selected.kind === 'ignore') return {ignore:true};
  if (selected.kind === 'replay') {
    // The reply below already says these expired: no later notice for them.
    const expired = (selected.rows || [selected.row]).filter(r => r.state === 'expired').map(r => r.id);
    if (expired.length) await session.store?.takeExpired(session.scope, expired);
    if (selected.rows?.length > 1) {
      for (const row of selected.rows) if (row.state === 'completed') await afterComplete(row).catch(() => {});
      return replayRows(selected.rows);
    }
    if (selected.row.state === 'completed') await afterComplete(selected.row).catch(() => {});
    return terminalConfirmation(selected.row);
  }
  if (selected.kind === 'doubleCheck') return proposalList(selected.rows, txRows(selected.rows).doubleCheck);
  if (['unknown', 'ambiguous', 'unseen'].includes(selected.kind)) {
    return proposalList(selected.rows, selected.kind === 'unknown'
      ? txRows(selected.rows).unknown
      : selected.kind === 'unseen' ? txRows(selected.rows).unseen : undefined, selected.rows?.length ? undefined : session.language);
  }
  if (selected.reader && ['cancel', 'edit'].includes(selected.kind)) return readerDecision(session, selected, inputId);
  if (selected.rows?.length > 1) return handleGroup(session,selected.rows,{decision:selected.kind,viaReaction,inputId,resolveTool,afterComplete,heartbeatMs});
  const row = selected.row;
  if (selected.kind === 'inspect') return { note: `O dono está falando sobre o pedido ${row.number}: ${row.label}. Ele continua pendente; uma pergunta não autoriza execução.` };
  if (selected.kind === 'cancel' || selected.kind === 'edit') {
    if (!await session.close(row, selected.kind === 'edit' ? 'superseded' : 'canceled', inputId)) {
      return terminalConfirmation(session.rows.find(r => r.id === row.id) || { ...row, state: 'executing' });
    }
    if (selected.kind === 'edit') return { note: `O pedido ${row.number} foi invalidado antes de qualquer execução. O dono pediu uma alteração: ${userSaid(message)}. Proponha novamente a ferramenta ${row.name} com os argumentos corrigidos, a partir destes dados: ${JSON.stringify(row.args)}. Outros pedidos continuam pendentes. Não execute a versão antiga.` };
    return { text: textosConfirmacao(row.language).canceledOne(row.label), attachments: [] };
  }
  if (viaReaction && !button && !isReactionConfirmable(row.name)) return proposalList([row], textosConfirmacao(row.language).textOnlyOne);
  let prepared, adapter;
  try {
    ({prepared,adapter} = await prepareRow(session,row,resolveTool));
  } catch {
    await session.close(row, 'invalidated', inputId);
    return { text: textosConfirmacao(row.language).notExecuted(row.label), attachments: [] };
  }
  const claim = await session.store.claim(session.scope, row.id, row.fingerprint, inputId);
  if (!claim) { await session.refresh(); return terminalConfirmation(session.rows.find(r => r.id === row.id) || { ...row, state: 'uncertain' }); }
  let timer;
  try {
    timer = setInterval(() => { void session.store.heartbeat(session.scope, claim).catch(() => {}); }, heartbeatMs);
    timer.unref?.();
    // Durable claim precedes the side effect. A crash after this point never
    // authorizes retry; completed receipts are replayed without executing.
    const rawResult = await prepared.run(prepared.args);
    const text = renderConfirmed(row, rawResult);
    const attachments = adapter.confirmedAttachments?.() || [];
    const result = { text, rawResult: rawResult ?? null, attachments };
    const evidence = actionEvidenceFor(row.name, row.args, rawResult);
    if (!await session.store.finish(session.scope, claim, result, evidence?.state === 'unknown' ? 'uncertain' : 'completed')) throw Error('Result not recorded');
    await session.refresh();
    // The SQL receipt is already final. A continuation queue failure must not
    // relabel that effect as uncertain; the durable recovery will retry enqueue.
    await afterComplete(session.rows.find(r => r.id === row.id)).catch(() => {});
    return { text, attachments, executed: true };
  } catch {
    const text = textosConfirmacao(row.language).uncertain(row.label);
    await session.store.finish(session.scope, claim, { text }, 'uncertain').catch(() => {});
    await session.refresh();
    return { text, attachments: [] };
  } finally { if (timer) clearInterval(timer); }
}
