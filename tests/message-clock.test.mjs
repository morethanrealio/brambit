import assert from 'node:assert/strict';
import test from 'node:test';
import { runAgent, ToolRegistry } from '../core-proto/core.mjs';
import { messageClock, stampMessages } from '../web/message-clock.mjs';

test('the model reads when each message was written and the conversation keeps only the words', async () => {
  const at = (iso) => ({ at: iso });
  const history = [
    { role: 'user', content: 'Before the dates' }, { role: 'assistant', content: 'Undated reply' },
    // 23:30 on the 3rd in São Paulo, already the 4th in UTC.
    { role: 'user', content: 'I woke up at 7 today', ...at('2026-12-04T02:30:00.000Z') },
    { role: 'assistant', content: '', toolCalls: [{ id: 't', name: 'note', args: {} }] },
    { role: 'tool', toolCallId: 't', name: 'note', content: 'ok' },
    { role: 'assistant', content: 'Noted', ...at('2026-12-04T02:30:00.000Z') },
    { role: 'assistant', content: '⏰ Reminder: stretch', ...at('2026-12-04T11:00:00.000Z') },
  ];
  const before = structuredClone(history);
  const seen = [];
  const clock = messageClock({ timeZone: 'America/Sao_Paulo', locale: 'en-US', startedAt: new Date('2026-12-04T11:18:00.000Z') });
  const { messages } = await runAgent({ tools: new ToolRegistry(), history, userInput: 'So how was today?', messagesForModel: clock.forModel,
    provider: { name: 'fake', complete: async ({ messages: sent }) => { seen.push(...structuredClone(sent)); return { stop: 'end', text: 'Fine' }; } } });
  assert.equal(clock.now, 'Friday, December 4, 2026 at 8:18 AM');
  assert.deepEqual(seen.slice(0, 2), before.slice(0, 2));
  assert.equal(seen[2].content, 'I woke up at 7 today\n\n(System context: this message is from Thursday, December 3, 2026 at 11:30 PM.)');
  // Nothing in the assistant's own messages: it would copy the pattern into its replies.
  assert.deepEqual(seen.slice(3, 7), before.slice(3));
  assert.equal(seen[7].content, 'So how was today?\n\n(System context: your message "⏰ Reminder: stretch" above was sent later than the one before it, on Friday, December 4, 2026 at 8:00 AM.)');
  assert.deepEqual(messages, [...before, { role: 'user', content: 'So how was today?' }, { role: 'assistant', content: 'Fine' }]);
  const saved = clock.stamp(messages, history.length);
  assert.deepEqual(saved.slice(0, 7), before);
  // Read again in the next turn, the same messages go to the model with the same words: the cached prefix holds.
  const next = messageClock({ timeZone: 'America/Sao_Paulo', locale: 'en-US' }).forModel(saved);
  assert.deepEqual(next.slice(0, 7), seen.slice(0, 7));
  assert.match(next[7].content, /this message is from Friday, December 4, 2026 at 8:18 AM; your message "⏰ Reminder: stretch" above/);
});

test('only what was said is dated, once', () => {
  const at = new Date('2026-12-04T11:18:00.000Z');
  const call = { role: 'assistant', content: '', toolCalls: [{ id: 't', name: 'n', args: {} }] }, result = { role: 'tool', toolCallId: 't', name: 'n', content: 'ok' };
  assert.deepEqual(stampMessages([call, result], 0, at), [call, result]);
  const [first] = stampMessages([{ role: 'user', content: 'x' }], 0, at);
  assert.deepEqual(stampMessages([first], 0, new Date()), [first]);
});
