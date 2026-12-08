"""Postavke aplikacije — sve se može promijeniti varijablama okruženja (ili datotekom .env)."""
import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.getenv("TRAM_DATA_DIR", BASE_DIR / "data"))
STATIC_DIR = BASE_DIR / "static"


def _load_dotenv() -> None:
    env = BASE_DIR / ".env"
    if not env.exists():
        return
    for line in env.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


_load_dotenv()

# Izvori podataka (ZET, otvorena licenca)
GTFS_STATIC_URL = os.getenv("GTFS_STATIC_URL", "https://zet.hr/gtfs-scheduled/latest")
GTFS_RT_URL = os.getenv("GTFS_RT_URL", "https://zet.hr/gtfs-rt-protobuf")

# Način rada: "auto" (pravi podaci, demo ako nisu dostupni), "live" ili "demo"
MODE = os.getenv("TRAM_MODE", "auto").lower()

# Koja vozila prikazivati: "tram", "bus" ili oboje
KINDS = {k.strip() for k in os.getenv("TRAM_VRSTE", "tram,bus").split(",") if k.strip()}

TIMEZONE = os.getenv("TRAM_TZ", "Europe/Zagreb")
RT_INTERVAL_S = int(os.getenv("RT_INTERVAL_S", "15"))          # koliko često dohvaćati podatke uživo
STATIC_REFRESH_H = float(os.getenv("STATIC_REFRESH_H", "12"))   # koliko često osvježiti vozni red
RT_STALE_S = int(os.getenv("RT_STALE_S", "180"))                # nakon koliko se podaci uživo smatraju zastarjelima

# Automatsko otkrivanje poteškoća
DELAY_WARN_MIN = float(os.getenv("DELAY_WARN_MIN", "4"))    # prosječno kašnjenje linije → upozorenje
DELAY_JAM_MIN = float(os.getenv("DELAY_JAM_MIN", "9"))      # → zastoj
STOPPED_MIN = float(os.getenv("STOPPED_MIN", "5"))          # tramvaj stoji dulje od ovoga → mogući zastoj

# Uređivanje obavijesti (/admin). Bez tokena je uređivanje isključeno.
ADMIN_TOKEN = os.getenv("TRAM_ADMIN_TOKEN", "")

# Podloga karte (OpenStreetMap; može se zamijeniti vlastitim poslužiteljem pločica)
TILE_URL = os.getenv("TILE_URL", "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png")
TILE_ATTRIBUTION = os.getenv(
    "TILE_ATTRIBUTION", '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
)

HOST = os.getenv("TRAM_HOST", "0.0.0.0")
PORT = int(os.getenv("TRAM_PORT", "8080"))

DATA_DIR.mkdir(parents=True, exist_ok=True)
