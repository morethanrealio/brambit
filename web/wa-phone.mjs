// A WhatsApp number as the ways it may be written. Numbers are digits with the country
// code (E.164 without the '+'), as the `from` Meta sends. In Brazil, Meta sometimes sends
// a mobile number WITHOUT its ninth digit, so a number someone registered with it has to
// match one that comes without it, and the other way round.
export function waPhoneVariants(phone) {
  const p = String(phone || '');
  const out = new Set([p]);
  if (p.startsWith('55')) {
    if (p.length === 13) out.add(p.slice(0, 4) + p.slice(5));            // without the 9
    else if (p.length === 12) out.add(p.slice(0, 4) + '9' + p.slice(4)); // with the 9
  }
  return [...out];
}
