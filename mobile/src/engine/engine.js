// Spaja vozni red i podatke uživo: položaji vozila, dolasci, poteškoće (isto kao poslužiteljska inačica)
import { servicesOn, pointAt, simplify, haversine } from "./gtfs.js";
import { zgDay, addDays, serviceBase, hhmm } from "./time.js";

const CFG = { RT_STALE_S: 180, DELAY_WARN_MIN: 4, DELAY_JAM_MIN: 9, STOPPED_MIN: 5 };
const SEV = { critical: 0, warning: 1, info: 2 };

const shortSort = (s) => (/^\d+$/.test(s) ? [0, +s] : [1, s]);
function cmpRoute(a, b) {
  if ((a.kind !== "tram") !== (b.kind !== "tram")) return a.kind === "tram" ? -1 : 1;
  const x = shortSort(a.short), y = shortSort(b.short);
  return x[0] - y[0] || (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0);
}

export class Engine {
  constructor(model) {
    this.m = model;
    this.rt = { trips: new Map(), vehicles: new Map(), alerts: [], fetchedAt: 0, feedTs: 0, ok: false, error: "" };
    this.svcCache = new Map();
    this.vehCache = [0, []];
    this.stoppedSince = new Map();
    this._index();
  }

  _index() {
    const m = this.m;
    this.tripById = new Map(m.trips.map((t) => [t.id, t]));
    this.stopIndex = Array.from(m.stops, () => []);
    m.trips.forEach((t, ti) => t.st.forEach((s, i) => this.stopIndex[s].push(ti, i)));
    const byName = new Map();
    m.stops.forEach((s, i) => { if (!byName.has(s.name)) byName.set(s.name, []); byName.get(s.name).push(i); });
    this.groups = new Map();
    for (const [name, idx] of byName) {
      const routes = new Set();
      for (const si of idx) { const a = this.stopIndex[si]; for (let k = 0; k < a.length; k += 2) routes.add(m.trips[a[k]].route); }
      const rs = [...routes].map((r) => m.routes[r]).sort(cmpRoute);
      this.groups.set(name, {
        id: name, name,
        lat: idx.reduce((a, i) => a + m.stops[i].lat, 0) / idx.length,
        lon: idx.reduce((a, i) => a + m.stops[i].lon, 0) / idx.length,
        stops: idx, routes: rs.map((r) => r.id), kinds: [...new Set(rs.map((r) => r.kind))].sort(),
      });
    }
  }

  // ---------------------------------------------------------------- stanje uživo
  setRT(rt) {
    if (rt.ok) this.rt = rt;
    else { this.rt.ok = false; this.rt.error = rt.error; }
    this.vehCache = [0, []];
  }
  rtFresh() { return this.rt.ok && this.rt.feedTs > 0 && Date.now() - this.rt.fetchedAt < CFG.RT_STALE_S * 1000; }

  _services(day) {
    if (!this.svcCache.has(day.key)) this.svcCache.set(day.key, servicesOn(this.m, day));
    return this.svcCache.get(day.key);
  }
  *_days(now) {
    const today = zgDay(now);
    for (const d of [addDays(today, -1), today]) yield [d, serviceBase(d) / 1000, this._services(d)];
  }

  _tripRT(t, day) {
    if (!this.rtFresh()) return null;
    const tr = this.rt.trips.get(t.id);
    if (tr && tr.startDate && tr.startDate !== day.key) return null;
    return tr || null;
  }

  _delays(t, tr, base) {
    if (!tr || !tr.updates.length) return null;
    const known = new Map();
    for (const u of tr.updates) {
      let i = u.seq != null ? t.seq.indexOf(u.seq) : -1;
      if (i < 0 && u.stopId) i = t.st.findIndex((s) => this.m.stops[s].id === u.stopId);
      if (i < 0) continue;
      if (u.delay != null) known.set(i, u.delay);
      else if (u.time) known.set(i, Math.round(u.time - (base + t.arr[i])));
    }
    if (!known.size) return null;
    const out = [];
    let cur = known.get(Math.min(...known.keys()));
    for (let i = 0; i < t.st.length; i++) { if (known.has(i)) cur = known.get(i); out.push(cur); }
    return out;
  }

  // ---------------------------------------------------------------- vozila
  vehicles(now = Date.now()) {
    if (now - this.vehCache[0] < 2000) return this.vehCache[1];
    const out = [];
    for (const [day, base, svcs] of this._days(now)) {
      const secs = now / 1000 - base;
      for (const t of this.m.trips) {
        if (!svcs.has(t.svc)) continue;
        if (secs < t.dep[0] - 300 || secs > t.arr[t.arr.length - 1] + 1500) continue;
        const v = this._vehicle(t, day, base, secs);
        if (v) out.push(v);
      }
    }
    this.vehCache = [now, out];
    return out;
  }

  _vehicle(t, day, base, secs) {
    const m = this.m;
    const tr = this._tripRT(t, day);
    if (tr && tr.canceled) return null;
    const delays = this._delays(t, tr, base);
    const live = delays != null;
    const n = t.st.length;
    const dl = delays || new Array(n).fill(0);
    const arr = new Array(n), dep = new Array(n);
    for (let i = 0; i < n; i++) { arr[i] = t.arr[i] + dl[i]; dep[i] = Math.max(t.dep[i] + dl[i], arr[i]); }
    if (secs < dep[0] - 60 || secs > arr[n - 1] + 30) return null;
    let dist = t.dist[n - 1], nxt = n - 1, atStop = true;
    if (secs <= dep[0]) { dist = t.dist[0]; nxt = 0; }
    else {
      for (let i = 0; i < n - 1; i++) {
        if (secs < arr[i + 1]) {
          if (secs <= dep[i]) { dist = t.dist[i]; nxt = i; atStop = true; }
          else {
            const f = (secs - dep[i]) / Math.max(1, arr[i + 1] - dep[i]);
            dist = t.dist[i] + f * (t.dist[i + 1] - t.dist[i]); nxt = i + 1; atStop = false;
          }
          break;
        }
      }
    }
    let [lat, lon, brg] = pointAt(m.shapes[t.shape], dist);
    const vrt = this.rtFresh() ? this.rt.vehicles.get(t.id) : null;
    if (vrt) { lat = vrt.lat; lon = vrt.lon; if (vrt.bearing != null) brg = vrt.bearing; }
    const r = m.routes[t.route];
    return {
      id: t.id, vehicle: vrt ? vrt.vehicleId : tr ? tr.vehicleId : "",
      route_id: t.route, line: r.short, kind: r.kind, color: r.color, text_color: r.text,
      headsign: t.head || m.stops[t.st[n - 1]].name,
      lat: +lat.toFixed(6), lon: +lon.toFixed(6), bearing: Math.round(brg),
      delay: live ? Math.round(dl[nxt]) : null, live, gps: !!vrt,
      next_stop: m.stops[t.st[nxt]].name, at_stop: atStop,
    };
  }

  tripDetail(id, now = Date.now()) {
    const t = this.tripById.get(id);
    if (!t) return null;
    for (const [day, base, svcs] of this._days(now)) {
      if (!svcs.has(t.svc)) continue;
      const secs = now / 1000 - base;
      const delays = this._delays(t, this._tripRT(t, day), base);
      const dl = delays || new Array(t.st.length).fill(0);
      if (!(t.dep[0] - 600 <= secs && secs <= t.arr[t.arr.length - 1] + Math.max(...dl) + 600)) continue;
      const r = this.m.routes[t.route];
      const sorted = [...dl].sort((a, b) => a - b);
      return {
        id: t.id, line: r.short, kind: r.kind, color: r.color, text_color: r.text, headsign: t.head, live: !!delays,
        delay: delays ? sorted[sorted.length >> 1] : null,
        stops: Array.from(t.st, (s, i) => {
          const eta = (base + t.arr[i] + dl[i]) * 1000;
          return { name: this.m.stops[s].name, time: hhmm(eta), passed: eta < now - 20000 };
        }),
      };
    }
    return null;
  }

  // ---------------------------------------------------------------- dolasci
  arrivals(groupId, limit = 30, horizonMin = 90, now = Date.now()) {
    const g = this.groups.get(groupId);
    if (!g) return null;
    const m = this.m, res = [];
    for (const [day, base, svcs] of this._days(now)) {
      const secs = now / 1000 - base;
      for (const si of g.stops) {
        const a = this.stopIndex[si];
        for (let k = 0; k < a.length; k += 2) {
          const t = m.trips[a[k]], i = a[k + 1];
          if (!svcs.has(t.svc) || i === t.st.length - 1) continue;
          const sched = t.dep[i];
          if (sched < secs - 1500 || sched > secs + horizonMin * 60) continue;
          const tr = this._tripRT(t, day);
          if (tr && tr.canceled) { res.push(this._row(t, i, base, sched, 0, now, true, true)); continue; }
          const delays = this._delays(t, tr, base);
          const delay = delays ? delays[i] : 0;
          const eta = (base + sched + delay) * 1000;
          if (eta < now - 30000 || eta > now + horizonMin * 60000) continue;
          res.push(this._row(t, i, base, sched, delay, now, !!delays, false));
        }
      }
    }
    res.sort((x, y) => x.eta_s - y.eta_s);
    return {
      stop: { id: g.id, name: g.name, lat: g.lat, lon: g.lon },
      lines: g.routes.map((r) => this.badge(r)), arrivals: res.slice(0, limit), live: this.rtFresh(),
    };
  }

  _row(t, i, base, sched, delay, now, live, canceled) {
    const r = this.m.routes[t.route];
    const eta = (base + sched + delay) * 1000;
    return {
      trip_id: t.id, line: r.short, kind: r.kind, route_id: r.id, color: r.color, text_color: r.text,
      headsign: t.head || this.m.stops[t.st[t.st.length - 1]].name,
      scheduled: hhmm((base + sched) * 1000), expected: hhmm(eta),
      eta_s: Math.round((eta - now) / 1000), delay: live ? Math.round(delay) : null, live, canceled,
    };
  }

  badge(rid) {
    const r = this.m.routes[rid];
    return { id: r.id, line: r.short, kind: r.kind, color: r.color, text_color: r.text, name: r.long };
  }

  // ---------------------------------------------------------------- poteškoće
  alerts(now = Date.now()) {
    const m = this.m, out = [];
    if (this.rtFresh()) {
      for (const a of this.rt.alerts) {
        if (a.periods.length && !a.periods.some(([s, e]) => (s || 0) * 1000 <= now && now <= (e || 9e12) * 1000)) continue;
        const routes = a.routes.filter((r) => m.routes[r]);
        const stopNames = a.stops.map((s) => m.stops.find((x) => x.id === s)?.name).filter(Boolean);
        if ((a.routes.length || a.stops.length) && !routes.length && !stopNames.length) continue;
        out.push({
          id: a.id, title: a.title || "Obavijest", text: a.text, routes, stops: stopNames, source: "zet",
          severity: ["NO_SERVICE", "SIGNIFICANT_DELAYS"].includes(a.effect) ? "critical"
            : a.effect && !["OTHER_EFFECT", "UNKNOWN_EFFECT", "NO_EFFECT"].includes(a.effect) ? "warning" : "info",
        });
      }
    }
    out.push(...this._autoAlerts(now));
    if (!this.rtFresh()) {
      out.push({ id: "rt-down", title: "Podaci uživo trenutačno nisu dostupni", text: "Vremena dolaska prikazuju se prema voznom redu.",
        routes: [], stops: [], severity: "info", source: "system" });
    }
    out.sort((a, b) => (SEV[a.severity] ?? 3) - (SEV[b.severity] ?? 3));
    for (const a of out) a.lines = a.routes.map((r) => m.routes[r]?.short).filter(Boolean);
    return out;
  }

  _autoAlerts(now) {
    if (!this.rtFresh()) return [];
    const veh = this.vehicles(now), byRoute = new Map(), canceled = new Map(), stuck = new Map();
    for (const v of veh) if (v.live && v.delay != null) { if (!byRoute.has(v.route_id)) byRoute.set(v.route_id, []); byRoute.get(v.route_id).push(v.delay); }
    for (const [day, base, svcs] of this._days(now)) {
      const secs = now / 1000 - base;
      for (const [tid, tr] of this.rt.trips) {
        const t = this.tripById.get(tid);
        if (tr.canceled && t && svcs.has(t.svc) && t.dep[0] - 1800 < secs && secs < t.arr[t.arr.length - 1])
          canceled.set(t.route, (canceled.get(t.route) || 0) + 1);
      }
    }
    for (const v of veh) {
      if (!v.gps) continue;
      const prev = this.stoppedSince.get(v.id);
      if (prev && Math.abs(prev[0] - v.lat) < 0.0003 && Math.abs(prev[1] - v.lon) < 0.0003) {
        if (now - prev[2] > CFG.STOPPED_MIN * 60000) stuck.set(v.route_id, (stuck.get(v.route_id) || 0) + 1);
      } else this.stoppedSince.set(v.id, [v.lat, v.lon, now]);
    }
    const out = [];
    const mn = (r) => (r.kind === "tram" ? "Tramvaji" : "Autobusi");
    const jd = (r, n) => { const b = r.kind === "tram" ? "tramvaj" : "autobus"; return n % 10 === 1 && n % 100 !== 11 ? b : b + "a"; };
    for (const [rid, dl] of byRoute) {
      if (dl.length < 2) continue;
      const s = [...dl].sort((a, b) => a - b), med = s[s.length >> 1] / 60, r = this.m.routes[rid];
      const late = dl.filter((x) => x >= CFG.DELAY_WARN_MIN * 60).length;
      if (med >= CFG.DELAY_JAM_MIN)
        out.push({ id: `auto-jam-${rid}`, title: `Zastoj na liniji ${r.short}`, text: `${mn(r)} kasne prosječno ${Math.round(med)} min (${late} od ${dl.length} vozila).`, routes: [rid], stops: [], severity: "critical", source: "auto" });
      else if (med >= CFG.DELAY_WARN_MIN)
        out.push({ id: `auto-delay-${rid}`, title: `Kašnjenja na liniji ${r.short}`, text: `Prosječno kašnjenje ${Math.round(med)} min.`, routes: [rid], stops: [], severity: "warning", source: "auto" });
    }
    for (const [rid, n] of stuck) {
      const r = this.m.routes[rid];
      const gl = n % 10 >= 2 && n % 10 <= 4 && !(n % 100 >= 12 && n % 100 <= 14) ? "stoje" : "stoji";
      out.push({ id: `auto-stuck-${rid}`, title: `Mogući zastoj — linija ${r.short}`, text: `${n} ${jd(r, n)} ${gl} dulje od ${CFG.STOPPED_MIN} min.`, routes: [rid], stops: [], severity: "warning", source: "auto" });
    }
    for (const [rid, n] of canceled) {
      const r = this.m.routes[rid];
      out.push({ id: `auto-cancel-${rid}`, title: `Otkazani polasci — linija ${r.short}`, text: `Otkazano polazaka: ${n}.`, routes: [rid], stops: [], severity: "warning", source: "auto" });
    }
    return out;
  }

  // ---------------------------------------------------------------- pregledi
  lines(now = Date.now()) {
    const veh = this.vehicles(now), al = this.alerts(now);
    return Object.values(this.m.routes).sort(cmpRoute).map((r) => {
      const vs = veh.filter((v) => v.route_id === r.id);
      const dl = vs.map((v) => v.delay).filter((x) => x != null);
      let sev = null;
      for (const a of al) if (a.routes.includes(r.id) && (sev == null || SEV[a.severity] < SEV[sev])) sev = a.severity;
      return { ...this.badge(r.id), vehicles: vs.length, avg_delay: dl.length ? Math.round(dl.reduce((a, b) => a + b, 0) / dl.length) : null, status: sev || "ok" };
    });
  }

  stops() {
    return [...this.groups.values()].map((g) => ({ id: g.id, name: g.name, lat: +g.lat.toFixed(6), lon: +g.lon.toFixed(6), routes: g.routes, kinds: g.kinds }))
      .sort((a, b) => a.name.localeCompare(b.name, "hr"));
  }

  nearest(lat, lon, n = 20) {
    return this.stops().map((s) => ({ ...s, dist: haversine(lat, lon, s.lat, s.lon) })).sort((a, b) => a.dist - b.dist).slice(0, n);
  }

  shapes() {
    const cnt = new Map();
    for (const t of this.m.trips) { const k = `${t.route}|${t.dir}|${t.shape}`; cnt.set(k, (cnt.get(k) || 0) + 1); }
    const best = new Map();
    for (const [k, n] of cnt) {
      const [rid, d, sid] = k.split("|");
      const kk = rid + "|" + d;
      if (!best.has(kk) || n > best.get(kk)[1]) best.set(kk, [sid, n, rid]);
    }
    return [...best.values()]
      .sort((a, b) => (this.m.routes[a[2]].kind === "bus" ? 0 : 1) - (this.m.routes[b[2]].kind === "bus" ? 0 : 1))
      .map(([sid, , rid]) => ({ route_id: rid, kind: this.m.routes[rid].kind, points: simplify(this.m.shapes[sid].lat, this.m.shapes[sid].lon) }));
  }
}
