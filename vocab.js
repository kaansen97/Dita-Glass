// DITA Glass - controlled vocabularies from SKOS RDF files.
// rdfread.js turns the RDF folder into a cached index (no Python needed); this module
// and answers "what is this ID?" and "find concepts matching ..." for the webview.
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { readVocabularies } = require('./rdfread');

// metadata name (without the _id suffix) -> vocabulary key (RDF file name without CBV_ and _vN)
const DEFAULT_MAP = {
  BodyIssuing: 'bodies', BodyConcerned: 'bodies', OtherBodyMentioned: 'bodies',
  CountryTerritoryConcerned: 'countries', CountryTerritoryMainlyConcerned: 'countries', OtherCountryMentioned: 'countries',
  DocumentType: 'document_types', DocumentSubType: 'document_subtypes',
  Source_issuing: 'document_sources', Topic_source: 'document_sources',
  Version: 'document_versions', Status: 'document_status', Periodicity: 'document_periodicity',
  MainKeyword: 'thesaurus', Keyword: 'thesaurus', keyword: 'thesaurus',
  crn_objectives: 'crn_objectives',
  OrganizationConcerned: 'organizations', OrganizationMainlyConcerned: 'organizations', OtherOrganizationMentioned: 'organizations',
  ProductConcerned: 'product_dictionary', OtherProductMentioned: 'product_dictionary',
  TopicType: 'topic_types', Article_basis: 'articles', OtherArticleMentioned: 'articles',
  AccessType: 'access_rights', ContentSource: 'content_source',
};

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

class Vocabularies {
  constructor(context) {
    this.context = context;
    this.state = 'off'; // off | loading | ready | error
    this.error = '';
    this.data = null;
    this.promise = null;
    this.listeners = new Set();
  }

  config() {
    const cfg = vscode.workspace.getConfiguration('ditaGlass');
    return {
      folder: (cfg.get('rdfFolder') || '').trim(),
      map: { ...DEFAULT_MAP, ...(cfg.get('vocabularyMap') || {}) },
    };
  }

  reset() {
    this.state = 'off'; this.data = null; this.promise = null; this.error = '';
  }

  onReady(fn) { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; }

  ensure() {
    if (this.promise) return this.promise;
    const { folder } = this.config();
    if (!folder) { this.state = 'off'; return (this.promise = Promise.resolve(null)); }
    if (!fs.existsSync(folder)) {
      this.state = 'error'; this.error = `RDF folder not found: ${folder}`;
      return (this.promise = Promise.resolve(null));
    }
    this.state = 'loading';
    const cacheDir = this.context.globalStorageUri ? this.context.globalStorageUri.fsPath : null;
    const exclude = vscode.workspace.getConfiguration('ditaGlass').get('vocabularyExclude') || {};
    this.promise = readVocabularies(folder, cacheDir, exclude)
      .then((raw) => {
        this.index(raw);
        this.state = 'ready';
        if (!raw.concepts || !Object.keys(raw.concepts).length) { this.state = 'error'; this.error = `No SKOS concepts found in the .rdf files of ${folder}`; }
      })
      .catch((e) => { this.state = 'error'; this.error = `Could not read RDF vocabularies: ${e.message}`; })
      .then(() => { this.listeners.forEach((fn) => fn()); return this.data; });
    return this.promise;
  }

  index(raw) {
    const vocabOf = new Map();
    const search = new Map(); // key -> [{uri, text}]
    for (const [key, uris] of Object.entries(raw.vocabs)) {
      const list = [];
      for (const u of uris) {
        vocabOf.set(u, key);
        const c = raw.concepts[u];
        if (c) list.push({ uri: u, text: fold([...Object.values(c.l), ...c.a, u.split('/').pop()].join(' | ')) });
      }
      search.set(key, list);
    }
    this.data = { concepts: raw.concepts, vocabOf, search, keys: Object.keys(raw.vocabs) };
  }

  keyForName(name) {
    const base = String(name || '').replace(/_id$/, '');
    return this.config().map[base] || null;
  }

  label(uri, lang) {
    const c = this.data && this.data.concepts[uri];
    if (!c) return null;
    return c.l[lang] || c.l.en || Object.values(c.l)[0] || c.a[0] || null;
  }

  describe(uri, lang) {
    if (!this.data) return undefined;
    const c = this.data.concepts[uri];
    if (!c) return null;
    return { label: this.label(uri, lang), vocab: this.data.vocabOf.get(uri) || '', labels: c.l };
  }

  find(key, q, lang, limit = 40) {
    if (!this.data) return [];
    const words = fold(q).split(/\s+/).filter(Boolean);
    const lists = key && this.data.search.has(key) ? [this.data.search.get(key)] : [...this.data.search.values()];
    const out = [];
    for (const list of lists) {
      for (const it of list) {
        if (!words.every((w) => it.text.includes(w))) continue;
        const label = this.label(it.uri, lang) || it.uri;
        const f = fold(label);
        const score = (f === fold(q) ? 0 : f.startsWith(words[0] || '') ? 1 : 2) + label.length / 1000;
        out.push({ uri: it.uri, label, vocab: this.data.vocabOf.get(it.uri), score });
      }
    }
    out.sort((a, b) => a.score - b.score);
    return out.slice(0, limit).map(({ score, ...r }) => r);
  }

  // diagnostics for controlled values found by the webview
  check(refs, lang) {
    if (!this.data) return [];
    const items = [];
    for (const r of refs) {
      const known = this.data.concepts[r.uri];
      const where = r.name ? `${r.name}` : 'keyword rdf-id';
      if (!known) {
        items.push({ line: r.line, col: r.col, severity: 'warning', source: 'rdf', msg: `${where}: "${r.uri}" is not in the RDF vocabularies` });
        continue;
      }
      const expected = r.name ? this.keyForName(r.name) : 'thesaurus';
      const actual = this.data.vocabOf.get(r.uri);
      if (expected && actual && expected !== actual && this.data.search.has(expected)) {
        items.push({ line: r.line, col: r.col, severity: 'warning', source: 'rdf',
          msg: `${where}: "${this.label(r.uri, lang)}" is a ${actual} concept, expected ${expected}` });
      }
    }
    return items;
  }

  // what the webview needs to build its editing UI
  webviewConfig() {
    const map = this.config().map;
    return { state: this.state, error: this.error, map, keys: this.data ? this.data.keys : [] };
  }
}

module.exports = { Vocabularies, DEFAULT_MAP };
