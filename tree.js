// DITA Glass - "Documents" panel in the activity bar.
// Lists the bookmaps/maps in the open folder(s) with their topics in map order,
// plus topics that no map references. Clicking an item opens it in DITA Glass.
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');

const VIEW_TYPE = 'ditaGlass.visualEditor';
const MAP_REF = /<(?:chapter|topicref|appendix|part|mapref|topichead|notices|glossref|preface|amendments|colophon|abstract|dedication|draftintro)\b[^>]*?\bhref\s*=\s*"([^"]+)"/g;

function readHead(file, bytes) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    fs.closeSync(fd);
    return buf.slice(0, n).toString('utf8');
  } catch {
    return '';
  }
}
const clean = (s) => (s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
const titleOf = (text, isMap) =>
  clean(((isMap && text.match(/<mainbooktitle\b[^>]*>([\s\S]*?)<\/mainbooktitle>/)) || text.match(/<title\b[^>]*>([\s\S]*?)<\/title>/) || [])[1]);

class DocItem extends vscode.TreeItem {
  constructor(uri, title, isMap, hasChildren) {
    const name = path.basename(uri.fsPath);
    super(title || name, hasChildren ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    this.uri = uri;
    this.resourceUri = uri;
    this.isMap = isMap;
    this.description = title ? name : undefined;
    this.tooltip = `${title || name}\n${uri.fsPath}`;
    this.iconPath = new vscode.ThemeIcon(isMap ? 'book' : 'file-text');
    this.contextValue = isMap ? 'ditaMap' : 'ditaTopic';
    this.command = { command: 'vscode.openWith', title: 'Open in DITA Glass', arguments: [uri, VIEW_TYPE] };
  }
}

class GroupItem extends vscode.TreeItem {
  constructor(label, items) {
    super(label, vscode.TreeItemCollapsibleState.Collapsed);
    this.items = items;
    this.iconPath = new vscode.ThemeIcon('files');
    this.description = String(items.length);
  }
}

class DocumentsProvider {
  constructor() {
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
    this.mapChildren = new Map(); // map fsPath -> [Uri]
  }

  refresh() {
    this.mapChildren.clear();
    this._emitter.fire();
  }

  async getChildren(el) {
    if (el instanceof GroupItem) return el.items;
    if (el instanceof DocItem) {
      return (this.mapChildren.get(el.uri.fsPath) || []).map((u) => this.item(u, false));
    }
    if (!vscode.workspace.workspaceFolders) return [];
    const files = await vscode.workspace.findFiles('**/*.{dita,ditamap}', '**/{node_modules,.git,out,temp}/**', 5000);
    files.sort((a, b) => a.fsPath.localeCompare(b.fsPath, undefined, { numeric: true }));
    const maps = files.filter((f) => f.fsPath.toLowerCase().endsWith('.ditamap'));
    const topics = files.filter((f) => !f.fsPath.toLowerCase().endsWith('.ditamap'));

    const referenced = new Set();
    const mapItems = maps.map((m) => {
      const text = readHead(m.fsPath, 4 * 1024 * 1024);
      const dir = path.dirname(m.fsPath);
      const kids = [];
      let r;
      MAP_REF.lastIndex = 0;
      while ((r = MAP_REF.exec(text))) {
        const href = r[1];
        if (/^[a-z][a-z0-9+.-]*:/i.test(href)) continue;
        const p = path.resolve(dir, decodeURIComponent(href.split('#')[0]));
        const key = p.toLowerCase();
        if (referenced.has(key) && kids.some((k) => k.fsPath.toLowerCase() === key)) continue;
        referenced.add(key);
        kids.push(vscode.Uri.file(p));
      }
      this.mapChildren.set(m.fsPath, kids);
      return new DocItem(m, titleOf(text, true), true, kids.length > 0);
    });

    const orphans = topics.filter((t) => !referenced.has(t.fsPath.toLowerCase())).map((u) => this.item(u, false));
    if (!mapItems.length) return orphans;
    return orphans.length ? [...mapItems, new GroupItem('Topics not in a map', orphans)] : mapItems;
  }

  item(uri, isMap) {
    const exists = fs.existsSync(uri.fsPath);
    const it = new DocItem(uri, exists ? titleOf(readHead(uri.fsPath, 16 * 1024), isMap) : '', isMap, false);
    if (!exists) {
      it.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
      it.description = 'missing file';
      it.command = undefined;
    }
    return it;
  }

  getTreeItem(el) {
    return el;
  }
}

function registerTree(context) {
  const provider = new DocumentsProvider();
  const view = vscode.window.createTreeView('ditaGlass.documents', { treeDataProvider: provider, showCollapseAll: true });
  const watcher = vscode.workspace.createFileSystemWatcher('**/*.{dita,ditamap}');
  let t;
  const later = () => { clearTimeout(t); t = setTimeout(() => provider.refresh(), 500); };
  watcher.onDidCreate(later);
  watcher.onDidDelete(later);
  watcher.onDidChange(later);
  context.subscriptions.push(
    view,
    watcher,
    vscode.workspace.onDidChangeWorkspaceFolders(later),
    vscode.commands.registerCommand('ditaGlass.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('ditaGlass.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', 'ditaGlass'))
  );
}

// hrefs of a map's topic references, in document order
function mapHrefs(text) {
  const out = [];
  const re = new RegExp(MAP_REF.source, 'g');
  let r;
  while ((r = re.exec(text))) out.push(r[1]);
  return out;
}

module.exports = { registerTree, mapHrefs };
