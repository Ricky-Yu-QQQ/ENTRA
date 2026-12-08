#!/usr/bin/env bash
set -euo pipefail

ubuntu_sources=/etc/apt/sources.list.d/ubuntu.sources
archive_dir="$RUNNER_TEMP/entra-desktop-apt"
mkdir -p "$archive_dir"

# Use the Ubuntu archive mirror that serves the release builders reliably.
sudo sed -Ei 's@https?://([^/ ]+[.])?archive[.]ubuntu[.]com/ubuntu@https://azure.archive.ubuntu.com/ubuntu@g' "$ubuntu_sources"
apt_options=(-o "Dir::Etc::sourcelist=$ubuntu_sources" -o Dir::Etc::sourceparts=-
  -o Acquire::Languages=none -o Acquire::Retries=1 -o Acquire::http::Timeout=12 -o Acquire::https::Timeout=12)
packages=(libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev)
sudo apt-get "${apt_options[@]}" update

cd "$archive_dir"
apt-get "${apt_options[@]}" --print-uris -y install "$@" "${packages[@]}" > "$RUNNER_TEMP/entra-desktop-archives.txt"
# Apt still resolves and verifies each package. Parallel downloads avoid waiting on the regional mirror one package at a time.
python3 - "$RUNNER_TEMP/entra-desktop-archives.txt" "${apt_options[@]}" <<'PY'
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import unquote
import shlex
import subprocess
import sys

entries = [shlex.split(line) for line in Path(sys.argv[1]).read_text().splitlines() if line.startswith("'")]
entries.sort(key=lambda entry: -int(entry[2]))

def download(entry):
    package, version, _ = unquote(entry[1]).split("_", 2)
    result = subprocess.run(["apt-get", *sys.argv[2:], "download", f"{package}={version}"], capture_output=True)
    if result.returncode:
        print(f"APT will retry {package} during installation", flush=True)

print(f"Downloading {len(entries)} Ubuntu packages", flush=True)
with ThreadPoolExecutor(max_workers=12) as pool:
    list(pool.map(download, entries))
PY

sudo apt-get "${apt_options[@]}" -o "Dir::Cache::archives=$archive_dir" install -y "$@" "${packages[@]}"
