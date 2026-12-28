// When each message of a conversation was written.
//
// The history keeps the instant beside the message (`at`), never inside its text: the
// words that tell the date to the model are added only on the way to it, so what is
// saved, shown and quoted stays as the person wrote it. A message saved before this
// existed has no `at` and goes to the model as it always did.

const isSpeech = (m) => (m?.role === 'user' || m?.role === 'assistant') && !m.toolCalls?.length;

const opening = (text) => {
  const line = String(text || '').trim().split('\n')[0];
  return JSON.stringify(line.length > 60 ? `${line.slice(0, 60)}…` : line);
};

// Marks what is new in a conversation, from index `from` on. One instant per turn: the
// reply shares it with the message it answers, and that is how a message the assistant
// sent on its own (a reminder, a routine, a notice) is told apart from a reply.
export function stampMessages(messages, from = 0, at = new Date()) {
  return messages.map((m, i) => (i < from || m?.at || !isSpeech(m) ? m : { ...m, at: at.toISOString() }));
}

export function messageClock({ timeZone, locale, startedAt = new Date() } = {}) {
  const say = (at) => new Date(at).toLocaleString(locale || 'pt-BR', { timeZone, dateStyle: 'full', timeStyle: 'short' });
  return {
    now: say(startedAt),
    stamp: (messages, from) => stampMessages(messages, from, startedAt),
    // The copy the model reads. Dates go only in messages of the person: a date inside
    // the assistant's own messages is a pattern the model would repeat in its replies.
    // What the assistant sent on its own is dated in the person's next message, by its first
    // words: without them the model took the date of the message above it.
    forModel(messages) {
      let turn, alone = [];
      return messages.map((m) => {
        if (!isSpeech(m)) return m;
        if (m.role === 'assistant') {
          if (m.at && m.at !== turn) alone.push(m);
          return m;
        }
        const notes = [];
        if (m.at) notes.push(`this message is from ${say(m.at)}`);
        for (const sent of alone) notes.push(`your message ${opening(sent.content)} above was sent later than the one before it, on ${say(sent.at)}`);
        turn = m.at; alone = [];
        return notes.length ? { ...m, content: `${m.content || ''}\n\n(System context: ${notes.join('; ')}.)` } : m;
      });
    },
    // "2026-12-03 Thu", for a line kept out of its message.
    day(at) {
      const d = new Date(at);
      return `${d.toLocaleDateString('en-CA', { timeZone })} ${d.toLocaleDateString('en-US', { timeZone, weekday: 'short' })}`;
    },
  };
}
