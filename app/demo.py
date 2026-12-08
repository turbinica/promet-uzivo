"""Izrada DEMO GTFS paketa (približne lokacije stanica u Zagrebu) za rad bez ZET-ovih podataka.

Lokacije i trase su ilustrativne — služe samo za isprobavanje sučelja.
"""
from __future__ import annotations

import csv
import io
import zipfile
from pathlib import Path

from .gtfs_static import haversine

STOPS = {
    "Črnomerec": (45.8158, 15.9355), "Sveti Duh": (45.8139, 15.9468), "Mandaličina": (45.8146, 15.9410),
    "Trg dr. Franje Tuđmana": (45.8124, 15.9585), "Britanski trg": (45.8131, 15.9663),
    "Frankopanska": (45.8126, 15.9712), "Trg bana Jelačića": (45.8131, 15.9772),
    "Draškovićeva": (45.8126, 15.9840), "Šubićeva": (45.8136, 15.9905), "Kvaternikov trg": (45.8150, 15.9975),
    "Bukovačka": (45.8183, 16.0062), "Maksimir": (45.8218, 16.0150), "Dubrava": (45.8325, 16.0560),
    "Ravnice": (45.8240, 16.0330), "Dubec": (45.8268, 16.0985), "Zrinjevac": (45.8095, 15.9778),
    "Glavni kolodvor": (45.8048, 15.9783), "Branimirova": (45.8045, 15.9860), "Heinzelova": (45.8075, 16.0010),
    "Borongaj": (45.8165, 16.0285), "Autobusni kolodvor": (45.8040, 15.9930), "Veslačka": (45.7930, 15.9905),
    "Sopot": (45.7790, 15.9885), "Botanički vrt": (45.8047, 15.9725), "Studentski centar": (45.8030, 15.9660),
    "Vjesnik": (45.7990, 15.9620), "Savski most": (45.7868, 15.9548), "Ljubljanica": (45.7995, 15.9455),
    "Selska": (45.8030, 15.9500), "Mihaljevac": (45.8380, 15.9790), "Gupčeva zvijezda": (45.8270, 15.9800),
    "Lisinski": (45.8000, 15.9865), "Zapruđe": (45.7785, 15.9800),
}

LINES = {
    "4": ("Savski most - Dubec", ["Savski most", "Vjesnik", "Studentski centar", "Botanički vrt", "Glavni kolodvor",
                                  "Branimirova", "Heinzelova", "Kvaternikov trg", "Bukovačka", "Maksimir", "Ravnice",
                                  "Dubrava", "Dubec"]),
    "6": ("Črnomerec - Sopot", ["Črnomerec", "Mandaličina", "Sveti Duh", "Trg dr. Franje Tuđmana", "Britanski trg",
                                "Frankopanska", "Trg bana Jelačića", "Zrinjevac", "Glavni kolodvor", "Branimirova",
                                "Autobusni kolodvor", "Veslačka", "Sopot"]),
    "8": ("Mihaljevac - Zapruđe", ["Mihaljevac", "Gupčeva zvijezda", "Draškovićeva", "Zrinjevac", "Glavni kolodvor",
                                   "Lisinski", "Zapruđe"]),
    "9": ("Ljubljanica - Borongaj", ["Ljubljanica", "Selska", "Vjesnik", "Studentski centar", "Botanički vrt",
                                     "Glavni kolodvor", "Branimirova", "Heinzelova", "Borongaj"]),
    "11": ("Črnomerec - Dubec", ["Črnomerec", "Mandaličina", "Sveti Duh", "Trg dr. Franje Tuđmana", "Britanski trg",
                                 "Frankopanska", "Trg bana Jelačića", "Draškovićeva", "Šubićeva", "Kvaternikov trg",
                                 "Bukovačka", "Maksimir", "Ravnice", "Dubrava", "Dubec"]),
    "12": ("Ljubljanica - Dubrava", ["Ljubljanica", "Selska", "Trg dr. Franje Tuđmana", "Britanski trg",
                                     "Frankopanska", "Trg bana Jelačića", "Draškovićeva", "Šubićeva",
                                     "Kvaternikov trg", "Bukovačka", "Maksimir", "Ravnice", "Dubrava"]),
}

BUS_LINES = {
    "101": ("Britanski trg - Mihaljevac", ["Britanski trg", "Gupčeva zvijezda", "Mihaljevac"]),
    "109": ("Črnomerec - Dubrava", ["Črnomerec", "Gupčeva zvijezda", "Mihaljevac", "Maksimir", "Dubrava"]),
    "234": ("Kvaternikov trg - Borongaj", ["Kvaternikov trg", "Heinzelova", "Borongaj"]),
}


def _headway(t: int) -> int:
    h = t / 3600
    if 6.5 <= h < 9 or 14 <= h < 18:
        return 7 * 60
    if 5 <= h < 21:
        return 10 * 60
    return 15 * 60


def _fmt(s: int) -> str:
    return f"{s // 3600:02d}:{s % 3600 // 60:02d}:{s % 60:02d}"


def build_demo_gtfs(path: Path) -> Path:
    stop_ids = {name: f"D{i:03d}" for i, name in enumerate(STOPS)}
    files: dict[str, list[list]] = {
        "agency.txt": [["agency_id", "agency_name", "agency_url", "agency_timezone", "agency_lang"],
                       ["DEMO", "DEMO tramvaji (približni podaci)", "https://www.zet.hr", "Europe/Zagreb", "hr"]],
        "feed_info.txt": [["feed_publisher_name", "feed_publisher_url", "feed_lang", "feed_version"],
                          ["DEMO", "https://example.org", "hr", "DEMO"]],
        "stops.txt": [["stop_id", "stop_name", "stop_lat", "stop_lon"]],
        "routes.txt": [["route_id", "agency_id", "route_short_name", "route_long_name", "route_type"]],
        "calendar.txt": [["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday",
                          "sunday", "start_date", "end_date"], ["SVI", 1, 1, 1, 1, 1, 1, 1, "20240101", "20351231"]],
        "trips.txt": [["route_id", "service_id", "trip_id", "trip_headsign", "direction_id", "shape_id"]],
        "stop_times.txt": [["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"]],
        "shapes.txt": [["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"]],
    }
    for name, (lat, lon) in STOPS.items():
        files["stops.txt"].append([stop_ids[name], name, lat, lon])

    all_lines = [(k, v, 0) for k, v in LINES.items()] + [(k, v, 3) for k, v in BUS_LINES.items()]
    for short, (long_name, seq), rtype in all_lines:
        files["routes.txt"].append([short, "DEMO", short, long_name, rtype])
        for direction, stops in ((0, seq), (1, list(reversed(seq)))):
            shape_id = f"S{short}_{direction}"
            for k, s in enumerate(stops):
                files["shapes.txt"].append([shape_id, *STOPS[s], k + 1])
            # trajanje vožnje između stanica: ~17 km/h + zadržavanje
            legs = [int(haversine(*STOPS[a], *STOPS[b]) / 4.7) + 25 for a, b in zip(stops, stops[1:])]
            t = 4 * 3600 + 30 * 60 + (int(short) * 53 + direction * 190) % 420
            n = 0
            while t < 24 * 3600:
                tid = f"{short}_{direction}_{n}"
                files["trips.txt"].append([short, "SVI", tid, stops[-1], direction, shape_id])
                cur = t
                for k, s in enumerate(stops):
                    if k:
                        cur += legs[k - 1]
                    files["stop_times.txt"].append([tid, _fmt(cur), _fmt(cur + (20 if 0 < k < len(stops) - 1 else 0)),
                                                    stop_ids[s], k + 1])
                    if 0 < k < len(stops) - 1:
                        cur += 20
                t += _headway(t)
                n += 1

    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name, rows in files.items():
            buf = io.StringIO()
            csv.writer(buf).writerows(rows)
            z.writestr(name, buf.getvalue())
    return path
