// Private chat (private-chat.mjs has the whole picture): each person turns it on
// in Settings, and it lives in its own page, /private-chat.
//
// An extension (extensions.mjs): a plugin object that ships with Brambit. Without
// VENICE_API_KEY nothing of it shows.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { S } from '../../db.mjs';
import { SEGUE } from '../../routes.mjs';
import { createPrivateChatStore, privateChatSchema, registerPrivateChat, veniceConfig } from './private-chat.mjs';

const folder = (name) => path.join(path.dirname(fileURLToPath(import.meta.url)), name);
const SDK_FILE = '/private-chat/near-e2ee-0.6.0.js';

export default {
  nome: 'private-chat',
  esquema: async ({ pool, S }) => { await pool.query(privateChatSchema(S)); },
  publico: [folder('public')],
  app: [folder('app')],
  ligar({ rotas, send, fail, sendHtml, tooManyRequests, getCreditStatus, recordUsages, pool }) {
    const store = createPrivateChatStore({ pool, S });
    registerPrivateChat(rotas, { store, send, fail, tooManyRequests, getCreditStatus, recordUsages });
    rotas.registrar('GET', '/private-chat', async (req, res, url, ctx) => {
      const user = await ctx.currentUser();
      const to = !user ? '/login?mode=sign-in' : veniceConfig() && await store.enabled(user.id) ? null : '/';
      if (to) { res.writeHead(302, { location: to }); return res.end(); }
      return sendHtml(res, path.join(folder('public'), 'private-chat.html'), 200, await ctx.idiomaDaPagina());
    });
    // 1.7 MB that only changes together with its name.
    rotas.registrar('GET', SDK_FILE, async (req, res) => { res.setHeader('cache-control', 'public, max-age=31536000, immutable'); return SEGUE; });
  },
};
