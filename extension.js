// DITA Glass - extension host side.
// The webview (media/editor.js) owns rendering, editing and built-in checks.
// This file moves text between the VS Code document and the webview, checks
// that referenced files exist, runs DTD validation (python + lxml) and
// publishes everything to the Problems panel.
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { registerTree, mapHrefs } = require('./tree');
const { Vocabularies } = require('./vocab');
const { findPython, resetPython } = require('./python');

const VIEW_TYPE = 'ditaGlass.visualEditor';

// Why an edit from the webview looks dangerous (or null when it looks normal).
function editRisk(cur, next) {
  if (!next.trim()) return 'it would empty the file';
  const rootOf = (t) => (t.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>\[]*(\[[\s\S]*?\])?[^>]*>/g, '').match(/<([A-Za-z_][\w.:-]*)/) || [])[1];
  const a = rootOf(cur), b = rootOf(next);
  if (a && a !== b) return `the root element would change from <${a}> to <${b || 'nothing'}>`;
  if (cur.length > 2000 && next.length < cur.length * 0.5) return `it would remove ${Math.round((1 - next.length / cur.length) * 100)}% of the document`;
  return null;
}
const norm = (t) => t.replace(/\r\n/g, '\n');
const isExternal = (href) => /^[a-z][a-z0-9+.-]*:/i.test(href);

class DitaEditorProvider {
  constructor(context, diagnostics, vocab) {
    this.context = context;
    this.diagnostics = diagnostics;
    this.vocab = vocab;
  }

  resolveCustomTextEditor(document, panel) {
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const docDir = vscode.Uri.file(path.dirname(document.fileName));
    const roots = [media, docDir, vscode.Uri.file(path.dirname(docDir.fsPath))];
    for (const f of vscode.workspace.workspaceFolders || []) roots.push(f.uri);
    panel.webview.options = { enableScripts: true, localResourceRoots: roots };
    panel.webview.html = this.html(panel.webview, media);

    const isMap = /\.ditamap$/i.test(document.fileName);
    let disposed = false;
    // never throw when the panel was closed while we were busy
    const post = (m) => { if (disposed) return; try { panel.webview.postMessage(m); } catch { /* panel closed */ } };
    const baseOf = (doc) => panel.webview.asWebviewUri(vscode.Uri.file(path.dirname(doc.fileName))).toString();

    // Every file shown in this tab: '' is the tab's own file; in the whole-document
    // view of a map, each topic gets an id ('t0', 't1', ...).
    const files = new Map();
    const track = (id, doc) => { files.set(id, { id, doc, lastFromWebview: null, checkSeq: 0, saveTimer: null, checked: false }); return files.get(id); };
    track('', document);
    const fileOf = (msg) => files.get(msg.doc || '');
    const fileOfDocument = (doc) => [...files.values()].find((f) => f.doc.uri.toString() === doc.uri.toString());

    const bookWanted = () => isMap && this.context.globalState.get('ditaGlass.bookMode',
      vscode.workspace.getConfiguration('ditaGlass').get('openMapsAsDocument', true));

    const load = async () => {
      if (disposed) return;
      for (const id of [...files.keys()]) if (id) { this.diagnostics.delete(files.get(id).doc.uri); files.delete(id); }
      if (!bookWanted()) {
        post({ type: 'load', mode: 'single', text: document.getText(), fileName: path.basename(document.fileName), base: baseOf(document) });
        return;
      }
      // whole document: the map, then every topic it references, in map order
      const topics = [];
      const seen = new Set();
      let i = 0;
      for (const href of mapHrefs(document.getText())) {
        if (isExternal(href)) continue;
        const file = path.resolve(path.dirname(document.fileName), decodeURIComponent(href.split('#')[0]));
        if (seen.has(file.toLowerCase())) continue;
        seen.add(file.toLowerCase());
        const id = 't' + i++;
        if (!fs.existsSync(file)) { topics.push({ doc: id, href, fileName: path.basename(file), missing: true }); continue; }
        try {
          const tdoc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
          track(id, tdoc);
          topics.push({ doc: id, href, fileName: path.basename(file), text: tdoc.getText(), base: baseOf(tdoc) });
        } catch (e) {
          topics.push({ doc: id, href, fileName: path.basename(file), missing: true });
        }
      }
      post({ type: 'book', map: { text: document.getText(), fileName: path.basename(document.fileName), base: baseOf(document) }, topics });
    };
    const sendVocab = () => post({ type: 'vocabConfig', config: this.vocab.webviewConfig() });

    const saveSoon = (f) => {
      // topics shown inside the map are not open in their own tab: save them like auto-save would
      clearTimeout(f.saveTimer);
      f.saveTimer = setTimeout(() => { if (f.doc.isDirty && !f.doc.isClosed) f.doc.save(); }, 1000);
    };

    const subs = [
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length === 0) return;
        const f = fileOfDocument(e.document);
        if (!f) return;
        if (f.lastFromWebview !== null && norm(e.document.getText()) === f.lastFromWebview) return; // our own echo
        if (f.id === '' && bookWanted()) { load(); return; } // the map changed elsewhere: rebuild the whole document
        post({ type: 'load', doc: f.id || undefined, text: e.document.getText(), fileName: path.basename(e.document.fileName), base: baseOf(e.document) });
      }),
      vscode.workspace.onDidSaveTextDocument((d) => {
        // saving the map also saves the topics edited inside it
        if (d.uri.toString() !== document.uri.toString()) return;
        for (const f of files.values()) if (f.id && f.doc.isDirty) f.doc.save();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('ditaGlass')) return;
        if (e.affectsConfiguration('ditaGlass.rdfFolder') || e.affectsConfiguration('ditaGlass.vocabularyMap')) {
          this.vocab.ensure();
          sendVocab();
        }
        post({ type: 'recheck' });
      }),
      this.vocab.onReady(() => { sendVocab(); post({ type: 'recheck' }); }),
    ];
    panel.onDidDispose(() => {
      disposed = true;
      subs.forEach((s) => s.dispose());
      for (const f of files.values()) {
        this.diagnostics.delete(f.doc.uri);
        if (f.id && f.doc.isDirty) f.doc.save();
      }
    });

    const onMessage = async (msg) => {
      switch (msg.type) {
        case 'ready':
          load();
          sendVocab();
          this.vocab.ensure();
          break;
        case 'bookMode':
          await this.context.globalState.update('ditaGlass.bookMode', !!msg.on);
          load();
          break;
        case 'resolve': {
          await this.vocab.ensure();
          const map = {};
          for (const u of msg.uris || []) map[u] = this.vocab.describe(u, msg.lang) ?? null;
          post({ type: 'labels', map, state: this.vocab.state });
          break;
        }
        case 'vocabSearch': {
          await this.vocab.ensure();
          post({ type: 'vocabResults', doc: msg.doc, reqId: msg.reqId, items: this.vocab.find(msg.key, msg.q, msg.lang) });
          break;
        }
        case 'setup':
          vscode.commands.executeCommand('ditaGlass.setup');
          break;
        case 'edit': {
          const f = fileOf(msg);
          if (!f) return;
          const tdoc = f.doc;
          const next = norm(msg.text);
          const cur = norm(tdoc.getText());
          if (cur === next) return;
          // safety net: never silently empty or gut a document
          const risk = editRisk(cur, next);
          if (risk) {
            const ok = await vscode.window.showWarningMessage(
              `DITA Glass stopped an edit to ${path.basename(tdoc.fileName)}: ${risk}. Apply it anyway?`,
              { modal: true, detail: 'Choose Cancel to keep the file as it is. The editor will reload the current file.' }, 'Apply');
            if (ok !== 'Apply') {
              f.lastFromWebview = null;
              post({ type: 'load', doc: f.id || undefined, text: tdoc.getText(), fileName: path.basename(tdoc.fileName), base: baseOf(tdoc) });
              return;
            }
          }
          f.lastFromWebview = next;
          const edit = new vscode.WorkspaceEdit();
          const full = tdoc.validateRange(new vscode.Range(0, 0, Number.MAX_SAFE_INTEGER, 0));
          edit.replace(tdoc.uri, full, msg.text);
          await vscode.workspace.applyEdit(edit);
          if (f.id) saveSoon(f); // topics shown inside a map have no tab of their own: always save them
          break;
        }
        case 'check': {
          const f = fileOf(msg);
          if (!f) return;
          const seq = ++f.checkSeq;
          // in the whole-document view, the slow DTD check runs once a topic is edited
          const skipDtd = !!f.id && !f.checked;
          f.checked = true;
          const items = await this.check(f.doc, msg, skipDtd);
          if (seq !== f.checkSeq) return; // a newer check is running
          this.publish(f.doc, items);
          post({ type: 'diagnostics', doc: msg.doc, version: msg.version, items, dtd: skipDtd ? 'off' : this.dtdStatus, dtdMessage: skipDtd ? '' : this.dtdMessage || '' });
          break;
        }
        case 'open': {
          const f = fileOf(msg) || files.get('');
          const href = String(msg.href || '');
          if (isExternal(href)) {
            vscode.env.openExternal(vscode.Uri.parse(href));
          } else if (href) {
            const file = decodeURIComponent(href.split('#')[0]);
            vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.resolve(path.dirname(f.doc.fileName), file)));
          }
          break;
        }
        case 'reveal': {
          const f = fileOf(msg) || files.get('');
          const pos = new vscode.Position(msg.line, msg.col);
          vscode.window.showTextDocument(f.doc, { viewColumn: vscode.ViewColumn.Beside, selection: new vscode.Range(pos, pos) });
          break;
        }
        case 'source': {
          const f = fileOf(msg) || files.get('');
          vscode.commands.executeCommand('vscode.openWith', f.doc.uri, 'default', vscode.ViewColumn.Beside);
          break;
        }
      }
    };
    panel.webview.onDidReceiveMessage(onMessage);
    // automated tests only (DG_TEST set): lets a test send what the editor would send
    if (process.env.DG_TEST) this.testHooks = { onMessage, files, isBook: () => files.size > 1 };
  }

  // ---------- validation ----------
  async check(document, msg, skipDtd) {
    const items = (msg.items || []).slice();
    const dir = path.dirname(document.fileName);
    for (const r of msg.refs || []) {
      const rel = decodeURIComponent(String(r.href).split('#')[0]);
      if (!rel) continue;
      if (!fs.existsSync(path.resolve(dir, rel))) {
        items.push({ line: r.line, col: r.col, severity: 'error', source: 'references', msg: `File not found: ${r.href}` });
      }
    }
    if (msg.vocabRefs && msg.vocabRefs.length && (await this.vocab.ensure())) {
      items.push(...this.vocab.check(msg.vocabRefs, msg.lang));
    }
    if (msg.wellFormed && !skipDtd) items.push(...(await this.dtdCheck(msg.text)));
    return items;
  }

  dtdCheck(text) {
    const cfg = vscode.workspace.getConfiguration('ditaGlass');
    const folder = (cfg.get('dtdFolder') || '').trim();
    const catalogs = (cfg.get('catalogFiles') || []).map((c) => String(c).trim()).filter(Boolean);
    if (!cfg.get('validateWithDtd') || !folder) { this.dtdStatus = 'off'; return Promise.resolve([]); }
    const missing = [folder, ...catalogs].filter((p) => p && !fs.existsSync(p));
    if (missing.length) {
      this.dtdStatus = 'error';
      return Promise.resolve([{ line: 0, col: 0, severity: 'warning', source: 'dtd', msg: `DTD check: path not found: ${missing.join(', ')} (check the DITA Glass settings)` }]);
    }
    return this.runDtd(text, folder, catalogs, cfg.get('pythonPath') || 'python');
  }

  runDtd(text, folder, catalogs, configuredPython) {
    const run = () => this.runDtdNow(text, folder, catalogs, configuredPython);
    this.dtdQueue = (this.dtdQueue || Promise.resolve()).then(run, run);
    return this.dtdQueue;
  }

  async runDtdNow(text, folder, catalogs, configuredPython) {
    const py = await findPython(configuredPython);
    const warn = (msg) => { this.dtdStatus = 'error'; this.dtdMessage = msg; return [{ line: 0, col: 0, severity: 'warning', source: 'dtd', msg }]; };
    if (!py) {
      return warn('DTD check needs Python 3, but none was found on this PC. Install Python from python.org (tick "Add python.exe to PATH"), '
        + 'then run "py -m pip install lxml", or set ditaGlass.pythonPath. Editing, RDF labels and the built-in checks work without it.');
    }
    if (!py.lxml) return warn(`DTD check needs the lxml package for Python (${py.path}). Install it with: "${py.path}" -m pip install lxml`);
    const script = path.join(this.context.extensionPath, 'validate_dtd.py');
    return new Promise((resolve) => {
      const child = execFile(py.exe, [...py.args, '-I', script, folder, catalogs.join(';')], { timeout: 120000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        try {
          const out = JSON.parse(stdout);
          const setup = out.find((d) => d.source === 'dtd-setup');
          this.dtdStatus = setup ? 'error' : 'on';
          this.dtdMessage = setup ? setup.message : '';
          resolve(out.map((d) => ({
            line: Math.max(0, (d.line || 1) - 1),
            col: Math.max(0, (d.column || 1) - 1),
            severity: d.level === 'warning' ? 'warning' : 'error',
            source: 'dtd',
            msg: d.message,
          })));
        } catch (e) {
          resolve(warn(`DTD validation could not run (${py.path}): ${(stderr || (err && err.message) || 'no output').trim().split('\n').pop()}`));
        }
      });
      child.stdin.end(text, 'utf8');
    });
  }

  publish(document, items) {
    const sev = { error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning, info: vscode.DiagnosticSeverity.Information };
    this.diagnostics.set(document.uri, items.map((d) => {
      const start = document.validatePosition(new vscode.Position(d.line, d.col));
      const line = document.lineAt(start.line);
      const range = new vscode.Range(start, line.range.end.isAfter(start) ? line.range.end : start);
      const diag = new vscode.Diagnostic(range, d.msg, sev[d.severity] ?? vscode.DiagnosticSeverity.Error);
      diag.source = 'DITA Glass' + (d.source ? ` (${d.source})` : '');
      return diag;
    }));
  }

  html(webview, media) {
    const nonce = crypto.randomBytes(16).toString('hex');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'editor.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'editor.js'));
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; img-src ${webview.cspSource} data: https:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>DITA Glass</title></head>
<body><div id="app"></div>
<script nonce="${nonce}" src="${js}"></script></body></html>`;
  }
}

async function setup() {
  const cfg = vscode.workspace.getConfiguration('ditaGlass');
  const steps = [
    { label: 'DTD folder', detail: 'Folder with your topic.dtd / bookmap.dtd and their .mod / .ent files', key: 'dtdFolder' },
    { label: 'DITA-OT catalog', detail: 'catalog-dita.xml of a DITA-OT install (standard DITA modules)', key: 'catalogFiles' },
    { label: 'RDF vocabularies folder', detail: 'Folder with the SKOS .rdf files (IDs to labels, controlled lists)', key: 'rdfFolder' },
    { label: 'Update folder', detail: 'Shared folder where new dita-glass-x.y.z.vsix versions are published', key: 'updateFolder' },
  ];
  const chosen = await vscode.window.showQuickPick(
    steps.map((st) => {
      const v = cfg.get(st.key);
      const shown = Array.isArray(v) ? v.join('; ') : v;
      return { ...st, description: shown ? `currently: ${shown}` : 'not set', picked: !shown };
    }),
    { title: 'DITA Glass: set up folders (saved in your user settings)', canPickMany: true, placeHolder: 'Choose what to set' }
  );
  if (!chosen) return;
  for (const st of chosen) {
    const current = cfg.get(st.key);
    const cur = Array.isArray(current) ? current[0] : current;
    const isFile = st.key === 'catalogFiles';
    const r = await vscode.window.showOpenDialog({
      title: st.detail,
      canSelectFolders: !isFile,
      canSelectFiles: isFile,
      filters: isFile ? { 'XML catalog': ['xml'] } : undefined,
      openLabel: isFile ? 'Use this catalog' : 'Use this folder',
      defaultUri: cur && fs.existsSync(cur) ? vscode.Uri.file(isFile ? path.dirname(cur) : cur) : undefined,
    });
    if (r && r[0]) await cfg.update(st.key, isFile ? [r[0].fsPath] : r[0].fsPath, vscode.ConfigurationTarget.Global);
  }
}

// ---------- updates from a shared folder ----------
const VSIX_RE = /^dita-glass-(\d+)\.(\d+)\.(\d+)\.vsix$/i;
const verNum = (v) => v.split('.').reduce((n, x) => n * 1000 + Number(x), 0);

async function checkForUpdates(context, manual) {
  const folder = (vscode.workspace.getConfiguration('ditaGlass').get('updateFolder') || '').trim();
  const current = context.extension.packageJSON.version;
  if (!folder) {
    if (manual) {
      const a = await vscode.window.showInformationMessage('DITA Glass: no update folder is set.', 'Set Up Folders');
      if (a) vscode.commands.executeCommand('ditaGlass.setup');
    }
    return;
  }
  let best = null;
  try {
    for (const f of fs.readdirSync(folder)) {
      const m = VSIX_RE.exec(f);
      if (!m) continue;
      const v = `${m[1]}.${m[2]}.${m[3]}`;
      if (!best || verNum(v) > verNum(best.v)) best = { v, file: path.join(folder, f) };
    }
  } catch (e) {
    if (manual) vscode.window.showWarningMessage(`DITA Glass: cannot read the update folder (${e.message}).`);
    return;
  }
  if (!best || verNum(best.v) <= verNum(current)) {
    if (manual) vscode.window.showInformationMessage(`DITA Glass ${current} is up to date.`);
    return;
  }
  const skipped = context.globalState.get('ditaGlass.skippedVersion');
  if (!manual && skipped === best.v) return;
  const choice = await vscode.window.showInformationMessage(
    `DITA Glass ${best.v} is available (you have ${current}).`, 'Install and Reload', 'Later', 'Skip this version');
  if (choice === 'Skip this version') return context.globalState.update('ditaGlass.skippedVersion', best.v);
  if (choice !== 'Install and Reload') return;
  try {
    await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(best.file));
    vscode.commands.executeCommand('workbench.action.reloadWindow');
  } catch (e) {
    vscode.window.showErrorMessage(`DITA Glass: update failed (${e.message}). You can install ${best.file} with "Install from VSIX...".`);
  }
}

function activate(context) {
  registerTree(context);
  setTimeout(() => checkForUpdates(context, false), 8000);
  const diagnostics = vscode.languages.createDiagnosticCollection('ditaGlass');
  const vocab = new Vocabularies(context);
  const provider = new DitaEditorProvider(context, diagnostics, vocab);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (['rdfFolder', 'vocabularyMap', 'vocabularyExclude'].some((k) => e.affectsConfiguration('ditaGlass.' + k))) vocab.reset();
      if (e.affectsConfiguration('ditaGlass.pythonPath')) resetPython();
    }),
    vscode.commands.registerCommand('ditaGlass.setup', setup),
    vscode.commands.registerCommand('ditaGlass.checkUpdates', () => checkForUpdates(context, true)),
    ...(process.env.DG_TEST ? [vscode.commands.registerCommand('ditaGlass.test.hooks', () => provider.testHooks)] : []),
    diagnostics,
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, provider, {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: true,
    }),
    vscode.commands.registerCommand('ditaGlass.openVisual', (uri) => {
      uri = uri || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
      if (uri) vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
    }),
    vscode.commands.registerCommand('ditaGlass.openSource', (uri) => {
      uri = (uri && uri.uri) || uri || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
      if (uri) vscode.commands.executeCommand('vscode.openWith', uri, 'default', vscode.ViewColumn.Beside);
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate, checkForUpdates, editRisk };
