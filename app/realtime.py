"""Dohvat i dekodiranje GTFS-Realtime podataka (kašnjenja, položaji vozila, obavijesti)."""
from __future__ import annotations

import logging
import random
import time
from dataclasses import dataclass, field

import httpx
from google.transit import gtfs_realtime_pb2

log = logging.getLogger("rt")


@dataclass
class StopUpdate:
    seq: int | None
    stop_id: str | None
    delay: int | None      # s
    time: int | None       # unix
    skipped: bool = False


@dataclass
class TripRT:
    trip_id: str
    start_date: str = ""
    canceled: bool = False
    vehicle_id: str = ""
    updates: list = field(default_factory=list)
    timestamp: int = 0


@dataclass
class VehicleRT:
    trip_id: str
    vehicle_id: str
    lat: float
    lon: float
    bearing: float | None
    timestamp: int


@dataclass
class RTState:
    trips: dict = field(default_factory=dict)      # trip_id -> TripRT
    vehicles: dict = field(default_factory=dict)   # trip_id -> VehicleRT
    alerts: list = field(default_factory=list)
    fetched_at: float = 0.0
    feed_ts: int = 0
    ok: bool = False
    error: str = ""
    simulated: bool = False


def _tr(ts) -> str:
    """Izvuci tekst iz TranslatedString, po mogućnosti hrvatski."""
    if not ts or not ts.translation:
        return ""
    for lang in ("hr", "hr-HR", "", None):
        for t in ts.translation:
            if (t.language or "") == (lang or ""):
                return t.text
    return ts.translation[0].text


def parse_feed(data: bytes) -> RTState:
    msg = gtfs_realtime_pb2.FeedMessage()
    msg.ParseFromString(data)
    st = RTState(fetched_at=time.time(), feed_ts=int(msg.header.timestamp or 0), ok=True)
    for e in msg.entity:
        if e.HasField("trip_update"):
            tu = e.trip_update
            tid = tu.trip.trip_id
            if not tid:
                continue
            tr = TripRT(
                trip_id=tid,
                start_date=tu.trip.start_date or "",
                canceled=tu.trip.schedule_relationship == gtfs_realtime_pb2.TripDescriptor.CANCELED,
                vehicle_id=(tu.vehicle.label or tu.vehicle.id) if tu.HasField("vehicle") else "",
                timestamp=int(tu.timestamp or 0),
            )
            for u in tu.stop_time_update:
                ev = u.arrival if u.HasField("arrival") else (u.departure if u.HasField("departure") else None)
                delay = ev.delay if ev is not None and ev.HasField("delay") else None
                t = ev.time if ev is not None and ev.HasField("time") and ev.time else None
                tr.updates.append(StopUpdate(
                    seq=u.stop_sequence if u.HasField("stop_sequence") else None,
                    stop_id=u.stop_id or None, delay=delay, time=t,
                    skipped=u.schedule_relationship == gtfs_realtime_pb2.TripUpdate.StopTimeUpdate.SKIPPED,
                ))
            st.trips[tid] = tr
        if e.HasField("vehicle") and e.vehicle.HasField("position"):
            v = e.vehicle
            tid = v.trip.trip_id
            if tid:
                st.vehicles[tid] = VehicleRT(
                    trip_id=tid, vehicle_id=v.vehicle.label or v.vehicle.id,
                    lat=v.position.latitude, lon=v.position.longitude,
                    bearing=v.position.bearing if v.position.HasField("bearing") else None,
                    timestamp=int(v.timestamp or 0),
                )
        if e.HasField("alert"):
            a = e.alert
            st.alerts.append({
                "id": e.id,
                "title": _tr(a.header_text),
                "text": _tr(a.description_text),
                "routes": [ie.route_id for ie in a.informed_entity if ie.route_id],
                "stops": [ie.stop_id for ie in a.informed_entity if ie.stop_id],
                "periods": [(p.start or 0, p.end or 0) for p in a.active_period],
                "effect": gtfs_realtime_pb2.Alert.Effect.Name(a.effect) if a.HasField("effect") else "",
            })
    return st


class RealtimeClient:
    def __init__(self, url: str) -> None:
        self.url = url
        self.client = httpx.Client(timeout=12, headers={"User-Agent": "tramvaj-uzivo/1.0"}, follow_redirects=True)

    def fetch(self) -> RTState:
        try:
            r = self.client.get(self.url)
            r.raise_for_status()
            st = parse_feed(r.content)
            log.debug("RT: %d vožnji, %d vozila, %d obavijesti", len(st.trips), len(st.vehicles), len(st.alerts))
            return st
        except Exception as ex:  # noqa: BLE001
            log.warning("RT dohvat nije uspio: %s", ex)
            return RTState(fetched_at=time.time(), ok=False, error=str(ex))


class DemoRealtime:
    """Simulirani podaci uživo za demonstraciju (i kad ZET-ov feed nije dostupan)."""

    def __init__(self, gtfs) -> None:
        self.gtfs = gtfs
        self.rng = random.Random(42)
        self.delays: dict[str, float] = {}
        # jedna linija ima "zastoj" da se vidi kako izgleda upozorenje
        shorts = sorted({r.short for r in gtfs.routes.values()})
        self.jam_route = next((r.id for r in gtfs.routes.values() if r.short == "6"), None) or \
            next(iter(gtfs.routes), None)
        self.slow_route = next((r.id for r in gtfs.routes.values() if r.short == "11"), None)
        _ = shorts

    def fetch(self) -> RTState:
        st = RTState(fetched_at=time.time(), feed_ts=int(time.time()), ok=True, simulated=True)
        for tid, t in self.gtfs.trips.items():
            base = self.delays.get(tid)
            if base is None:
                base = self.rng.gauss(60, 70)
                if t.route_id == self.jam_route:
                    base = self.rng.gauss(10 * 60, 90)
            base += self.rng.gauss(0, 12)
            if t.route_id == self.jam_route:
                target = 11 * 60
                base += (target - base) * 0.15
            elif t.route_id == self.slow_route:
                base += (5 * 60 - base) * 0.1
            base = max(-60.0, min(base, 20 * 60))
            self.delays[tid] = base
            st.trips[tid] = TripRT(trip_id=tid, updates=[StopUpdate(seq=t.seqs[0], stop_id=None, delay=int(base), time=None)])
        return st
