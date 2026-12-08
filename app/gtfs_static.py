"""Učitavanje statičkog GTFS voznog reda (samo tramvajske linije) u memoriju."""
from __future__ import annotations

import csv
import io
import logging
import math
import sys
import zipfile
from array import array
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path

log = logging.getLogger("gtfs")

TRAM_ROUTE_TYPES = {0, 900, 901, 902, 903, 904, 905, 906}
BUS_ROUTE_TYPES = {3, 11, 200, *range(700, 717), 800}
KIND_NAMES = {"tram": "tramvaj", "bus": "autobus"}

# autobusi su svi iste, neutralne boje — razlikuju se od tramvaja i oblikom oznake
BUS_COLOR, BUS_TEXT = "#e3e9f2", "#0e2f5c"
NIGHT_BUS_COLOR, NIGHT_BUS_TEXT = "#3c4f73", "#ffffff"


def route_kind(rtype: int) -> str | None:
    if rtype in TRAM_ROUTE_TYPES:
        return "tram"
    if rtype in BUS_ROUTE_TYPES:
        return "bus"
    return None

DEFAULT_COLORS = {
    # ZET ne objavljuje boje linija u GTFS-u pa ih dodjeljujemo sami (lako se mijenjaju)
    "1": "#e53935", "2": "#8e24aa", "3": "#3949ab", "4": "#00897b", "5": "#fb8c00",
    "6": "#1e88e5", "7": "#43a047", "8": "#6d4c41", "9": "#d81b60", "11": "#fdd835",
    "12": "#5e35b1", "13": "#00acc1", "14": "#7cb342", "15": "#f4511e", "17": "#c0ca33",
    "31": "#546e7a", "32": "#546e7a", "33": "#546e7a", "34": "#546e7a",
}


def hms_to_s(t: str) -> int:
    h, m, s = t.strip().split(":")
    return int(h) * 3600 + int(m) * 60 + int(s)


def haversine(lat1, lon1, lat2, lon2) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


@dataclass
class Route:
    id: str
    short: str
    long: str
    color: str
    text_color: str
    kind: str = "tram"


@dataclass
class Stop:
    id: str
    name: str
    lat: float
    lon: float
    code: str = ""


@dataclass
class Shape:
    id: str
    pts: list  # [(lat, lon)]
    dist: list  # kumulativna udaljenost u metrima

    def point_at(self, d: float):
        """Vrati (lat, lon, smjer°) na udaljenosti d duž trase."""
        pts, dist = self.pts, self.dist
        if d <= 0:
            i = 0
        elif d >= dist[-1]:
            i = len(pts) - 2
        else:
            lo, hi = 0, len(dist) - 1
            while lo < hi - 1:
                mid = (lo + hi) // 2
                if dist[mid] <= d:
                    lo = mid
                else:
                    hi = mid
            i = lo
        i = max(0, min(i, len(pts) - 2))
        seg = dist[i + 1] - dist[i]
        f = 0.0 if seg <= 0 else max(0.0, min(1.0, (d - dist[i]) / seg))
        (a_lat, a_lon), (b_lat, b_lon) = pts[i], pts[i + 1]
        lat = a_lat + (b_lat - a_lat) * f
        lon = a_lon + (b_lon - a_lon) * f
        brg = math.degrees(math.atan2((b_lon - a_lon) * math.cos(math.radians(a_lat)), b_lat - a_lat)) % 360
        return lat, lon, brg


@dataclass
class Trip:
    id: str
    route_id: str
    service_id: str
    headsign: str
    direction: int
    shape_id: str
    stop_ids: list = field(default_factory=list)
    seqs: list = field(default_factory=list)
    arr: list = field(default_factory=list)
    dep: list = field(default_factory=list)
    stop_dist: list = field(default_factory=list)  # položaj stanice duž trase (m)

    @property
    def start(self) -> int:
        return self.dep[0]

    @property
    def end(self) -> int:
        return self.arr[-1]


class StaticGTFS:
    def __init__(self) -> None:
        self.routes: dict[str, Route] = {}
        self.stops: dict[str, Stop] = {}
        self.trips: dict[str, Trip] = {}
        self.shapes: dict[str, Shape] = {}
        self.calendar: dict[str, tuple] = {}
        self.cal_dates: dict[str, dict[str, int]] = defaultdict(dict)
        self.stop_index: dict[str, list] = defaultdict(list)  # stop_id -> [(trip_id, i)]
        self.groups: dict[str, dict] = {}  # ključ grupe (ime) -> {name, lat, lon, stop_ids, routes}
        self.stop_group: dict[str, str] = {}
        self.feed_version = ""
        self.source = ""
        self.loaded_at: datetime | None = None
        self.is_demo = False
        self.kinds: set[str] = {"tram", "bus"}
        self.days: list[date] = []

    # ------------------------------------------------------------------ učitavanje
    @classmethod
    def from_zip(cls, path: Path, source: str = "", is_demo: bool = False,
                 kinds: set[str] | None = None, days: list[date] | None = None) -> "StaticGTFS":
        """kinds: {"tram", "bus"}; days: učitaj samo vožnje koje voze tih dana (štedi memoriju)."""
        kinds = kinds or {"tram", "bus"}
        g = cls()
        g.kinds = kinds
        g.days = days or []
        g.source = source or str(path)
        g.is_demo = is_demo
        with zipfile.ZipFile(path) as z:
            names = {n.split("/")[-1]: n for n in z.namelist()}

            def rows(name):
                if name not in names:
                    return
                with z.open(names[name]) as f:
                    yield from csv.DictReader(io.TextIOWrapper(f, encoding="utf-8-sig"))

            for r in rows("feed_info.txt") or []:
                g.feed_version = r.get("feed_version", "")

            for r in rows("routes.txt"):
                try:
                    rtype = int(r.get("route_type", "3"))
                except ValueError:
                    continue
                kind = route_kind(rtype)
                if kind not in kinds:
                    continue
                short = (r.get("route_short_name") or r["route_id"]).strip()
                color = (r.get("route_color") or "").strip()
                color = f"#{color}" if color and not color.startswith("#") else color
                tc = (r.get("route_text_color") or "").strip()
                tc = f"#{tc}" if tc and not tc.startswith("#") else (tc or "")
                if not color or color.lower() in ("#ffffff", "#000000"):
                    if kind == "bus":
                        color, tc = BUS_COLOR, BUS_TEXT  # noćne linije prepoznajemo kasnije po voznom redu
                    else:
                        color, tc = DEFAULT_COLORS.get(short, "#1565c0"), ""
                if not tc:
                    tc = "#111111" if _is_light(color) else "#ffffff"
                g.routes[r["route_id"]] = Route(r["route_id"], short, (r.get("route_long_name") or "").strip(),
                                                color, tc, kind)

            # kalendar čitamo prije vožnji kako bismo mogli preskočiti one koje ovih dana ne voze
            for r in rows("calendar.txt"):
                days_ = tuple(int(r[d]) for d in ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"))
                g.calendar[r["service_id"]] = (r["start_date"], r["end_date"], days_)
            for r in rows("calendar_dates.txt"):
                g.cal_dates[r["service_id"]][r["date"]] = int(r["exception_type"])
            wanted_svc = set().union(*(g.services_on(d) for d in g.days)) if g.days else None

            for r in rows("trips.txt"):
                if r["route_id"] not in g.routes:
                    continue
                if wanted_svc is not None and r["service_id"] not in wanted_svc:
                    continue
                g.trips[r["trip_id"]] = Trip(
                    id=r["trip_id"], route_id=r["route_id"], service_id=r["service_id"],
                    headsign=(r.get("trip_headsign") or "").strip(),
                    direction=int(r.get("direction_id") or 0),
                    shape_id=(r.get("shape_id") or "").strip(),
                )

            # stop_times može biti velik — čitamo redom i zadržavamo samo tramvajske vožnje
            raw = defaultdict(list)
            for r in rows("stop_times.txt"):
                tid = r["trip_id"]
                if tid not in g.trips:
                    continue
                a = r.get("arrival_time") or r.get("departure_time")
                d = r.get("departure_time") or a
                if not a:
                    continue
                sdt = r.get("shape_dist_traveled") or ""
                raw[tid].append((int(r["stop_sequence"]), r["stop_id"], hms_to_s(a), hms_to_s(d), sdt))
            for tid, lst in raw.items():
                lst.sort()
                t = g.trips[tid]
                t.seqs = array("i", [x[0] for x in lst])
                t.stop_ids = tuple(sys.intern(x[1]) for x in lst)
                t.arr = array("i", [x[2] for x in lst])
                t.dep = array("i", [x[3] for x in lst])
            del raw
            for tid in [k for k, t in g.trips.items() if len(t.stop_ids) < 2]:
                del g.trips[tid]

            used_stops = {s for t in g.trips.values() for s in t.stop_ids}
            for r in rows("stops.txt"):
                if r["stop_id"] in used_stops:
                    g.stops[r["stop_id"]] = Stop(r["stop_id"], r["stop_name"].strip(), float(r["stop_lat"]),
                                                 float(r["stop_lon"]), (r.get("stop_code") or "").strip())

            used_shapes = {t.shape_id for t in g.trips.values() if t.shape_id}
            pts = defaultdict(list)
            for r in rows("shapes.txt"):
                if r["shape_id"] in used_shapes:
                    pts[r["shape_id"]].append((int(r["shape_pt_sequence"]), float(r["shape_pt_lat"]), float(r["shape_pt_lon"])))
            for sid, lst in pts.items():
                lst.sort()
                g.shapes[sid] = _mk_shape(sid, [(a, b) for _, a, b in lst])

        g._mark_night_buses()
        g._build_geometry()
        g._build_indexes()
        g.loaded_at = datetime.now()
        log.info("GTFS učitan (%s): %d linija, %d vožnji, %d stanica, %d trasa (verzija %s)",
                 "+".join(sorted(kinds)), len(g.routes), len(g.trips), len(g.stops), len(g.shapes), g.feed_version or "?")
        return g

    def _mark_night_buses(self) -> None:
        """Autobusna linija čije sve vožnje kreću između 22:30 i 5:00 dobiva tamnu, noćnu oznaku."""
        starts: dict[str, list] = defaultdict(list)
        for t in self.trips.values():
            starts[t.route_id].append(t.dep[0] % 86400)
        for rid, lst in starts.items():
            r = self.routes[rid]
            if r.kind == "bus" and r.color == BUS_COLOR and all(x >= 22.5 * 3600 or x < 5 * 3600 for x in lst):
                r.color, r.text_color = NIGHT_BUS_COLOR, NIGHT_BUS_TEXT

    def _build_geometry(self) -> None:
        """Za svaku vožnju odredi položaj stanica duž trase (za procjenu položaja tramvaja)."""
        cache: dict[tuple, list] = {}
        for t in self.trips.values():
            sh = self.shapes.get(t.shape_id)
            if sh is None:
                # nema trase — napravi ravnu liniju kroz stanice
                sid = f"__auto_{t.route_id}_{'-'.join(t.stop_ids)}"
                if sid not in self.shapes:
                    self.shapes[sid] = _mk_shape(sid, [(self.stops[s].lat, self.stops[s].lon) for s in t.stop_ids])
                t.shape_id = sid
                sh = self.shapes[sid]
            key = (t.shape_id, tuple(t.stop_ids))
            if key not in cache:
                cache[key] = _project_stops(sh, [(self.stops[s].lat, self.stops[s].lon) for s in t.stop_ids])
            t.stop_dist = cache[key]  # dijeljeno među vožnjama istog obrasca

    def _build_indexes(self) -> None:
        for t in self.trips.values():
            for i, s in enumerate(t.stop_ids):
                self.stop_index[s].append((t.id, i))
        by_name = defaultdict(list)
        for s in self.stops.values():
            by_name[s.name].append(s)
        for name, lst in by_name.items():
            routes = set()
            for s in lst:
                for tid, i in self.stop_index[s.id]:
                    routes.add(self.trips[tid].route_id)
            self.groups[name] = {
                "id": name,
                "name": name,
                "lat": sum(s.lat for s in lst) / len(lst),
                "lon": sum(s.lon for s in lst) / len(lst),
                "stop_ids": [s.id for s in lst],
                "routes": sorted(routes, key=lambda r: (self.routes[r].kind != "tram", _route_sort(self.routes[r].short))),
            }
            for s in lst:
                self.stop_group[s.id] = name

    # ------------------------------------------------------------------ kalendar
    def services_on(self, d: date) -> set[str]:
        ds = d.strftime("%Y%m%d")
        wd = d.weekday()
        out = set()
        for sid, (a, b, days) in self.calendar.items():
            if a <= ds <= b and days[wd]:
                out.add(sid)
        for sid, ex in self.cal_dates.items():
            e = ex.get(ds)
            if e == 1:
                out.add(sid)
            elif e == 2:
                out.discard(sid)
        return out

    # ------------------------------------------------------------------ izvoz za sučelje
    def route_shapes(self) -> list[dict]:
        """Najčešća trasa svake linije u svakom smjeru (za crtanje na karti)."""
        cnt = Counter((t.route_id, t.direction, t.shape_id) for t in self.trips.values())
        best: dict[tuple, tuple] = {}
        for (rid, d, sid), n in cnt.items():
            if (rid, d) not in best or n > best[(rid, d)][1]:
                best[(rid, d)] = (sid, n)
        out = []
        # autobusne trase prve, kako bi se tramvajske crtale iznad njih
        for (rid, d), (sid, _) in sorted(best.items(), key=lambda x: self.routes[x[0][0]].kind != "bus"):
            sh = self.shapes[sid]
            out.append({"route_id": rid, "direction": d, "kind": self.routes[rid].kind,
                        "points": [[round(a, 5), round(b, 5)] for a, b in _simplify(sh.pts)]})
        return out


def _route_sort(short: str):
    return (0, int(short)) if short.isdigit() else (1, short)


def _is_light(hex_color: str) -> bool:
    h = hex_color.lstrip("#")
    if len(h) != 6:
        return False
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return (0.299 * r + 0.587 * g + 0.114 * b) > 160


def _mk_shape(sid: str, pts: list) -> Shape:
    dist = [0.0]
    for i in range(1, len(pts)):
        dist.append(dist[-1] + haversine(*pts[i - 1], *pts[i]))
    if len(pts) == 1:
        pts = pts * 2
        dist = [0.0, 0.0]
    return Shape(sid, pts, dist)


def _project_stops(sh: Shape, stops: list) -> list[float]:
    """Projicira stanice na trasu redom (monotono), vraća udaljenosti u metrima."""
    out = []
    start = 0
    n = len(sh.pts)
    for lat, lon in stops:
        best_d, best_i, best_pos = float("inf"), start, sh.dist[start]
        kx = math.cos(math.radians(lat)) * 111320
        ky = 110540
        for i in range(start, n - 1):
            (a_lat, a_lon), (b_lat, b_lon) = sh.pts[i], sh.pts[i + 1]
            ax, ay = (a_lon - lon) * kx, (a_lat - lat) * ky
            bx, by = (b_lon - lon) * kx, (b_lat - lat) * ky
            dx, dy = bx - ax, by - ay
            L2 = dx * dx + dy * dy
            f = 0.0 if L2 == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / L2))
            px, py = ax + f * dx, ay + f * dy
            d = px * px + py * py
            if d < best_d:
                best_d, best_i = d, i
                best_pos = sh.dist[i] + f * (sh.dist[i + 1] - sh.dist[i])
            # trasa ide dalje — ne tražimo predaleko unaprijed nakon dobrog pogotka
            if best_d < 900 and sh.dist[i] - best_pos > 1500:
                break
        out.append(best_pos)
        start = best_i
    # osiguraj monotonost
    for i in range(1, len(out)):
        if out[i] < out[i - 1]:
            out[i] = out[i - 1]
    return out


def _simplify(pts: list, tol: float = 0.00004) -> list:
    """Douglas–Peucker pojednostavljenje za lakši prijenos trasa."""
    if len(pts) < 3:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        (ay, ax), (by, bx) = pts[a], pts[b]
        dx, dy = bx - ax, by - ay
        L = math.hypot(dx, dy) or 1e-12
        idx, dmax = -1, 0.0
        for i in range(a + 1, b):
            py, px = pts[i]
            d = abs(dy * px - dx * py + bx * ay - by * ax) / L
            if d > dmax:
                idx, dmax = i, d
        if dmax > tol and idx > 0:
            keep[idx] = True
            stack += [(a, idx), (idx, b)]
    return [p for p, k in zip(pts, keep) if k]
