"""Spaja vozni red i podatke uživo: položaji tramvaja, dolasci na stanicu, poteškoće."""
from __future__ import annotations

import json
import statistics
import threading
import time
import uuid
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from . import config
from .gtfs_static import StaticGTFS, Trip
from .realtime import RTState, TripRT

TZ = ZoneInfo(config.TIMEZONE)
ALERTS_FILE = config.DATA_DIR / "alerts.json"


def service_day_base(d: date) -> float:
    """Unix vrijeme početka GTFS dana (podne − 12 h, ispravno i za dane promjene sata)."""
    noon = datetime(d.year, d.month, d.day, 12, 0, tzinfo=TZ)
    return noon.timestamp() - 12 * 3600


class Engine:
    def __init__(self, gtfs: StaticGTFS) -> None:
        self.gtfs = gtfs
        self.rt = RTState()
        self.lock = threading.RLock()
        self._svc_cache: dict[date, set] = {}
        self._veh_cache: tuple[float, list] = (0.0, [])
        self._stopped_since: dict[str, tuple[float, float]] = {}  # trip -> (dist, since)

    # ------------------------------------------------------------------ stanje
    def set_gtfs(self, gtfs: StaticGTFS) -> None:
        with self.lock:
            self.gtfs = gtfs
            self._svc_cache.clear()
            self._veh_cache = (0.0, [])

    def set_rt(self, rt: RTState) -> None:
        with self.lock:
            if rt.ok:
                self.rt = rt
            else:
                self.rt.ok = False
                self.rt.error = rt.error
            self._veh_cache = (0.0, [])

    def rt_fresh(self) -> bool:
        return self.rt.feed_ts > 0 and (time.time() - self.rt.fetched_at) < config.RT_STALE_S and self.rt.ok

    def _services(self, d: date) -> set:
        if d not in self._svc_cache:
            self._svc_cache[d] = self.gtfs.services_on(d)
        return self._svc_cache[d]

    def _days(self, now: float):
        today = datetime.fromtimestamp(now, TZ).date()
        for d in (today - timedelta(days=1), today):
            yield d, service_day_base(d), self._services(d)

    # ------------------------------------------------------------------ kašnjenja
    def _trip_rt(self, trip: Trip, d: date) -> TripRT | None:
        tr = self.rt.trips.get(trip.id) if self.rt_fresh() else None
        if tr and tr.start_date and tr.start_date != d.strftime("%Y%m%d"):
            return None
        return tr

    @staticmethod
    def _delays(trip: Trip, tr: TripRT | None, base: float) -> list[int] | None:
        """Kašnjenje (s) za svaku stanicu vožnje; None ako nema podataka uživo."""
        if not tr or not tr.updates:
            return None
        known: dict[int, int] = {}
        seq_pos = {s: i for i, s in enumerate(trip.seqs)}
        for u in tr.updates:
            i = seq_pos.get(u.seq) if u.seq is not None else None
            if i is None and u.stop_id:
                try:
                    i = trip.stop_ids.index(u.stop_id)
                except ValueError:
                    i = None
            if i is None:
                continue
            if u.delay is not None:
                known[i] = u.delay
            elif u.time:
                known[i] = int(u.time - (base + trip.arr[i]))
        if not known:
            return None
        out, cur = [], known[min(known)]
        for i in range(len(trip.stop_ids)):
            if i in known:
                cur = known[i]
            out.append(cur)
        return out

    # ------------------------------------------------------------------ vozila
    def vehicles(self, now: float | None = None) -> list[dict]:
        now = now or time.time()
        with self.lock:
            ts, cached = self._veh_cache
            if now - ts < 2:
                return cached
            out = []
            g = self.gtfs
            for d, base, svcs in self._days(now):
                secs = now - base
                for t in g.trips.values():
                    if t.service_id not in svcs:
                        continue
                    if secs < t.start - 300 or secs > t.end + 1500:
                        continue
                    v = self._vehicle_state(t, d, base, secs, now)
                    if v:
                        out.append(v)
            self._veh_cache = (now, out)
            return out

    def _vehicle_state(self, t: Trip, d: date, base: float, secs: float, now: float) -> dict | None:
        g = self.gtfs
        tr = self._trip_rt(t, d)
        if tr and tr.canceled:
            return None
        delays = self._delays(t, tr, base)
        live = delays is not None
        dl = delays or [0] * len(t.stop_ids)
        arr = [a + x for a, x in zip(t.arr, dl)]
        dep = [max(a + x, arr[i]) for i, (a, x) in enumerate(zip(t.dep, dl))]
        if secs < dep[0] - 60 or secs > arr[-1] + 30:
            return None
        sh = g.shapes[t.shape_id]
        # gdje je tramvaj?
        nxt = len(t.stop_ids) - 1
        if secs <= dep[0]:
            dist, nxt, at_stop = t.stop_dist[0], 0, True
        else:
            dist, at_stop = t.stop_dist[-1], True
            for i in range(len(t.stop_ids) - 1):
                if secs < arr[i + 1]:
                    if secs <= dep[i]:
                        dist, nxt, at_stop = t.stop_dist[i], i, True
                    else:
                        span = max(1.0, arr[i + 1] - dep[i])
                        f = (secs - dep[i]) / span
                        dist = t.stop_dist[i] + f * (t.stop_dist[i + 1] - t.stop_dist[i])
                        nxt, at_stop = i + 1, False
                    break
        lat, lon, brg = sh.point_at(dist)
        vrt = self.rt.vehicles.get(t.id) if self.rt_fresh() else None
        if vrt:
            lat, lon = vrt.lat, vrt.lon
            if vrt.bearing is not None:
                brg = vrt.bearing
        r = g.routes[t.route_id]
        stop = g.stops[t.stop_ids[nxt]]
        return {
            "id": t.id,
            "vehicle": (vrt.vehicle_id if vrt else (tr.vehicle_id if tr else "")),
            "route_id": t.route_id, "line": r.short, "kind": r.kind, "color": r.color, "text_color": r.text_color,
            "headsign": t.headsign or g.stops[t.stop_ids[-1]].name,
            "lat": round(lat, 6), "lon": round(lon, 6), "bearing": round(brg),
            "delay": int(dl[nxt]) if live else None,
            "live": live, "gps": bool(vrt),
            "next_stop": stop.name, "at_stop": at_stop,
            "next_eta": int(arr[nxt] - secs) if not at_stop else 0,
            "progress": round((dist - t.stop_dist[0]) / max(1.0, t.stop_dist[-1] - t.stop_dist[0]), 3),
        }

    def trip_detail(self, trip_id: str, now: float | None = None) -> dict | None:
        now = now or time.time()
        g = self.gtfs
        t = g.trips.get(trip_id)
        if not t:
            return None
        for d, base, svcs in self._days(now):
            if t.service_id not in svcs:
                continue
            secs = now - base
            delays = self._delays(t, self._trip_rt(t, d), base)
            dl = delays or [0] * len(t.stop_ids)
            if not (t.start - 600 <= secs <= t.end + max(dl) + 600):
                continue
            stops = []
            for i, sid in enumerate(t.stop_ids):
                eta = base + t.arr[i] + dl[i]
                stops.append({"name": g.stops[sid].name, "time": datetime.fromtimestamp(eta, TZ).strftime("%H:%M"),
                              "passed": eta < now - 20, "eta_s": int(eta - now)})
            r = g.routes[t.route_id]
            return {"id": t.id, "line": r.short, "kind": r.kind, "color": r.color, "text_color": r.text_color,
                    "headsign": t.headsign, "live": delays is not None,
                    "delay": None if delays is None else int(statistics.median(dl)), "stops": stops}
        return None

    # ------------------------------------------------------------------ dolasci
    def arrivals(self, group_id: str, limit: int = 12, horizon_min: int = 90, now: float | None = None) -> dict | None:
        now = now or time.time()
        g = self.gtfs
        grp = g.groups.get(group_id)
        if not grp:
            return None
        res = []
        with self.lock:
            for d, base, svcs in self._days(now):
                secs = now - base
                for sid in grp["stop_ids"]:
                    for tid, i in g.stop_index.get(sid, []):
                        t = g.trips[tid]
                        if t.service_id not in svcs or i == len(t.stop_ids) - 1:
                            continue  # vožnja ne vozi danas ili ovdje završava
                        sched = t.dep[i]
                        if sched < secs - 1500 or sched > secs + horizon_min * 60:
                            continue
                        tr = self._trip_rt(t, d)
                        if tr and tr.canceled:
                            res.append(self._arr_row(t, i, base, sched, 0, now, live=True, canceled=True))
                            continue
                        delays = self._delays(t, tr, base)
                        delay = delays[i] if delays else 0
                        eta = base + sched + delay
                        if eta < now - 30 or eta > now + horizon_min * 60:
                            continue
                        res.append(self._arr_row(t, i, base, sched, delay, now, live=delays is not None))
        res.sort(key=lambda x: x["eta_s"])
        return {"stop": {k: grp[k] for k in ("id", "name", "lat", "lon")},
                "lines": [self._route_badge(r) for r in grp["routes"]],
                "arrivals": res[:limit], "now": int(now), "live": self.rt_fresh()}

    def _arr_row(self, t: Trip, i: int, base: float, sched: int, delay: int, now: float, live: bool, canceled=False):
        g = self.gtfs
        r = g.routes[t.route_id]
        eta = base + sched + delay
        return {
            "trip_id": t.id, "line": r.short, "kind": r.kind, "route_id": r.id, "color": r.color, "text_color": r.text_color,
            "headsign": t.headsign or g.stops[t.stop_ids[-1]].name,
            "platform": g.stops[t.stop_ids[i]].code or "",
            "scheduled": datetime.fromtimestamp(base + sched, TZ).strftime("%H:%M"),
            "expected": datetime.fromtimestamp(eta, TZ).strftime("%H:%M"),
            "eta_s": int(eta - now), "delay": int(delay) if live else None, "live": live, "canceled": canceled,
        }

    def _route_badge(self, rid: str) -> dict:
        r = self.gtfs.routes[rid]
        return {"id": r.id, "line": r.short, "kind": r.kind, "color": r.color, "text_color": r.text_color, "name": r.long}

    # ------------------------------------------------------------------ poteškoće
    def alerts(self, now: float | None = None) -> list[dict]:
        now = now or time.time()
        g = self.gtfs
        out = []
        # 1) ručno unesene obavijesti
        for a in load_manual_alerts():
            if a.get("until") and a["until"] < now:
                continue
            short2id = {r.short: r.id for r in g.routes.values()}
            routes = [x if x in g.routes else short2id.get(str(x)) for x in a.get("routes", [])]
            out.append({**a, "routes": [x for x in routes if x], "source": "manual"})
        # 2) službene obavijesti iz GTFS-RT feeda
        if self.rt_fresh():
            for a in self.rt.alerts:
                if a["periods"] and not any((s or 0) <= now <= (e or 9e12) for s, e in a["periods"]):
                    continue
                routes = [r for r in a["routes"] if r in g.routes]
                stops = [s for s in a["stops"] if s in g.stops]
                if (a["routes"] or a["stops"]) and not routes and not stops:
                    continue  # odnosi se samo na autobuse
                out.append({"id": a["id"], "title": a["title"] or "Obavijest", "text": a["text"],
                            "routes": routes, "stops": [g.stops[s].name for s in stops],
                            "severity": "critical" if a["effect"] in ("NO_SERVICE", "SIGNIFICANT_DELAYS") else
                            "warning" if a["effect"] not in ("", "OTHER_EFFECT", "UNKNOWN_EFFECT", "NO_EFFECT") else "info",
                            "source": "zet"})
        # 3) automatski otkrivena kašnjenja i zastoji
        out += self._auto_alerts(now)
        if not self.rt_fresh() and not g.is_demo:
            out.append({"id": "rt-down", "title": "Podaci uživo trenutačno nisu dostupni",
                        "text": "Vremena dolaska prikazuju se prema voznom redu.", "routes": [], "stops": [],
                        "severity": "info", "source": "system"})
        order = {"critical": 0, "warning": 1, "info": 2}
        out.sort(key=lambda a: order.get(a.get("severity", "info"), 3))
        return out

    def _auto_alerts(self, now: float) -> list[dict]:
        if not self.rt_fresh():
            return []
        by_route: dict[str, list] = {}
        canceled: dict[str, int] = {}
        veh = self.vehicles(now)
        for v in veh:
            if v["live"] and v["delay"] is not None:
                by_route.setdefault(v["route_id"], []).append(v["delay"])
        for d, base, svcs in self._days(now):
            secs = now - base
            for tid, tr in self.rt.trips.items():
                t = self.gtfs.trips.get(tid)
                if tr.canceled and t and t.service_id in svcs and t.start - 1800 < secs < t.end:
                    canceled[t.route_id] = canceled.get(t.route_id, 0) + 1
        # tramvaji koji predugo stoje na istom mjestu (samo kad imamo GPS)
        stuck: dict[str, int] = {}
        for v in veh:
            if not v["gps"]:
                continue
            key = v["id"]
            pos = (v["lat"], v["lon"])
            prev = self._stopped_since.get(key)
            if prev and abs(prev[0][0] - pos[0]) < 0.0003 and abs(prev[0][1] - pos[1]) < 0.0003:
                if now - prev[1] > config.STOPPED_MIN * 60:
                    stuck[v["route_id"]] = stuck.get(v["route_id"], 0) + 1
            else:
                self._stopped_since[key] = (pos, now)

        out = []
        for rid, dl in by_route.items():
            if len(dl) < 2:
                continue
            med = statistics.median(dl) / 60
            r = self.gtfs.routes[rid]
            late = sum(1 for x in dl if x >= config.DELAY_WARN_MIN * 60)
            if med >= config.DELAY_JAM_MIN:
                out.append({"id": f"auto-jam-{rid}", "title": f"Zastoj na liniji {r.short}",
                            "text": f"{_mn(r)} kasne prosječno {round(med)} min ({late} od {len(dl)} vozila).",
                            "routes": [rid], "stops": [], "severity": "critical", "source": "auto"})
            elif med >= config.DELAY_WARN_MIN:
                out.append({"id": f"auto-delay-{rid}", "title": f"Kašnjenja na liniji {r.short}",
                            "text": f"Prosječno kašnjenje {round(med)} min.",
                            "routes": [rid], "stops": [], "severity": "warning", "source": "auto"})
        for rid, n in stuck.items():
            r = self.gtfs.routes[rid]
            out.append({"id": f"auto-stuck-{rid}", "title": f"Mogući zastoj — linija {r.short}",
                        "text": f"{n} {_jd(r, n)} {'stoje' if 2 <= n % 10 <= 4 and not 12 <= n % 100 <= 14 else 'stoji'} dulje od {int(config.STOPPED_MIN)} min.",
                        "routes": [rid], "stops": [], "severity": "warning", "source": "auto"})
        for rid, n in canceled.items():
            r = self.gtfs.routes[rid]
            out.append({"id": f"auto-cancel-{rid}", "title": f"Otkazani polasci — linija {r.short}",
                        "text": f"Otkazano polazaka: {n}.", "routes": [rid], "stops": [],
                        "severity": "warning", "source": "auto"})
        return out

    # ------------------------------------------------------------------ pregled
    def line_status(self, now: float | None = None) -> list[dict]:
        now = now or time.time()
        veh = self.vehicles(now)
        al = self.alerts(now)
        out = []
        for rid, r in sorted(self.gtfs.routes.items(), key=lambda x: (x[1].kind != "tram", len(x[1].short), x[1].short)):
            vs = [v for v in veh if v["route_id"] == rid]
            dl = [v["delay"] for v in vs if v["delay"] is not None]
            sev = None
            for a in al:
                if rid in a.get("routes", []):
                    if sev is None or {"critical": 0, "warning": 1, "info": 2}[a.get("severity", "info")] < \
                            {"critical": 0, "warning": 1, "info": 2}[sev]:
                        sev = a.get("severity", "info")
            out.append({**self._route_badge(rid), "vehicles": len(vs),
                        "avg_delay": round(statistics.mean(dl)) if dl else None, "status": sev or "ok"})
        return out


def _mn(r) -> str:
    return "Tramvaji" if r.kind == "tram" else "Autobusi"


def _jd(r, n: int) -> str:
    """tramvaj/tramvaja, autobus/autobusa uz broj"""
    base = "tramvaj" if r.kind == "tram" else "autobus"
    return base if n % 10 == 1 and n % 100 != 11 else base + "a"


# ---------------------------------------------------------------------- ručne obavijesti
_alerts_lock = threading.Lock()


def load_manual_alerts() -> list[dict]:
    try:
        return json.loads(ALERTS_FILE.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return []


def save_manual_alert(a: dict) -> dict:
    with _alerts_lock:
        lst = load_manual_alerts()
        a = {"id": a.get("id") or uuid.uuid4().hex[:8], "title": a.get("title", "").strip(),
             "text": a.get("text", "").strip(), "routes": a.get("routes", []), "stops": a.get("stops", []),
             "severity": a.get("severity", "info"), "until": a.get("until")}
        lst = [x for x in lst if x["id"] != a["id"]] + [a]
        ALERTS_FILE.write_text(json.dumps(lst, ensure_ascii=False, indent=2), encoding="utf-8")
        return a


def delete_manual_alert(aid: str) -> bool:
    with _alerts_lock:
        lst = load_manual_alerts()
        new = [x for x in lst if x["id"] != aid]
        ALERTS_FILE.write_text(json.dumps(new, ensure_ascii=False, indent=2), encoding="utf-8")
        return len(new) != len(lst)
