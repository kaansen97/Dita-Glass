// DITA Glass - webview side.
// Renders any DITA-like XML (no DTD needed) into an editable HTML mirror and
// serializes it back to XML. Every rendered element carries data-dita (tag)
// and data-attrs (ordered attribute list), so the round trip is lossless.
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};

  const INLINE = new Set(('ph b i u sup sub tt line-through overline xref keyword term q cite codeph ' +
    'uicontrol menucascade wintitle filepath apiname option parmname cmdname varname synph indexterm fn tm ' +
    'data text abbreviated-form boolean state image xmlelement xmlatt msgph systemoutput userinput').split(' '));
  const BLOCK = new Set(('topic concept task reference glossentry title shortdesc abstract body conbody taskbody refbody ' +
    'section example p note ul ol sl li sli dl dlentry dthd ddhd dlhead dt dd table tgroup thead tbody row entry ' +
    'colspec spanspec simpletable sthead strow stentry fig codeblock pre lines lq div bodydiv sectiondiv ' +
    'map bookmap booktitle mainbooktitle booktitlealt chapter part appendix appendices topicref mapref topichead ' +
    'topicgroup frontmatter backmatter booklists toc related-links link linktext desc steps step cmd info result ' +
    'context prereq postreq stepresult').split(' '));
  const META = new Set(['prolog', 'bookmeta', 'topicmeta']);
  const SPLITTABLE = new Set(['p', 'li', 'sli', 'note', 'dd', 'dt', 'shortdesc', 'cmd', 'lq', 'stentry', 'linktext']);
  const DEFAULT_CLASS = {
    p: '- topic/p ', b: '+ topic/ph hi-d/b ', i: '+ topic/ph hi-d/i ', u: '+ topic/ph hi-d/u ',
    li: '- topic/li ', ph: '- topic/ph ', sup: '+ topic/ph hi-d/sup ', sub: '+ topic/ph hi-d/sub ',
  };

  // ---------- shared state ----------
  // stateObj is persisted with vscode.setState: UI toggles + per-file data in stateObj.docs
  const stateObj = { docs: {}, ...saved };
  // tag markers: 'inline' (default), 'all' (every element) or 'none'; older saved state stored true/false
  let tagsMode = saved.tagsMode || (saved.showTags === true ? 'all' : 'inline');
  const TAG_LABEL = { inline: '</> Tags: inline', all: '</> Tags: all', none: '</> Tags: off' };
  function applyTagsMode() {
    document.body.classList.toggle('show-tags', tagsMode === 'all');
    document.body.classList.toggle('tags-inline', tagsMode === 'inline');
    const b = app.querySelector('[data-cmd="tags"]');
    b.textContent = TAG_LABEL[tagsMode];
    b.classList.toggle('on', tagsMode !== 'none');
    b.title = 'Tag markers: click to switch between inline elements only, all elements, and off';
  }
  let showChanges = saved.showChanges !== false;
  let vocabCfg = { state: 'off', map: {} };
  const docs = new Map(); // docId -> document instance ('' = the file of this editor tab)
  let active = null;
  let isMap = false, bookMode = false;
  const saveState = () => { stateObj.tagsMode = tagsMode; stateObj.showChanges = showChanges; stateObj.pageStyle = (typeof oxygenView === 'undefined' || oxygenView) ? 'oxygen' : 'theme'; vscode.setState(stateObj); };

  // ---------- shell ----------
  const app = document.getElementById('app');
  app.innerHTML = `
    <div class="toolbar">
      <button data-cmd="b" title="Bold (Ctrl+B)"><b>B</b></button>
      <button data-cmd="i" title="Italic (Ctrl+I)"><i>I</i></button>
      <button data-cmd="u" title="Underline (Ctrl+U)"><u>U</u></button>
      <span class="sep"></span>
      <button data-cmd="para" title="New paragraph / item after (Enter)">¶ New</button>
      <button data-cmd="dup" title="Duplicate selected element">⧉ Duplicate</button>
      <button data-cmd="empty" title="Insert an empty copy of the selected element (e.g. a new table row)">＋ Empty copy</button>
      <button data-cmd="del" title="Delete selected element">✕ Delete</button>
      <button data-cmd="unwrap" title="Remove the selected element but keep its content">⇱ Unwrap</button>
      <span class="sep"></span>
      <button data-cmd="tags" title="Show element tags" class="toggle">&lt;/&gt; Tags</button>
      <button data-cmd="meta" title="Expand / collapse all metadata">☰ Metadata</button>
      <button data-cmd="changes" title="Highlight what changed since the file was opened" class="toggle">± Changes</button>
      <button data-cmd="oxygen" title="Oxygen-style page: white paper, Author-mode look (off: follow the VS Code theme)" class="toggle">📄 Oxygen view</button>
      <span class="grow"></span>
      <button data-cmd="book" class="toggle" hidden title="Show the whole document: every topic of this map, one after another">📖 Whole document</button>
      <button data-cmd="source" title="Open the XML source side by side">{ } Source</button>
    </div>
    <div class="main">
      <div class="doc-scroll"><div class="page" id="page"></div></div>
      <aside class="inspector">
        <div class="crumbs" id="crumbs"></div>
        <h3>Attributes</h3>
        <div id="attrs" class="attrs"><div class="muted">Click an element in the document.</div></div>
        <h3 id="changes-head">Changes since opened (0)</h3>
        <div id="changes" class="changes"><div class="muted">No changes yet.</div></div>
      </aside>
    </div>
    <div class="status" id="status"></div>`;
  const pagesRoot = document.getElementById('page');
  const crumbsEl = document.getElementById('crumbs');
  const attrsEl = document.getElementById('attrs');
  const statusEl = document.getElementById('status');
  applyTagsMode();
  document.body.classList.toggle('tc-off', saved.showChanges === false);
  let oxygenView = saved.pageStyle !== 'theme';
  document.body.classList.toggle('style-oxygen', oxygenView);
  app.querySelector('[data-cmd="oxygen"]').classList.toggle('on', oxygenView);
  app.querySelector('[data-cmd="changes"]').classList.toggle('on', saved.showChanges !== false);

  // ---------- helpers ----------
  const escText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const cssName = (t) => t.replace(/[^a-zA-Z0-9-]/g, '_');
  const getAttrs = (h) => JSON.parse(h.dataset.attrs || '[]');
  const setAttrs = (h, a) => { h.dataset.attrs = JSON.stringify(a); };
  const isWs = (n) => n && n.nodeType === 3 && !/\S/.test(n.data);

  function hasText(x) {
    for (const c of x.childNodes) if ((c.nodeType === 3 || c.nodeType === 4) && /\S/.test(c.data)) return true;
    return false;
  }
  function isInline(x) {
    const t = x.nodeName;
    if (INLINE.has(t)) return true;
    if (BLOCK.has(t)) return false;
    const p = x.parentNode;
    return !!(p && p.nodeType === 1 && (INLINE.has(p.nodeName) || hasText(p)));
  }

  // ---------- one document ----------
  // docId '' is the file of this editor tab; topics shown in the whole-document
  // view get their own ids. Every message to the extension carries the id.
  function createDoc(docId, container) {
    const post = (m) => vscode.postMessage(docId ? { ...m, doc: docId } : m);
    const page = document.createElement('div');
    page.className = 'doc-section';
    container.appendChild(page);
    let api = null;
    let restored = false;
    const ds = () => { const k = docId ? fileLabel || docId : (fileLabel || ''); return (stateObj.docs[k] = stateObj.docs[k] || {}); };
    const persist = () => {
      const st = ds();
      st.openMeta = [...openMeta]; st.baseText = baseText; st.baseFile = baseFile;
      saveState();
    };
  // ---------- state ----------
  let prefix = '', suffix = '', rootHtml = null, current = null;
  let metaStore = new Map(), metaSeq = 0, openMeta = new Set();
  let lastText = null, loadedText = '', syncTimer = null, observer = null;
  let base = '', docText = '', fileLabel = '', roundTrip = true;
  let checkVersion = 0, checkState = null, checkTimer = null, problems = [], dtdState = 'off';
  let labels = new Map();
  let dtdMessage = '';

  // ---------- prolog / suffix split ----------
  function splitOuter(text, rootName) {
    let pos = 0;
    for (;;) {
      while (pos < text.length && /\s/.test(text[pos])) pos++;
      if (text.startsWith('<?', pos)) pos = text.indexOf('?>', pos) + 2;
      else if (text.startsWith('<!--', pos)) pos = text.indexOf('-->', pos) + 3;
      else if (text.startsWith('<!DOCTYPE', pos)) {
        const gt = text.indexOf('>', pos), br = text.indexOf('[', pos);
        pos = br !== -1 && br < gt ? text.indexOf('>', text.indexOf(']', br)) + 1 : gt + 1;
      } else break;
      if (pos <= 0) break;
    }
    const closeIdx = text.lastIndexOf('</' + rootName);
    const end = closeIdx >= 0 ? text.indexOf('>', closeIdx) + 1 : text.lastIndexOf('>') + 1;
    return { prefix: text.slice(0, pos), suffix: text.slice(end) };
  }

  // ---------- XML -> HTML ----------
  function renderNode(x) {
    switch (x.nodeType) {
      case 3: case 4: return document.createTextNode(x.data);
      case 8: {
        const s = document.createElement('span');
        s.className = 'x-comment'; s.contentEditable = 'false';
        s.dataset.comment = x.data; s.textContent = '<!--' + x.data + '-->';
        return s;
      }
      case 7: {
        const s = document.createElement('span');
        s.className = 'x-comment'; s.contentEditable = 'false';
        s.dataset.piTarget = x.target; s.dataset.piData = x.data; s.textContent = '<?' + x.target + ' ' + x.data + '?>';
        return s;
      }
      case 1: break;
      default: return null;
    }
    const tag = x.nodeName;
    if (META.has(tag)) return renderMeta(x);
    const h = document.createElement(isInline(x) ? 'span' : 'div');
    h.className = 'd d-' + cssName(tag);
    h.dataset.dita = tag;
    setAttrs(h, Array.from(x.attributes, (a) => [a.name, a.value]));
    for (const c of x.childNodes) { const r = renderNode(c); if (r) h.appendChild(r); }
    decorate(h, x);
    return h;
  }

  function uiSpan(cls, text, title) {
    const s = document.createElement('span');
    s.className = 'ui ' + cls; s.dataset.ui = ''; s.contentEditable = 'false';
    s.textContent = text; if (title) s.title = title;
    return s;
  }

  function decorate(h, x) {
    const href = x.getAttribute('href');
    const tag = x.nodeName;
    if (tag === 'image') {
      h.insertBefore(imageUi(href), h.firstChild);
    } else if (href) {
      const link = uiSpan('ui-link', INLINE.has(tag) ? '↗' : '📄 ' + href, 'Open ' + href);
      link.addEventListener('mousedown', (e) => { e.preventDefault(); followLink(href); });
      if (!h.title) h.title = `Ctrl+click to open ${href}`;
      if (INLINE.has(tag)) h.appendChild(link); else h.insertBefore(link, h.firstChild);
    }
  }

  function imageUi(href) {
    const wrap = uiSpan('ui-image', '');
    if (href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && base) {
      const img = document.createElement('img');
      img.src = base + '/' + encodeURI(href.replace(/\\/g, '/'));
      img.alt = href;
      img.draggable = false;
      img.addEventListener('error', () => { wrap.textContent = '🖼 image not found: ' + href; wrap.classList.add('missing'); });
      wrap.appendChild(img);
    } else if (href && /^https?:/i.test(href)) {
      const img = document.createElement('img');
      img.src = href; img.alt = href; img.draggable = false;
      wrap.appendChild(img);
    } else {
      wrap.textContent = '🖼 ' + (href || 'image without href');
      if (!href) wrap.classList.add('missing');
    }
    return wrap;
  }
  function refreshImage(el) {
    const old = el.querySelector(':scope > .ui-image');
    const href = (getAttrs(el).find(([k]) => k === 'href') || [])[1];
    const ui = imageUi(href);
    old ? old.replaceWith(ui) : el.insertBefore(ui, el.firstChild);
  }

  function followLink(href) {
    if (!href) return;
    // a topic of the open whole document: scroll to it instead of opening another tab
    if (!/^[a-z][a-z0-9+.-]*:/i.test(href) && bookMode) {
      const name = decodeURIComponent(href.split('#')[0]).split(/[\\/]/).pop();
      const target = [...docs.values()].find((d) => d.id && d.fileLabel === name);
      if (target) { target.page.scrollIntoView({ block: 'start' }); setActive(target); return; }
    }
    post({ type: 'open', href });
  }

  // ---------- metadata cards ----------
  function metaKey(x) {
    // stable key for remembering open/closed state: tag + index among same tag
    const all = x.ownerDocument.getElementsByTagName(x.nodeName);
    return x.nodeName + ':' + Array.prototype.indexOf.call(all, x);
  }

  function renderMeta(x) {
    const id = String(++metaSeq);
    metaStore.set(id, x);
    const card = document.createElement('div');
    card.className = 'meta-card';
    card.contentEditable = 'false';
    card.dataset.metaId = id;
    card.dataset.key = metaKey(x);
    fillMeta(card);
    return card;
  }

  // ---------- controlled vocabularies (RDF) ----------
  const isUri = (s) => /^https?:\/\/\S+$/.test(String(s || '').trim());
  function keyForName(name) {
    const base = String(name || '').replace(/_id$/, '');
    return (vocabCfg.map || {})[base] || null;
  }
  function docLang() {
    const a = rootHtml ? getAttrs(rootHtml).find(([k]) => k === 'xml:lang') : null;
    return ((a && a[1]) || 'en').slice(0, 2).toLowerCase();
  }
  function requestLabels() {
    if (!rootHtml || vocabCfg.state === 'off' || vocabCfg.state === 'error') return;
    const uris = new Set();
    for (const x of metaStore.values()) {
      for (const o of x.getElementsByTagName('othermeta')) { const c = (o.getAttribute('content') || '').trim(); if (isUri(c)) uris.add(c); }
      for (const k of x.getElementsByTagName('keyword')) { const r = (k.getAttribute('rdf-id') || '').trim(); if (isUri(r)) uris.add(r); }
    }
    const need = [...uris].filter((u) => !labels.has(u));
    if (need.length) post({ type: 'resolve', uris: need, lang: docLang() });
  }
  function refillOpenCards() {
    page.querySelectorAll('.meta-card').forEach((c) => {
      if (openMeta.has(c.dataset.key) && !c.contains(document.activeElement) && !c.querySelector('.xml-edit')) fillMeta(c);
    });
  }
  function labelCell(uri) {
    const span = document.createElement('span');
    fillLabel(span, uri);
    return span;
  }
  function fillLabel(span, uri) {
    span.className = 'rdf-label';
    span.textContent = ''; span.title = '';
    span.dataset.uri = uri || '';
    if (!isUri(uri)) return;
    const d = labels.get(uri);
    if (vocabCfg.state === 'off') return;
    if (d === undefined) {
      span.textContent = vocabCfg.state === 'loading' ? 'loading vocabularies…' : '…';
      span.classList.add('muted');
      span.title = 'Waiting for the RDF vocabularies';
    } else if (d === null) {
      span.textContent = '⚠ unknown ID'; span.classList.add('bad'); span.title = 'Not found in the RDF vocabularies';
    } else {
      span.textContent = d.label;
      span.title = `${d.vocab}\n` + Object.entries(d.labels).map(([l, t]) => `${l}: ${t}`).join('\n');
    }
  }
  // update labels where they are, without redrawing the card (keeps focus and typing)
  function updateLabelCells() {
    page.querySelectorAll('.rdf-label[data-uri]').forEach((span) => {
      fillLabel(span, span.dataset.uri);
      const tr = span.closest('tr');
      if (tr) tr.classList.toggle('bad', labels.get(span.dataset.uri) === null && vocabCfg.state === 'ready');
    });
  }

  // search popup over one vocabulary
  let pickerReq = 0, pickerEl = null, pickerCb = null;
  function closePicker() { if (pickerEl) pickerEl.remove(); pickerEl = null; pickerCb = null; }
  function openPicker(anchor, key, onPick, initial) {
    closePicker();
    const box = document.createElement('div');
    box.className = 'picker';
    box.innerHTML = `<div class="picker-head"><input placeholder="Search ${key || 'all vocabularies'}…"><span class="muted"></span></div><div class="picker-list"></div>`;
    const inp = box.querySelector('input');
    const list = box.querySelector('.picker-list');
    const info = box.querySelector('.picker-head span');
    anchor.closest('.meta-card').appendChild(box);
    const r = anchor.getBoundingClientRect(), cr = box.parentElement.getBoundingClientRect();
    box.style.top = (r.bottom - cr.top + 2) + 'px';
    box.style.left = Math.max(0, Math.min(r.left - cr.left, cr.width - 420)) + 'px';
    pickerEl = box;
    let timer = null, items = [];
    const render = () => {
      list.innerHTML = '';
      items.forEach((it, i) => {
        const row = document.createElement('div');
        row.className = 'picker-item' + (i === 0 ? ' on' : '');
        row.innerHTML = '<span class="pl"></span><span class="pv muted"></span>';
        row.querySelector('.pl').textContent = it.label;
        row.querySelector('.pv').textContent = `${it.vocab} · ${it.uri.split('/').slice(-2).join('/')}`;
        row.title = it.uri;
        row.addEventListener('mousedown', (e) => { e.preventDefault(); choose(it); });
        list.appendChild(row);
      });
      info.textContent = vocabCfg.state === 'loading' ? 'loading vocabularies…' : items.length ? '' : inp.value ? 'no match' : '';
    };
    const choose = (it) => { const cb = onPick; closePicker(); labels.set(it.uri, { label: it.label, vocab: it.vocab, labels: { [docLang()]: it.label } }); cb(it); };
    const search = () => {
      const id = ++pickerReq;
      pickerCb = (res) => { if (id === pickerReq) { items = res; render(); } };
      post({ type: 'vocabSearch', reqId: id, key, q: inp.value, lang: docLang() });
    };
    inp.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 120); });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closePicker(); }
      if (e.key === 'Enter') { e.preventDefault(); if (items[0]) choose(items[0]); }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const rows = [...list.children]; if (!rows.length) return;
        let i = rows.findIndex((x) => x.classList.contains('on'));
        rows[i]?.classList.remove('on');
        i = (i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
        rows[i].classList.add('on'); rows[i].scrollIntoView({ block: 'nearest' });
        items.unshift(...items.splice(i, 1)); // Enter picks the highlighted one
        render(); list.children[0]?.scrollIntoView({ block: 'nearest' });
      }
    });
    pickerCb = null;
    inp.value = initial || '';
    inp.focus();
    search();
  }
  document.addEventListener('mousedown', (e) => { if (pickerEl && !pickerEl.contains(e.target)) closePicker(); });

  function namesDatalist() {
    let dl = document.getElementById('dg-names');
    if (!dl) { dl = document.createElement('datalist'); dl.id = 'dg-names'; document.body.appendChild(dl); }
    const names = new Set();
    Object.keys(vocabCfg.map || {}).forEach((n) => { if (n !== 'keyword') { names.add(n + '_id'); } });
    for (const x of metaStore.values()) for (const o of x.getElementsByTagName('othermeta')) names.add(o.getAttribute('name') || '');
    dl.innerHTML = '';
    [...names].filter(Boolean).sort((a, b) => a.localeCompare(b)).forEach((n) => { const o = document.createElement('option'); o.value = n; dl.appendChild(o); });
  }

  function fillMeta(card) {
    const x = metaStore.get(card.dataset.metaId);
    const kws = Array.from(x.getElementsByTagName('keyword'));
    const oms = Array.from(x.getElementsByTagName('othermeta'));
    const open = openMeta.has(card.dataset.key);
    card.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'meta-head';
    head.textContent = `${open ? '▾' : '▸'} ${x.nodeName} — ${kws.length} keywords · ${oms.length} metadata fields`;
    head.addEventListener('click', () => {
      open ? openMeta.delete(card.dataset.key) : openMeta.add(card.dataset.key);
      persist(); fillMeta(card); requestLabels();
    });
    card.appendChild(head);
    if (!open) return;
    namesDatalist();
    const md = metaDiff(x);
    const vocabOn = vocabCfg.state === 'ready' || vocabCfg.state === 'loading';

    const body = document.createElement('div');
    body.className = 'meta-body';
    card.appendChild(body);

    const tools = document.createElement('div');
    tools.className = 'meta-tools';
    tools.innerHTML = `<input class="filter" placeholder="Filter metadata (names, values, labels)…">
      <button data-a="kw" title="${vocabOn ? 'Add a keyword from the thesaurus' : 'Add a keyword'}">＋ Keyword</button>
      <button data-a="om" title="Add a metadata field">＋ Field</button><button data-a="xml">Edit as XML</button>`;
    body.appendChild(tools);
    if (!vocabOn) {
      const hint = document.createElement('div');
      hint.className = 'rdf-hint';
      const msg = document.createElement('span');
      msg.textContent = vocabCfg.state === 'error'
        ? `RDF labels unavailable: ${vocabCfg.error || 'error'}`
        : 'RDF labels are off: choose the folder with your .rdf vocabularies to see what each _id means and pick values from the controlled lists.';
      const btn = document.createElement('button');
      btn.textContent = '⚙ Set RDF folder';
      btn.addEventListener('click', () => post({ type: 'setup' }));
      hint.append(msg, btn);
      body.appendChild(hint);
    }
    const filter = tools.querySelector('.filter');

    // keywords
    const kwBox = document.createElement('div');
    kwBox.className = 'kw-box';
    for (const k of kws) {
      const chip = document.createElement('span');
      chip.className = 'kw';
      const rdfId = (k.getAttribute('rdf-id') || '').trim();
      const d = labels.get(rdfId);
      if (vocabOn && isUri(rdfId)) {
        if (d === null) { chip.classList.add('bad'); chip.title = 'rdf-id not found in the RDF vocabularies\n' + rdfId; }
        else if (d) {
          chip.title = `${d.label}\n${rdfId}`;
          if (d.label && d.label.toLowerCase() !== (k.textContent || '').trim().toLowerCase()) { chip.classList.add('mismatch'); chip.title = `RDF label: "${d.label}"\n${rdfId}`; }
        }
      } else chip.title = rdfId;
      const inp = document.createElement('input');
      inp.value = k.textContent; inp.size = Math.max(4, inp.value.length);
      inp.addEventListener('input', () => { k.textContent = inp.value; inp.size = Math.max(4, inp.value.length); scheduleSync(); });
      const rdf = document.createElement('input');
      rdf.className = 'rdf'; rdf.value = rdfId; rdf.placeholder = 'rdf-id';
      rdf.addEventListener('input', () => { k.setAttribute('rdf-id', rdf.value); chip.title = rdf.value; scheduleSync(); });
      chip.append(inp, rdf);
      if (vocabOn) {
        const pick = document.createElement('button');
        pick.textContent = '🔍'; pick.title = 'Pick from the thesaurus';
        pick.addEventListener('click', () => openPicker(pick, keyForName('keyword') || 'thesaurus', (it) => {
          k.textContent = it.label; k.setAttribute('rdf-id', it.uri); fillMeta(card); scheduleSync();
        }, k.textContent));
        chip.appendChild(pick);
      }
      const del = document.createElement('button');
      del.textContent = '×'; del.title = 'Remove keyword';
      del.addEventListener('click', () => { removeXml(k); fillMeta(card); scheduleSync(); });
      chip.appendChild(del);
      if (md.added.has(k)) { chip.classList.add('tc-row-new'); chip.title = 'Added since opened\n' + chip.title; }
      chip.dataset.search = ((k.textContent || '') + ' ' + rdfId + ' ' + ((d && d.label) || '')).toLowerCase();
      kwBox.appendChild(chip);
    }
    body.appendChild(kwBox);

    // othermeta table
    const table = document.createElement('table');
    table.className = 'om';
    table.innerHTML = '<thead><tr><th>name</th><th>content</th><th>label</th><th></th></tr></thead>';
    const tb = document.createElement('tbody');
    for (const o of oms) {
      const tr = document.createElement('tr');
      const name = o.getAttribute('name') || '';
      const content = o.getAttribute('content') || '';
      const key = keyForName(name);
      const tdName = document.createElement('td');
      const nameInp = document.createElement('input');
      nameInp.value = name; nameInp.setAttribute('list', 'dg-names');
      nameInp.addEventListener('input', () => { o.setAttribute('name', nameInp.value); scheduleSync(); });
      nameInp.addEventListener('change', () => fillMeta(card)); // shows the picker for controlled names
      tdName.appendChild(nameInp);
      const tdVal = document.createElement('td');
      const valInp = document.createElement('input');
      valInp.value = content;
      valInp.addEventListener('input', () => { o.setAttribute('content', valInp.value); scheduleSync(); });
      valInp.addEventListener('input', () => {
        const sp = valInp.closest('tr') && valInp.closest('tr').querySelector('.rdf-label');
        if (sp) fillLabel(sp, valInp.value.trim());
      });
      valInp.addEventListener('change', () => { if (isUri(valInp.value)) { requestLabels(); } });
      tdVal.appendChild(valInp);
      const tdLabel = document.createElement('td');
      tdLabel.className = 'om-label';
      tdLabel.appendChild(labelCell(content));
      if (vocabOn && (key || isUri(content))) {
        const pick = document.createElement('button');
        pick.textContent = '🔍';
        pick.title = `Pick from ${key || 'the vocabularies'}`;
        pick.addEventListener('click', () => openPicker(pick, key, (it) => {
          o.setAttribute('content', it.uri);
          // a URI belongs in the *_id variant of a controlled field
          if (key && name && !/_id$/.test(name)) o.setAttribute('name', name + '_id');
          fillMeta(card); scheduleSync();
        }, labels.get(content) ? '' : (isUri(content) ? '' : content)));
        tdLabel.prepend(pick);
      }
      const tdDel = document.createElement('td');
      const del = document.createElement('button');
      del.textContent = '×'; del.title = 'Remove field';
      del.addEventListener('click', () => { removeXml(o); fillMeta(card); scheduleSync(); });
      tdDel.appendChild(del);
      if (o.getAttribute('inherited') === 'yes') tr.classList.add('inherited');
      if (labels.get(content) === null && vocabOn) tr.classList.add('bad');
      if (md.added.has(o)) { tr.classList.add('tc-row-new'); tr.title = 'Added or changed since opened'; }
      tr.append(tdName, tdVal, tdLabel, tdDel);
      const lab = labels.get(content);
      tr.dataset.search = (name + ' ' + content + ' ' + ((lab && lab.label) || '')).toLowerCase();
      tb.appendChild(tr);
    }
    table.appendChild(tb);
    body.appendChild(table);
    if (md.removed.length) {
      const rm = document.createElement('div');
      rm.className = 'tc-removed';
      rm.innerHTML = '<div class="muted">Removed since opened:</div>';
      for (const b of md.removed) {
        const r = document.createElement('div');
        const t = document.createElement('span'); t.textContent = '✖ ' + metaLabel(b);
        const lab = labels.get(b.getAttribute('content') || b.getAttribute('rdf-id'));
        if (lab && lab.label) t.textContent += `  (${lab.label})`;
        const back = document.createElement('button'); back.textContent = '↶ restore';
        back.addEventListener('click', () => {
          const host = b.nodeName === 'keyword' ? (x.getElementsByTagName('keywords')[0] || appendXml(metadataHost(x), 'keywords', null, true)) : metadataHost(x);
          // put it back after the same neighbour it had in the baseline, if that neighbour still exists
          let prev = b.previousElementSibling, ref = null;
          while (prev && !ref) {
            const ps = sigOf(prev);
            ref = Array.from(host.children).find((c) => sigOf(c) === ps) || null;
            prev = prev.previousElementSibling;
          }
          let n;
          if (ref) {
            n = host.ownerDocument.createElement(b.nodeName);
            for (const a of b.attributes) n.setAttribute(a.name, a.value);
            const ws = isWs(ref.previousSibling) ? ref.previousSibling.data : '\n';
            ref.after(host.ownerDocument.createTextNode(ws), n);
          } else {
            n = appendXml(host, b.nodeName, Array.from(b.attributes, (a) => [a.name, a.value]));
          }
          n.textContent = b.textContent;
          fillMeta(card); scheduleSync();
        });
        r.append(t, back); rm.appendChild(r);
      }
      body.appendChild(rm);
    }

    const applyFilter = () => {
      const q = filter.value.toLowerCase();
      for (const tr of tb.children) tr.style.display = !q || tr.dataset.search.includes(q) ? '' : 'none';
      for (const chip of kwBox.children) chip.style.display = !q || chip.dataset.search.includes(q) ? '' : 'none';
    };
    filter.addEventListener('input', applyFilter);
    if (card.dataset.filter) { filter.value = card.dataset.filter; applyFilter(); }
    filter.addEventListener('input', () => { card.dataset.filter = filter.value; });

    tools.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      const a = btn && btn.dataset.a;
      if (a === 'kw') {
        const add = (text, uri) => {
          let kwsEl = x.getElementsByTagName('keywords')[0];
          if (!kwsEl) kwsEl = appendXml(metadataHost(x), 'keywords', null, true);
          const k = appendXml(kwsEl, 'keyword', [['rdf-id', uri || '']]);
          k.textContent = text;
          fillMeta(card); scheduleSync();
        };
        if (vocabOn) openPicker(btn, keyForName('keyword') || 'thesaurus', (it) => add(it.label, it.uri));
        else add('new keyword', '');
      } else if (a === 'om') {
        const o = appendXml(metadataHost(x), 'othermeta', [['name', ''], ['content', '']]);
        fillMeta(card); scheduleSync();
        const rows = card.querySelectorAll('table.om tbody tr');
        const last = rows[rows.length - 1];
        if (last) { last.scrollIntoView({ block: 'nearest' }); last.querySelector('input').focus(); }
        void o;
      } else if (a === 'xml') {
        editXml(card, x);
      }
    });
  }

  function metadataHost(x) { return x.getElementsByTagName('metadata')[0] || x; }

  // append an element as last element child, copying the indentation style of siblings
  function appendXml(parent, tag, attrs, before) {
    const doc = parent.ownerDocument;
    const el = doc.createElement(tag);
    (attrs || []).forEach(([k, v]) => el.setAttribute(k, v));
    const sameTag = Array.from(parent.children).filter((c) => c.nodeName === tag);
    const ref = sameTag.length ? sameTag[sameTag.length - 1] : parent.lastElementChild;
    if (ref) {
      const ws = isWs(ref.previousSibling) ? ref.previousSibling.data : '\n';
      if (before && !sameTag.length) {
        const first = parent.firstElementChild;
        parent.insertBefore(el, first); parent.insertBefore(doc.createTextNode(ws), first);
      } else {
        ref.after(doc.createTextNode(ws), el);
      }
    } else parent.appendChild(el);
    return el;
  }
  function removeXml(el) {
    if (isWs(el.previousSibling)) el.previousSibling.remove();
    el.remove();
  }

  function editXml(card, x) {
    card.innerHTML = '';
    const ta = document.createElement('textarea');
    ta.className = 'xml-edit'; ta.value = serXml(x); ta.spellcheck = false;
    const bar = document.createElement('div');
    bar.className = 'meta-tools';
    const ok = document.createElement('button'); ok.textContent = 'Apply';
    const cancel = document.createElement('button'); cancel.textContent = 'Cancel';
    const err = document.createElement('span'); err.className = 'err';
    bar.append(ok, cancel, err);
    card.append(ta, bar);
    cancel.addEventListener('click', () => fillMeta(card));
    ok.addEventListener('click', () => {
      const d = new DOMParser().parseFromString(ta.value, 'application/xml');
      const pe = d.getElementsByTagName('parsererror')[0];
      if (pe) { err.textContent = pe.textContent.split('\n')[0]; return; }
      const n = x.ownerDocument.importNode(d.documentElement, true);
      x.replaceWith(n);
      metaStore.set(card.dataset.metaId, n);
      fillMeta(card); scheduleSync();
    });
  }

  // ---------- HTML -> XML ----------
  function serXml(n) {
    switch (n.nodeType) {
      case 3: return escText(n.data);
      case 4: return '<![CDATA[' + n.data + ']]>';
      case 8: return '<!--' + n.data + '-->';
      case 7: return '<?' + n.target + ' ' + n.data + '?>';
      case 1: {
        let s = '<' + n.nodeName;
        for (const a of n.attributes) s += ' ' + a.name + '="' + escAttr(a.value) + '"';
        let inner = '';
        for (const c of n.childNodes) inner += serXml(c);
        return inner === '' ? s + '/>' : s + '>' + inner + '</' + n.nodeName + '>';
      }
    }
    return '';
  }

  function serChildren(h) {
    let out = '';
    for (const c of h.childNodes) out += serHtml(c);
    return out;
  }
  function serHtml(n) {
    if (n.nodeType === 3) return escText(n.data); // NBSPs are kept: sources use them on purpose
    if (n.nodeType !== 1) return '';
    const ds = n.dataset;
    if (ds.ui !== undefined) return '';
    if (ds.metaId) return serXml(metaStore.get(ds.metaId));
    if (ds.comment !== undefined) return '<!--' + ds.comment + '-->';
    if (ds.piTarget !== undefined) return '<?' + ds.piTarget + ' ' + ds.piData + '?>';
    const tag = ds.dita;
    if (!tag) return n.tagName === 'BR' ? '' : serChildren(n); // stray browser markup: keep text only
    let s = '<' + tag;
    for (const [k, v] of getAttrs(n)) s += ' ' + k + '="' + escAttr(v) + '"';
    const inner = serChildren(n);
    return inner === '' ? s + '/>' : s + '>' + inner + '</' + tag + '>';
  }
  function serialize() { return prefix + serHtml(rootHtml) + suffix; }

  // ---------- load ----------
  function load(text, fileName, newBase) {
    text = text.replace(/\r\n/g, '\n');
    if (newBase !== undefined) base = newBase;
    fileLabel = fileName || fileLabel;
    if (lastText !== null && text === lastText) return; // echo of our own edit
    if (!restored) {
      restored = true;
      const st = ds();
      if (st.openMeta) openMeta = new Set(st.openMeta);
      if (st.baseFile === fileLabel && st.baseText) { baseText = st.baseText; baseFile = st.baseFile; }
    }
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const pe = doc.getElementsByTagName('parsererror')[0];
    if (observer) observer.disconnect();
    metaStore = new Map(); metaSeq = 0; current = null;
    page.innerHTML = '';
    docText = text;
    if (pe) {
      rootHtml = null;
      page.innerHTML = '<div class="parse-error"><h2>This file is not well-formed XML</h2><pre></pre><p>Fix it in the source view, the visual editor will refresh automatically.</p></div>';
      page.querySelector('pre').textContent = pe.textContent;
      roundTrip = true;
      scheduleCheck(0);
      return;
    }
    const outer = splitOuter(text, doc.documentElement.nodeName);
    prefix = outer.prefix; suffix = outer.suffix;
    rootHtml = renderNode(doc.documentElement);
    rootHtml.contentEditable = 'true';
    rootHtml.spellcheck = true;
    rootHtml.classList.add('root');
    page.appendChild(rootHtml);
    loadedText = text;
    lastText = serialize();
    roundTrip = lastText === text;
    observer = new MutationObserver(scheduleSync);
    observer.observe(rootHtml, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-attrs'] });
    if (!baseText || baseFile !== fileLabel) { baseFile = fileLabel; setBaseline(text); }
    showInspector(null);
    renderStatus();
    scheduleCheck(0);
    requestLabels();
    scheduleDiff(0);
  }

  function renderStatus() {
    if (active !== api) return;
    const dt = (prefix.match(/<!DOCTYPE\s+(\S+)[^"]*"([^"]*)"/) || []);
    statusEl.innerHTML = '';
    const errs = problems.filter((p) => p.severity === 'error').length;
    const warns = problems.length - errs;
    const pr = document.createElement('button');
    pr.className = 'problems ' + (errs ? 'bad' : warns ? 'warn' : 'ok');
    pr.textContent = errs || warns ? `✖ ${errs}  ⚠ ${warns}` : '✔ no problems';
    pr.title = 'Jump to the next problem';
    pr.addEventListener('click', nextProblem);
    statusEl.append(pr, '  ' + fileLabel + '  ·  ' + (dt[2] || 'no DOCTYPE') + '  ·  ');
    const dtdSpan = document.createElement('span');
    dtdSpan.className = dtdState === 'on' ? 'ok' : dtdState === 'error' ? 'warn' : '';
    dtdSpan.textContent = dtdState === 'on' ? 'DTD validated' : dtdState === 'error' ? 'DTD check failed (see Problems)' : 'DTD check off';
    if (dtdMessage) dtdSpan.title = dtdMessage;
    if (dtdState === 'error' && /Python|lxml/.test(dtdMessage)) dtdSpan.textContent = 'DTD check: Python needed (hover)';
    const rt = document.createElement('span');
    rt.className = roundTrip ? 'ok' : 'warn';
    rt.textContent = roundTrip ? 'round-trip exact' : 'formatting will be normalized on first edit';
    const rdf = document.createElement('span');
    rdf.className = vocabCfg.state === 'ready' ? 'ok' : vocabCfg.state === 'error' ? 'warn' : '';
    rdf.textContent = { ready: 'RDF labels on', loading: 'RDF loading…', error: 'RDF error', off: 'RDF off' }[vocabCfg.state] || '';
    if (vocabCfg.state === 'error') rdf.title = vocabCfg.error || '';
    const parts = [dtdSpan, '  ·  ', rdf];
    if (dtdState === 'off' || vocabCfg.state === 'off' || vocabCfg.state === 'error') {
      const su = document.createElement('button');
      su.className = 'problems'; su.textContent = '⚙ set up'; su.title = 'Choose the DTD, catalog and RDF folders';
      su.addEventListener('click', () => post({ type: 'setup' }));
      parts.push(' ', su);
    }
    if (typeof changes !== 'undefined' && changes.length) {
      const ch = document.createElement('button');
      ch.className = 'problems tc-count'; ch.textContent = `± ${changes.length} change${changes.length > 1 ? 's' : ''}`;
      ch.title = 'Jump to the next change';
      ch.addEventListener('click', () => gotoChange());
      parts.push('  ·  ', ch);
    }
    statusEl.append(...parts, '  ·  ', rt, '  ·  Ctrl+S saves');
  }

  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      if (!rootHtml) return;
      const t = serialize();
      if (t !== lastText) {
        lastText = t; docText = t;
        post({ type: 'edit', text: t });
        scheduleCheck(600);
        scheduleDiff();
      }
    }, 250);
  }

  // ---------- validation ----------
  // Built-in checks run here on the XML text; the extension adds "file exists"
  // and DTD checks and sends everything back as line/column diagnostics.
  function startTagOffsets(text) {
    const offs = [];
    const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^\[>]|\[[\s\S]*?\])*>|<([A-Za-z_][\w.:-]*)/g;
    let m;
    while ((m = re.exec(text))) if (m[1]) offs.push(m.index);
    return offs;
  }
  function lineStarts(text) {
    const s = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) s.push(i + 1);
    return s;
  }
  function posOf(starts, off) {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= off) lo = mid; else hi = mid - 1; }
    return { line: lo, col: off - starts[lo] };
  }
  // HTML targets in the same document order as the XML elements
  function mirrorTargets() {
    const out = [];
    if (!rootHtml) return out;
    out.push(rootHtml);
    (function walk(h) {
      for (const c of h.childNodes) {
        if (c.nodeType !== 1 || c.dataset.ui !== undefined) continue;
        if (c.dataset.metaId) {
          const x = metaStore.get(c.dataset.metaId);
          out.push(c);
          for (let k = x.getElementsByTagName('*').length; k > 0; k--) out.push(c);
          continue;
        }
        if (c.dataset.dita) out.push(c);
        walk(c);
      }
    })(rootHtml);
    return out;
  }

  function scheduleCheck(delay) {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(runChecks, delay);
  }

  const TOPIC_RE = /^(topic|concept|task|reference)$/;
  function runChecks() {
    const text = docText;
    const version = ++checkVersion;
    const starts = lineStarts(text);
    const items = [], refs = [];
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const pe = doc.getElementsByTagName('parsererror')[0];
    if (pe) {
      const m = /line (\d+) at column (\d+)/.exec(pe.textContent) || [0, 1, 1];
      const detail = pe.textContent.replace(/^[\s\S]*?error on line \d+ at column \d+:\s*/, '').split('\n')[0];
      items.push({ line: m[1] - 1, col: Math.max(0, m[2] - 1), severity: 'error', source: 'xml', msg: detail || 'Not well-formed XML' });
      checkState = { version, starts, offs: [], targets: [] };
      post({ type: 'check', version, text, wellFormed: false, items, refs });
      return;
    }
    const offs = startTagOffsets(text);
    const els = Array.from(doc.getElementsByTagName('*'));
    const idx = new Map(els.map((e, i) => [e, i]));
    const pos = (el) => posOf(starts, offs[idx.get(el)] || 0);
    const at = (el, severity, msg) => items.push({ ...pos(el), severity, msg, source: 'dita' });

    const ids = new Map();
    const vocabRefs = [];
    for (const el of els) {
      const tag = el.nodeName;
      const id = el.getAttribute('id');
      if (id !== null) {
        if (!/^[A-Za-z_][\w.-]*$/.test(id)) at(el, 'error', `Invalid id "${id}" (must start with a letter or _ and contain no spaces)`);
        // topic ids are unique per file, element ids per topic
        const scope = TOPIC_RE.test(tag) ? 'topics' : (el.parentElement && el.parentElement.closest('topic,concept,task,reference'));
        if (!ids.has(scope)) ids.set(scope, new Set());
        if (ids.get(scope).has(id)) at(el, 'error', `Duplicate id "${id}"`);
        ids.get(scope).add(id);
      }
      if (TOPIC_RE.test(tag)) {
        if (!el.firstElementChild || el.firstElementChild.nodeName !== 'title') at(el, 'error', `<${tag}> must start with a <title>`);
        if (!id) at(el, 'error', `<${tag}> needs an id`);
      }
      if ((tag === 'title' || tag === 'mainbooktitle') && !el.textContent.trim() && !el.getElementsByTagName('image').length) at(el, 'warning', `Empty <${tag}>`);
      // a figure caption ("Figure 2: ...") must be followed by a picture
      if (tag === 'p' && (/(^|\s)Caption(\s|$)/.test(el.getAttribute('outputclass') || '') || /^\s*(Figure|Fig\.|Figura|Graphique|Gráfico|Chart|Graph)\s*\d+/i.test(el.textContent))
          && /^\s*(Figure|Fig\.|Figura|Graphique|Gráfico|Chart|Graph)\b/i.test(el.textContent)) {
        const near = [el.previousElementSibling, el.nextElementSibling].filter(Boolean);
        const hasPic = near.some((n) => /^(image|fig|object)$/.test(n.nodeName) || n.querySelector('image, object'));
        if (!hasPic) at(el, 'warning', `Figure caption "${el.textContent.replace(/\s+/g, " ").trim().slice(0, 60)}" has no image next to it`);
      }
      if (tag === 'p' && !el.firstElementChild && el.textContent.length > 3 && !el.textContent.replace(/[\s\u00a0\u2000-\u200b\u202f\u3000]/g, '')) {
        const n = (el.textContent.match(/\u00a0/g) || []).length;
        at(el, 'warning', `Paragraph contains only spaces${n ? ` (${n} non-breaking)` : ''}: it shows as empty space`);
      }
      if (tag === 'othermeta') {
        const c = (el.getAttribute('content') || '').trim();
        if (isUri(c) && (keyForName(el.getAttribute('name')) || /_id$/.test(el.getAttribute('name') || ''))) vocabRefs.push({ ...pos(el), name: el.getAttribute('name'), uri: c });
      } else if (tag === 'keyword' && isUri(el.getAttribute('rdf-id'))) {
        vocabRefs.push({ ...pos(el), name: '', uri: el.getAttribute('rdf-id').trim() });
      }
      const href = el.getAttribute('href');
      if (tag === 'image' && !href) at(el, 'error', '<image> has no href');
      if (tag === 'xref' && !href && !el.getAttribute('keyref')) at(el, 'warning', '<xref> has no href');
      if (href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('#') && el.getAttribute('scope') !== 'external') {
        refs.push({ ...pos(el), href });
      }
      if (tag === 'tgroup') {
        const cols = parseInt(el.getAttribute('cols'), 10);
        const specs = Array.from(el.children).filter((c) => c.nodeName === 'colspec').length;
        if (!cols) at(el, 'error', '<tgroup> needs a cols attribute');
        else {
          if (specs && specs !== cols) at(el, 'warning', `<tgroup cols="${cols}"> but ${specs} <colspec> elements`);
          for (const row of el.getElementsByTagName('row')) {
            const entries = Array.from(row.children).filter((c) => c.nodeName === 'entry');
            const spanned = entries.some((e) => e.getAttribute('namest') || e.getAttribute('spanname') || e.getAttribute('morerows'));
            if (!spanned && entries.length > cols) at(row, 'error', `Row has ${entries.length} entries but the table declares cols="${cols}"`);
          }
        }
      }
    }
    checkState = { version, starts, offs, targets: mirrorTargets() };
    post({ type: 'check', version, text, wellFormed: true, items, refs, vocabRefs, lang: docLang() });
  }

  function showDiagnostics(msg) {
    if (!checkState || msg.version !== checkState.version) return; // stale
    dtdState = msg.dtd || 'off';
    dtdMessage = msg.dtdMessage || '';
    page.querySelectorAll('.has-error, .has-warning').forEach((n) => { n.classList.remove('has-error', 'has-warning'); n.removeAttribute('title'); });
    problems = msg.items.map((d) => {
      const off = (checkState.starts[d.line] || 0) + d.col;
      let i = -1, lo = 0, hi = checkState.offs.length - 1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (checkState.offs[mid] <= off) { i = mid; lo = mid + 1; } else hi = mid - 1; }
      return { ...d, target: checkState.targets[Math.max(i, 0)] || rootHtml };
    });
    for (const p of problems) {
      if (!p.target || !p.target.classList) continue;
      p.target.classList.add(p.severity === 'error' ? 'has-error' : 'has-warning');
      p.target.title = (p.target.title ? p.target.title + '\n' : '') + p.msg;
    }
    renderStatus();
    if (current) showInspector(current);
  }

  let problemIdx = -1;
  function nextProblem() {
    if (!problems.length) return;
    problemIdx = (problemIdx + 1) % problems.length;
    const p = problems[problemIdx];
    if (p.target && p.target.scrollIntoView) {
      p.target.scrollIntoView({ block: 'center' });
      if (p.target.dataset && p.target.dataset.dita) showInspector(p.target);
    }
  }

  // ---------- selection / inspector ----------
  function ditaAncestor(node) {
    while (node && node !== page) {
      if (node.nodeType === 1 && node.dataset.dita) return node;
      node = node.parentNode;
    }
    return null;
  }
  function selectionElement() {
    const sel = getSelection();
    if (!sel.rangeCount || !rootHtml || !rootHtml.contains(sel.anchorNode)) return null;
    return ditaAncestor(sel.anchorNode);
  }

  function showInspector(el) {
    if (current) current.classList.remove('is-current');
    current = el;
    if (active !== api) return;
    crumbsEl.innerHTML = '';
    attrsEl.innerHTML = '';
    if (!el) { attrsEl.innerHTML = '<div class="muted">Click an element in the document.</div>'; return; }
    el.classList.add('is-current');
    const chain = [];
    for (let n = el; n && n !== page; n = n.parentNode) if (n.dataset && n.dataset.dita) chain.unshift(n);
    chain.forEach((n, i) => {
      const b = document.createElement('button');
      b.textContent = n.dataset.dita;
      b.className = n === el ? 'on' : '';
      b.addEventListener('click', () => showInspector(n));
      crumbsEl.appendChild(b);
      if (i < chain.length - 1) crumbsEl.append(' › ');
    });

    const mine = problems.filter((p) => p.target === el);
    if (mine.length) {
      const box = document.createElement('div');
      box.className = 'el-problems';
      for (const p of mine) {
        const d = document.createElement('div');
        d.className = p.severity;
        d.textContent = (p.severity === 'error' ? '✖ ' : '⚠ ') + p.msg;
        d.title = `Line ${p.line + 1} (${p.source}) - click to show in source`;
        d.addEventListener('click', () => post({ type: 'reveal', line: p.line, col: p.col }));
        box.appendChild(d);
      }
      crumbsEl.appendChild(box);
    }

    const attrs = getAttrs(el);
    attrs.forEach(([k, v], idx) => {
      const row = document.createElement('div');
      row.className = 'attr';
      const name = document.createElement('label'); name.textContent = k;
      const val = document.createElement('input'); val.value = v;
      val.addEventListener('input', () => { const a = getAttrs(el); a[idx][1] = val.value; setAttrs(el, a); });
      if (k === 'href' && el.dataset.dita === 'image') val.addEventListener('change', () => refreshImage(el));
      const del = document.createElement('button'); del.textContent = '×'; del.title = 'Remove attribute';
      del.addEventListener('click', () => { const a = getAttrs(el); a.splice(idx, 1); setAttrs(el, a); showInspector(el); });
      row.append(name, val, del);
      attrsEl.appendChild(row);
    });
    const add = document.createElement('div');
    add.className = 'attr add';
    add.innerHTML = '<input class="n" placeholder="new attribute"><input class="v" placeholder="value"><button title="Add attribute">＋</button>';
    add.querySelector('button').addEventListener('click', () => {
      const n = add.querySelector('.n').value.trim();
      if (!/^[A-Za-z_:][\w.:-]*$/.test(n)) return;
      const a = getAttrs(el).filter(([k]) => k !== n);
      a.push([n, add.querySelector('.v').value]);
      setAttrs(el, a); showInspector(el);
    });
    attrsEl.appendChild(add);
  }

  document.addEventListener('selectionchange', () => {
    const el = selectionElement();
    if (!el) return;
    if (active !== api) setActive(api);
    if (el !== current) showInspector(el);
  });

  // ---------- track changes ----------
  // Baseline = the file as it was when this editor was opened (or when changes
  // were last cleared). We diff "blocks" (paragraphs, titles, cells, list items,
  // metadata fields, ...) between the baseline and the current text. Nothing is
  // written into the document: marks are CSS classes, CSS highlights and
  // non-serialized ghost elements.
  const TRACK = new Set('title p li sli entry stentry note dt dd shortdesc othermeta keyword mainbooktitle booktitlealt cmd linktext desc lines codeblock pre'.split(' '));
  const META_TRACK = new Set(['othermeta', 'keyword']);
  let baseText = null, baseFile = null;
  let baseDoc = null, changes = [], diffTimer = null, changeIdx = -1;

  function isTracked(el) {
    const t = el.nodeName;
    if (!TRACK.has(t)) return false;
    if (t === 'keyword') return el.parentNode && el.parentNode.nodeName === 'keywords';
    return true;
  }
  function inMeta(el) { return !!(el.parentNode && el.closest && el.closest('prolog,bookmeta,topicmeta')); }
  function trackedBlocks(doc) {
    const out = [];
    const all = Array.from(doc.getElementsByTagName('*'));
    for (const el of all) {
      if (!isTracked(el)) continue;
      if (inMeta(el) && !META_TRACK.has(el.nodeName)) continue;
      let leaf = true;
      for (const d of el.getElementsByTagName('*')) if (isTracked(d)) { leaf = false; break; }
      if (leaf) out.push(el);
    }
    return { all, blocks: out };
  }
  const sigOf = (el) => serXml(el).replace(/\s+/g, ' ').trim();
  const textOf = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim();
  function metaLabel(el) {
    if (el.nodeName === 'othermeta') return `${el.getAttribute('name')} = ${el.getAttribute('content')}`;
    return `keyword "${textOf(el)}"`;
  }

  // LCS diff of two sequences of strings -> list of ops {op:'eq'|'del'|'ins', a, b}
  function diffSeq(A, B, limit) {
    let s = 0;
    while (s < A.length && s < B.length && A[s] === B[s]) s++;
    let ea = A.length, eb = B.length;
    while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
    const ops = [];
    for (let i = 0; i < s; i++) ops.push({ op: 'eq', a: i, b: i });
    const n = ea - s, m = eb - s;
    if (n * m > limit) {
      for (let i = s; i < ea; i++) ops.push({ op: 'del', a: i });
      for (let j = s; j < eb; j++) ops.push({ op: 'ins', b: j });
    } else if (n || m) {
      const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
      for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
        L[i][j] = A[s + i] === B[s + j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
      let i = 0, j = 0;
      while (i < n || j < m) {
        if (i < n && j < m && A[s + i] === B[s + j]) { ops.push({ op: 'eq', a: s + i, b: s + j }); i++; j++; }
        else if (j < m && (i === n || L[i][j + 1] >= L[i + 1][j])) { ops.push({ op: 'ins', b: s + j }); j++; }
        else { ops.push({ op: 'del', a: s + i }); i++; }
      }
    }
    for (let i = ea, j = eb; i < A.length; i++, j++) ops.push({ op: 'eq', a: i, b: j });
    return ops;
  }

  // word-level diff of a block's text: inserted ranges in the new text, and
  // deleted words with the position (in the new text) where they used to be
  function wordDiff(oldText, newText) {
    const tok = (t) => t.split(/(\s+|[.,;:!?()[\]"'«»“”]+)/).filter((x) => x !== '');
    const A = tok(oldText), B = tok(newText);
    const ops = diffSeq(A, B, 250000);
    const ins = [], dels = [];
    let pos = 0, pending = '';
    const flush = () => { if (/\S/.test(pending)) dels.push({ at: pos, text: pending }); pending = ''; };
    for (const o of ops) {
      if (o.op === 'del') { pending += A[o.a]; continue; }
      flush();
      const len = B[o.b].length;
      if (o.op === 'ins' && /\S/.test(B[o.b])) ins.push([pos, pos + len]);
      pos += len;
    }
    flush();
    return { ins, dels };
  }
  const TEXT_FILTER = {
    acceptNode: (n) => (n.parentElement && n.parentElement.closest('[data-ui],[data-comment],[data-pi-target],.meta-card') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  };
  const textWalker = (el) => document.createTreeWalker(el, NodeFilter.SHOW_TEXT, TEXT_FILTER);
  function textRange(el, start, end) {
    const walker = textWalker(el);
    let pos = 0, r = null, n;
    while ((n = walker.nextNode())) {
      const len = n.data.length;
      if (!r && start < pos + len) { r = document.createRange(); r.setStart(n, start - pos); }
      if (r && end <= pos + len) { r.setEnd(n, end - pos); return r; }
      pos += len;
    }
    return null;
  }
  // text node + offset for a character position (ui/ghost text is not counted)
  function textPoint(el, at) {
    const walker = textWalker(el);
    let pos = 0, n, last = null;
    while ((n = walker.nextNode())) {
      if (at <= pos + n.data.length) return { node: n, offset: at - pos };
      pos += n.data.length; last = n;
    }
    return last ? { node: last, offset: last.data.length } : null;
  }

  // keep the caret where it is while marks are added/removed around it
  function saveCaret() {
    const sel = getSelection();
    if (!rootHtml || !sel.rangeCount || !rootHtml.contains(sel.anchorNode)) return null;
    const { anchorNode: node, anchorOffset: off } = sel;
    const upTo = document.createRange();
    upTo.setStart(rootHtml, 0);
    try { upTo.setEnd(node, off); } catch { return null; }
    const walker = textWalker(rootHtml);
    let pos = 0, n;
    while ((n = walker.nextNode())) {
      if (n === node) return pos + off;
      if (!upTo.intersectsNode(n)) break;
      pos += n.data.length;
    }
    return pos;
  }
  function restoreCaret(pos) {
    if (pos === null || pos === undefined || !rootHtml) return;
    const p = textPoint(rootHtml, pos);
    if (!p) return;
    const r = document.createRange();
    r.setStart(p.node, p.offset); r.collapse(true);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
  }

  function setBaseline(text) {
    baseText = text;
    baseDoc = null;
    persist();
  }
  function getBaseDoc() {
    if (!baseDoc && baseText) {
      const d = new DOMParser().parseFromString(baseText, 'application/xml');
      baseDoc = d.getElementsByTagName('parsererror').length ? null : d;
    }
    return baseDoc;
  }

  function scheduleDiff(delay) {
    clearTimeout(diffTimer);
    diffTimer = setTimeout(computeChanges, delay ?? 400);
  }

  function computeChanges() {
    const caret = saveCaret();
    try { computeChangesInner(); } finally { restoreCaret(caret); }
  }
  function computeChangesInner() {
    changes = [];
    clearMarks();
    const bdoc = getBaseDoc();
    if (!rootHtml || !bdoc || !baseText || docText === baseText) { renderChanges(); renderStatus(); return; }
    const cdoc = new DOMParser().parseFromString(docText, 'application/xml');
    if (cdoc.getElementsByTagName('parsererror').length) { renderChanges(); return; }
    const B = trackedBlocks(bdoc), C = trackedBlocks(cdoc);
    const cIndex = new Map(C.all.map((e, i) => [e, i]));
    const targets = mirrorTargets();
    const htmlOf = (el) => targets[cIndex.get(el)] || null;
    const ops = diffSeq(B.blocks.map(sigOf), C.blocks.map(sigOf), 4000000);

    // group consecutive del/ins runs into hunks; pair same-tag del+ins as modifications
    let lastCur = null;
    for (let k = 0; k < ops.length;) {
      if (ops[k].op === 'eq') { lastCur = C.blocks[ops[k].b]; k++; continue; }
      const dels = [], inss = [];
      while (k < ops.length && ops[k].op !== 'eq') { (ops[k].op === 'del' ? dels : inss).push(ops[k]); k++; }
      const anchorEl = lastCur;
      for (const ins of inss) {
        const cur = C.blocks[ins.b];
        const di = dels.findIndex((d) => !d.used && B.blocks[d.a].nodeName === cur.nodeName);
        if (di >= 0) {
          dels[di].used = true;
          changes.push({ kind: 'mod', tag: cur.nodeName, cur, base: B.blocks[dels[di].a], target: htmlOf(cur), meta: META_TRACK.has(cur.nodeName) });
        } else {
          changes.push({ kind: 'ins', tag: cur.nodeName, cur, target: htmlOf(cur), meta: META_TRACK.has(cur.nodeName) });
        }
      }
      for (const d of dels) {
        if (d.used) continue;
        const base = B.blocks[d.a];
        changes.push({ kind: 'del', tag: base.nodeName, base, anchor: anchorEl ? htmlOf(anchorEl) : null, meta: META_TRACK.has(base.nodeName) });
      }
      if (inss.length) lastCur = C.blocks[inss[inss.length - 1].b];
    }
    applyMarks();
    renderChanges();
    renderStatus();
  }

  function clearMarks() {
    page.querySelectorAll('[data-ghost]').forEach((g) => { const p = g.parentNode; g.remove(); if (p && p.normalize) p.normalize(); });
    page.querySelectorAll('.tc-ins, .tc-mod').forEach((n) => { n.classList.remove('tc-ins', 'tc-mod'); if (n.dataset.tcTitle) { n.removeAttribute('title'); delete n.dataset.tcTitle; } });
    if (window.CSS && CSS.highlights) CSS.highlights.delete('dg-ins');
  }

  function applyMarks() {
    const ranges = [];
    for (const c of changes) {
      if (c.meta) continue; // shown inside the metadata cards
      if (c.kind === 'del') {
        const g = document.createElement('div');
        g.className = 'ui tc-ghost'; g.dataset.ui = ''; g.dataset.ghost = ''; g.contentEditable = 'false';
        g.textContent = textOf(c.base) || `<${c.tag}> removed`;
        g.title = `Removed <${c.tag}>`;
        c.ghost = g;
        if (c.anchor && c.anchor.parentNode && c.anchor !== rootHtml) c.anchor.after(g);
        else rootHtml.insertBefore(g, rootHtml.firstChild);
        continue;
      }
      const t = c.target;
      if (!t || !t.classList || t.classList.contains('meta-card')) continue;
      t.classList.add(c.kind === 'ins' ? 'tc-ins' : 'tc-mod');
      if (c.kind === 'mod') {
        const was = textOf(c.base);
        if (!t.title) { t.title = 'Was: ' + (was.length > 300 ? was.slice(0, 300) + '…' : was || '(empty)'); t.dataset.tcTitle = '1'; }
        const wd = wordDiff(c.base.textContent || '', c.cur.textContent || '');
        // deleted words: red struck-through, not editable, never saved (data-ui)
        for (const d of wd.dels.slice().reverse()) {
          const p = textPoint(t, d.at);
          if (!p) continue;
          const span = document.createElement('span');
          span.className = 'ui tc-del-inline'; span.dataset.ui = ''; span.dataset.ghost = ''; span.contentEditable = 'false';
          span.textContent = d.text.trim(); span.title = 'Deleted: ' + d.text.trim();
          if (p.offset >= p.node.data.length) p.node.after(span);
          else if (p.offset === 0) p.node.before(span);
          else { const rest = p.node.splitText(p.offset); rest.before(span); }
        }
        for (const [s0, e0] of wd.ins) { const r = textRange(t, s0, e0); if (r) ranges.push(r); }
      }
    }
    if (ranges.length && window.CSS && CSS.highlights && typeof Highlight === 'function') CSS.highlights.set('dg-ins', new Highlight(...ranges));
  }

  // per metadata card: which rows are new, which baseline rows are gone
  function metaDiff(x) {
    const bdoc = getBaseDoc();
    const res = { added: new Set(), removed: [] };
    if (!bdoc || !baseText || docText === baseText) return res;
    const key = metaKey(x).split(':');
    const bx = bdoc.getElementsByTagName(key[0])[+key[1]];
    if (!bx) return res;
    const rows = (el) => [...el.getElementsByTagName('othermeta'), ...Array.from(el.getElementsByTagName('keyword')).filter((k) => k.parentNode.nodeName === 'keywords')];
    const pool = new Map();
    for (const b of rows(bx)) { const s = sigOf(b); pool.set(s, (pool.get(s) || []).concat([b])); }
    for (const c of rows(x)) {
      const s = sigOf(c), list = pool.get(s);
      if (list && list.length) list.shift(); else res.added.add(c);
    }
    for (const list of pool.values()) res.removed.push(...list);
    return res;
  }

  function revertChange(c) {
    if (c.kind === 'mod' && c.target && !c.meta) {
      c.target.replaceWith(renderNode(c.base));
    } else if (c.kind === 'ins' && c.target && !c.meta) {
      if (isWs(c.target.previousSibling)) c.target.previousSibling.remove();
      c.target.remove();
    } else if (c.kind === 'del' && !c.meta) {
      const el = renderNode(c.base);
      if (c.anchor && c.anchor.parentNode && c.anchor !== rootHtml) {
        if (c.ghost) c.ghost.remove();
        insertAfter(c.anchor, el); // re-creates the indentation before it
      } else if (c.ghost && c.ghost.parentNode) c.ghost.replaceWith(el);
    } else return;
    showInspector(null);
  }

  function renderChanges() {
    if (active !== api) return;
    const box = document.getElementById('changes');
    if (!box) return;
    box.innerHTML = '';
    const head = document.getElementById('changes-head');
    const metaCount = changes.filter((c) => c.meta).length;
    head.textContent = `Changes since opened (${changes.length})`;
    if (!changes.length) { box.innerHTML = '<div class="muted">No changes yet.</div>'; return; }
    const bar = document.createElement('div');
    bar.className = 'tc-bar';
    const clear = document.createElement('button');
    clear.textContent = '✔ Clear (keep all)'; clear.title = 'Accept everything: the current text becomes the new baseline';
    clear.addEventListener('click', () => { setBaseline(docText); scheduleDiff(0); refillOpenCards(); });
    bar.appendChild(clear);
    if (metaCount) { const s = document.createElement('span'); s.className = 'muted'; s.textContent = ` ${metaCount} in metadata`; bar.appendChild(s); }
    box.appendChild(bar);
    changes.slice(0, 300).forEach((c, i) => {
      const row = document.createElement('div');
      row.className = 'tc-item tc-k-' + c.kind;
      const icon = { ins: '✚', del: '✖', mod: '✎' }[c.kind];
      const el = c.kind === 'del' ? c.base : c.cur;
      const txt = c.meta ? metaLabel(el) : textOf(el) || `<${c.tag}>`;
      const lab = document.createElement('span');
      lab.className = 'tc-text';
      lab.textContent = `${icon} ${c.tag}: ${txt.length > 90 ? txt.slice(0, 90) + '…' : txt}`;
      if (c.kind === 'mod') lab.title = 'Was: ' + (c.meta ? metaLabel(c.base) : textOf(c.base));
      lab.addEventListener('click', () => gotoChange(i));
      row.appendChild(lab);
      if (!c.meta) {
        const rv = document.createElement('button');
        rv.textContent = '↶'; rv.title = 'Revert this change';
        rv.addEventListener('click', () => revertChange(c));
        row.appendChild(rv);
      }
      box.appendChild(row);
    });
  }

  function gotoChange(i) {
    if (!changes.length) return;
    changeIdx = ((i ?? changeIdx + 1) + changes.length) % changes.length;
    const c = changes[changeIdx];
    let t = c.kind === 'del' ? (c.ghost || c.anchor) : c.target;
    if (c.meta && t && t.classList && t.classList.contains('meta-card')) {
      if (!openMeta.has(t.dataset.key)) { openMeta.add(t.dataset.key); persist(); fillMeta(t); }
    }
    if (t && t.scrollIntoView) {
      t.scrollIntoView({ block: 'center' });
      t.classList.add('tc-flash'); setTimeout(() => t.classList.remove('tc-flash'), 900);
    }
  }

  // ---------- editing commands ----------
  function template(tag) {
    const ex = rootHtml && rootHtml.querySelector('[data-dita="' + CSS.escape(tag) + '"]');
    if (ex) return getAttrs(ex).filter(([k]) => k === 'class' || k === 'outputclass');
    return DEFAULT_CLASS[tag] ? [['class', DEFAULT_CLASS[tag]]] : [];
  }
  function makeEl(tag) {
    const h = document.createElement(INLINE.has(tag) ? 'span' : 'div');
    h.className = 'd d-' + cssName(tag);
    h.dataset.dita = tag;
    setAttrs(h, template(tag));
    return h;
  }
  function insertAfter(ref, el) {
    const ws = isWs(ref.previousSibling) ? ref.previousSibling.data : '';
    ref.after(el);
    if (ws) ref.after(document.createTextNode(ws));
  }
  function caretAt(el, atEnd) {
    const r = document.createRange();
    r.selectNodeContents(el); r.collapse(!atEnd);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  }
  function splittableAncestor(node) {
    for (let n = ditaAncestor(node); n && n !== rootHtml; n = ditaAncestor(n.parentNode))
      if (SPLITTABLE.has(n.dataset.dita)) return n;
    return null;
  }

  function splitBlock() {
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const r = sel.getRangeAt(0);
    const block = splittableAncestor(r.startContainer);
    if (!block) return;
    r.deleteContents();
    const tail = document.createRange();
    tail.setStart(r.endContainer, r.endOffset);
    tail.setEnd(block, block.childNodes.length);
    const frag = tail.extractContents();
    const nb = block.cloneNode(false);
    nb.classList.remove('is-current');
    nb.appendChild(frag);
    // drop ui decorations and leading whitespace in the new block
    nb.querySelectorAll('[data-ui]').forEach((u) => u.remove());
    if (nb.firstChild && nb.firstChild.nodeType === 3) nb.firstChild.data = nb.firstChild.data.replace(/^\s+/, '');
    insertAfter(block, nb);
    caretAt(nb, false);
  }

  function newAfter() {
    const sel = getSelection();
    const anchor = sel.rangeCount ? sel.getRangeAt(0).startContainer : current;
    const block = splittableAncestor(anchor) || (current && SPLITTABLE.has(current.dataset.dita) ? current : null);
    if (block) {
      const nb = makeEl(block.dataset.dita);
      setAttrs(nb, getAttrs(block));
      insertAfter(block, nb); caretAt(nb, false);
    } else if (current) {
      const p = makeEl('p');
      current.appendChild(p); caretAt(p, false);
    }
  }

  function toggleInline(tag) {
    const sel = getSelection();
    if (!sel.rangeCount || !rootHtml.contains(sel.anchorNode)) return;
    const r = sel.getRangeAt(0);
    for (let n = ditaAncestor(r.commonAncestorContainer); n && n !== rootHtml; n = ditaAncestor(n.parentNode)) {
      if (n.dataset.dita === tag) { unwrap(n); return; }
    }
    if (r.collapsed) return;
    const s = makeEl(tag);
    s.appendChild(r.extractContents());
    r.insertNode(s);
    sel.removeAllRanges();
    const nr = document.createRange(); nr.selectNodeContents(s); sel.addRange(nr);
  }

  function unwrap(el) {
    if (!el || el === rootHtml) return;
    el.querySelectorAll(':scope > [data-ui]').forEach((u) => u.remove());
    el.replaceWith(...el.childNodes);
    showInspector(null);
  }

  function emptyCopy(el) {
    const c = el.cloneNode(true);
    c.classList.remove('is-current');
    c.querySelectorAll('.is-current').forEach((n) => n.classList.remove('is-current'));
    (function strip(n) {
      for (const ch of Array.from(n.childNodes)) {
        if (ch.nodeType === 3) { if (/\S/.test(ch.data)) ch.remove(); }
        else if (ch.nodeType === 1) {
          if (ch.dataset.ui !== undefined || (ch.dataset.dita && INLINE.has(ch.dataset.dita)) || ch.tagName === 'SPAN') ch.remove();
          else strip(ch);
        }
      }
    })(c);
    return c;
  }

  function run(cmd) {
    if (cmd === 'tags') {
      tagsMode = { inline: 'all', all: 'none', none: 'inline' }[tagsMode] || 'inline';
      applyTagsMode(); saveState(); return;
    }
    if (cmd === 'source') { post({ type: 'source' }); return; }
    if (cmd === 'oxygen') {
      oxygenView = !oxygenView; document.body.classList.toggle('style-oxygen', oxygenView);
      app.querySelector('[data-cmd="oxygen"]').classList.toggle('on', oxygenView); saveState(); return;
    }
    if (cmd === 'changes') {
      showChanges = !showChanges; document.body.classList.toggle('tc-off', !showChanges);
      app.querySelector('[data-cmd="changes"]').classList.toggle('on', showChanges); saveState(); return;
    }
    if (!rootHtml) return;
    if (cmd === 'meta') {
      const cards = page.querySelectorAll('.meta-card');
      const anyClosed = Array.from(cards).some((c) => !openMeta.has(c.dataset.key));
      cards.forEach((c) => { anyClosed ? openMeta.add(c.dataset.key) : openMeta.delete(c.dataset.key); fillMeta(c); });
      persist(); return;
    }
    if (cmd === 'b' || cmd === 'i' || cmd === 'u') return toggleInline(cmd);
    if (cmd === 'para') return newAfter();
    if (!current || current === rootHtml) return;
    if ((cmd === 'del' || cmd === 'unwrap') && /^(topic|concept|task|reference|body|conbody|taskbody|refbody|bookmap|map|booktitle|frontmatter|backmatter)$/.test(current.dataset.dita)) {
      statusEl.firstChild && (statusEl.firstChild.textContent = `✖ <${current.dataset.dita}> can't be deleted here (use the source view)`);
      return;
    }
    if (cmd === 'dup') { const c = current.cloneNode(true); c.classList.remove('is-current'); insertAfter(current, c); showInspector(c); }
    if (cmd === 'empty') { const c = emptyCopy(current); insertAfter(current, c); showInspector(c); const t = c.querySelector('.d-p, .d-entry') || c; caretAt(t, false); }
    if (cmd === 'del') { const p = current; if (isWs(p.previousSibling)) p.previousSibling.remove(); p.remove(); showInspector(null); }
    if (cmd === 'unwrap') unwrap(current);
  }

  page.addEventListener('mousedown', () => { if (active !== api) setActive(api); });
  // Ctrl+click (Cmd+click) follows a link, like in VS Code's text editor
  page.addEventListener('click', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    let el = ditaAncestor(e.target);
    while (el && !getAttrs(el).some(([k]) => k === 'href')) el = el.parentElement ? ditaAncestor(el.parentElement) : null;
    if (!el) return;
    e.preventDefault(); e.stopPropagation();
    followLink((getAttrs(el).find(([k]) => k === 'href') || [])[1] || '');
  }, true);
  page.addEventListener('click', (e) => {
    if (e.target.closest('.meta-card')) return;
    const el = ditaAncestor(e.target);
    if (el) showInspector(el);
  });

  page.addEventListener('keydown', (e) => {
    if (e.target.closest && e.target.closest('.meta-card')) return;
    if (e.key === 'Enter') { e.preventDefault(); splitBlock(); return; }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'b' || k === 'i' || k === 'u') { e.preventDefault(); toggleInline(k); }
    }
  });
  page.addEventListener('paste', (e) => {
    if (e.target.closest && e.target.closest('.meta-card')) return;
    e.preventDefault();
    const t = (e.clipboardData.getData('text/plain') || '').replace(/\s*\n\s*/g, ' ');
    document.execCommand('insertText', false, t);
  });
  page.addEventListener('drop', (e) => e.preventDefault());


    api = {
      id: docId,
      page,
      load,
      run,
      serialize: () => serialize(),
      loadedText: () => loadedText,
      showDiagnostics,
      recheck: () => scheduleCheck(0),
      onVocabConfig(wasState) {
        if (wasState !== vocabCfg.state && vocabCfg.state !== 'ready') labels.clear();
        requestLabels(); updateLabelCells(); refillOpenCards(); renderStatus();
      },
      onLabels(map) { for (const [u, d] of Object.entries(map)) labels.set(u, d); updateLabelCells(); refillOpenCards(); },
      onVocabResults(items) { if (pickerCb) pickerCb(items); },
      refreshUi() { renderStatus(); renderChanges(); showInspector(current); },
      get fileLabel() { return fileLabel; },
      get changeCount() { return changes.length; },
    };
    return api;
  }

  function setActive(d) {
    if (active === d) return;
    active = d;
    pagesRoot.querySelectorAll('.book-topic.active-doc').forEach((n) => n.classList.remove('active-doc'));
    const wrap = d && d.page.closest('.book-topic');
    if (wrap) wrap.classList.add('active-doc');
    if (d) d.refreshUi();
  }

  // ---------- whole document (a map and all its topics) ----------
  function clearDocs() {
    docs.clear(); active = null;
    pagesRoot.innerHTML = '';
  }
  function singleDoc() {
    if (!docs.has('') || bookMode) {
      clearDocs(); bookMode = false;
      const d = createDoc('', pagesRoot);
      docs.set('', d); setActive(d);
    }
    return docs.get('');
  }
  function updateBookButton() {
    const b = app.querySelector('[data-cmd="book"]');
    b.hidden = !isMap;
    b.classList.toggle('on', bookMode);
    document.body.classList.toggle('book-mode', bookMode);
  }
  function buildBook(m) {
    clearDocs(); bookMode = true; isMap = true;
    // the map itself: collapsed by default, it holds the book title and document metadata
    const mapWrap = document.createElement('section');
    mapWrap.className = 'book-map' + (stateObj.mapOpen ? ' open' : '');
    const mapHead = document.createElement('div');
    mapHead.className = 'book-head';
    mapHead.textContent = `🗺 ${m.map.fileName}: map, document metadata and topic order (${m.topics.length} topics)`;
    mapHead.addEventListener('click', () => { mapWrap.classList.toggle('open'); stateObj.mapOpen = mapWrap.classList.contains('open'); saveState(); });
    const mapBody = document.createElement('div');
    mapBody.className = 'book-body';
    mapWrap.append(mapHead, mapBody);
    pagesRoot.appendChild(mapWrap);
    const mapDoc = createDoc('', mapBody);
    docs.set('', mapDoc);
    mapDoc.load(m.map.text, m.map.fileName, m.map.base);
    let first = null;
    m.topics.forEach((t, i) => {
      const wrap = document.createElement('section');
      wrap.className = 'book-topic';
      wrap.id = 'topic-' + t.doc;
      const head = document.createElement('div');
      head.className = 'book-head';
      const name = document.createElement('span');
      name.textContent = `${i + 1}. ${t.fileName}`;
      head.appendChild(name);
      if (!t.missing) {
        const src = document.createElement('button');
        src.textContent = '{ } source'; src.title = 'Open this topic as XML';
        src.addEventListener('click', () => vscode.postMessage({ type: 'source', doc: t.doc }));
        head.appendChild(src);
      }
      wrap.appendChild(head);
      pagesRoot.appendChild(wrap);
      if (t.missing) {
        const miss = document.createElement('div');
        miss.className = 'book-missing';
        miss.textContent = `This topic is referenced by the map but the file was not found: ${t.href}`;
        wrap.appendChild(miss);
        return;
      }
      const d = createDoc(t.doc, wrap);
      docs.set(t.doc, d);
      d.load(t.text, t.fileName, t.base);
      if (!first) first = d;
    });
    setActive(first || mapDoc);
    updateBookButton();
  }

  app.querySelector('.toolbar').addEventListener('mousedown', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    e.preventDefault(); // keep the text selection
    if (b.dataset.cmd === 'book') { vscode.postMessage({ type: 'bookMode', on: !bookMode }); return; }
    const d = active || docs.values().next().value;
    if (d) d.run(b.dataset.cmd);
  });

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m) return;
    if (m.type === 'book') { buildBook(m); return; }
    if (m.type === 'vocabConfig') { const was = vocabCfg.state; vocabCfg = m.config; docs.forEach((d) => d.onVocabConfig(was)); return; }
    if (m.type === 'recheck') { docs.forEach((d) => d.recheck()); return; }
    if (m.type === 'labels') { docs.forEach((d) => d.onLabels(m.map)); return; }
    if (m.type === 'load' && !m.doc) {
      isMap = /\.ditamap$/i.test(m.fileName || '');
      if (m.mode === 'single' && bookMode) clearDocs(), (bookMode = false);
      const d = bookMode && docs.has('') ? docs.get('') : singleDoc();
      d.load(m.text, m.fileName, m.base);
      updateBookButton();
      return;
    }
    const d = docs.get(m.doc || '');
    if (!d) return;
    if (m.type === 'load') d.load(m.text, m.fileName, m.base);
    else if (m.type === 'diagnostics') d.showDiagnostics(m);
    else if (m.type === 'vocabResults') d.onVocabResults(m.items);
    else if (m.type === 'reveal') { d.page.scrollIntoView({ block: 'start' }); setActive(d); }
  });

  const ctrlState = (e) => document.body.classList.toggle('ctrl-down', !!(e.ctrlKey || e.metaKey));
  window.addEventListener('keydown', ctrlState); window.addEventListener('keyup', ctrlState);
  window.addEventListener('blur', () => document.body.classList.remove('ctrl-down'));

  // exposed for tests
  window.ditaEditor = {
    serialize: (id) => (id === undefined ? active : docs.get(id)).serialize(),
    loadedText: () => active.loadedText(),
    run: (c) => active.run(c),
    docs,
    get active() { return active; },
  };
  vscode.postMessage({ type: 'ready' });
})();
