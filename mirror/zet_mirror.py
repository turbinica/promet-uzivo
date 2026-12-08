#!/usr/bin/env python3
"""Zrcalo ZET-ova voznog reda za mobilnu aplikaciju.

Preuzme vozni red sa ZET-a, provjeri ga (ima li vožnji za danas i sutra, nije li stariji od
objavljenog) i samo ispravan objavi u git repozitorij (npr. javni GitHub repozitorij).
Mobilna aplikacija ga preuzima kad ZET-ov paket nije ispravan.

Pokretanje:  python3 mirror/zet_mirror.py /putanja/do/klona/repozitorija
Prvo punjenje iz datoteke (npr. kad ZET objavljuje neispravan paket):
             python3 mirror/zet_mirror.py /putanja/do/klona/repozitorija --iz-datoteke data/gtfs.zip
Preporuka:   systemd timer ili cron svaka 3 sata (vidi mirror/README.md).
"""
from __future__ import annotations

import hashlib
import json
import logging
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.gtfs_static import StaticGTFS  # noqa: E402

URL = "https://zet.hr/gtfs-scheduled/latest"
TZ = ZoneInfo("Europe/Zagreb")
log = logging.getLogger("zrcalo")


def preuzmi(dest: Path, pokusaja: int = 3) -> None:
    for i in range(pokusaja):
        try:
            with httpx.stream("GET", URL, timeout=120, follow_redirects=True,
                              headers={"User-Agent": "zet-gtfs-mirror/1.0"}) as r:
                r.raise_for_status()
                with open(dest, "wb") as f:
                    for chunk in r.iter_bytes(1 << 16):
                        f.write(chunk)
            return
        except Exception as ex:  # noqa: BLE001
            log.warning("Pokušaj %d nije uspio: %s", i + 1, ex)
            time.sleep(10)
    raise RuntimeError("ZET-ov vozni red nije preuzet")


def provjeri(zip_path: Path) -> tuple[bool, str, str]:
    """Vraća (ispravan, verzija, razlog)."""
    danas = datetime.now(TZ).date()
    try:
        g = StaticGTFS.from_zip(zip_path, days=[danas, danas + timedelta(days=1)])
    except Exception as ex:  # noqa: BLE001
        return False, "", f"ne može se pročitati: {ex}"
    if not g.trips:
        return False, g.feed_version, "nema vožnji za danas i sutra"
    return True, g.feed_version, f"{len(g.trips)} vožnji za danas i sutra"


def git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True).stdout.strip()


def objavi(repo: Path, zip_path: Path, verzija: str, sha: str) -> None:
    (repo / "gtfs.zip").write_bytes(zip_path.read_bytes())
    meta = {"version": verzija, "sha256": sha, "published": datetime.now(TZ).isoformat(timespec="seconds"),
            "source": URL, "attribution": "Public dataset by ZET provided under Open license"}
    (repo / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    # samo jedan commit u povijesti — repozitorij ne raste sa svakom verzijom
    grana = git(repo, "rev-parse", "--abbrev-ref", "HEAD") or "main"
    git(repo, "checkout", "--orphan", "_novo")
    git(repo, "add", "-A")
    git(repo, "commit", "-m", f"ZET vozni red {verzija}")
    git(repo, "branch", "-D", grana)
    git(repo, "branch", "-m", grana)
    git(repo, "push", "-f", "origin", grana)


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    args = sys.argv[1:]
    iz_datoteke = None
    if "--iz-datoteke" in args:
        i = args.index("--iz-datoteke")
        iz_datoteke = Path(args[i + 1]).resolve()
        del args[i:i + 2]
    if len(args) != 1:
        print(__doc__)
        return 2
    repo = Path(args[0]).resolve()
    if not (repo / ".git").exists():
        log.error("%s nije git repozitorij", repo)
        return 2

    objavljeno = {}
    if (repo / "meta.json").exists():
        objavljeno = json.loads((repo / "meta.json").read_text(encoding="utf-8"))

    with tempfile.TemporaryDirectory() as tmp:
        z = Path(tmp) / "gtfs.zip"
        if iz_datoteke:
            z.write_bytes(iz_datoteke.read_bytes())
        else:
            preuzmi(z)
        ok, verzija, razlog = provjeri(z)
        sha = hashlib.sha256(z.read_bytes()).hexdigest()
        log.info("ZET: verzija %s, %s", verzija or "?", razlog)
        if not ok:
            log.warning("Paket nije ispravan — zrcalo ostaje na verziji %s", objavljeno.get("version", "?"))
            return 0
        if objavljeno.get("sha256") == sha:
            log.info("Nema promjene")
            return 0
        if objavljeno.get("version") and verzija < objavljeno["version"]:
            log.warning("Paket %s je stariji od objavljenog %s — preskačem", verzija, objavljeno["version"])
            return 0
        objavi(repo, z, verzija, sha)
        log.info("Objavljena verzija %s", verzija)
    return 0


if __name__ == "__main__":
    sys.exit(main())
