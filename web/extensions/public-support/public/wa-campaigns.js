// The panel's WhatsApp item (extensions/public-support/wa-panel.mjs), drawn inside
// /public-support as a panel template: message templates for the installation's number,
// the lists of who a campaign goes to, the campaigns and the extra numbers the assistant
// answers, one tab each, and the automations where a plugin offers a trigger for them.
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
  var LIST_ERRORS = ['name_invalid', 'file_invalid', 'source_invalid', 'filter_invalid', 'list_empty', 'too_many_numbers', 'too_many', 'name_taken', 'source_failed', 'too_large'];
  var UPLOAD = 'upload';
  // A filter with more options than this shows a search over them.
  var OPTIONS_SEARCH_FROM = 12;
  // How long the list form waits after a click before asking how many it takes.
  var COUNT_WAIT_MS = 400;
  var CAMPAIGN_ERRORS = ['name_invalid', 'template_invalid', 'list_invalid', 'variables_invalid', 'template_not_approved', 'name_taken', 'campaign_active', 'too_many', 'campaign_state',
    'number_invalid', 'number_account'];
  var CAMPAIGN_STATUSES = ['running', 'paused', 'done', 'cancelled'];
  var PAUSE_REASONS = ['manual', 'refused', 'failures', 'uncertain', 'delivery_failures', 'number_gone'];
  var REPORT = ['queued', 'sent', 'delivered', 'read', 'replied', 'failed', 'skipped', 'simulated', 'unknown'];
  var KINDS = ['first_name', 'text'];
  var CAMPAIGN_POLL_MS = 5000, campaignsTimer = null;
  var NUMBER_ERRORS = ['label_invalid', 'phone_id_invalid', 'account_invalid', 'token_invalid', 'own_number', 'too_many', 'number_taken', 'label_taken'];
  // An automation shares these with a campaign: the texts are the campaign's.
  var SHARED_ERRORS = ['template_invalid', 'variables_invalid', 'template_not_approved', 'number_invalid', 'number_account'];
  var AUTOMATION_ERRORS = ['trigger_invalid', 'hour_invalid', 'trigger_taken', 'trigger_failed', 'automation_state'];
  var SHARED_PAUSES = ['manual', 'refused', 'failures', 'uncertain'], AUTOMATION_PAUSES = ['delivery_failures', 'number_gone', 'too_many'];
  var HOURS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];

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
  // A text as the search compares it: no accents, no capitals.
  // A whole number as people read it: +55 11 99999-0000 for Brazil, +<digits> otherwise.
  function phoneText(d) {
    d = String(d || '');
    var br = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(d);
    return br ? '+55 ' + br[1] + ' ' + br[2] + '-' + br[3] : (d ? '+' + d : '');
  }
  function fold(s) { return String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); }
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

  function mountTemplates(box, ctx) {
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
      if (box.offsetParent === null || !state.templates.some(function (x) { return x.status === 'PENDING' || x.status === 'IN_APPEAL'; })) return;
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

  // A file's text. A spreadsheet program may save in the old Windows encoding: when the
  // text does not read as UTF-8, it is read again as that.
  function readFile(file) {
    var as = function (encoding) {
      return new Promise(function (ok, fail) {
        var r = new FileReader();
        r.onload = function () { ok(String(r.result)); }; r.onerror = function () { fail(r.error); };
        r.readAsText(file, encoding);
      });
    };
    return as('utf-8').then(function (text) { return text.indexOf('\uFFFD') >= 0 ? as('windows-1252') : text; });
  }

  function mountLists(box, ctx) {
    var t = window.pageText, lang = document.documentElement.lang || undefined;
    var when = function (iso) { return new Date(iso).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' }); };
    var count = function (n) { return Number(n || 0).toLocaleString(lang); };
    var errorText = function (e) {
      var b = (e && e.body) || {};
      return e && LIST_ERRORS.indexOf(e.code) >= 0 ? t('wa_list_error_' + e.code, { invalid: count(b.invalid), max: count(b.max) }) : t('wa_error_generic');
    };
    var sourceText = function (l) { return l.source === UPLOAD ? t('wa_list_source_upload') : (l.sourceLabel || l.source); };
    var state = { lists: [], sources: [], localNumbers: false };

    box.appendChild(el('h2', null, t('wa_lists_title')));
    box.appendChild(el('p', 'nota', t('wa_lists_lead')));
    var notice = el('div'), list = el('div'), formBox = el('div');
    box.appendChild(notice); box.appendChild(list); box.appendChild(formBox);

    function drawList() {
      list.textContent = '';
      if (!state.lists.length) { list.appendChild(el('p', 'vazio', t('wa_lists_none'))); return; }
      var table = el('table', 'mtable'), head = el('tr'), body = el('tbody');
      [t('wa_col_name'), t('wa_col_source'), t('wa_col_numbers'), t('wa_col_created'), ''].forEach(function (h) { head.appendChild(el('th', null, h)); });
      state.lists.forEach(function (l) {
        var tr = el('tr'), detail = el('tr', 'off'), cell = el('td'), loaded = false;
        tr.appendChild(el('td', null, l.name));
        tr.appendChild(el('td', null, sourceText(l)));
        tr.appendChild(el('td', null, count(l.total)));
        tr.appendChild(el('td', null, when(l.createdAt) + (l.createdBy ? ' · ' + l.createdBy : '')));
        var acts = el('td');
        acts.appendChild(button('btn ghost', t('wa_template_view'), function () {
          if (ctx.canEdit) { openPeople(l); return; }
          detail.classList.toggle('off');
          if (loaded) return;
          loaded = true;
          ctx.api({ query: { op: 'list', id: l.id } }).then(function (j) {
            cell.appendChild(el('p', 'nota', t('wa_list_sample')));
            var sample = el('p', null, (j.sample || []).join('  '));
            sample.setAttribute('translate', 'no');
            cell.appendChild(sample);
          }).catch(function () { loaded = false; });
        }));
        if (ctx.canEdit) {
          acts.appendChild(document.createTextNode(' '));
          acts.appendChild(button('btn danger', t('wa_template_delete'), function () {
            if (!window.confirm(t('wa_list_delete_confirm', { name: l.name }))) return;
            ctx.api({ query: { op: 'list-delete' }, body: JSON.stringify({ id: l.id }) }).then(load).catch(function (e) { window.alert(errorText(e)); });
          }));
        }
        tr.appendChild(acts);
        cell.colSpan = 5;
        cell.appendChild(el('p', 'nota', t('wa_list_counts', { total: count(l.total), invalid: count(l.invalid), repeated: count(l.repeated) })));
        detail.appendChild(cell);
        body.appendChild(tr); body.appendChild(detail);
      });
      var thead = el('thead'); thead.appendChild(head);
      table.appendChild(thead); table.appendChild(body);
      list.appendChild(table);
    }

    // An owner or admin opens the list whole, name and number, page by page, in a window over the page.
    function openPeople(l) {
      var dialog = el('dialog', 'wa-people'), shown = el('div'), pager = el('div', 'wa-people-pager'), page = 1;
      dialog.appendChild(el('h3', null, l.name));
      dialog.appendChild(el('p', 'nota', t('wa_list_counts', { total: count(l.total), invalid: count(l.invalid), repeated: count(l.repeated) })));
      dialog.appendChild(shown); dialog.appendChild(pager);
      var close = button('btn ghost', t('wa_list_people_close'), function () { dialog.close(); });
      dialog.appendChild(close);
      dialog.addEventListener('close', function () { dialog.remove(); });
      document.body.appendChild(dialog);
      dialog.showModal();
      function go(n) {
        ctx.api({ query: { op: 'list-members' }, body: JSON.stringify({ id: l.id, page: n }) }).then(function (j) {
          page = j.page;
          shown.textContent = '';
          var table = el('table', 'mtable log'), head = el('tr'), body = el('tbody'), thead = el('thead');
          ['#', t('wa_list_people_name'), t('wa_list_people_phone')].forEach(function (h) { head.appendChild(el('th', null, h)); });
          (j.members || []).forEach(function (m, i) {
            var tr = el('tr');
            tr.appendChild(el('td', null, String((j.page - 1) * j.size + i + 1)));
            tr.appendChild(el('td', null, m.name || ''));
            var ph = el('td', null, phoneText(m.phone)); ph.setAttribute('translate', 'no');
            tr.appendChild(ph);
            body.appendChild(tr);
          });
          thead.appendChild(head); table.appendChild(thead); table.appendChild(body);
          shown.appendChild(table);
          pager.textContent = '';
          if (j.pages > 1) {
            var prev = button('btn ghost', t('wa_list_people_prev'), function () { go(page - 1); });
            var next = button('btn ghost', t('wa_list_people_next'), function () { go(page + 1); });
            prev.disabled = page <= 1; next.disabled = page >= j.pages;
            pager.appendChild(prev); pager.appendChild(el('span', 'nota', t('wa_list_people_page', { page: count(page), pages: count(j.pages) }))); pager.appendChild(next);
          }
        }).catch(function (e) { shown.textContent = ''; shown.appendChild(el('div', 'msg err', errorText(e))); });
      }
      go(1);
    }

    function drawForm() {
      formBox.textContent = '';
      if (!ctx.canEdit) return;
      formBox.appendChild(el('h3', null, t('wa_list_new')));
      var row = el('div', 'row'), a = el('div'), b = el('div');
      row.appendChild(a); row.appendChild(b);
      var name = field(a, t('wa_list_field_name'), input(80));
      var source = field(b, t('wa_list_field_source'), select([UPLOAD].concat(state.sources.map(function (s) { return s.id; })), function (id) {
        var s = state.sources.filter(function (x) { return x.id === id; })[0];
        return s ? s.label : t('wa_list_source_upload');
      }));
      formBox.appendChild(row);
      var pick = el('div'); formBox.appendChild(pick);
      var file = null, boxes = [], filters = [];
      // c.show(n) writes the box's count again (null = none).
      var check = function (parent, g) {
        var l = el('label', 'check'), c = el('input'), label = document.createTextNode('');
        c.type = 'checkbox'; c.value = g.id;
        c.show = function (n) { label.textContent = n == null ? g.label : t('wa_list_segment_count', { label: g.label, count: count(n) }); };
        c.show(g.count);
        l.appendChild(c); l.appendChild(label);
        parent.appendChild(l);
        return c;
      };
      // One of the source's filters on the form → {id, read, marks?}: read() gives what was
      // filled in, undefined when left empty, null when it is not a value the filter takes;
      // marks are an options filter's boxes.
      var drawFilter = function (f) {
        if (f.kind === 'options') {
          pick.appendChild(el('label', null, f.label));
          var many = el('div', 'wa-options'), marks = f.options.map(function (o) { return check(many, o); });
          // A long one gets a search: it hides what does not have every word typed, never
          // what is ticked.
          if (f.options.length > OPTIONS_SEARCH_FROM) {
            var find = input(60), names = f.options.map(function (o) { return fold(o.label); });
            find.placeholder = t('wa_list_filter_search');
            find.setAttribute('aria-label', t('wa_list_filter_search_in', { filter: f.label }));
            find.addEventListener('input', function () {
              var words = fold(find.value).split(/\s+/).filter(Boolean);
              marks.forEach(function (c, i) { c.parentNode.classList.toggle('hidden', !c.checked && words.some(function (w) { return names[i].indexOf(w) < 0; })); });
            });
            pick.appendChild(find);
          }
          pick.appendChild(many);
          return { id: f.id, marks: marks, read: function () { var ids = marks.filter(function (c) { return c.checked; }).map(function (c) { return c.value; }); return ids.length ? ids : undefined; } };
        }
        if (f.kind === 'number') {
          var n = el('input'); n.type = 'number'; n.min = f.min; n.max = f.max; n.step = 1; n.inputMode = 'numeric';
          field(pick, f.label, n);
          return { id: f.id, read: function () {
            if (!n.value.trim()) return n.validity && n.validity.badInput ? null : undefined;
            var v = Number(n.value);
            return Math.floor(v) === v && v >= f.min && v <= f.max ? v : null;
          } };
        }
        pick.appendChild(el('label', null, f.label));
        var days = el('div', 'row'), from = el('input'), to = el('input');
        from.type = 'date'; to.type = 'date';
        from.setAttribute('aria-label', t('wa_list_filter_from', { filter: f.label })); to.setAttribute('aria-label', t('wa_list_filter_to', { filter: f.label }));
        [from, to].forEach(function (d) { var c = el('div'); c.appendChild(d); days.appendChild(c); });
        pick.appendChild(days);
        return { id: f.id, read: function () {
          if (!from.value && !to.value) return undefined;
          return from.value && to.value && from.value <= to.value ? { from: from.value, to: to.value } : null;
        } };
      };
      // How many the choices take, asked again a moment after each change (only when the plugin
      // answers counts): the line above the button, and each box's own count. A filter not
      // filled in well yet is left out; an answer that comes after a newer question is dropped.
      var total = el('p', 'msg'), asked = 0, wait = null, sourceNow = null;
      var recount = function () {
        clearTimeout(wait);
        if (!state.counts || !sourceNow) { total.textContent = ''; return; }
        wait = setTimeout(function () {
          var s = sourceNow, n = ++asked, chosen = {};
          var segments = boxes.filter(function (c) { return c.checked; }).map(function (c) { return c.value; });
          filters.forEach(function (f) { var v = f.read(); if (v != null) chosen[f.id] = v; });
          ctx.api({ query: { op: 'list-count', q: JSON.stringify({ source: s.id, segments: segments, filters: chosen }) } }).then(function (j) {
            if (n !== asked || s !== sourceNow) return;
            boxes.forEach(function (c) { if (j.segments && j.segments[c.value] != null) c.show(j.segments[c.value]); });
            filters.forEach(function (f) {
              var got = (j.options && j.options[f.id]) || {};
              (f.marks || []).forEach(function (c) { if (got[c.value] != null) c.show(got[c.value]); });
            });
            total.textContent = segments.length && j.total != null ? t('wa_list_count_total', { count: count(j.total) }) : '';
          }).catch(function () { if (n === asked) total.textContent = ''; });
        }, COUNT_WAIT_MS);
      };
      pick.addEventListener('change', function (e) { if (e.target.type !== 'text') recount(); });
      var drawSource = function () {
        pick.textContent = ''; file = null; boxes = []; filters = [];
        var s = state.sources.filter(function (x) { return x.id === source.value; })[0];
        sourceNow = s || null; recount();
        if (!s) {
          file = el('input'); file.type = 'file'; file.accept = '.csv,.txt,text/csv,text/plain';
          field(pick, t('wa_list_field_file'), file);
          pick.appendChild(el('p', 'nota', t('wa_list_file_help') + (state.localNumbers ? '' : ' ' + t('wa_list_file_help_code'))));
          return;
        }
        pick.appendChild(el('label', null, t('wa_list_field_segments')));
        s.segments.forEach(function (g) { boxes.push(check(pick, g)); });
        if (!(s.filters || []).length) return;
        pick.appendChild(el('p', 'nota', t('wa_list_filters_help')));
        filters = s.filters.map(drawFilter);
        recount();
      };
      source.addEventListener('change', drawSource);
      var acts = el('div', 'acoes'), msg = el('div', 'msg');
      var fail = function (text) { msg.className = 'msg err'; msg.textContent = text; send.disabled = false; };
      var send = button('btn primary', t('wa_list_create'), function () {
        var body = { name: name.value.trim(), source: source.value };
        if (file && !(file.files && file.files[0])) return fail(t('wa_list_error_file_invalid'));
        var chosen = {}, wrong = false;
        filters.forEach(function (f) { var v = f.read(); if (v === null) wrong = true; else if (v !== undefined) chosen[f.id] = v; });
        if (wrong) return fail(t('wa_list_error_filter_invalid'));
        if (Object.keys(chosen).length) body.filters = chosen;
        send.disabled = true; msg.className = 'msg'; msg.textContent = t('wa_list_creating');
        (file ? readFile(file.files[0]).then(function (text) { body.text = text; })
          : Promise.resolve().then(function () { body.segments = boxes.filter(function (c) { return c.checked; }).map(function (c) { return c.value; }); }))
          .then(function () { return ctx.api({ query: { op: 'list-create' }, body: JSON.stringify(body) }); })
          .then(function (j) {
            return load().then(function () {
              notice.appendChild(el('div', 'msg ok', t('wa_list_created', { total: count(j.list.total), invalid: count(j.list.invalid), repeated: count(j.list.repeated) })));
            });
          }).catch(function (e) { fail(errorText(e)); });
      });
      acts.appendChild(send);
      formBox.appendChild(total); formBox.appendChild(acts); formBox.appendChild(msg);
      drawSource();
    }

    function load() {
      return ctx.api({ query: { op: 'lists' } }).then(function (j) {
        state.lists = j.lists || [];
        notice.textContent = '';
        drawList(); drawForm();
      });
    }
    list.appendChild(el('div', 'msg', t('wa_loading')));
    // The plugin's sources may take a moment (its own records): the form waits for them, the list does not.
    ctx.api({ query: { op: 'list-sources' } }).then(function (j) { state.sources = j.sources || []; state.localNumbers = !!j.localNumbers; state.counts = !!j.counts; }).catch(function () {})
      .then(load).catch(function () { list.textContent = ''; list.appendChild(el('div', 'msg err', t('wa_error_generic'))); });
  }

  // Drawn again each time its tab opens: the templates and lists it offers may have changed.
  function mountCampaigns(box, ctx) {
    var t = window.pageText, lang = document.documentElement.lang || undefined;
    var when = function (iso) { return new Date(iso).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' }); };
    var count = function (n) { return Number(n || 0).toLocaleString(lang); };
    var errorText = function (e) { return e && CAMPAIGN_ERRORS.indexOf(e.code) >= 0 ? t('wa_campaign_error_' + e.code) : t('wa_error_generic'); };
    var active = function (c) { return c.status === 'running' || c.status === 'paused'; };
    var state = { campaigns: [], live: false, templates: [], lists: [], senders: { numbers: [], sources: {} } }, open = {}, reports = {}, busy = false;

    clearInterval(campaignsTimer);
    box.textContent = '';
    box.appendChild(el('h2', null, t('wa_campaigns_title')));
    box.appendChild(el('p', 'nota', t('wa_campaigns_lead')));
    var mode = el('div'), notice = el('div'), list = el('div'), formBox = el('div');
    box.appendChild(mode); box.appendChild(notice); box.appendChild(list); box.appendChild(formBox);

    function bubble(body, footer, values) {
      var conv = el('div', 'conversa'), b = el('div', 'bolha assistant', render(body, values));
      if (footer) b.appendChild(el('span', 'hora', footer));
      conv.appendChild(b);
      return conv;
    }

    function drawReport(cell, c) {
      var r = reports[c.id];
      cell.textContent = '';
      if (c.status === 'paused' && PAUSE_REASONS.indexOf(c.pauseReason) >= 0) cell.appendChild(el('div', 'msg err', t('wa_campaign_paused_' + c.pauseReason, { detail: c.pauseDetail || '' }).trim()));
      if (c.numberLabel) cell.appendChild(el('p', 'nota', t('wa_report_number', { number: c.numberLabel })));
      if (!r) { cell.appendChild(el('div', 'msg', t('wa_loading'))); return; }
      var table = el('table', 'mtable'), body = el('tbody');
      REPORT.forEach(function (k) {
        if ((k === 'simulated' || k === 'unknown') && !r[k]) return;
        var tr = el('tr');
        tr.appendChild(el('td', null, t('wa_report_' + k)));
        tr.appendChild(el('td', null, count(r[k]) + (k === 'skipped' && r.skipped
          ? ' (' + t('wa_report_skipped_detail', { stopped: count(r.stopped + r.blocked), repeated: count(r.repeated), cancelled: count(r.cancelled) }) + ')' : '')));
        body.appendChild(tr);
      });
      table.appendChild(body); cell.appendChild(table);
      if (r.reasons && r.reasons.length) {
        cell.appendChild(el('p', 'nota', t('wa_report_reasons')));
        r.reasons.forEach(function (x) {
          cell.appendChild(el('p', null, x.code == null ? t('wa_report_reason_unreadable', { count: count(x.count) }) : t('wa_report_reason', { count: count(x.count), title: x.title || '', code: x.code })));
        });
      }
      cell.appendChild(el('p', 'nota', t('wa_report_message')));
      cell.appendChild(bubble(c.body, null, c.variables.map(function (v) { return v.kind === 'first_name' ? '[' + v.value + ']' : v.value; })));
    }

    function act(op, c) {
      return function () {
        if (op === 'cancel' && !window.confirm(t('wa_campaign_cancel_confirm', { name: c.name }))) return;
        ctx.api({ query: { op: 'campaign-' + op }, body: JSON.stringify({ id: c.id }) }).catch(function (e) { window.alert(errorText(e)); }).then(refresh);
      };
    }

    function drawList() {
      list.textContent = '';
      if (!state.campaigns.length) { list.appendChild(el('p', 'vazio', t('wa_campaigns_none'))); return; }
      var table = el('table', 'mtable'), head = el('tr'), body = el('tbody');
      [t('wa_col_name'), t('wa_col_template'), t('wa_col_list'), t('wa_col_status'), t('wa_col_progress'), t('wa_col_created'), ''].forEach(function (h) { head.appendChild(el('th', null, h)); });
      state.campaigns.forEach(function (c) {
        var tr = el('tr'), detail = el('tr', open[c.id] ? null : 'off'), cell = el('td'), tpl = el('td', null, c.templateName);
        tpl.setAttribute('translate', 'no');
        tr.appendChild(el('td', null, c.name));
        tr.appendChild(tpl);
        tr.appendChild(el('td', null, c.listName));
        var st = el('td');
        st.appendChild(el('span', 'tag' + (c.status === 'paused' ? ' blq' : c.status === 'running' ? ' held' : ''), CAMPAIGN_STATUSES.indexOf(c.status) >= 0 ? t('wa_campaign_status_' + c.status) : c.status));
        if (!c.live) { st.appendChild(document.createTextNode(' ')); st.appendChild(el('span', 'tag held', t('wa_campaign_test_tag'))); }
        tr.appendChild(st);
        tr.appendChild(el('td', null, t('wa_campaign_progress', { handled: count(c.handled), total: count(c.total) })));
        tr.appendChild(el('td', null, when(c.createdAt) + (c.createdBy ? ' · ' + c.createdBy : '')));
        var acts = el('td');
        acts.appendChild(button('btn ghost', t('wa_template_view'), function () {
          open[c.id] = !open[c.id];
          detail.classList.toggle('off', !open[c.id]);
          if (open[c.id]) report(c.id).then(function () { drawReport(cell, c); });
        }));
        if (ctx.canEdit && active(c)) {
          acts.appendChild(document.createTextNode(' '));
          acts.appendChild(c.status === 'running' ? button('btn ghost', t('wa_campaign_pause'), act('pause', c)) : button('btn primary', t('wa_campaign_resume'), act('resume', c)));
          acts.appendChild(document.createTextNode(' '));
          acts.appendChild(button('btn danger', t('wa_campaign_cancel'), act('cancel', c)));
        }
        tr.appendChild(acts);
        cell.colSpan = 7;
        if (open[c.id]) drawReport(cell, c);
        detail.appendChild(cell);
        body.appendChild(tr); body.appendChild(detail);
      });
      var thead = el('thead'); thead.appendChild(head);
      table.appendChild(thead); table.appendChild(body);
      list.appendChild(table);
    }

    function drawForm() {
      formBox.textContent = '';
      if (!ctx.canEdit) return;
      formBox.appendChild(el('h3', null, t('wa_campaign_new')));
      if (state.campaigns.some(active)) { formBox.appendChild(el('p', 'vazio', t('wa_campaign_one_at_a_time'))); return; }
      var approved = state.templates.filter(function (x) { return x.status === 'APPROVED'; });
      if (!approved.length || !state.lists.length) { formBox.appendChild(el('p', 'vazio', t('wa_campaign_needs'))); return; }
      var row = el('div', 'row'), a = el('div'), b = el('div'), c = el('div');
      row.appendChild(a); row.appendChild(b); row.appendChild(c);
      var name = field(a, t('wa_campaign_field_name'), input(80));
      var template = field(b, t('wa_campaign_field_template'), select(approved.map(function (x) { return x.id; }), function (id) {
        var x = approved.filter(function (y) { return y.id === id; })[0];
        return x.name + ' · ' + x.language;
      }));
      template.setAttribute('translate', 'no');
      var chosenList = field(c, t('wa_campaign_field_list'), select(state.lists.map(function (x) { return x.id; }), function (id) {
        var x = state.lists.filter(function (y) { return y.id === id; })[0];
        return t('wa_list_segment_count', { label: x.name, count: count(x.total) });
      }));
      // With extra numbers: the one the campaign leaves through, starting from the one the
      // list's source was given ('' = the installation's).
      var extras = state.senders.numbers, number = null;
      var numberLabel = function (id) { return id ? extras.filter(function (n) { return n.id === id; })[0].label : t('wa_number_main'); };
      if (extras.length) {
        var d = el('div');
        row.appendChild(d);
        number = field(d, t('wa_campaign_field_number'), select([''].concat(extras.map(function (n) { return n.id; })), numberLabel));
        var suggest = function () {
          var x = state.lists.filter(function (y) { return y.id === chosenList.value; })[0];
          number.value = (x && state.senders.sources[x.source]) || '';
        };
        chosenList.addEventListener('change', suggest);
        suggest();
      }
      formBox.appendChild(row);
      var vars = el('div'), acts = el('div', 'acoes'), msg = el('div', 'msg'), review = el('div'), pairs = [];
      formBox.appendChild(vars);
      var clear = function () { review.textContent = ''; msg.className = 'msg'; msg.textContent = ''; };
      var chosen = function () { return approved.filter(function (x) { return x.id === template.value; })[0]; };
      var drawVariables = function () {
        vars.textContent = ''; pairs = [];
        variablesOf(chosen().body).sort(function (x, y) { return x - y; }).forEach(function (n) {
          var r = el('div', 'row'), k = el('div'), v = el('div');
          r.appendChild(k); r.appendChild(v);
          var kind = field(k, t('wa_campaign_variable', { n: n }), select(KINDS, function (x) { return t('wa_campaign_kind_' + x); }));
          var label = el('label'), value = input(200);
          var relabel = function () { label.textContent = t('wa_campaign_value_' + kind.value); label.appendChild(value); };
          kind.value = n === 1 ? 'first_name' : 'text';
          relabel(); v.appendChild(label);
          kind.addEventListener('change', function () { relabel(); clear(); });
          value.addEventListener('input', clear);
          vars.appendChild(r);
          pairs.push({ kind: kind, value: value });
        });
        clear();
      };
      template.addEventListener('change', drawVariables);
      [name, chosenList].concat(number ? [number] : []).forEach(function (i) { i.addEventListener('input', clear); });
      var read = function () {
        return { name: name.value.trim(), templateId: template.value, listId: chosenList.value, numberId: (number && number.value) || null,
          variables: pairs.map(function (p) { return { kind: p.kind.value, value: p.value.value.trim() }; }) };
      };
      var fail = function (text) { msg.className = 'msg err'; msg.textContent = text; };
      acts.appendChild(button('btn primary', t('wa_campaign_review'), function () {
        var f = read();
        clear();
        if (!f.name) return fail(t('wa_campaign_error_name_invalid'));
        if (f.variables.some(function (v) { return !v.value; })) return fail(t('wa_campaign_error_variables_invalid'));
        var query = { op: 'campaign-preview', waTemplate: f.templateId, list: f.listId };
        if (f.numberId) query.number = f.numberId;
        ctx.api({ query: query }).then(function (p) { drawReview(f, p); }).catch(function (e) { fail(errorText(e)); });
      }));
      // What will happen, in numbers, and the message as someone without a name in the list reads it.
      var drawReview = function (f, p) {
        var total = p.list.total;
        review.textContent = '';
        review.appendChild(el('h3', null, t('wa_review_title')));
        review.appendChild(el('p', null, t('wa_review_total', { total: count(total), list: p.list.name })));
        if (extras.length) review.appendChild(el('p', null, t('wa_review_number', { number: p.number ? p.number.label : t('wa_number_main') })));
        if (p.stopped) review.appendChild(el('p', null, t('wa_review_stopped', { stopped: count(p.stopped) })));
        if (f.variables.some(function (v) { return v.kind === 'first_name'; })) review.appendChild(el('p', null, t('wa_review_named', { named: count(p.named), total: count(total) })));
        review.appendChild(el('div', 'warn', p.live ? t('wa_review_live', { count: count(total - p.stopped) }) : t('wa_review_test', { test: count(p.test), rest: count(total - p.test) })));
        review.appendChild(el('p', 'nota', t('wa_review_example')));
        review.appendChild(bubble(p.template.body, p.template.footer, f.variables.map(function (v) { return v.value; })));
        var go = el('div', 'acoes'), start = button('btn primary', t('wa_campaign_start'), function () {
          if (!window.confirm(t('wa_campaign_start_confirm', { name: f.name, total: count(total) }))) return;
          start.disabled = true; msg.className = 'msg'; msg.textContent = t('wa_campaign_starting');
          ctx.api({ query: { op: 'campaign-create' }, body: JSON.stringify(f) }).then(function (j) {
            open[j.campaign.id] = true;
            return load().then(function () { notice.appendChild(el('div', 'msg ok', t('wa_campaign_started'))); });
          }).catch(function (e) { start.disabled = false; fail(errorText(e)); });
        });
        go.appendChild(start); review.appendChild(go);
      };
      formBox.appendChild(acts); formBox.appendChild(review); formBox.appendChild(msg);
      drawVariables();
    }

    function report(id) {
      return ctx.api({ query: { op: 'campaign', id: id } }).then(function (j) { reports[id] = j.report; }).catch(function () {});
    }
    // The campaigns and the reports that are open, then the list in one go.
    function campaigns() {
      return ctx.api({ query: { op: 'campaigns' } }).then(function (j) {
        var was = state.campaigns.some(active);
        state.campaigns = j.campaigns || []; state.live = !!j.live;
        return Promise.all(state.campaigns.filter(function (c) { return open[c.id]; }).map(function (c) { return report(c.id); })).then(function () { return was; });
      });
    }
    // The list alone, unless a campaign started or ended: then the form changes too.
    function refresh() {
      if (busy) return Promise.resolve();
      busy = true;
      return campaigns().then(function (was) {
        drawList();
        if (was !== state.campaigns.some(active)) drawForm();
      }).catch(function () {}).then(function () { busy = false; });
    }
    function load() {
      return campaigns().then(function () {
        notice.textContent = ''; mode.textContent = '';
        if (!state.live) mode.appendChild(el('div', 'warn', t('wa_campaigns_test_mode')));
        drawList(); drawForm();
      });
    }
    list.appendChild(el('div', 'msg', t('wa_loading')));
    Promise.all([ctx.api({ query: { op: 'templates' } }), ctx.api({ query: { op: 'lists' } }),
      ctx.api({ query: { op: 'campaign-senders' } }).catch(function () { return {}; })]).then(function (j) {
      state.templates = j[0].templates || []; state.lists = j[1].lists || [];
      state.senders = { numbers: (j[2] && j[2].numbers) || [], sources: (j[2] && j[2].sources) || {} };
      return load();
    }).catch(function () { list.textContent = ''; list.appendChild(el('div', 'msg err', t('wa_error_generic'))); });
    campaignsTimer = setInterval(function () {
      if (!box.isConnected) { clearInterval(campaignsTimer); return; }
      // Whenever the tab is on screen: what was delivered and read comes in while no campaign runs too.
      if (box.offsetParent !== null && !document.hidden) refresh();
    }, CAMPAIGN_POLL_MS);
  }

  // The extra numbers this assistant answers (wa-numbers.mjs). A number's token is typed
  // here and never comes back: the list says only whether the number has one of its own.
  // With extra numbers and list sources of a plugin's, each source is given its number.
  function mountNumbers(box, ctx) {
    var t = window.pageText, lang = document.documentElement.lang || undefined;
    var when = function (iso) { return new Date(iso).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' }); };
    var errorText = function (e) {
      if (e && e.code === 'meta_refused') return t('wa_number_error_meta_refused', { detail: (e.body && e.body.detail) || '' });
      return e && NUMBER_ERRORS.indexOf(e.code) >= 0 ? t('wa_number_error_' + e.code) : t('wa_error_generic');
    };
    var state = { numbers: [], sources: [] };

    box.appendChild(el('h2', null, t('wa_numbers_title')));
    box.appendChild(el('p', 'nota', t('wa_numbers_lead')));
    var notice = el('div'), list = el('div'), sourcesBox = el('div'), formBox = el('div');
    box.appendChild(notice); box.appendChild(list); box.appendChild(sourcesBox); box.appendChild(formBox);

    function drawList() {
      list.textContent = '';
      if (!state.numbers.length) { list.appendChild(el('p', 'vazio', t('wa_numbers_none'))); return; }
      var table = el('table', 'mtable'), head = el('tr'), body = el('tbody');
      [t('wa_col_name'), t('wa_numbers_col_number'), t('wa_number_field_phone_id'), t('wa_numbers_col_account'), t('wa_numbers_col_token'), t('wa_col_created'), ''].forEach(function (h) { head.appendChild(el('th', null, h)); });
      state.numbers.forEach(function (n) {
        var tr = el('tr');
        tr.appendChild(el('td', null, n.label));
        var number = el('td', null, (n.display || '') + (n.verifiedName ? ' · ' + n.verifiedName : ''));
        number.setAttribute('translate', 'no');
        tr.appendChild(number);
        tr.appendChild(el('td', null, n.phoneId));
        tr.appendChild(el('td', null, n.accountId || ''));
        tr.appendChild(el('td', null, t(n.ownToken ? 'wa_numbers_token_own' : 'wa_numbers_token_installation')));
        tr.appendChild(el('td', null, when(n.createdAt) + (n.createdBy ? ' · ' + n.createdBy : '')));
        var acts = el('td');
        if (ctx.canEdit) {
          acts.appendChild(button('btn danger', t('wa_template_delete'), function () {
            if (!window.confirm(t('wa_number_delete_confirm', { name: n.label }))) return;
            ctx.api({ query: { op: 'number-delete' }, body: JSON.stringify({ id: n.id }) }).then(load).catch(function (e) { window.alert(errorText(e)); });
          }));
        }
        tr.appendChild(acts);
        body.appendChild(tr);
      });
      var thead = el('thead'); thead.appendChild(head);
      table.appendChild(thead); table.appendChild(body);
      list.appendChild(table);
    }

    function drawSources() {
      sourcesBox.textContent = '';
      if (!state.numbers.length || !state.sources.length) return;
      sourcesBox.appendChild(el('h3', null, t('wa_number_sources_title')));
      sourcesBox.appendChild(el('p', 'nota', t('wa_number_sources_lead')));
      var table = el('table', 'mtable'), head = el('tr'), body = el('tbody'), msg = el('div', 'msg');
      [t('wa_col_source'), t('wa_numbers_col_number')].forEach(function (h) { head.appendChild(el('th', null, h)); });
      var labelOf = function (id) { return id ? state.numbers.filter(function (n) { return n.id === id; })[0].label : t('wa_number_main'); };
      state.sources.forEach(function (s) {
        var tr = el('tr'), cell = el('td'), pick = select([''].concat(state.numbers.map(function (n) { return n.id; })), labelOf);
        pick.value = s.numberId || '';
        pick.disabled = !ctx.canEdit;
        pick.setAttribute('aria-label', s.label);
        pick.addEventListener('change', function () {
          msg.className = 'msg'; msg.textContent = '';
          ctx.api({ query: { op: 'number-source-set' }, body: JSON.stringify({ source: s.id, numberId: pick.value || null }) }).then(function () {
            s.numberId = pick.value || null;
            msg.className = 'msg ok'; msg.textContent = t('wa_number_source_saved', { source: s.label, number: labelOf(s.numberId) });
          }).catch(function (e) { pick.value = s.numberId || ''; msg.className = 'msg err'; msg.textContent = errorText(e); });
        });
        tr.appendChild(el('td', null, s.label));
        cell.appendChild(pick); tr.appendChild(cell);
        body.appendChild(tr);
      });
      var thead = el('thead'); thead.appendChild(head);
      table.appendChild(thead); table.appendChild(body);
      sourcesBox.appendChild(table); sourcesBox.appendChild(msg);
    }

    function drawForm() {
      formBox.textContent = '';
      if (!ctx.canEdit) return;
      formBox.appendChild(el('h3', null, t('wa_number_new')));
      var row = el('div', 'row'), a = el('div'), b = el('div');
      row.appendChild(a); row.appendChild(b);
      var label = field(a, t('wa_number_field_label'), input(40));
      a.appendChild(el('p', 'nota', t('wa_number_field_label_help')));
      var phoneId = field(b, t('wa_number_field_phone_id'), input(30));
      phoneId.inputMode = 'numeric';
      b.appendChild(el('p', 'nota', t('wa_number_field_phone_id_help')));
      formBox.appendChild(row);
      var row2 = el('div', 'row'), c = el('div'), d = el('div');
      row2.appendChild(c); row2.appendChild(d);
      var accountId = field(c, t('wa_number_field_account'), input(30));
      accountId.inputMode = 'numeric';
      var token = field(d, t('wa_number_field_token'), input(1000));
      token.type = 'password'; token.autocomplete = 'new-password';
      d.appendChild(el('p', 'nota', t('wa_number_field_token_help')));
      formBox.appendChild(row2);
      var acts = el('div', 'acoes'), msg = el('div', 'msg');
      var send = button('btn primary', t('wa_number_create'), function () {
        send.disabled = true; msg.className = 'msg'; msg.textContent = t('wa_number_creating');
        ctx.api({ query: { op: 'number-create' }, body: JSON.stringify({ label: label.value, phoneId: phoneId.value, accountId: accountId.value, token: token.value }) }).then(function (j) {
          return load().then(function () { notice.appendChild(el('div', 'msg ok', t('wa_number_created', { number: j.number.display || j.number.phoneId }))); });
        }).catch(function (e) { msg.className = 'msg err'; msg.textContent = errorText(e); send.disabled = false; });
      });
      acts.appendChild(send);
      formBox.appendChild(acts); formBox.appendChild(msg);
    }

    function load() {
      return Promise.all([ctx.api({ query: { op: 'numbers' } }), ctx.api({ query: { op: 'number-sources' } }).catch(function () { return {}; })]).then(function (j) {
        state.numbers = j[0].numbers || []; state.sources = j[1].sources || [];
        notice.textContent = '';
        drawList(); drawSources(); drawForm();
      });
    }
    list.appendChild(el('div', 'msg', t('wa_loading')));
    load().catch(function () { list.textContent = ''; list.appendChild(el('div', 'msg err', t('wa_error_generic'))); });
  }

  // What an assistant sends by itself (wa-automations.mjs): one approved template to each
  // person a plugin's trigger says is due. Drawn again each time its tab opens: the
  // templates and numbers it offers may have changed.
  function mountAutomations(box, ctx) {
    var t = window.pageText, lang = document.documentElement.lang || undefined;
    var when = function (iso) { return new Date(iso).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' }); };
    var count = function (n) { return Number(n || 0).toLocaleString(lang); };
    var hourText = function (h) { return new Date(2000, 0, 1, h).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' }); };
    var errorText = function (e) {
      if (e && SHARED_ERRORS.indexOf(e.code) >= 0) return t('wa_campaign_error_' + e.code);
      return e && AUTOMATION_ERRORS.indexOf(e.code) >= 0 ? t('wa_automation_error_' + e.code) : t('wa_error_generic');
    };
    var pauseText = function (a) {
      var p = { detail: a.pauseDetail || '' };
      if (SHARED_PAUSES.indexOf(a.pauseReason) >= 0) return t('wa_campaign_paused_' + a.pauseReason, p).trim();
      return AUTOMATION_PAUSES.indexOf(a.pauseReason) >= 0 ? t('wa_automation_paused_' + a.pauseReason, p).trim() : '';
    };
    var state = { automations: [], triggers: [], live: false, templates: [], numbers: [] }, open = {};

    box.textContent = '';
    box.appendChild(el('h2', null, t('wa_automations_title')));
    box.appendChild(el('p', 'nota', t('wa_automations_lead')));
    var mode = el('div'), notice = el('div'), list = el('div'), formBox = el('div');
    box.appendChild(mode); box.appendChild(notice); box.appendChild(list); box.appendChild(formBox);

    function drawDetail(cell, a) {
      cell.textContent = '';
      var paused = a.status === 'paused' ? pauseText(a) : '';
      if (paused) cell.appendChild(el('div', 'msg err', paused));
      if (a.lastError) cell.appendChild(el('div', 'msg err', t('wa_automation_last_error', { detail: a.lastError })));
      cell.appendChild(el('p', 'nota', a.lastRunAt && a.lastFound != null ? t('wa_automation_last_run', { when: when(a.lastRunAt), found: count(a.lastFound) }) : t('wa_automation_never_ran')));
      if (a.numberLabel) cell.appendChild(el('p', 'nota', t('wa_report_number', { number: a.numberLabel })));
      cell.appendChild(el('p', 'nota', t('wa_automation_report')));
      var table = el('table', 'mtable'), body = el('tbody');
      REPORT.forEach(function (k) {
        if ((k === 'simulated' || k === 'unknown') && !a.report[k]) return;
        var tr = el('tr');
        tr.appendChild(el('td', null, t('wa_report_' + k)));
        tr.appendChild(el('td', null, count(a.report[k])));
        body.appendChild(tr);
      });
      table.appendChild(body); cell.appendChild(table);
      cell.appendChild(el('p', 'nota', t('wa_report_message')));
      var conv = el('div', 'conversa');
      conv.appendChild(el('div', 'bolha assistant', render(a.body, a.variables.map(function (v) { return v.kind === 'first_name' ? '[' + v.value + ']' : v.value; }))));
      cell.appendChild(conv);
    }

    function act(op, a) {
      return function () {
        if (op === 'delete' && !window.confirm(t('wa_automation_delete_confirm', { name: a.triggerLabel }))) return;
        ctx.api({ query: { op: 'automation-' + op }, body: JSON.stringify({ id: a.id }) }).catch(function (e) { window.alert(errorText(e)); }).then(load).catch(function () {});
      };
    }

    function drawList() {
      list.textContent = '';
      if (!state.automations.length) { list.appendChild(el('p', 'vazio', t('wa_automations_none'))); return; }
      var table = el('table', 'mtable'), head = el('tr'), body = el('tbody');
      [t('wa_col_trigger'), t('wa_col_template'), t('wa_col_hour'), t('wa_col_status'), t('wa_col_sent'), t('wa_col_created'), ''].forEach(function (h) { head.appendChild(el('th', null, h)); });
      state.automations.forEach(function (a) {
        var tr = el('tr'), detail = el('tr', open[a.id] ? null : 'off'), cell = el('td'), tpl = el('td', null, a.templateName);
        tpl.setAttribute('translate', 'no');
        tr.appendChild(el('td', null, a.triggerLabel));
        tr.appendChild(tpl);
        tr.appendChild(el('td', null, hourText(a.hour)));
        var st = el('td');
        st.appendChild(el('span', 'tag' + (a.status === 'paused' ? ' blq' : ' held'), t(a.status === 'paused' ? 'wa_campaign_status_paused' : 'wa_automation_status_active')));
        if (!a.live) { st.appendChild(document.createTextNode(' ')); st.appendChild(el('span', 'tag held', t('wa_campaign_test_tag'))); }
        tr.appendChild(st);
        tr.appendChild(el('td', null, count(a.report.sent)));
        tr.appendChild(el('td', null, when(a.createdAt) + (a.createdBy ? ' · ' + a.createdBy : '')));
        var acts = el('td');
        acts.appendChild(button('btn ghost', t('wa_template_view'), function () {
          open[a.id] = !open[a.id];
          detail.classList.toggle('off', !open[a.id]);
          if (open[a.id]) drawDetail(cell, a);
        }));
        if (ctx.canEdit) {
          acts.appendChild(document.createTextNode(' '));
          acts.appendChild(a.status === 'active' ? button('btn ghost', t('wa_campaign_pause'), act('pause', a)) : button('btn primary', t('wa_campaign_resume'), act('resume', a)));
          acts.appendChild(document.createTextNode(' '));
          acts.appendChild(button('btn danger', t('wa_template_delete'), act('delete', a)));
        }
        tr.appendChild(acts);
        cell.colSpan = 7;
        if (open[a.id]) drawDetail(cell, a);
        detail.appendChild(cell);
        body.appendChild(tr); body.appendChild(detail);
      });
      var thead = el('thead'); thead.appendChild(head);
      table.appendChild(thead); table.appendChild(body);
      list.appendChild(table);
    }

    function drawForm() {
      formBox.textContent = '';
      if (!ctx.canEdit) return;
      // One automation per trigger: the ones that have theirs are not offered again.
      var free = state.triggers.filter(function (x) { return !state.automations.some(function (a) { return a.trigger === x.id; }); });
      if (!state.triggers.length) return;
      formBox.appendChild(el('h3', null, t('wa_automation_new')));
      if (!free.length) { formBox.appendChild(el('p', 'vazio', t('wa_automation_all_taken'))); return; }
      var approved = state.templates.filter(function (x) { return x.status === 'APPROVED'; });
      if (!approved.length) { formBox.appendChild(el('p', 'vazio', t('wa_automation_needs'))); return; }
      var row = el('div', 'row'), a = el('div'), b = el('div'), c = el('div');
      row.appendChild(a); row.appendChild(b); row.appendChild(c);
      var trigger = field(a, t('wa_automation_field_trigger'), select(free.map(function (x) { return x.id; }), function (id) {
        return free.filter(function (y) { return y.id === id; })[0].label;
      }));
      var template = field(b, t('wa_campaign_field_template'), select(approved.map(function (x) { return x.id; }), function (id) {
        var x = approved.filter(function (y) { return y.id === id; })[0];
        return x.name + ' · ' + x.language;
      }));
      template.setAttribute('translate', 'no');
      var hour = field(c, t('wa_automation_field_hour'), select(HOURS.map(String), function (h) { return hourText(Number(h)); }));
      hour.value = '10';
      var extras = state.numbers, number = null;
      if (extras.length) {
        var d = el('div');
        row.appendChild(d);
        number = field(d, t('wa_campaign_field_number'), select([''].concat(extras.map(function (n) { return n.id; })), function (id) {
          return id ? extras.filter(function (n) { return n.id === id; })[0].label : t('wa_number_main');
        }));
      }
      formBox.appendChild(row);
      var vars = el('div'), due = el('p', 'nota'), acts = el('div', 'acoes'), msg = el('div', 'msg'), pairs = [], found = null;
      formBox.appendChild(vars); formBox.appendChild(due);
      var clear = function () { msg.className = 'msg'; msg.textContent = ''; };
      var chosen = function () { return approved.filter(function (x) { return x.id === template.value; })[0]; };
      var labelOf = function () { return free.filter(function (y) { return y.id === trigger.value; })[0].label; };
      var drawVariables = function () {
        vars.textContent = ''; pairs = [];
        variablesOf(chosen().body).sort(function (x, y) { return x - y; }).forEach(function (n) {
          var r = el('div', 'row'), k = el('div'), v = el('div');
          r.appendChild(k); r.appendChild(v);
          var kind = field(k, t('wa_campaign_variable', { n: n }), select(KINDS, function (x) { return t('wa_campaign_kind_' + x); }));
          var label = el('label'), value = input(200);
          var relabel = function () { label.textContent = t(kind.value === 'first_name' ? 'wa_automation_value_first_name' : 'wa_campaign_value_text'); label.appendChild(value); };
          kind.value = n === 1 ? 'first_name' : 'text';
          relabel(); v.appendChild(label);
          kind.addEventListener('change', function () { relabel(); clear(); });
          value.addEventListener('input', clear);
          vars.appendChild(r);
          pairs.push({ kind: kind, value: value });
        });
        clear();
      };
      // How many people the trigger says are due now, asked again when the trigger changes.
      var drawDue = function () {
        var asked = trigger.value;
        found = null; due.className = 'nota'; due.textContent = t('wa_loading');
        ctx.api({ query: { op: 'automation-due', trigger: asked } }).then(function (j) {
          if (asked !== trigger.value) return;
          found = j;
          due.textContent = state.live ? t('wa_automation_due', { due: count(j.due) }) : t('wa_automation_due_test', { due: count(j.due), test: count(j.test) });
        }).catch(function (e) { if (asked === trigger.value) { due.className = 'msg err'; due.textContent = errorText(e); } });
      };
      trigger.addEventListener('change', function () { clear(); drawDue(); });
      template.addEventListener('change', drawVariables);
      [hour].concat(number ? [number] : []).forEach(function (i) { i.addEventListener('input', clear); });
      var fail = function (text) { msg.className = 'msg err'; msg.textContent = text; };
      if (state.live) formBox.appendChild(el('div', 'warn', t('wa_automation_live')));
      var start = button('btn primary', t('wa_automation_create'), function () {
        var f = { trigger: trigger.value, templateId: template.value, numberId: (number && number.value) || null, hour: Number(hour.value),
          variables: pairs.map(function (p) { return { kind: p.kind.value, value: p.value.value.trim() }; }) };
        clear();
        if (f.variables.some(function (v) { return !v.value; })) return fail(t('wa_campaign_error_variables_invalid'));
        if (!found) return fail(t('wa_automation_error_trigger_failed'));
        if (!window.confirm(t('wa_automation_create_confirm', { name: labelOf(), due: count(found.due) }))) return;
        start.disabled = true; msg.className = 'msg'; msg.textContent = t('wa_campaign_starting');
        ctx.api({ query: { op: 'automation-create' }, body: JSON.stringify(f) }).then(function (j) {
          open[j.automation.id] = true;
          return load().then(function () { notice.appendChild(el('div', 'msg ok', t('wa_automation_created'))); });
        }).catch(function (e) { start.disabled = false; fail(errorText(e)); });
      });
      acts.appendChild(start);
      formBox.appendChild(acts); formBox.appendChild(msg);
      drawVariables(); drawDue();
    }

    function load() {
      return ctx.api({ query: { op: 'automations' } }).then(function (j) {
        state.automations = j.automations || []; state.triggers = j.triggers || []; state.live = !!j.live;
        notice.textContent = ''; mode.textContent = '';
        if (!state.live) mode.appendChild(el('div', 'warn', t('wa_automations_test_mode')));
        drawList(); drawForm();
      });
    }
    list.appendChild(el('div', 'msg', t('wa_loading')));
    Promise.all([ctx.api({ query: { op: 'templates' } }), ctx.api({ query: { op: 'campaign-senders' } }).catch(function () { return {}; })]).then(function (j) {
      state.templates = j[0].templates || []; state.numbers = (j[1] && j[1].numbers) || [];
      return load();
    }).catch(function () { list.textContent = ''; list.appendChild(el('div', 'msg err', t('wa_error_generic'))); });
  }

  // One tab per part; a part is drawn the first time its tab opens (again = each time).
  // The automations' tab comes only where there is something to show in it: a trigger a
  // plugin offers, or an automation left from when it did.
  function mount(box, ctx) {
    var t = window.pageText, tabs = el('div', 'acoes topo'), parts = [];
    box.textContent = '';
    function add(x) {
      var me = { view: el('div', 'off'), drawn: false };
      me.open = function () {
        parts.forEach(function (p) { p.view.classList.toggle('off', p !== me); p.button.className = p === me ? 'btn primary' : 'btn ghost'; });
        if (!me.drawn || x[2]) { me.drawn = true; x[1](me.view, ctx); }
      };
      me.button = button('btn ghost', t(x[0]), me.open);
      parts.push(me); tabs.appendChild(me.button); box.appendChild(me.view);
    }
    box.appendChild(tabs);
    [['wa_tab_templates', mountTemplates], ['wa_tab_lists', mountLists], ['wa_tab_campaigns', mountCampaigns, true], ['wa_tab_numbers', mountNumbers]].forEach(add);
    parts[0].open();
    ctx.api({ query: { op: 'automations' } }).then(function (j) {
      if (box.isConnected && ((j.triggers || []).length || (j.automations || []).length)) add(['wa_tab_automations', mountAutomations, true]);
    }).catch(function () {});
  }

  window.publicSupportTemplates = window.publicSupportTemplates || {};
  window.publicSupportTemplates['wa-campaigns'] = { mount: mount };
})();
