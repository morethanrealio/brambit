// "Awaiting reply" mode of the busca_email routine (email_search.awaitingReply).
// The platform opens each conversation the query found and keeps it only when
// the last message is not the owner's. Read or unread makes no difference: a
// conversation stays pending until the owner sends a reply in it. The decision
// comes from provider data (Gmail's SENT label; Outlook's Sent Items folder or
// the owner's own address), never from the model.
//
// Pure functions: no network here. email-search-runtime.mjs fetches the
// conversations and hands them over.

const header = (msg, name) => (msg.payload?.headers || []).find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value || '';
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

// What a conversation turns into: `pending` (goes to the list), `answered` (the
// owner had the last word) or `empty` (nothing left to judge: only drafts or
// deleted messages). `answered` keeps subject and sender so a later run can say
// which pending conversations were answered since.
function verdict(messages, isMine, toItem) {
  if (!messages.length) return { status: 'empty' };
  const last = messages.at(-1);
  if (isMine(last)) return { status: 'answered', item: toItem(messages.findLast((m) => !isMine(m)) || last, last) };
  // Waiting since the first message after the owner's last one (the whole
  // conversation when the owner never wrote in it).
  const lastMine = messages.findLastIndex(isMine);
  return { status: 'pending', item: toItem(last, messages[lastMine + 1]), ownerReplied: lastMine >= 0 };
}

// Gmail: threads.get with format=metadata. SENT marks what this account sent,
// aliases included. Drafts are not replies: a conversation with a reply still in
// draft is pending, and says so.
const GMAIL_GONE = ['TRASH', 'SPAM'];
export function pendingFromGmailThread(thread) {
  const labels = (m) => m.labelIds || [];
  const alive = (thread?.messages || []).filter((m) => !labels(m).some((l) => GMAIL_GONE.includes(l)));
  const draft = alive.some((m) => labels(m).includes('DRAFT'));
  const messages = alive.filter((m) => !labels(m).includes('DRAFT'))
    .sort((a, b) => Number(a.internalDate || 0) - Number(b.internalDate || 0));
  const v = verdict(messages, (m) => labels(m).includes('SENT'), (m, since) => ({
    id: m.id, threadId: thread.id,
    from: header(m, 'From'), to: header(m, 'To'), cc: header(m, 'Cc'), subject: header(m, 'Subject'), date: header(m, 'Date'),
    ts: Number(m.internalDate || 0), waitingSince: Number(since.internalDate || 0),
    snippet: clip(m.snippet, 300), body: '', links: [],
    unread: labels(m).includes('UNREAD'), attachments: [],
    link: `https://mail.google.com/mail/#all/${thread.id}`,
  }));
  if (v.item) Object.assign(v.item, { messages: messages.length, ownerReplied: !!v.ownerReplied, draft });
  return v;
}

// Outlook: the messages of one conversationId. `owner` = { sentFolderId,
// goneFolderIds, addresses } read once per run.
const address = (r) => String(r?.emailAddress?.address || '').toLowerCase();
const person = (r) => (r?.emailAddress ? `${r.emailAddress.name || ''} <${r.emailAddress.address || ''}>`.trim() : '');
export function pendingFromGraphConversation(conversationId, list, owner) {
  const alive = (list || []).filter((m) => !(owner.goneFolderIds || []).includes(m.parentFolderId));
  const draft = alive.some((m) => m.isDraft);
  const when = (m) => Date.parse(m.receivedDateTime || m.sentDateTime || '') || 0;
  const messages = alive.filter((m) => !m.isDraft).sort((a, b) => when(a) - when(b));
  const isMine = (m) => (!!owner.sentFolderId && m.parentFolderId === owner.sentFolderId)
    || (owner.addresses || []).includes(address(m.from));
  const v = verdict(messages, isMine, (m, since) => ({
    id: m.id, threadId: conversationId,
    from: person(m.from), to: (m.toRecipients || []).map(person).join(', '), cc: (m.ccRecipients || []).map(person).join(', '),
    subject: m.subject || '', date: m.receivedDateTime || '',
    ts: when(m), waitingSince: when(since),
    snippet: clip(m.bodyPreview, 300), body: '', links: [],
    unread: m.isRead === false, attachments: [],
    link: m.webLink || '',
  }));
  if (v.item) Object.assign(v.item, { messages: messages.length, ownerReplied: !!v.ownerReplied, draft });
  return v;
}

// Collects verdicts into the run's result fields: pending items (most recent
// first), and how many conversations were examined and left out as answered.
//
// `reported` = { since, threads } is what an earlier run already told the owner
// (threads: conversation id -> id of its last message then). With it each
// pending item is marked `change`: 'new' (not in that report), 'updated' (a
// message arrived since) or 'kept' (as reported), and `answeredSince` lists the
// reported conversations the owner answered meanwhile.
export function collectPending(verdicts, reported = null) {
  const items = verdicts.filter((v) => v?.status === 'pending').map((v) => v.item).sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const answered = verdicts.filter((v) => v?.status === 'answered').map((v) => v.item);
  const pending = { examined: verdicts.filter(Boolean).length, answered };
  if (reported) {
    const seen = reported.threads || {};
    for (const m of items) m.change = !Object.hasOwn(seen, m.threadId) ? 'new' : seen[m.threadId] === m.id ? 'kept' : 'updated';
    Object.assign(pending, { since: reported.since, answeredSince: answered.filter((m) => Object.hasOwn(seen, m.threadId)) });
  }
  return { items, pending };
}

// What a run leaves for the next one: conversation id -> id of its last message.
export const pendingSnapshot = (items) => Object.fromEntries(items.map((m) => [m.threadId, m.id]));

const DAY = 86400000;
// "since 3 days ago" for the model, computed here so it does no date arithmetic.
export function waitingLabel(waitingSince, now = new Date()) {
  if (!waitingSince) return '';
  const days = Math.floor((now.getTime() - waitingSince) / DAY);
  if (days <= 0) return 'waiting for less than a day';
  return `waiting for ${days} day${days === 1 ? '' : 's'}`;
}
