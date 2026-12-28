// The arguments of an edit of a routine, before the card or the write: the
// routine is found, and a new task text is only accepted from a model that has
// just read the current one.
//
// `o_que_fazer` replaces the whole text, and the model used to write it from a
// 120-character excerpt: asked to shorten a routine, it dropped every rule it
// had never seen, and the person only noticed on the next deliveries. Showing
// the text in listar_rotinas is not enough: some edits come without listing
// first, and a long result is collapsed along the turn. So the first call with
// a new text returns the current one and changes nothing, and the next call,
// in the same turn, goes through.
import { routineConfirmationSnapshot } from './confirmation-bindings.mjs';

const currentText = (title, text) => `the task text of the routine "${title}" has not been read in this turn, and o_que_fazer replaces the WHOLE text. This is the current text, for you to edit (do not carry it out now):
"""
${text}
"""
Call editar_rotina again with the complete new text (and any other field you had passed): make only the change the owner asked for and keep every other rule, example and detail above.`;

// `locate(args)` finds the routine: { row } or { err }. One of these per turn:
// it remembers, by routine, the text it has already returned.
export function routineEditTarget(locate) {
  const read = new Map();
  return async (args = {}) => {
    const { row, err } = await locate(args);
    if (err) return { erro: err };
    const text = String(row.prompt ?? '').trim();
    const next = String(args.o_que_fazer ?? '').trim();
    if (next && text && next !== text && read.get(row.id) !== text) {
      read.set(row.id, text);
      return { erro: currentText(row.title, text) };
    }
    return { args: { ...args, id: row.id, expected: routineConfirmationSnapshot(row) } };
  };
}
