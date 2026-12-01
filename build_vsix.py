"""Package this folder as a .vsix without Node/vsce: python build_vsix.py"""
import json
import pathlib
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent
FILES = ["package.json", "extension.js", "tree.js", "vocab.js", "rdfread.js", "python.js", "validate_dtd.py", "README.md", "LICENSE", "media/editor.js", "media/editor.css", "media/icon.svg"]

pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
out = ROOT / f"{pkg['name']}-{pkg['version']}.vsix"

manifest = f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="{pkg['name']}" Version="{pkg['version']}" Publisher="{pkg['publisher']}" />
    <DisplayName>{pkg['displayName']}</DisplayName>
    <Description xml:space="preserve">{pkg['description']}</Description>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{pkg['engines']['vscode']}" />
    </Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" /></Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
  </Assets>
</PackageManifest>
"""

content_types = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".css" ContentType="text/css" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension="" ContentType="text/plain" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".dtd" ContentType="application/xml-dtd" />
  <Default Extension=".mod" ContentType="text/plain" />
  <Default Extension=".ent" ContentType="text/plain" />
  <Default Extension=".xml" ContentType="text/xml" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
"""

with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("[Content_Types].xml", content_types)
    z.writestr("extension.vsixmanifest", manifest)
    for f in FILES:
        z.write(ROOT / f, "extension/" + f)
    # standard OASIS DITA 1.3 DTD modules (see oasis-dita-1.3/NOTICE.md)
    for p in sorted((ROOT / "oasis-dita-1.3").rglob("*")):
        if p.is_file():
            z.write(p, "extension/" + p.relative_to(ROOT).as_posix())

print(out)
