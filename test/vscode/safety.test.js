// End-to-end safety test, run inside a real VS Code (see test/vscode/run.ps1):
// opens copies of DITA files in DITA Glass, does window/editor gymnastics
// (resize, maximize, split, move, hide/show, close/reopen, sidebar, zoom),
// then checks that every file still exists with exactly the same bytes.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash = (f) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
const out = [];
const log = (s) => { out.push(s); console.log('[safety] ' + s); };

function snapshot(dir) {
  const m = new Map();
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isFile()) m.set(f, hash(p));
  }
  return m;
}

async function step(name, fn, wait = 1500) {
  try { await fn(); log(`ok   ${name}`); } catch (e) { log(`FAIL ${name}: ${e.message}`); }
  await sleep(wait);
}

exports.run = async function run() {
  const dir = process.env.DG_TEST_DIR;
  const before = snapshot(dir);
  log(`files before: ${before.size}`);
  const ditas = [...before.keys()].filter((f) => /\.(dita|ditamap)$/i.test(f));
  const ext = vscode.extensions.all.find((e) => e.id.toLowerCase().endsWith('dita-glass'));
  log(`extension: ${ext ? ext.id + ' ' + ext.packageJSON.version : 'NOT FOUND'}`);

  for (const f of ditas) {
    await step(`open ${f} in DITA Glass`, () => vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(path.join(dir, f)), 'ditaGlass.visualEditor'), 5000);
  }
  const cmds = [
    'workbench.action.toggleMaximizeEditorGroup', 'workbench.action.toggleMaximizeEditorGroup',
    'workbench.action.decreaseViewSize', 'workbench.action.decreaseViewSize', 'workbench.action.increaseViewSize',
    'workbench.action.toggleSidebarVisibility', 'workbench.action.toggleSidebarVisibility',
    'workbench.action.zoomOut', 'workbench.action.zoomOut', 'workbench.action.zoomReset',
    'workbench.action.splitEditorRight', 'workbench.action.moveEditorToPreviousGroup',
    'workbench.action.toggleEditorWidths', 'workbench.action.evenEditorWidths',
    'workbench.action.nextEditor', 'workbench.action.previousEditor',
    'workbench.view.explorer', 'workbench.view.extension.ditaGlass', 'ditaGlass.refresh',
    'workbench.action.focusFirstEditorGroup', 'workbench.action.toggleZenMode', 'workbench.action.toggleZenMode',
    'workbench.action.closeActiveEditor', 'workbench.action.reopenClosedEditor',
    'workbench.action.files.saveAll',
  ];
  for (const c of cmds) await step(c, () => vscode.commands.executeCommand(c), 1200);
  await sleep(8000); // let DTD / RDF checks and any pending sync finish
  await step('save all', () => vscode.commands.executeCommand('workbench.action.files.saveAll'), 2000);
  await step('close all editors', () => vscode.commands.executeCommand('workbench.action.closeAllEditors'), 3000);

  const after = snapshot(dir);
  let problems = 0;
  for (const [f, h] of before) {
    if (!after.has(f)) { log(`DELETED  ${f}`); problems++; }
    else if (after.get(f) !== h) { log(`CHANGED  ${f}`); problems++; }
  }
  for (const f of after.keys()) if (!before.has(f)) log(`new file ${f}`);
  log(`files after: ${after.size}`);
  log(problems ? `RESULT: ${problems} file(s) deleted or changed` : 'RESULT: all files present and byte-identical');
  fs.writeFileSync(process.env.DG_RESULT, out.join('\n'));
};
