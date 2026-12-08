"""Tramvaj uživo — web poslužitelj (FastAPI)."""
from __future__ import annotations

import logging
import os
import shutil
import threading
import time
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.responses import FileResponse, JSONResponse
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles

from . import config
from .demo import build_demo_gtfs
from .engine import Engine, delete_manual_alert, load_manual_alerts, save_manual_alert
from .gtfs_static import StaticGTFS
from .realtime import DemoRealtime, RealtimeClient

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("tramvaj")

GTFS_ZIP = config.DATA_DIR / "gtfs.zip"
PREV_ZIP = config.DATA_DIR / "gtfs.prev.zip"
DEMO_ZIP = config.DATA_DIR / "demo_gtfs.zip"

state: dict = {"engine": None, "mode": "starting", "static_error": "", "stop": threading.Event()}


def _download_static() -> bool:
    """Preuzmi ZET-ov GTFS ako je lokalna kopija stara. Vraća True ako je stigla nova verzija."""
    if GTFS_ZIP.exists() and time.time() - GTFS_ZIP.stat().st_mtime < config.STATIC_REFRESH_H * 3600:
        return False
    log.info("Preuzimam vozni red: %s", config.GTFS_STATIC_URL)
    tmp = GTFS_ZIP.with_suffix(".tmp")
    with httpx.stream("GET", config.GTFS_STATIC_URL, timeout=120, follow_redirects=True,
                      headers={"User-Agent": "tramvaj-uzivo/1.0"}) as r:
        r.raise_for_status()
        with open(tmp, "wb") as f:
            for chunk in r.iter_bytes(1 << 16):
                f.write(chunk)
    # ZET povremeno objavi neispravan paket (npr. kalendar bez ijednog dana vožnje).
    # Prije zamjene provjerimo da novi vozni red ima vožnje za danas, inače zadržavamo stari.
    try:
        probe = StaticGTFS.from_zip(tmp, kinds=config.KINDS, days=_days())
        ok = len(probe.trips) > 0
        cur = state["engine"].gtfs.feed_version if state.get("engine") and not state["engine"].gtfs.is_demo else ""
        if ok and cur and probe.feed_version and probe.feed_version < cur:
            log.warning("Preuzeti vozni red (%s) stariji je od trenutnog (%s)", probe.feed_version, cur)
            ok = False
        del probe
    except Exception as ex:  # noqa: BLE001
        log.warning("Preuzeti vozni red se ne može pročitati: %s", ex)
        ok = False
    if not ok:
        log.warning("Preuzeti vozni red nema vožnji za danas — odbačen, koristi se prethodni")
        tmp.unlink(missing_ok=True)
        if GTFS_ZIP.exists():
            os.utime(GTFS_ZIP)  # sljedeći pokušaj tek nakon STATIC_REFRESH_H
        return False
    if GTFS_ZIP.exists():
        shutil.copy2(GTFS_ZIP, PREV_ZIP)
    tmp.replace(GTFS_ZIP)
    return True


def _days() -> list:
    """Jučer, danas i sutra — vožnje izvan tih dana ne učitavamo (velika ušteda memorije s autobusima)."""
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo
    today = datetime.now(ZoneInfo(config.TIMEZONE)).date()
    return [today - timedelta(days=1), today, today + timedelta(days=1)]


def _load_live() -> StaticGTFS:
    return StaticGTFS.from_zip(GTFS_ZIP, source=config.GTFS_STATIC_URL, kinds=config.KINDS, days=_days())


def _load_initial() -> tuple[StaticGTFS, str]:
    if config.MODE != "demo":
        try:
            _download_static()
        except Exception as ex:  # noqa: BLE001
            state["static_error"] = str(ex)
            log.warning("Vozni red nije preuzet: %s", ex)
        if GTFS_ZIP.exists():
            try:
                g = _load_live()
                if not g.trips and PREV_ZIP.exists():
                    log.warning("Vozni red nema vožnji za danas — koristi se prethodna kopija")
                    shutil.copy2(PREV_ZIP, GTFS_ZIP)
                    g = _load_live()
                return g, "live"
            except Exception as ex:  # noqa: BLE001
                state["static_error"] = f"Neispravan GTFS: {ex}"
                log.exception("GTFS se ne može učitati")
        if config.MODE == "live":
            raise RuntimeError("Način 'live', a vozni red nije dostupan: " + state["static_error"])
    build_demo_gtfs(DEMO_ZIP)
    return StaticGTFS.from_zip(DEMO_ZIP, source="demo", is_demo=True, kinds=config.KINDS), "demo"


def _worker() -> None:
    eng: Engine = state["engine"]
    rt_src = DemoRealtime(eng.gtfs) if state["mode"] == "demo" else RealtimeClient(config.GTFS_RT_URL)
    last_static_check = time.time()
    while not state["stop"].is_set():
        eng.set_rt(rt_src.fetch())
        if state["mode"] == "live" and time.time() - last_static_check > 600:
            last_static_check = time.time()
            try:
                # novi vozni red ili novi dan (učitane su samo vožnje za jučer, danas i sutra)
                if _download_static() or eng.gtfs.days[1:2] != _days()[1:2]:
                    eng.set_gtfs(_load_live())
                    log.info("Vozni red osvježen")
            except Exception as ex:  # noqa: BLE001
                log.warning("Osvježavanje voznog reda nije uspjelo: %s", ex)
        state["stop"].wait(config.RT_INTERVAL_S if state["mode"] == "live" else 5)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    gtfs, mode = _load_initial()
    state["engine"], state["mode"] = Engine(gtfs), mode
    log.info("Način rada: %s", mode)
    th = threading.Thread(target=_worker, daemon=True)
    th.start()
    yield
    state["stop"].set()


app = FastAPI(title="Tramvaj uživo", lifespan=lifespan)
app.add_middleware(GZipMiddleware, minimum_size=2000)


@app.middleware("http")
async def no_cache(request, call_next):
    """Preglednik uvijek provjerava ima li novije verzije stranica, skripti i stilova."""
    resp = await call_next(request)
    p = request.url.path
    if p in ("/", "/zaslon", "/admin") or p.endswith((".js", ".css", ".html")):
        resp.headers["Cache-Control"] = "no-cache"
    return resp


def eng() -> Engine:
    e = state["engine"]
    if e is None:
        raise HTTPException(503, "Poslužitelj se pokreće")
    return e


@app.get("/api/meta")
def meta():
    e = eng()
    rt = e.rt
    return {
        "mode": state["mode"], "demo": e.gtfs.is_demo,
        "feed_version": e.gtfs.feed_version, "static_error": state["static_error"],
        "rt_ok": e.rt_fresh(), "rt_error": rt.error, "rt_age_s": int(time.time() - rt.fetched_at) if rt.fetched_at else None,
        "rt_trips": len(rt.trips), "rt_vehicles_gps": len(rt.vehicles),
        "tiles": {"url": config.TILE_URL, "attribution": config.TILE_ATTRIBUTION + (" | Demo podaci" if e.gtfs.is_demo else " | Podaci: ZET (otvorena licenca)")},
        "admin": bool(config.ADMIN_TOKEN), "server_time": int(time.time()),
        "kinds": sorted({r.kind for r in e.gtfs.routes.values()}, key=lambda k: k != "tram"),
    }


@app.get("/api/lines")
def lines():
    return eng().line_status()


@app.get("/api/shapes")
def shapes():
    e = eng()
    return JSONResponse(e.gtfs.route_shapes(), headers={"Cache-Control": "max-age=3600"})


@app.get("/api/stops")
def stops(q: str = "", lat: float | None = None, lon: float | None = None, limit: int = 5000):
    from .gtfs_static import haversine
    g = eng().gtfs
    items = list(g.groups.values())
    if q:
        ql = _fold(q)
        items = [s for s in items if ql in _fold(s["name"])]
    if lat is not None and lon is not None:
        items.sort(key=lambda s: haversine(lat, lon, s["lat"], s["lon"]))
    else:
        items.sort(key=lambda s: s["name"])
    return [{"id": s["id"], "name": s["name"], "lat": round(s["lat"], 6), "lon": round(s["lon"], 6),
             "routes": s["routes"], "kinds": sorted({g.routes[r].kind for r in s["routes"]})}
            for s in items[:limit]]


@app.get("/api/vehicles")
def vehicles(route: str | None = None, kind: str | None = None):
    vs = eng().vehicles()
    if kind:
        vs = [v for v in vs if v["kind"] in kind.split(",")]
    if route:
        wanted = set(route.split(","))
        vs = [v for v in vs if v["route_id"] in wanted or v["line"] in wanted]
    return {"time": int(time.time()), "vehicles": vs}


@app.get("/api/trip/{trip_id}")
def trip(trip_id: str):
    d = eng().trip_detail(trip_id)
    if not d:
        raise HTTPException(404, "Vožnja nije pronađena")
    return d


@app.get("/api/arrivals")
def arrivals(stop: str = Query(..., description="Naziv stanice"), limit: int = 12):
    d = eng().arrivals(stop, limit=limit)
    if not d:
        raise HTTPException(404, "Stanica nije pronađena")
    return d


@app.get("/api/alerts")
def alerts(stop: str | None = None):
    e = eng()
    al = e.alerts()
    if stop and stop in e.gtfs.groups:
        rs = set(e.gtfs.groups[stop]["routes"])
        al = [a for a in al if not a.get("routes") or rs & set(a["routes"]) or stop in a.get("stops", [])]
    for a in al:
        a["lines"] = [e.gtfs.routes[r].short for r in a.get("routes", []) if r in e.gtfs.routes]
    return al


# ---------------------------------------------------------------------- uređivanje obavijesti
def _check(token: str | None):
    if not config.ADMIN_TOKEN:
        raise HTTPException(403, "Uređivanje je isključeno (postavite TRAM_ADMIN_TOKEN)")
    if token != config.ADMIN_TOKEN:
        raise HTTPException(401, "Pogrešan token")


@app.get("/api/admin/alerts")
def admin_list(x_admin_token: str | None = Header(None)):
    _check(x_admin_token)
    return load_manual_alerts()


@app.post("/api/admin/alerts")
def admin_save(body: dict, x_admin_token: str | None = Header(None)):
    _check(x_admin_token)
    if not body.get("title"):
        raise HTTPException(400, "Naslov je obavezan")
    return save_manual_alert(body)


@app.delete("/api/admin/alerts/{aid}")
def admin_delete(aid: str, x_admin_token: str | None = Header(None)):
    _check(x_admin_token)
    return {"deleted": delete_manual_alert(aid)}


# ---------------------------------------------------------------------- sučelje
STATIC = config.STATIC_DIR


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


@app.get("/zaslon")
def kiosk():
    return FileResponse(STATIC / "zaslon.html")


@app.get("/admin")
def admin_page():
    return FileResponse(STATIC / "admin.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")


def _fold(s: str) -> str:
    tr = str.maketrans("čćžšđČĆŽŠĐ", "cczsdcczsd")
    return s.translate(tr).lower()


def run() -> None:
    import uvicorn
    uvicorn.run(app, host=config.HOST, port=config.PORT, log_level="info")


if __name__ == "__main__":
    run()

