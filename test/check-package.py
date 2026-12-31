"""Verify the contents of the built VSIX on each supported CI host."""

import json
from pathlib import Path
from zipfile import ZipFile

manifest = json.loads(Path("package.json").read_text(encoding="utf-8"))
name = f"{manifest['name']}-{manifest['version']}.vsix"
package = Path(".output/releases") / name
required = {
    "package.json", "package.nls.json", "package.nls.zh-cn.json",
    "l10n/bundle.l10n.json", "l10n/bundle.l10n.zh-cn.json",
    "readme.md", "changelog.md", "LICENSE.txt",
    *[group["icon"] for group in manifest["contributes"]["viewsContainers"]["activitybar"]],
    *[f".output/dist/{path.relative_to('src').with_suffix('.js').as_posix()}"
      for path in Path("src").rglob("*.ts") if not path.name.endswith(".d.ts")],
}
with ZipFile(package) as archive:
    files = {path.removeprefix("extension/") for path in archive.namelist() if path.startswith("extension/")}
    assert not required - files, f"Missing files: {sorted(required - files)}"
    unexpected = {path for path in files - required if not (path.startswith("media/") and path.endswith(".svg"))}
    assert not unexpected, f"Unexpected files: {sorted(unexpected)}"
    bundled = json.loads(archive.read("extension/package.json"))
    for key in ("name", "publisher", "version", "main"):
        assert bundled[key] == manifest[key], key
    assert bundled["main"].removeprefix("./") == ".output/dist/extension.js"
    assert bundled["name"] == "codex-dock"
    contributions = bundled["contributes"]
    new_session = "codexSessionManager.newSession"
    assert any(item["command"] == new_session and item["group"].split("@")[0] == "navigation"
               and not item.get("when") for item in contributions["menus"].get("editor/title", []))
    icon = next(item["icon"] for item in contributions["commands"] if item["command"] == new_session)
    assert all(icon[theme] in files for theme in ("light", "dark"))
    assert all(item["command"].startswith("codexSessionManager.") for item in contributions["commands"])
    settings = contributions["configuration"]["properties"]
    assert all(key.startswith("codexSessionManager.") for key in settings)
    for locale in ("package.nls.json", "package.nls.zh-cn.json"):
        labels = json.loads(archive.read("extension/" + locale))
        assert labels["displayName"] == labels["configuration.title"] == "Codex Dock — Session Manager"
        for setting in settings.values():
            assert labels[setting["description"].strip("%")]
print(f"Verified {package}")
