// The private chat's screen. The protocol is in session.js; the conversation lives
// in this tab's sessionStorage and leaves it only encrypted.
import { createPrivateSession } from './session.js';

const E = (id) => document.getElementById(id);
const t = window.pageText;
const KEY = 'private-chat';
const INSTRUCTIONS = {
  role: 'system',
  content: 'You are a private assistant. Reply in the language the person writes in, in plain text without Markdown. You only see this conversation: you have no memory of others, no internet access and no tools. Say so when a request needs them, and never pretend to have done something.',
};

let messages = [];
try { messages = JSON.parse(sessionStorage.getItem(KEY) || '[]'); } catch { /* starts empty */ }
const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify(messages)); } catch { /* stays on screen only */ } };

// Loaded when the page opens: 1.7 MB, kept by the browser after the first time.
const session = import('./near-e2ee-0.6.0.js')
  .then((sdk) => createPrivateSession({ sdk, base: `${location.origin}/api/private-chat` }));
session.catch(() => { /* reported by whoever awaits it */ });

function seal(state, text) { E('seal').dataset.state = state; E('seal').textContent = text; }
function problem(text) { E('error').textContent = text || ''; E('error').hidden = !text; if (text) E('error').scrollIntoView({ block: 'end' }); }

function bubble(role, text) {
  const el = document.createElement('div');
  el.className = `m ${role}`;
  el.textContent = text;
  E('messages').append(el);
  return el;
}
function draw() {
  E('messages').textContent = '';
  for (const m of messages) bubble(m.role, m.content);
  E('about').hidden = messages.length > 0;
  E('clear').hidden = !messages.length;
  toEnd();
}
const toEnd = () => { E('scroll').scrollTop = E('scroll').scrollHeight; };

function explain(error) {
  if (error?.status === 401) { location.replace('/login?mode=sign-in'); return ''; }
  console.error('[private-chat]', error, error?.cause || '');
  if (error?.code === 'evidence') return t('errors.evidence');
  if (error?.code === 'server' && error.text) return error.text;
  if (error?.code === 'reply') return t('errors.reply');
  return t('errors.network');
}

async function verify() {
  seal('checking', t('seal.checking'));
  try {
    await (await session).verify();
    seal('ok', t('seal.ok'));
  } catch (error) { seal('failed', t('seal.failed')); throw error; }
}

let running = null;
async function send(text) {
  problem('');
  messages.push({ role: 'user', content: text });
  draw();
  const answer = bubble('assistant', t('writing'));
  answer.classList.add('note');
  toEnd();
  running = new AbortController();
  E('send').hidden = true; E('stop').hidden = false;
  let soFar = '';
  const show = (reply) => {
    const follow = E('scroll').scrollHeight - E('scroll').scrollTop - E('scroll').clientHeight < 80;
    soFar = reply;
    answer.classList.remove('note');
    answer.textContent = reply;
    if (follow) toEnd();
  };
  try {
    await verify();
    const { text: reply, cut } = await (await session).send([INSTRUCTIONS, ...messages], { onText: show, signal: running.signal });
    if (cut) problem(t('errors.cut'));
    else if (!reply) problem(t('errors.reply'));
  } catch (error) {
    if (!running.signal.aborted) problem(explain(error));
  }
  running = null;
  E('send').hidden = false; E('stop').hidden = true;
  if (soFar) messages.push({ role: 'assistant', content: soFar });
  else { // nothing came: the message goes back to the box
    messages.pop();
    if (!E('text').value) E('text').value = text;
  }
  save();
  draw();
  E('text').focus();
}

E('form').onsubmit = (e) => {
  e.preventDefault();
  const text = E('text').value.trim();
  if (!text || running) return;
  E('text').value = '';
  E('text').style.height = '';
  send(text);
};
E('text').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); E('form').requestSubmit(); }
};
E('text').oninput = () => { E('text').style.height = ''; E('text').style.height = `${Math.min(E('text').scrollHeight + 2, 200)}px`; };
E('stop').onclick = () => running?.abort();
E('clear').onclick = () => { if (running) return; messages = []; save(); problem(''); draw(); E('text').focus(); };

draw();
verify().catch((error) => problem(explain(error)));
