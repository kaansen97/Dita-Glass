// DITA Glass - read SKOS vocabularies (RDF/XML) without Python.
// Works on the flat RDF/XML that the vocabulary exports use: top-level
// <rdf:Description rdf:about="..."> (or <skos:Concept rdf:about="...">)
// blocks carrying skos:prefLabel / altLabel / hiddenLabel with xml:lang.
// Result: { vocabs: {key: [uri...]}, concepts: {uri: {l: {lang: label}, a: [alt...]}} }
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  return ENT[e.toLowerCase()] ?? m;
});

// CBV_countries_v15.rdf -> countries ; CRN_objectives.rdf -> crn_objectives
function vocabKey(file) {
  return path.basename(file, path.extname(file)).toLowerCase().replace(/^cbv_/, '').replace(/_v\d+$/, '');
}

const BLOCK = /<([A-Za-z][\w.-]*:[A-Za-z][\w.-]*)\b([^>]*?)\brdf:about\s*=\s*"([^"]*)"([^>]*?)(\/?)>/g;
const LABEL = /<(?:skos:)(prefLabel|altLabel|hiddenLabel)\b([^>]*)>([\s\S]*?)<\/skos:\1>/g;
const LANG = /xml:lang\s*=\s*"([^"]*)"/;
const SKIP_TYPE = /<rdf:type\s+rdf:resource\s*=\s*"[^"]*(?:skos\/core#ConceptScheme|owl#Ontology)"/;
const WITHIN = /<[\w.-]+:within\s+rdf:resource\s*=\s*"([^"]*)"/g;
const XL_REF = /<skosxl:prefLabel\s+rdf:resource\s*=\s*"([^"]*)"/g;
const XL_FORM = /<skosxl:literalForm\b([^>]*)>([\s\S]*?)<\/skosxl:literalForm>/;

// exclude: { labels: [label texts to ignore], scopes: [skip concepts whose :within scope URI ends with one of these] }
function parseText(text, exclude = {}) {
  const badLabels = new Set(exclude.labels || []);
  const badScopes = exclude.scopes || [];
  const concepts = new Map(), skip = new Set(), xlRefs = new Map(), xlLabels = new Map();
  let m;
  BLOCK.lastIndex = 0;
  while ((m = BLOCK.exec(text))) {
    const [, tag, , uri, , selfClose] = m;
    if (selfClose) continue;
    const close = text.indexOf(`</${tag}>`, BLOCK.lastIndex);
    if (close < 0) break;
    const body = text.slice(BLOCK.lastIndex, close);
    BLOCK.lastIndex = close + tag.length + 3;
    if (SKIP_TYPE.test(body)) { skip.add(uri); continue; }
    if (badScopes.length) {
      let w, out = false;
      WITHIN.lastIndex = 0;
      while ((w = WITHIN.exec(body))) if (badScopes.some((sc) => w[1].endsWith(sc))) out = true;
      if (out) { skip.add(uri); continue; }
    }
    const form = XL_FORM.exec(body);
    if (form) {
      const lang = ((LANG.exec(form[1]) || [])[1] || 'en').slice(0, 2).toLowerCase();
      xlLabels.set(uri, [lang, decode(form[2].trim())]);
    }
    let r;
    XL_REF.lastIndex = 0;
    while ((r = XL_REF.exec(body))) { if (!xlRefs.has(uri)) xlRefs.set(uri, []); xlRefs.get(uri).push(r[1]); }
    let l;
    LABEL.lastIndex = 0;
    while ((l = LABEL.exec(body))) {
      const text2 = decode(l[3]).replace(/\s+/g, ' ').trim();
      if (!text2 || badLabels.has(text2)) continue;
      if (!concepts.has(uri)) concepts.set(uri, { l: {}, a: [] });
      const e = concepts.get(uri);
      const lang = ((LANG.exec(l[2]) || [])[1] || 'en').slice(0, 2).toLowerCase();
      if (l[1] === 'prefLabel' && !(lang in e.l)) e.l[lang] = text2;
      else if (l[1] !== 'prefLabel' && !e.a.includes(text2)) e.a.push(text2);
    }
  }
  for (const [uri, refs] of xlRefs) {
    for (const ref of refs) {
      const lab = xlLabels.get(ref);
      if (!lab || !lab[1]) continue;
      if (!concepts.has(uri)) concepts.set(uri, { l: {}, a: [] });
      const e = concepts.get(uri);
      if (!(lab[0] in e.l)) e.l[lab[0]] = lab[1];
    }
  }
  for (const u of skip) concepts.delete(u);
  for (const u of xlLabels.keys()) concepts.delete(u); // label nodes are not concepts
  return concepts;
}

// Reads all *.rdf files in the folder; caches the result in cacheDir until a file changes.
async function readVocabularies(folder, cacheDir, exclude = {}) {
  const files = (await fs.promises.readdir(folder)).filter((f) => /\.rdf$/i.test(f)).sort();
  const stamps = [];
  for (const f of files) stamps.push(`${f}:${(await fs.promises.stat(path.join(folder, f))).mtimeMs}`);
  const key = crypto.createHash('sha1').update(path.resolve(folder) + '|' + stamps.join(';') + '|js2|' + JSON.stringify(exclude)).digest('hex').slice(0, 16);
  const cacheFile = cacheDir ? path.join(cacheDir, `vocab-${key}.json`) : null;
  if (cacheFile) {
    try { return JSON.parse(await fs.promises.readFile(cacheFile, 'utf8')); } catch { /* not cached yet */ }
  }
  const vocabs = {}, concepts = {};
  for (const f of files) {
    const text = await fs.promises.readFile(path.join(folder, f), 'utf8');
    const found = parseText(text, exclude);
    await new Promise((r) => setImmediate(r)); // stay responsive between files
    const k = vocabKey(f);
    vocabs[k] = vocabs[k] || [];
    for (const [u, e] of found) {
      if (concepts[u]) {
        for (const [lang, t] of Object.entries(e.l)) if (!(lang in concepts[u].l)) concepts[u].l[lang] = t;
      } else {
        concepts[u] = e;
        vocabs[k].push(u);
      }
    }
  }
  const raw = { vocabs, concepts };
  if (cacheFile) {
    try {
      await fs.promises.mkdir(cacheDir, { recursive: true });
      for (const old of await fs.promises.readdir(cacheDir)) {
        if (/^vocab-[0-9a-f]+\.json$/.test(old) && old !== path.basename(cacheFile)) await fs.promises.unlink(path.join(cacheDir, old)).catch(() => {});
      }
      await fs.promises.writeFile(cacheFile, JSON.stringify(raw));
    } catch { /* cache is optional */ }
  }
  return raw;
}

module.exports = { readVocabularies, parseText, vocabKey };
