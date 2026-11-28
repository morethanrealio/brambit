// The panel's WhatsApp item (extensions/public-support/wa-panel.mjs), drawn inside
// /public-support as a panel template: message templates for the installation's number.
// The page loads this script and calls mount(box, ctx); ctx.api({query, body}) talks to
// the server side. Texts come from the page's wa_campaigns area (data-i18n-texts), all
// keys starting with wa_. Everything is put on the page as text, never as HTML.
(function () {
  var LANGUAGES = ['pt_BR', 'en_US', 'es_ES', 'es_MX', 'es_AR', 'en_GB', 'pt_PT'];
  var CATEGORIES = ['MARKETING', 'UTILITY'];
  var STATUSES = ['APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED', 'IN_APPEAL'];
  var ERRORS = ['name_invalid', 'language_invalid', 'category_invalid', 'body_invalid', 'variables_invalid', 'examples_invalid', 'footer_invalid', 'button_invalid',
    'name_taken', 'too_many', 'account_missing'];
  var BODY_MAX = 1024, POLL_MS = 30000;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function button(cls, text, onClick) {
    var b = el('button', cls, text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  }
  function field(parent, labelText, input) {
    var l = el('label', null, labelText);
    l.appendChild(input);
    parent.appendChild(l);
    return input;
  }
  function select(values, labelOf) {
    var s = el('select');
    values.forEach(function (v) { var o = el('option', null, labelOf ? labelOf(v) : v); o.value = v; s.appendChild(o); });
    return s;
  }
  function input(max) {
    var i = el('input'); i.type = 'text'; if (max) i.maxLength = max;
    return i;
  }
  // The numbers of the body's variables, in the order they first appear (as wa-templates.mjs).
  function variablesOf(body) {
    var seen = [], re = /\{\{\s*(\d+)\s*\}\}/g, m;
    while ((m = re.exec(body))) if (seen.indexOf(Number(m[1])) < 0) seen.push(Number(m[1]));
    return seen;
  }
  function render(body, values) {
    return body.replace(/\{\{\s*(\d+)\s*\}\}/g, function (whole, n) { return values[Number(n) - 1] || whole; });
  }

  function mount(box, ctx) {
    var t = window.pageText, lang = document.documentElement.lang || undefined;
    var when = function (iso) { return new Date(iso).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' }); };
    var statusText = function (s) { return STATUSES.indexOf(s) >= 0 ? t('wa_status_' + s.toLowerCase()) : s; };
    var errorText = function (e) {
      if (e && e.code === 'meta_refused') return t('wa_error_meta_refused', { detail: (e.body && e.body.detail) || '' });
      return e && ERRORS.indexOf(e.code) >= 0 ? t('wa_error_' + e.code) : t('wa_error_generic');
    };
    var state = { ready: false, templates: [] }, timer = null;

    box.textContent = '';
    box.appendChild(el('h2', null, t('wa_templates_title')));
    box.appendChild(el('p', 'nota', t('wa_templates_lead')));
    var notice = el('div'), list = el('div'), formBox = el('div');
    box.appendChild(notice); box.appendChild(list); box.appendChild(formBox);

    function preview(tpl, values) {
      var b = el('div', 'bolha assistant', render(tpl.body, values));
      if (tpl.footer) b.appendChild(el('span', 'hora', tpl.footer));
      if (tpl.buttonText) b.appendChild(el('span', 'hora', '[ ' + tpl.buttonText + ' ] ' + (tpl.buttonUrl || '')));
      return b;
    }

    function drawList() {
      list.textContent = '';
      if (!state.templates.length) { list.appendChild(el('p', 'vazio', t('wa_templates_none'))); return; }
      var table = el('table', 'mtable'), head = el('tr'), body = el('tbody');
      [t('wa_col_name'), t('wa_col_language'), t('wa_col_category'), t('wa_col_status'), t('wa_col_created'), ''].forEach(function (h) {
        head.appendChild(el('th', null, h));
      });
      state.templates.forEach(function (tpl) {
        var tr = el('tr'), name = el('td', null, tpl.name), detail = el('tr', 'off'), cell = el('td');
        name.setAttribute('translate', 'no');
        tr.appendChild(name);
        tr.appendChild(el('td', null, tpl.language));
        tr.appendChild(el('td', null, t('wa_category_' + String(tpl.category).toLowerCase())));
        var st = el('td'); st.appendChild(el('span', 'tag' + (tpl.status === 'REJECTED' || tpl.status === 'DISABLED' ? ' blq' : tpl.status === 'APPROVED' ? '' : ' held'), statusText(tpl.status)));
        tr.appendChild(st);
        tr.appendChild(el('td', null, when(tpl.createdAt) + (tpl.createdBy ? ' · ' + tpl.createdBy : '')));
        var acts = el('td');
        acts.appendChild(button('btn ghost', t('wa_template_view'), function () { detail.classList.toggle('off'); }));
        if (ctx.canEdit) {
          acts.appendChild(document.createTextNode(' '));
          acts.appendChild(button('btn danger', t('wa_template_delete'), function () {
            if (!window.confirm(t('wa_template_delete_confirm', { name: tpl.name }))) return;
            ctx.api({ query: { op: 'template-delete' }, body: JSON.stringify({ id: tpl.id }) }).then(load).catch(function (e) { window.alert(errorText(e)); });
          }));
        }
        tr.appendChild(acts);
        cell.colSpan = 6;
        if (tpl.status === 'REJECTED' && tpl.rejectedReason) cell.appendChild(el('div', 'msg err', t('wa_template_rejected', { reason: tpl.rejectedReason })));
        var conv = el('div', 'conversa'); conv.appendChild(preview(tpl, tpl.examples)); cell.appendChild(conv);
        detail.appendChild(cell);
        body.appendChild(tr); body.appendChild(detail);
      });
      var thead = el('thead'); thead.appendChild(head);
      table.appendChild(thead); table.appendChild(body);
      list.appendChild(table);
    }

    function drawForm() {
      formBox.textContent = '';
      if (!ctx.canEdit || !state.ready) return;
      formBox.appendChild(el('h3', null, t('wa_template_new')));
      var row = el('div', 'row'), a = el('div'), b = el('div'), c = el('div');
      row.appendChild(a); row.appendChild(b); row.appendChild(c);
      var name = field(a, t('wa_field_name'), input(60));
      name.placeholder = 'order_update'; name.setAttribute('translate', 'no');
      var language = field(b, t('wa_field_language'), select(LANGUAGES));
      var category = field(c, t('wa_field_category'), select(CATEGORIES, function (v) { return t('wa_category_' + v.toLowerCase()); }));
      formBox.appendChild(row);
      formBox.appendChild(el('p', 'nota', t('wa_field_name_help')));
      var body = el('textarea'); body.maxLength = BODY_MAX;
      field(formBox, t('wa_field_body'), body);
      var count = el('p', 'nota'), examples = el('div');
      formBox.appendChild(count);
      formBox.appendChild(el('p', 'nota', t('wa_field_body_help')));
      formBox.appendChild(examples);
      var footer = field(formBox, t('wa_field_footer'), input(60));
      var row2 = el('div', 'row'), d = el('div'), e2 = el('div');
      row2.appendChild(d); row2.appendChild(e2);
      var buttonText = field(d, t('wa_field_button_text'), input(25));
      var buttonUrl = field(e2, t('wa_field_button_url'), input(2000));
      buttonUrl.placeholder = 'https://';
      formBox.appendChild(row2);
      formBox.appendChild(el('h3', null, t('wa_preview')));
      var conv = el('div', 'conversa'); formBox.appendChild(conv);
      var values = {}, exampleInputs = [];
      var read = function () {
        return { name: name.value.trim(), language: language.value, category: category.value, body: body.value,
          examples: exampleInputs.map(function (i) { return i.value; }), footer: footer.value, buttonText: buttonText.value, buttonUrl: buttonUrl.value };
      };
      var redraw = function () {
        var vars = variablesOf(body.value).sort(function (x, y) { return x - y; });
        exampleInputs.forEach(function (i) { values[i.dataset.n] = i.value; });
        examples.textContent = ''; exampleInputs = [];
        vars.forEach(function (n) {
          var i = input(200); i.dataset.n = n; i.value = values[n] || '';
          i.addEventListener('input', show);
          exampleInputs.push(field(examples, t('wa_field_example', { n: n }), i));
        });
        show();
      };
      var show = function () {
        count.textContent = t('wa_body_count', { used: body.value.length, max: BODY_MAX });
        conv.textContent = '';
        var v = read(), sample = [];
        exampleInputs.forEach(function (i) { sample[Number(i.dataset.n) - 1] = i.value; });
        if (v.body.trim()) conv.appendChild(preview(v, sample));
      };
      body.addEventListener('input', redraw);
      [footer, buttonText, buttonUrl].forEach(function (i) { i.addEventListener('input', show); });
      var acts = el('div', 'acoes'), msg = el('div', 'msg');
      var send = button('btn primary', t('wa_template_send'), function () {
        send.disabled = true; msg.className = 'msg'; msg.textContent = t('wa_template_sending');
        ctx.api({ query: { op: 'template-create' }, body: JSON.stringify(read()) }).then(function () {
          return load().then(function () { notice.appendChild(el('div', 'msg ok', t('wa_template_sent'))); });
        }).catch(function (e) { msg.className = 'msg err'; msg.textContent = errorText(e); send.disabled = false; });
      });
      acts.appendChild(send);
      formBox.appendChild(acts); formBox.appendChild(msg);
      redraw();
    }

    function draw() {
      notice.textContent = '';
      if (!state.ready) notice.appendChild(el('div', 'warn', t('wa_account_missing')));
      drawList(); drawForm();
    }
    // The list alone, so a status that changed shows without clearing a form being filled.
    function refresh() {
      if (!box.isConnected) { clearInterval(timer); return; }
      if (box.classList.contains('off') || !state.templates.some(function (x) { return x.status === 'PENDING' || x.status === 'IN_APPEAL'; })) return;
      ctx.api({ query: { op: 'templates' } }).then(function (j) { state.templates = j.templates || []; drawList(); }).catch(function () {});
    }
    function load() {
      return ctx.api({ query: { op: 'templates' } }).then(function (j) {
        state = { ready: !!j.ready, templates: j.templates || [] };
        draw();
      });
    }
    list.appendChild(el('div', 'msg', t('wa_loading')));
    load().catch(function () { list.textContent = ''; list.appendChild(el('div', 'msg err', t('wa_error_generic'))); });
    timer = setInterval(refresh, POLL_MS);
  }

  window.publicSupportTemplates = window.publicSupportTemplates || {};
  window.publicSupportTemplates['wa-campaigns'] = { mount: mount };
})();
