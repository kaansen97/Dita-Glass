// DITA Glass - find a working Python 3 (with lxml) for the DTD check.
// On Windows, "python" often resolves to the Microsoft Store shortcut
// (WindowsApps\python.exe), which only prints "Python was not found".
// We try the configured path, the "py" launcher, and the usual install
// folders, and remember the first one that really runs.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

let cached = null; // { key, promise }

function candidates(configured) {
  const list = [];
  if (configured && configured !== 'python') list.push({ exe: configured, args: [] });
  list.push({ exe: 'py', args: ['-3'] });
  const roots = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'),
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    'C:\\',
  ].filter(Boolean);
  for (const root of roots) {
    let names = [];
    try { names = fs.readdirSync(root).filter((n) => /^Python3\d*/i.test(n)).sort().reverse(); } catch { /* missing */ }
    for (const n of names) {
      const exe = path.join(root, n, 'python.exe');
      if (fs.existsSync(exe)) list.push({ exe, args: [] });
    }
  }
  list.push({ exe: 'python', args: [] }, { exe: 'python3', args: [] });
  if (configured === 'python') list.unshift({ exe: 'python', args: [] });
  return list;
}

function probe(c) {
  return new Promise((resolve) => {
    execFile(c.exe, [...c.args, '-c', 'import sys; print(sys.executable); import lxml; print("LXML_OK")'],
      { timeout: 15000, windowsHide: true }, (err, stdout) => {
        const lines = String(stdout || '').trim().split(/\r?\n/);
        const exePath = lines[0] || '';
        if (!exePath || /WindowsApps/i.test(exePath) && !lines.includes('LXML_OK') && err) return resolve(null);
        if (!exePath.toLowerCase().includes('python')) return resolve(null);
        resolve({ ...c, path: exePath, lxml: lines.includes('LXML_OK') });
      });
  });
}

// -> { exe, args, path, lxml } or null
async function findPython(configured) {
  const key = configured || '';
  if (cached && cached.key === key) return cached.promise;
  const promise = (async () => {
    let withoutLxml = null;
    for (const c of candidates(configured)) {
      const r = await probe(c);
      if (r && r.lxml) return r;
      if (r && !withoutLxml) withoutLxml = r;
    }
    return withoutLxml;
  })();
  cached = { key, promise };
  return promise;
}

function resetPython() { cached = null; }

module.exports = { findPython, resetPython };
