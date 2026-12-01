// Whole-document test, run inside a real VS Code with DG_TEST=1 (see README):
// opens a map as one document, sends the same "edit this topic" message the
// editor sends, and checks that exactly that topic file changes on disk while
// the map and the other topics stay byte-identical.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = [];
const log = (s) => { out.push(s); console.log('[book] ' + s); };
const read = (f) => fs.readFileSync(f, 'utf8');

exports.run = async function run() {
  const dir = process.env.DG_TEST_DIR;
  const mapFile = path.join(dir, 'book_test.ditamap');
  const names = fs.readdirSync(dir).filter((f) => /\.(dita|ditamap)$/.test(f));
  const before = Object.fromEntries(names.map((f) => [f, read(path.join(dir, f))]));
  let failures = 0;
  const check = (ok, what) => { log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures++; };

  await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(mapFile), 'ditaGlass.visualEditor');
  await sleep(6000);
  const hooks = await vscode.commands.executeCommand('ditaGlass.test.hooks');
  check(!!hooks, 'test hooks available');
  check(hooks && hooks.isBook(), 'map opened as whole document');
  const ids = hooks ? [...hooks.files.keys()] : [];
  log('files in this tab: ' + ids.map((id) => `${id || 'map'}=${path.basename(hooks.files.get(id).doc.fileName)}`).join(', '));
  check(ids.length === 3, 'map + 2 existing topics loaded (missing topic skipped)');

  // edit the second topic exactly like the editor does
  const chart = 'example_chart.dita';
  const t1 = hooks.files.get('t1');
  check(t1 && path.basename(t1.doc.fileName) === chart, 't1 is the chart topic');
  const edited = before[chart].replace(/\r\n/g, '\n').replace('Fruit, share', 'FRUIT (edited in whole document), share');
  await hooks.onMessage({ type: 'edit', doc: 't1', text: edited });
  await sleep(3000); // auto-save delay for topics
  const onDisk = read(path.join(dir, chart)).replace(/\r\n/g, '\n');
  check(onDisk.includes('FRUIT (edited in whole document)'), 'edit saved into the chart topic file');
  check(onDisk === edited, 'chart topic on disk is exactly the edited text');
  for (const f of names) {
    if (f === chart) continue;
    check(read(path.join(dir, f)) === before[f], `${f} unchanged`);
  }

  // switching views must not touch any file
  await hooks.onMessage({ type: 'bookMode', on: false });
  await sleep(2000);
  await hooks.onMessage({ type: 'bookMode', on: true });
  await sleep(4000);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await sleep(2000);
  for (const f of names) {
    if (f === chart) continue;
    check(read(path.join(dir, f)) === before[f], `${f} still unchanged after switching views and closing`);
  }
  check(read(path.join(dir, chart)).replace(/\r\n/g, '\n') === edited, 'chart topic keeps the edit after closing');
  log(failures ? `RESULT: ${failures} check(s) failed` : 'RESULT: all checks passed');
  fs.writeFileSync(process.env.DG_RESULT, out.join('\n'));
};
