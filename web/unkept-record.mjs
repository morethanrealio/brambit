// The reply says "anotei" and the turn has no record of it (2026-11-30: "Registrei a
// correção no log", with nothing written). Before the sentence is cut
// (action-evidence.mjs), the model gets one short run to record what it said. The
// reply itself is not rewritten and the person sees none of this: what the run
// writes is the proof that keeps the sentence. Without it the sentence gives way to
// the reason the run gave, or is cut.
import { runAgent as agentLoop } from '../core-proto/core.mjs';

// Only what stays in the person's own account. A message, an e-mail or anything that
// reaches somebody else is never sent because a sentence said so, nor is a memory
// page rewritten.
const TOOLS = {
  memory: ['memoria_listar', 'memoria_ler', 'memoria_buscar', 'memoria_anotar', 'memoria_atualizar',
    'registrar_evento', 'consultar_evento', 'listar_trackers', 'note_routine_adjustment', 'jornada_anotar'],
  list: ['consultar_listas', 'criar_lista', 'editar_lista'],
  reminder: ['listar_lembretes', 'criar_lembrete', 'editar_lembrete', 'cancelar_lembrete'],
};
const READS = /^(?:listar|consultar)_|^memoria_(?:listar|ler|buscar)$/;

const request = claims => `(System check, not a message from the person. Your reply above was not delivered yet. It says you recorded something, and no tool of this turn recorded it:
${claims.map(c => `- ${JSON.stringify(c.sentence.trim().slice(0, 400))}`).join('\n')}
If the sentence tells the person that you kept something for them (a fact in memory, a dated record, an item in a list, a reminder), do it now with the tools you have here, with exactly what this conversation says. Record only what is quoted above: your earlier replies are not part of this check, even when they also say that you recorded something.
For memory go straight to memoria_anotar, which recognizes a fact it already has. Before a dated record, a list item or a reminder, look if it is already there, and do not create it twice.
When a value, date or time that it needs was never said, do not make it up: record nothing. Record nothing either when the sentence is part of a story, of an example or of a text you wrote for the person, when it quotes or reports what someone else, another system or another tool did, or when it is about a file.
The rest of your reply goes out as it is: do not rewrite it. At the end, the first word of your answer is always one of these four, and the first three come alone: OK if you recorded it, ALREADY if you looked and it is already there, OTHER if the sentence is a story, an example, a text, a quote, a report or about a file, CANNOT: if it was not possible, even when a tool already said why. After CANNOT: write one or two short sentences that the person will read in place of the quoted one, in the language of your reply: what was not recorded, the reason, and what you can do instead or what is missing. Write nothing after them. This check never sends a message or an e-mail, and it does not show whether you can: about one, say only that it was not sent yet and ask if you should send it.)`;
// The word may come after a sentence ("Falta o horário. CANNOT: ..."), and another one
// may follow the reason ("... me diga o horário. OK"): the person reads neither.
function verdict(answer) {
  const word = answer.match(/\b(?:OK|ALREADY|OTHER|CANNOT)\b/)?.[0];
  if (word !== 'CANNOT') return { word };
  const reason = answer.split(/\bCANNOT\b[\s:.*—–-]*/)[1].split(/(?<=[.!?…)"*])\s+\W*(?:OK|ALREADY|OTHER)\b/)[0].replace(/\s+/g, ' ').trim();
  return { word, reason: reason.length <= 500 ? reason.replace(/^./u, c => c.toUpperCase()) : '' };
}

// claims: actionJournal.unproven(text). Returns the history of the turn, with what was
// recorded placed before the reply, or the same history when nothing was. settle tells
// the journal what the check found (action-evidence.mjs).
export async function recordWhatWasSaid(claims, { provider, tools, system, messages, messagesForModel, transformToolResult, usages, countTools, settle, where = '', runAgent = agentLoop }) {
  // "Anotado: marcar o exame amanhã" does not say where: any of the three places may be it.
  const names = new Set(claims.flatMap(c => c.loose ? Object.values(TOOLS).flat() : TOOLS[c.family] || []));
  const defs = names.size ? tools.defs.filter(d => names.has(d.name)) : [];
  if (!defs.some(d => !READS.test(d.name))) { settle?.('not_a_record'); return messages; }
  const offered = new Set(defs.map(d => d.name)), counts = {};
  let result = null, outcome = 'nothing_recorded';
  try {
    result = await runAgent({
      provider, system, messagesForModel, transformToolResult, history: messages, userInput: request(claims),
      maxSteps: 4, salvage: false,
      tools: { defs, providerFallbackSafe: name => tools.providerFallbackSafe(name),
        run: (name, args) => offered.has(name) ? tools.run(name, args) : `ERRO: "${name}" is not available in this check. Nothing was done.` },
      onEvent: ev => { if (ev?.type === 'tool_call' && offered.has(ev.name)) counts[ev.name] = (counts[ev.name] || 0) + 1; },
    });
    usages?.push(...(result.usages || []));
  } catch (e) { outcome = 'error'; console.error('[unkept_record]', e?.message ?? e); }
  if (Object.keys(counts).length) countTools?.(counts)?.catch?.(e => console.error('[toolcalls]', e?.message ?? e));
  const wrote = Object.keys(counts).filter(n => !READS.test(n)), { word, reason } = verdict(String(result?.text || ''));
  // Its word alone does not prove a record: it must have looked, here or before the reply.
  const looked = () => Object.keys(counts).length
    || messages.slice(messages.findLastIndex(m => m.role === 'user') + 1).some(m => m.toolCalls?.some(c => offered.has(c.name)));
  if (wrote.length) outcome = 'called';
  else if (word === 'ALREADY' && looked()) outcome = 'already_there';
  else if (word === 'OTHER') outcome = 'not_a_record';
  settle?.(outcome, reason);
  console.log(`[unkept_record] ${where} claims=${claims.length} outcome=${outcome} answer=${word || '-'} tools=${Object.keys(counts).join(',') || '-'}`);
  if (!result || !wrote.length) return messages;
  // Only the calls stay in the history. The request and the words around it do not: the
  // person never saw them, and the next turn should read a record followed by its reply.
  const calls = result.messages.slice(messages.length + 1).filter(m => m.role === 'tool' || m.toolCalls?.length)
    .map(m => m.toolCalls ? { ...m, content: '' } : m);
  const reply = messages.findLastIndex(m => m.role === 'assistant' && !m.toolCalls?.length);
  return reply < 0 ? messages : [...messages.slice(0, reply), ...calls, ...messages.slice(reply)];
}
