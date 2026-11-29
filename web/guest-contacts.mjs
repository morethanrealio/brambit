// Contacts without an account: a message on the installation's WhatsApp number
// from a number no account has linked. The core only keeps the slot; an
// extension answers it (public support, extensions.mjs). With nobody
// registered, the WhatsApp channel keeps its default (the sign-in message).
//
// register({whatsapp: {atende, turno}}, owner): one answerer per installation,
// since the number is a single one. A second one fails at boot.
// whatsapp: what the channel (whatsapp.mjs, `publico`) calls. atende() → whether
// someone answers now; turno({endereco, mensagem, imagens?}) → the reply.
// The answerer may also answer extra numbers of its own: numbers() → their phone
// number ids, number(id) → { phoneId, token } or null; atende(id) and
// turno({..., numero: id}) then speak of that number, and unavailableReply(id) is
// what its sender reads while nobody answers.
export function createGuestContacts() {
  let answerer = null;
  return {
    register({ whatsapp }, owner) {
      if (answerer) throw new Error(`Contacts without an account are already answered by ${answerer.owner}; ${owner} can't answer them too`);
      if (typeof whatsapp?.atende !== 'function' || typeof whatsapp?.turno !== 'function') throw new Error(`${owner}: whatsapp needs atende() and turno()`);
      answerer = { owner, whatsapp };
    },
    whatsapp: {
      atende: async (number) => !!answerer && !!(await answerer.whatsapp.atende(number)),
      turno: (args) => answerer.whatsapp.turno(args),
      numbers: () => answerer?.whatsapp.numbers?.() ?? [],
      number: (id) => answerer?.whatsapp.number?.(id) ?? null,
      unavailableReply: (number) => (number ? answerer?.whatsapp.unavailableReply?.(number) ?? null : null),
    },
  };
}
