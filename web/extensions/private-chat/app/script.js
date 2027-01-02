// Private chat: the switch in Settings and the menu item, both as the server recorded.
function showPrivateChat(state) {
  E('privateChatBox').classList.toggle('hidden', !state.available);
  E('privateChatChk').checked = !!state.enabled;
  for (const id of ['privateChatNav', 'privateChatOpen']) E(id).classList.toggle('hidden', !state.enabled);
}
ganchosDoApp.aoEntrar.push(async () => {
  const r = await api('api/private-chat');
  if (r && typeof r.enabled === 'boolean') showPrivateChat(r);
});
E('privateChatChk').onchange = async (e) => {
  const r = await api('api/private-chat', { enabled: e.target.checked });
  if (r && typeof r.enabled === 'boolean') showPrivateChat(r);
  else { e.target.checked = !e.target.checked; if (r && r.error) alert(r.error); }
};
