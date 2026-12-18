"""Verify stable Live Editor assets; only --publish calls the Marketplace CLI."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import xml.etree.ElementTree as ET
import zipfile

REPOSITORY = "zk1n/vscode-markdown-live-editor"
NAME = "vscode-markdown-live-editor"
PUBLISHER = "zcw"
NATIVE = tuple(f"{os_name}-{arch}"
               for os_name in ("alpine", "darwin", "linux", "win32")
               for arch in ("arm64", "x64"))
PACKAGE_DIR = Path("marketplace-packages")
TAG_PATTERN = re.compile(r"v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")
NS = {"vsx": "http://schemas.microsoft.com/developer/vsx-schema/2011"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def run(*args):
    return subprocess.check_output(args, text=True, encoding="utf-8").strip()


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def asset_names(version):
    return {f"{NAME}-{version}-{target}.vsix": target for target in NATIVE}


def verify_vsix(path, target, version):
    require(path.is_file() and not path.is_symlink(), f"Missing VSIX: {path.name}")
    with zipfile.ZipFile(path) as archive:
        for entry in ("extension.vsixmanifest", "extension/package.json"):
            require(archive.namelist().count(entry) == 1, f"Invalid VSIX metadata: {path.name}")
            require(archive.getinfo(entry).file_size <= 262144, f"Oversized VSIX metadata: {path.name}")
        m = json.loads(archive.read("extension/package.json"))
        require((m["publisher"], m["name"], m["version"]) == (PUBLISHER, NAME, version),
                f"Wrong package ID or version: {path.name}")
        manifest = archive.read("extension.vsixmanifest")
        require(b"<!DOCTYPE" not in manifest.upper(), f"Unexpected XML doctype: {path.name}")
        root = ET.fromstring(manifest)
        for prop in root.findall("vsx:Metadata/vsx:Properties/vsx:Property", NS):
            require(prop.get("Id") != "Microsoft.VisualStudio.Code.PreRelease"
                    or (prop.get("Value") or "").lower() == "false",
                    f"Pre-release package: {path.name}")
        xml = root.find("vsx:Metadata/vsx:Identity", NS)
        require(xml is not None, f"Missing VSIX identity: {path.name}")
        require(tuple(xml.get(key) for key in ("Publisher", "Id", "Version", "TargetPlatform"))
                == (PUBLISHER, NAME, version, target), f"Wrong VSIX identity or target: {path.name}")
        require(archive.testzip() is None, f"Corrupt ZIP entries: {path.name}")


def verify_download(directory, tag, release):
    version = tag[1:]
    native = asset_names(version)
    generic = f"{NAME}-{version}.vsix"
    sums = f"SHA256SUMS-{tag}.txt"
    require(release.get("tag_name") == tag and release.get("draft") is False
            and release.get("prerelease") is False, "Expected a published stable GitHub release.")
    assets = release["assets"]
    names = [asset["name"] for asset in assets]
    require(len(names) == 10 and set(names) == (set(native) | {generic, sums}),
            "Expected exactly nine VSIX assets and the release checksums.")
    metas = {a["name"]: a for a in assets}
    require({p.name for p in directory.iterdir()} == set(native) | {sums},
            "Unexpected files in the download.")
    with (directory / sums).open("r", encoding="utf-8") as stream:
        records = {}
        for line in stream:
            row = re.fullmatch(r"([a-f0-9]{64})  ([-.a-z0-9]+\.vsix)", line.rstrip("\n"))
            require(row is not None and row[2] not in records, "Invalid checksum row.")
            records[row[2]] = row[1]
    require(set(records) == set(native) | {generic}, "Checksums are missing or unexpected.")
    for expected in (*native, sums):
        path = directory / expected
        remote = metas[expected]
        sha = digest(path)
        require(remote["state"] == "uploaded" and path.stat().st_size == remote["size"]
                and remote["digest"] == f"sha256:{sha}", f"GitHub asset digest mismatch: {expected}")
        if expected in native:
            require(records[expected] == sha, f"Release checksum mismatch: {expected}")
            verify_vsix(path, native[expected], version)
    require(metas[generic]["digest"] == f"sha256:{records[generic]}",
            "Generic VSIX checksum mismatch in GitHub metadata.")


def fetch_release(tag):
    manifest_fields = "{tag_name,draft,prerelease,assets:[.assets[]|{name,state,size,digest}]}"
    release = json.loads(run("gh", "api", f"repos/{REPOSITORY}/releases/tags/{tag}",
                             "--jq", manifest_fields))
    require(release.get("tag_name") == tag and release.get("draft") is False
            and release.get("prerelease") is False, "Expected a published stable release.")
    commit = run("git", "rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}")
    subprocess.run(("git", "merge-base", "--is-ancestor", commit, os.environ["GITHUB_SHA"]),
                   check=True)
    selection = (*asset_names(tag[1:]), f"SHA256SUMS-{tag}.txt")
    args = [arg for name in selection for arg in ("--pattern", name)]
    PACKAGE_DIR.mkdir()
    subprocess.run(("gh", "release", "download", tag, "--repo", REPOSITORY,
                    "--dir", str(PACKAGE_DIR), *args), check=True)
    verify_download(PACKAGE_DIR, tag, release)
    print(f"{tag}: checked all eight native VSIX files against GitHub and the release checksum list.")


def publish_release(tag):
    require(os.environ.get("GITHUB_ACTIONS") == "true"
            and os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch"
            and os.environ.get("GITHUB_REPOSITORY") == REPOSITORY
            and os.environ.get("GITHUB_REF") == "refs/heads/main"
            and os.environ.get("GITHUB_SERVER_URL") == "https://github.com",
            "Publishing must run through the GitHub main workflow.")
    native = asset_names(tag[1:])
    require({p.name for p in PACKAGE_DIR.iterdir()} == set(native), "Unexpected publish input.")
    for name, target in native.items():
        verify_vsix(PACKAGE_DIR / name, target, tag[1:])
    subprocess.run(("node", "scripts/marketplace/node_modules/@vscode/vsce/vsce",
                    "publish", "--oidc", "--skip-duplicate", "--packagePath",
                    *(str(PACKAGE_DIR / name) for name in native)), check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    tag = os.environ["RELEASE_TAG"]
    require(TAG_PATTERN.fullmatch(tag) is not None, "Enter a stable tag like v0.3.0.")
    (publish_release if args.publish else fetch_release)(tag)
