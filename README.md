# Promet uživo — Zagreb trams & buses, live

**Real-time public transport tracking for Zagreb (ZET): a live vehicle map, next arrivals at every stop and automatically detected disruptions — running entirely on the phone, with no backend.**

> 🇭🇷 *Praćenje zagrebačkih tramvaja i autobusa uživo. Hrvatske upute: [`mobile/README.md`](mobile/README.md), [`mirror/README.md`](mirror/README.md).*

<p>
  <img src="docs/01-karta-grad.jpg" width="200" alt="Live map: trams and buses in the city centre">
  <img src="docs/04-stanica-dolasci.jpg" width="200" alt="Stop view: arrivals with delays and cancelled departures">
  <img src="docs/05-info-zaslon.jpg" width="200" alt="Full-screen departure board">
  <img src="docs/03-poteskoce.jpg" width="200" alt="Automatically detected disruptions">
</p>
<p>
  <img src="docs/02-voznja-linije.jpg" width="200" alt="Whole trip of a tram with live delay">
  <img src="docs/06-trazilica.jpg" width="200" alt="Stop search with lines">
  <img src="docs/07-karta-pregled.jpg" width="200" alt="Whole network overview">
</p>

*Real screenshots from a phone, 19 Dec 2026, 16:00 — note the cancelled departures detected automatically from the real-time feed.*

## The problem

ZET publishes open data — a static timetable (GTFS, ~10 MB zip) and a real-time feed (GTFS-Realtime, protobuf) — but mostly **delays without GPS positions**, and the official channels don't show where a tram actually is. On top of that, the operator's "latest" feed URL occasionally serves a **broken or outdated timetable** (e.g. a version with no service days at all), which silently breaks any app that trusts it.

## What it does

- **Live map** of every tram and bus, with line and direction. Positions are interpolated along the route geometry from the timetable plus the latest reported delay, and animated so vehicles move smoothly between updates.
- **Next arrivals** at any stop with delay in minutes; tap a departure to see the whole trip.
- **Disruption detection**: operator alerts plus automatically detected jams, large delays and cancelled trips.
- **Departure board** mode, like the displays at stops; nearby and favourite stops; search.
- Works offline on the cached timetable; no ads, no sign-in.

## Architecture

```mermaid
flowchart LR
  subgraph ZET[ZET open data]
    S[GTFS static<br/>~10 MB zip, daily]
    R[GTFS-Realtime<br/>protobuf, every 20 s]
  end
  subgraph NUC[Home server · Debian]
    M[zet_mirror.py<br/>every 3 h: download → validate → publish]
  end
  G[(GitHub repo<br/>zet-gtfs<br/>last known-good timetable)]
  subgraph Phone[Android app · Capacitor]
    W[Web Worker<br/>parse GTFS · decode protobuf<br/>positions · arrivals · disruptions]
    DB[(IndexedDB<br/>model cache)]
    UI[UI thread<br/>Leaflet map · bottom sheet]
  end
  S -->|primary| W
  S --> M --> G -->|fallback| W
  R -->|native HTTP, no CORS| W
  W <--> DB
  W -->|vehicle states every 5 s| UI
```

| Layer | Tech |
|---|---|
| Mobile app | Capacitor (Android), vanilla JS, Leaflet + OpenStreetMap, Web Worker, IndexedDB, CapacitorHttp |
| Engine | GTFS parsing in the browser, GTFS-RT protobuf decoding, shape-based position interpolation, Zagreb-time service calendar |
| Server edition | Python · FastAPI — web map, kiosk departure board for stops (`/zaslon`), admin alerts; systemd + kiosk deploy for Raspberry Pi |
| Resilience | Feed validation, version pinning, mirror on a home server (systemd timer), multi-source fallback chain |
| CI/CD | GitHub Actions: APK on every change, signed AAB for Google Play, published to Releases |

## Engineering highlights

**1. Defensive data ingestion.** In December 2026 ZET's `latest` URL started serving an old feed (version 000384) whose calendar had *zero* service days, while the valid feed was 000398. A naive client would show an empty city. Every feed is now validated before it replaces the cached one:
- reject a timetable with no trips today or tomorrow,
- reject a version older than the one already in use,
- keep the previous good copy (`gtfs.prev.zip` on the server, IndexedDB on the phone),
- fall back: ZET (2 attempts) → mirror of the last known-good feed → cached copy.

**2. No backend, still fast.** The whole engine — timetable parsing, real-time decoding, position interpolation, arrivals and disruption detection — runs on the phone inside a Web Worker, so the UI never blocks. The parsed model is cached in IndexedDB and versioned (`MODEL_VERSION`), so a cold start takes 5–10 s and later starts about 1 s.

**3. Positions without GPS.** Because the feed is mostly delays, each vehicle's position is computed from scheduled stop times + current delay and projected onto the route shape. The map updates every 5 s with a 1 s animation; data refreshes every 20 s, only while the app is in the foreground (no background battery or data use).

**4. One engine, two runtimes.** The same algorithms exist as a Python/FastAPI server (for kiosk screens on a Raspberry Pi) and as a JS engine on the phone.

## Repository layout

| Path | What |
|---|---|
| `mobile/` | Android app (Capacitor). Engine in `mobile/src/engine/` |
| `app/`, `static/` | FastAPI server edition: map, stop departure board, admin alerts |
| `mirror/` | Timetable mirror for a home server (systemd service + timer) |
| `deploy/` | Raspberry Pi kiosk + systemd unit |
| `store/` | Google Play listing, privacy policy, graphics |
| `.github/workflows/` | APK/AAB builds |

## Run it

- **APK:** Releases → "APK (zadnja izrada)", built automatically on every change to `mobile/`.
- **Server edition:** `run.bat` (Windows) or `./run.sh` (Linux), then open `http://localhost:8080`.
- **Build the app yourself:** see [`mobile/README.md`](mobile/README.md).

## Numbers

~1,400 lines of JS engine + UI · ~1,600 lines of Python · GTFS feed ~10 MB · real-time refresh 20 s · map update 5 s · cold start 5–10 s, warm start ~1 s.

---

Data: *Public dataset by ZET provided under Open license.* Map © OpenStreetMap contributors.
This is not an official ZET app and is not affiliated with Zagrebački električni tramvaj d.o.o.
