"""DTD validation for DITA Glass.

Usage: python validate_dtd.py <dtd_folder> [<catalog.xml>;<catalog.xml>...]   (XML text on stdin)
Prints a JSON list of {line, column, level, message, source}.

How DTDs are found:
  * the DOCTYPE public id is looked up in the given OASIS XML catalogs
    (e.g. DITA-OT's catalog-dita.xml, which also lists the OASIS DITA 1.3 base modules)
  * any file named by a system id (topic.dtd, a .mod, ...) is looked up in
    <dtd_folder> (and its sub-folders) first, so a local DTD folder overrides the catalog.

Why we flatten: DITA DTDs are built from thousands of nested parameter entities.
libxml2 (as bundled with lxml on Windows) refuses them with "Maximum entity
amplification factor exceeded", even for the stock OASIS DTDs. So we expand all
parameter entities and conditional sections ourselves into one flat DTD, cache it
(per DOCTYPE, invalidated when any DTD file changes) and validate with that.
Nothing is fetched from the network.
"""
import hashlib
import io
import json
import os
import re
import sys
from urllib.parse import unquote, urlparse

from lxml import etree

folder = sys.argv[1] if len(sys.argv) > 1 else ""
catalogs = [c.strip() for c in (sys.argv[2] if len(sys.argv) > 2 else "").split(";") if c.strip()]
# the standard OASIS DITA 1.3 modules ship with DITA Glass: used for anything the user's catalogs don't provide
BUNDLED = os.path.join(os.path.dirname(os.path.abspath(__file__)), "oasis-dita-1.3", "catalog.xml")
if os.path.isfile(BUNDLED):
    catalogs.append(BUNDLED)
CACHE = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "dita-glass", "dtd-cache")


class SetupError(Exception):
    pass


# ---------------------------------------------------------------- catalogs
CAT_NS = "{urn:oasis:names:tc:entity:xmlns:xml:catalog}"
XML_BASE = "{http://www.w3.org/XML/1998/namespace}base"
_public, _system, _seen = {}, {}, set()


def _to_path(base, uri):
    if uri.lower().startswith("file:"):
        path = unquote(urlparse(uri).path)
        if re.match(r"^/[A-Za-z]:", path):
            path = path[1:]
        return os.path.normpath(path)
    return os.path.normpath(os.path.join(base, unquote(uri)))


def load_catalog(path):
    path = os.path.normpath(path)
    if path in _seen or not os.path.isfile(path):
        return
    _seen.add(path)
    try:
        root = etree.parse(path, etree.XMLParser(load_dtd=False, no_network=True, resolve_entities=False)).getroot()
    except etree.XMLSyntaxError:
        return

    def walk(el, base):
        for c in el:
            if not isinstance(c.tag, str):
                continue
            tag = c.tag.replace(CAT_NS, "")
            cbase = _to_path(base, c.get(XML_BASE)) if c.get(XML_BASE) else base
            if tag == "public" and c.get("publicId") and c.get("uri"):
                _public.setdefault(c.get("publicId"), _to_path(cbase, c.get("uri")))
            elif tag == "system" and c.get("systemId") and c.get("uri"):
                _system.setdefault(c.get("systemId"), _to_path(cbase, c.get("uri")))
            elif tag == "nextCatalog" and c.get("catalog"):
                load_catalog(_to_path(cbase, c.get("catalog")))
            elif tag == "group":
                walk(c, cbase)

    walk(root, os.path.dirname(path))


_index = {}
_loaded = False


def _load_lookups():
    """read catalogs + index the DTD folder (only needed when the cache is stale)."""
    global _loaded
    if _loaded:
        return
    _loaded = True
    for c in catalogs:
        load_catalog(c)
    if folder and os.path.isdir(folder):
        for root, _dirs, files in os.walk(folder):
            for f in files:
                _index.setdefault(f.lower(), os.path.join(root, f))


def resolve(pubid, sysid, base_dir):
    _load_lookups()
    name = os.path.basename((sysid or "").replace("\\", "/")).lower()
    if name and name in _index:
        return _index[name]
    if pubid and pubid in _public and os.path.isfile(_public[pubid]):
        return _public[pubid]
    if sysid:
        if sysid in _system and os.path.isfile(_system[sysid]):
            return _system[sysid]
        p = _to_path(base_dir, sysid) if base_dir else None
        if p and os.path.isfile(p):
            return p
    raise SetupError(f"cannot find {pubid or ''} {sysid or ''}".strip())


# ---------------------------------------------------------------- flattener
def _read(path):
    with open(path, encoding="utf-8-sig", errors="replace") as fh:
        return fh.read()


def _decl_end(s, i):
    """index just past the '>' closing the declaration starting at s[i]."""
    q = None
    while i < len(s):
        ch = s[i]
        if q:
            if ch == q:
                q = None
        elif ch in "\"'":
            q = ch
        elif ch == ">":
            return i + 1
        i += 1
    raise SetupError("unterminated declaration in DTD")


PE_REF = re.compile(r"%([A-Za-z_:][\w.:-]*);")


class Flattener:
    def __init__(self):
        self.ents = {}  # name -> ("int", value) | ("ext", path)
        self.files = set()
        self.out = []
        self.missing = []

    def pe_text(self, name):
        if name not in self.ents:
            return ""  # undefined PE: treat as empty
        kind, val = self.ents[name]
        if kind == "int":
            return val
        if kind == "missing":
            return ""
        self.files.add(val)
        return _read(val)

    def expand(self, s, depth=0):
        """expand PE refs outside quoted literals, repeatedly."""
        if depth > 80:
            raise SetupError("parameter entity recursion too deep")
        res, q, start, i, changed = [], None, 0, 0, False
        while i < len(s):
            ch = s[i]
            if q:
                if ch == q:
                    q = None
            elif ch in "\"'":
                q = ch
            elif ch == "%":
                m = PE_REF.match(s, i)
                if m:
                    res.append(s[start:i])
                    res.append(" " + self.pe_text(m.group(1)) + " ")
                    i = start = m.end()
                    changed = True
                    continue
            i += 1
        res.append(s[start:])
        out = "".join(res)
        return self.expand(out, depth + 1) if changed else out

    def expand_literal(self, s, depth=0):
        """PE refs inside an entity value literal are expanded at declaration time."""
        if depth > 80:
            raise SetupError("parameter entity recursion too deep")
        new = PE_REF.sub(lambda m: self.pe_text(m.group(1)), s)
        return self.expand_literal(new, depth + 1) if new != s else s

    def run(self, path):
        self.files.add(path)
        self.process(_read(path), os.path.dirname(path))
        return "\n".join(self.out)

    def process(self, s, base):
        i, n = 0, len(s)
        while i < n:
            if s[i].isspace():
                i += 1
            elif s.startswith("<!--", i):
                j = s.find("-->", i + 4)
                i = n if j < 0 else j + 3
            elif s.startswith("<?", i):
                j = s.find("?>", i + 2)
                i = n if j < 0 else j + 2
            elif s[i] == "%":
                m = PE_REF.match(s, i)
                if not m:
                    i += 1
                    continue
                name = m.group(1)
                i = m.end()
                if name in self.ents:
                    kind, val = self.ents[name]
                    if kind == "int":
                        s = s[:i] + " " + val + " " + s[i:]
                        n = len(s)
                    elif kind == "ext":
                        self.files.add(val)
                        self.process(_read(val), os.path.dirname(val))
            elif s.startswith("<![", i):
                j = s.find("[", i + 3)
                keyword = self.expand(s[i + 3:j]).strip()
                if keyword == "IGNORE":
                    depth, k = 1, j + 1
                    while depth and k < n:
                        a, b = s.find("<![", k), s.find("]]>", k)
                        if b < 0:
                            k = n
                            break
                        if 0 <= a < b:
                            depth += 1
                            k = a + 3
                        else:
                            depth -= 1
                            k = b + 3
                    i = k
                else:
                    i = j + 1  # INCLUDE: just process the content
            elif s.startswith("]]>", i):
                i += 3
            elif s.startswith("<!ENTITY", i):
                end = _decl_end(s, i)
                self.entity(s[i:end], base)
                i = end
            elif s.startswith("<!", i):
                end = _decl_end(s, i)
                self.out.append(self.expand(s[i:end]))
                i = end
            else:
                i += 1

    def entity(self, decl, base):
        body = self.expand(decl[len("<!ENTITY"):-1]).strip()
        is_pe = body.startswith("%") and body[1:2].isspace()
        if is_pe:
            body = body[1:].strip()
        m = re.match(r"(\S+)\s+(.*)$", body, re.S)
        if not m:
            return
        name, rest = m.group(1), m.group(2).strip()
        lit = re.match(r"(\"[^\"]*\"|'[^']*')\s*$", rest, re.S)
        ext = re.match(r"(?:PUBLIC\s+(\"[^\"]*\"|'[^']*')\s+|SYSTEM\s+)(\"[^\"]*\"|'[^']*')", rest)
        if not is_pe:
            if lit:
                self.out.append(f"<!ENTITY {name} {lit.group(1)}>")
            elif ext and "NDATA" in rest:
                self.out.append(f"<!ENTITY {name} {rest}>")
            return  # external text entities are not used in DITA content
        if name in self.ents:
            return  # first declaration wins
        if lit:
            self.ents[name] = ("int", self.expand_literal(lit.group(1)[1:-1]))
        elif ext:
            pub = ext.group(1)[1:-1] if ext.group(1) else None
            try:
                self.ents[name] = ("ext", resolve(pub, ext.group(2)[1:-1], base))
            except SetupError:
                # e.g. the W3C SVG/MathML modules, which DITA-OT does not ship:
                # treat as empty; only those foreign elements lose validation
                self.ents[name] = ("missing", None)
                self.missing.append(pub or ext.group(2)[1:-1])


def flat_dtd(pubid, sysid):
    key = hashlib.sha1(f"{pubid}|{sysid}|{folder}|{';'.join(catalogs)}|v3".encode()).hexdigest()[:16]
    meta_p, dtd_p = os.path.join(CACHE, key + ".json"), os.path.join(CACHE, key + ".dtd")
    try:
        with open(meta_p, encoding="utf-8") as fh:
            meta = json.load(fh)
        if all(os.path.isfile(f) and os.path.getmtime(f) == t for f, t in meta["files"].items()):
            return _read(dtd_p)
    except (OSError, ValueError, KeyError):
        pass
    dtd_path = resolve(pubid, sysid, folder)
    fl = Flattener()
    text = fl.run(dtd_path)
    os.makedirs(CACHE, exist_ok=True)
    with open(dtd_p, "w", encoding="utf-8") as fh:
        fh.write(text)
    core_missing = [m for m in fl.missing if not re.search(r"svg|mathml", m, re.I)]
    if core_missing:
        # never validate against a half-loaded DTD: every element would be reported as undeclared
        raise SetupError("these DTD modules were not found: " + "; ".join(core_missing[:4])
                         + (f" (+{len(core_missing) - 4} more)" if len(core_missing) > 4 else "")
                         + ". Check ditaGlass.dtdFolder and ditaGlass.catalogFiles.")
    with open(meta_p, "w", encoding="utf-8") as fh:
        json.dump({"dtd": dtd_path, "files": {f: os.path.getmtime(f) for f in fl.files}}, fh)
    return text


# ---------------------------------------------------------------- main
def main():
    data = sys.stdin.buffer.read()
    out = []
    try:
        doc = etree.fromstring(data, etree.XMLParser(load_dtd=False, no_network=True, resolve_entities=False, huge_tree=True))
    except etree.XMLSyntaxError:
        print("[]")  # well-formedness is reported by the editor itself
        return
    info = doc.getroottree().docinfo
    if not info.public_id and not info.system_url:
        print(json.dumps([{"line": 1, "column": 1, "level": "warning", "source": "dtd",
                           "message": "No DOCTYPE: the file was not validated against a DTD"}]))
        return
    try:
        dtd = etree.DTD(io.StringIO(flat_dtd(info.public_id, info.system_url)))
    except (SetupError, OSError, etree.DTDParseError) as e:
        print(json.dumps([{"line": 1, "column": 1, "level": "error", "source": "dtd-setup",
                           "message": f"Could not load the DTD for {info.public_id or info.system_url}: {e}"}]))
        return
    if not dtd.validate(doc):
        for e in dtd.error_log:
            out.append({"line": e.line, "column": e.column,
                        "level": "warning" if e.level_name == "WARNING" else "error",
                        "message": e.message, "source": "dtd"})
    print(json.dumps(out))


main()
