# DITA Glass

A visual (WYSIWYG) DITA editor for VS Code, built for custom DITA DTDs. It reads the XML as
it is and writes it back unchanged except for your edits; the status bar shows
`round-trip exact` when that's guaranteed. No OASIS toolkit is needed.

## What it does

- **DITA Glass icon in the left Activity Bar:** the **Documents** panel lists every bookmap in the open folder (by its title) with its topics in map order, plus any topics not in a map. Click one to open it in DITA Glass; right-click → *Open DITA Source* for the XML. Missing files referenced by a map show a ⚠.
- Opens `.dita` and `.ditamap` files visually by default. Use **{ } Source** to open the XML side by side; both views stay in sync.
- **Links:** Ctrl+click (Cmd+click) a link to open it; a link to another topic of the open document scrolls there.
- **Topics:** titles, paragraphs, bold/italic/underline, lists, notes, CALS tables, xrefs (click ↗ to open), and **images shown in place** (paths relative to the topic, e.g. `images/img_0001.png`).
- **Bookmaps:** the book title, `bookmeta`, and each chapter as a card. Click 📄 to open the topic.
- **Metadata** (`prolog`, `bookmeta`, `topicmeta`): starts collapsed. Click a card to edit keywords (and their `rdf-id`) and `othermeta` name/content pairs, add or remove entries, filter them, or **Edit as XML**.
- **Inspector** (right side): breadcrumb path of the selected element, its problems, and editing of every attribute.
- **</> Tags** switches the tag markers: *inline* (default: start and end markers around links, bold,
  `ph`, `keyword` and other inline elements, like Oxygen), *all* (every element) or *off*.

## Validation

Problems appear in VS Code's **Problems** panel, as red/yellow marks in the visual view, and as
a counter in the status bar (click it to jump from problem to problem). Checks run as you type.

**Built-in checks (always on):**
- XML is well-formed
- every topic has an `id` and starts with a `<title>`
- ids are valid and unique
- `<image>` has an `href`, and every referenced image, topic or file exists
- table rows don't have more entries than `tgroup/@cols`, and `colspec` count matches `cols`
- `<title>` is not empty
- every figure caption ("Figure 2: …") has an image next to it
- no paragraph consists only of spaces or non-breaking spaces (it would show as an unexplained gap)

**DTD validation:** every file is validated against the DTD in its DOCTYPE, the same way DITA-OT
does (element order, allowed children, unknown elements and attributes). It needs Python with
`lxml` (`pip install lxml`).

Because libxml2 can't load DITA DTDs directly ("entity amplification" limit), `validate_dtd.py`
flattens each DTD once into `%LOCALAPPDATA%\dita-glass\dtd-cache` and reuses it until a DTD
file changes. The first check after a DTD change takes about 10 s; after that about 2 s, in the
background. W3C SVG/MathML content is not validated (DITA-OT doesn't ship those modules).

## Oxygen view

**📄 Oxygen view** (on by default) shows the document the way Oxygen XML Author does: white
pages on a grey canvas, Arial text, grey table rules, blue underlined links, and, in a map, each
topic as its own page. Inline elements such as links show Oxygen-style start and end markers; **</> Tags: all** adds them to
every element.
Track changes follow Oxygen too: inserted text is blue and underlined, deleted text red and struck
through. Turn the button off to follow the VS Code colour theme instead.

## Whole document (maps)

Opening a `.ditamap` shows the whole document, like Word: the map (collapsed at the top, with the
book title, document metadata and topic order), then every topic it references, in map order,
one after another. Everything is editable in place.

- each edit goes into its own topic file, and topics are saved automatically one second after an
  edit (they have no tab of their own, so nothing could otherwise show them as unsaved)
- the status bar, Changes list and attributes panel follow the topic you are working in; the
  active topic has a blue bar on its left
- **{ } source** on a topic's header opens that topic's XML
- a topic the map points to that doesn't exist is shown as a red "missing file" block
- **📖 Whole document** in the toolbar switches between this view and the map alone (remembered);
  `ditaGlass.openMapsAsDocument` sets the default
- the DTD check of a topic runs once you edit it, so opening a long document stays fast

## Track changes

Everything changed since the file was opened is visible while the editor is open:

- changed blocks get a blue bar; inserted words are highlighted green and deleted or overwritten
  words stay visible in red strike-through (they are never saved)
- new blocks are green, and deleted blocks stay visible as red, struck-through text
- in metadata cards, new or changed fields are green, and removed ones are listed with **↶ restore**
- **Changes since opened** (right panel) lists every change: click to jump to it, **↶** to revert
  it, **✔ Clear** to accept all of them (the current text becomes the new starting point)
- **± Changes** in the toolbar turns the highlighting on and off; the status bar shows the count

Nothing is written into the file. The highlighting lives only in the editor and is gone when it
is closed.

## Safety

DITA Glass refuses to apply, without asking first, any edit that would empty a file, change its
root element, or remove more than half of it. With auto-save on, this stops a bad edit before it
reaches the disk. The toolbar's Delete and Unwrap never remove `<topic>`, `<body>` or a map's
structure.

The standard OASIS DITA 1.3 modules are bundled (`oasis-dita-1.3/`, see its NOTICE), so the DTD check
only needs your own DTD folder. If a module still can't be found, DITA Glass shows one setup message
instead of validating against a half-loaded DTD.

## Controlled metadata (RDF)

Point DITA Glass to the folder with your SKOS `.rdf` vocabularies and metadata becomes readable
and safe to edit:

- every `*_id` value and every keyword `rdf-id` shows its **label** in the document's language
  (`xml:lang`: en / fr / es), with all languages on hover
- controlled fields get a **🔍 picker**: search by label, synonym or ID (accents ignored) and
  pick, so the right URI is written
- **＋ Keyword** searches the thesaurus and writes both the label and the `rdf-id`
- **＋ Field** suggests the known metadata names
- **problems**: an ID that isn't in any vocabulary, or one from the wrong vocabulary (e.g. a body
  in `CountryTerritoryConcerned_id`), is reported in the Problems panel and marked red in the card.
  A keyword whose text differs from its RDF label gets a dashed border.

Which vocabulary a field uses comes from its name without `_id` (for example
`CountryTerritoryConcerned` uses `countries`, `MainKeyword` uses `thesaurus`, and
`ProductConcerned` uses `product_dictionary`). A vocabulary's name is its file name without `CBV_`
and `_vN`, so `CBV_countries_v15.rdf` becomes `countries`. To add or change a link, use
`ditaGlass.vocabularyMap`. The RDF files are read by the extension itself (no Python needed), indexed
once and re-indexed when an `.rdf` file changes.

## Setup

Nothing is hard-coded. Run **DITA Glass: Set Up Folders** from the Command Palette, the ⚙ in the
Documents panel, or **⚙ set up** in the editor's status bar, then pick:

| Setting | What to choose |
|---|---|
| `ditaGlass.dtdFolder` | folder with your DTD shells (`topic.dtd`, `bookmap.dtd`) and their `.mod` / `.ent` files |
| `ditaGlass.catalogFiles` | optional: extra OASIS catalogs (the standard DITA 1.3 modules are built in) |
| `ditaGlass.rdfFolder` | folder with the SKOS `.rdf` vocabularies |
| `ditaGlass.pythonPath` | Python 3 with `lxml`, only for the DTD check; leave `python` to auto-detect |
| `ditaGlass.updateFolder` | shared folder where new `dita-glass-x.y.z.vsix` versions are published |

These are saved in your user settings. A team can share them by putting the same settings in a
workspace's `.vscode/settings.json`.

## Editing keys

| Action | How |
|---|---|
| Split paragraph / list item | Enter |
| Bold / italic / underline (toggle) | Ctrl+B / Ctrl+I / Ctrl+U |
| New paragraph after current | ¶ New |
| New table row | click a row (or choose `row` in the breadcrumb), then **＋ Empty copy** |
| Duplicate / delete / unwrap element | toolbar |
| Save | Ctrl+S (edits go straight into the VS Code document, so Undo in the source view also works) |

New elements copy the `class` / `outputclass` of an existing element with the same tag in the
file, so they follow your house conventions automatically.

## Install and updates

First install: Extensions view, then **⋯**, then **Install from VSIX…** (or `code --install-extension dita-glass-0.6.0.vsix`).

Updates: put each new `dita-glass-x.y.z.vsix` into the shared update folder
(`ditaGlass.updateFolder`). When VS Code starts, DITA Glass checks that folder and offers
**Install and Reload**. You can also run **DITA Glass: Check for Updates** at any time.

## Development

- `python build_vsix.py` builds `dita-glass-<version>.vsix` (no Node.js needed). Bump `version` in `package.json` for each release.
- `test/harness.html` runs the editor in a normal browser with the files in `test/fixtures`:
  `python -m http.server 8765`, then open `http://localhost:8765/test/harness.html#<fixture>`.
  In the console, `ditaEditor.serialize() === FIXTURE` must be true for every fixture (lossless round trip).
  `test/vscode/safety.test.js` runs inside a real VS Code (`--extensionDevelopmentPath` + `--extensionTestsPath`,
  with `DG_TEST_DIR` set to a folder of copies) and checks that opening, resizing, moving and closing editors
  never deletes or changes a file. `test/vscode/book.test.js` (run with `DG_TEST=1` and a folder holding
  `test/fixtures/book_test.ditamap` and its topics) checks that an edit in the whole-document view lands
  in exactly one topic file.
  To test RDF labels and the picker, copy an index from VS Code's global storage for DITA Glass
  (`vocab-*.json`) to `test/vocab.local.json` (ignored by git).

| File | Role |
|---|---|
| `tree.js` | Activity Bar icon and Documents panel |
| `vocab.js` / `rdfread.js` | RDF vocabularies: reading, labels, search, checks (no Python) |
| `python.js` | finds a working Python + lxml for the DTD check |
| `extension.js` | VS Code side: custom editor, document sync, links, file-exists + DTD checks, Problems panel |
| `validate_dtd.py` | DTD validation via lxml (XML on stdin, JSON diagnostics out) |
| `media/editor.js` | Webview: rendering, editing, XML serialization, built-in checks |
| `media/editor.css` | Styles (follows the VS Code theme) |

## License

MIT. See [LICENSE](LICENSE).
