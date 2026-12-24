// Učitavanje ZET-ova GTFS paketa izravno na mobitelu (bez poslužitelja)
import { unzipSync } from "fflate";

export const TRAM_TYPES = new Set([0, 900, 901, 902, 903, 904, 905, 906]);
export const BUS_TYPES = new Set([3, 11, 200, 800, ...Array.from({ length: 17 }, (_, i) => 700 + i)]);
export const BUS_COLOR = "#e3e9f2", BUS_TEXT = "#0e2f5c";
export const NIGHT_BUS_COLOR = "#3c4f73", NIGHT_BUS_TEXT = "#ffffff";

// ZET ne objavljuje boje linija, pa ih dodjeljujemo sami
export const TRAM_COLORS = {
  1: "#e53935", 2: "#8e24aa", 3: "#3949ab", 4: "#00897b", 5: "#fb8c00", 6: "#1e88e5", 7: "#43a047",
  8: "#6d4c41", 9: "#d81b60", 11: "#fdd835", 12: "#5e35b1", 13: "#00acc1", 14: "#7cb342", 15: "#f4511e",
  17: "#c0ca33", 31: "#546e7a", 32: "#546e7a", 33: "#546e7a", 34: "#546e7a",
};

export function routeKind(t) {
  if (TRAM_TYPES.has(t)) return "tram";
  if (BUS_TYPES.has(t)) return "bus";
  return null;
}

function isLight(hex) {
  const h = hex.replace("#", "");
  if (h.length !== 6) return false;
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b > 160;
}

export function hms(t) {
  const a = t.trim().split(":");
  return +a[0] * 3600 + +a[1] * 60 + +a[2];
}

export function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, toR = Math.PI / 180;
  const p1 = lat1 * toR, p2 = lat2 * toR, dp = p2 - p1, dl = (lon2 - lon1) * toR;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// ------------------------------------------------------------------ CSV
function splitCsv(line) {
  if (line.indexOf('"') < 0) return line.split(",");
  const out = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { out.push(cur); cur = ""; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

/** Prolazi kroz CSV datoteku u komadima (velike datoteke ne pretvaramo u jedan niz). */
function eachRow(bytes, cb) {
  if (!bytes) return;
  const dec = new TextDecoder("utf-8");
  const CH = 4 << 20;
  let header = null, pos = 0, rest = "";
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) pos = 3;
  while (pos < bytes.length) {
    let end = Math.min(bytes.length, pos + CH);
    if (end < bytes.length) { while (end < bytes.length && bytes[end] !== 10) end++; end++; }
    const text = rest + dec.decode(bytes.subarray(pos, end));
    pos = end;
    const lines = text.split("\n");
    rest = pos < bytes.length ? lines.pop() : "";
    for (let line of lines) {
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line) continue;
      const f = splitCsv(line);
      if (!header) { header = {}; f.forEach((n, i) => (header[n.trim()] = i)); continue; }
      cb(f, header);
    }
  }
}

// ------------------------------------------------------------------ polasci (stop_times.txt, oko 60 MB)
/** Tablica kratkih nizova: isti bajtovi uvijek daju isti broj, bez stvaranja teksta za svaki redak. */
class Tablica {
  constructor() { this.poHashu = new Map(); this.nizovi = []; this.bajtovi = []; }
  broj(b, a, z) {
    let h = z - a;
    for (let i = a; i < z; i++) h = (Math.imul(h, 31) + b[i]) | 0;
    let lista = this.poHashu.get(h);
    if (!lista) this.poHashu.set(h, (lista = []));
    trazi: for (const n of lista) {
      const c = this.bajtovi[n];
      if (c.length !== z - a) continue;
      for (let i = 0; i < c.length; i++) if (c[i] !== b[a + i]) continue trazi;
      return n;
    }
    const c = b.slice(a, z), n = this.nizovi.length;
    this.bajtovi.push(c); this.nizovi.push(new TextDecoder().decode(c)); lista.push(n);
    return n;
  }
}
function brojIz(b, a, z) {
  let n = 0;
  for (let i = a; i < z; i++) { const c = b[i] - 48; if (c >= 0 && c <= 9) n = n * 10 + c; }
  return n;
}
function vrijemeIz(b, a, z) {
  let uk = 0, n = 0;
  for (let i = a; i < z; i++) { const c = b[i]; if (c === 58) { uk = (uk + n) * 60; n = 0; } else if (c >= 48 && c <= 57) n = n * 10 + c - 48; }
  return uk + n;
}

/**
 * Čita stop_times.txt izravno iz bajtova. Redci jedne vožnje gotovo uvijek dolaze zajedno,
 * pa se vožnja traži samo kad se trip_id promijeni.
 */
function citajPolaske(b, tripMap, javi) {
  const stanice = new Tablica();
  let kap = 1 << 18, n = 0;
  let seq = new Int32Array(kap), st = new Int32Array(kap), arr = new Int32Array(kap), dep = new Int32Array(kap);
  const siri = (x) => { const y = new Int32Array(kap); y.set(x); return y; };
  if (!b) return { stanice, seq, st, arr, dep };
  const F = new Int32Array(128); // parovi početak/kraj polja u retku
  const L = b.length, dec = new TextDecoder();
  let p = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  let H = null, tA = 0, tZ = 0, voznja = null, javljeno = p;
  while (p < L) {
    let k = 0, a = p, z = -1, nav = false;
    for (; ; p++) {
      const c = p < L ? b[p] : 10;
      if (c === 34) { if (nav) z = p; else if (z < 0) a = p + 1; nav = !nav; continue; }
      if (nav && p < L) continue;
      if (c === 44 || c === 10) {
        let kraj = z >= 0 ? z : p;
        if (z < 0 && c === 10 && kraj > a && b[kraj - 1] === 13) kraj--;
        if (k < 128) { F[k++] = a; F[k++] = kraj; }
        a = p + 1; z = -1;
        if (c === 10) { p++; break; }
      }
    }
    if (k === 2 && F[0] === F[1]) continue; // prazan redak
    if (!H) {
      H = {};
      for (let i = 0; i < k; i += 2) H[dec.decode(b.subarray(F[i], F[i + 1])).trim()] = i;
      H = { t: H.trip_id, a: H.arrival_time, d: H.departure_time, s: H.stop_id, q: H.stop_sequence };
      if (Object.values(H).some((x) => x == null)) throw new Error("stop_times.txt nema očekivane stupce");
      continue;
    }
    if (p - javljeno > 3000000) { javljeno = p; javi(p / L); }
    const x = F[H.t], y = F[H.t + 1];
    let ista = y - x === tZ - tA;
    for (let i = y - x - 1; ista && i >= 0; i--) if (b[x + i] !== b[tA + i]) ista = false;
    if (!ista) {
      tA = x; tZ = y;
      voznja = tripMap.get(dec.decode(b.subarray(x, y)));
      if (voznja) voznja.raw.push(n, n);
    }
    if (!voznja) continue;
    let aa = F[H.a], az = F[H.a + 1], da = F[H.d], dz = F[H.d + 1];
    if (aa === az) { aa = da; az = dz; }
    if (aa === az) continue;
    if (da === dz) { da = aa; dz = az; }
    if (n === kap) { kap *= 2; seq = siri(seq); st = siri(st); arr = siri(arr); dep = siri(dep); }
    seq[n] = brojIz(b, F[H.q], F[H.q + 1]);
    st[n] = stanice.broj(b, F[H.s], F[H.s + 1]);
    arr[n] = vrijemeIz(b, aa, az);
    dep[n] = vrijemeIz(b, da, dz);
    voznja.raw[voznja.raw.length - 1] = ++n;
  }
  return { stanice, seq, st, arr, dep, n };
}

// ------------------------------------------------------------------ kalendar
export function servicesOn(model, day) {
  const out = new Set();
  for (const [sid, c] of Object.entries(model.calendar)) {
    if (c.a <= day.key && day.key <= c.b && c.days[day.wd]) out.add(sid);
  }
  for (const [sid, ex] of Object.entries(model.calDates)) {
    const e = ex[day.key];
    if (e === 1) out.add(sid);
    else if (e === 2) out.delete(sid);
  }
  return out;
}

// ------------------------------------------------------------------ glavno učitavanje
/**
 * @param {Uint8Array} zipBytes
 * @param {{kinds:string[], days:Array, progress?:Function, provjeri?:Function}} opt
 *   progress(tekst, udio 0–1); provjeri(verzija, brojVožnji) smije baciti grešku prije sporog dijela
 */
export function parseGTFS(zipBytes, opt) {
  const kinds = new Set(opt.kinds || ["tram", "bus"]);
  const progress = opt.progress || (() => {});
  progress("Raspakiravanje voznog reda…", 0);
  const files = unzipSync(zipBytes, {
    filter: (f) => /(^|\/)(routes|trips|stop_times|stops|shapes|calendar|calendar_dates|feed_info)\.txt$/.test(f.name),
  });
  const get = (n) => {
    const k = Object.keys(files).find((x) => x === n || x.endsWith("/" + n));
    return k ? files[k] : null;
  };

  const model = {
    version: "", kinds: [...kinds], days: opt.days.map((d) => d.key),
    routes: {}, stops: [], trips: [], shapes: {}, calendar: {}, calDates: {},
  };
  eachRow(get("feed_info.txt"), (f, h) => (model.version = f[h.feed_version] || ""));

  eachRow(get("routes.txt"), (f, h) => {
    const kind = routeKind(+f[h.route_type]);
    if (!kinds.has(kind)) return;
    const id = f[h.route_id];
    const short = (f[h.route_short_name] || id).trim();
    let color = (h.route_color != null ? f[h.route_color] : "") || "";
    let tc = (h.route_text_color != null ? f[h.route_text_color] : "") || "";
    color = color && !color.startsWith("#") ? "#" + color : color;
    tc = tc && !tc.startsWith("#") ? "#" + tc : tc;
    if (!color || /^#(ffffff|000000)$/i.test(color)) {
      if (kind === "bus") { color = BUS_COLOR; tc = BUS_TEXT; } else { color = TRAM_COLORS[short] || "#1565c0"; tc = ""; }
    }
    if (!tc) tc = isLight(color) ? "#111111" : "#ffffff";
    model.routes[id] = { id, short, long: (f[h.route_long_name] || "").trim(), color, text: tc, kind };
  });

  eachRow(get("calendar.txt"), (f, h) => {
    model.calendar[f[h.service_id]] = {
      a: f[h.start_date], b: f[h.end_date],
      days: ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((d) => +f[h[d]]),
    };
  });
  eachRow(get("calendar_dates.txt"), (f, h) => {
    (model.calDates[f[h.service_id]] ||= {})[f[h.date]] = +f[h.exception_type];
  });
  const wanted = new Set();
  for (const d of opt.days) for (const s of servicesOn(model, d)) wanted.add(s);

  progress("Učitavanje vožnji…", 0.15);
  const tripMap = new Map();
  eachRow(get("trips.txt"), (f, h) => {
    const rid = f[h.route_id];
    if (!model.routes[rid] || !wanted.has(f[h.service_id])) return;
    tripMap.set(f[h.trip_id], {
      id: f[h.trip_id], route: rid, svc: f[h.service_id], head: (f[h.trip_headsign] || "").trim(),
      dir: +(f[h.direction_id] || 0), shape: (h.shape_id != null ? f[h.shape_id] : "") || "", raw: [],
    });
  });

  opt.provjeri?.(model.version, tripMap.size);

  progress("Učitavanje polazaka…", 0.2);
  const P = citajPolaske(get("stop_times.txt"), tripMap, (u) => progress("Učitavanje polazaka…", 0.2 + 0.55 * u));

  progress("Učitavanje stanica…", 0.75);
  const stopBroj = new Map(P.stanice.nizovi.map((id, i) => [id, i])); // stop_id → broj u tablici
  const stopIdx = new Int32Array(P.stanice.nizovi.length).fill(-1);  // broj u tablici → indeks stanice
  eachRow(get("stops.txt"), (f, h) => {
    const id = f[h.stop_id], n = stopBroj.get(id);
    if (n == null) return;
    stopIdx[n] = model.stops.length;
    model.stops.push({ id, name: f[h.stop_name].trim(), lat: +f[h.stop_lat], lon: +f[h.stop_lon], code: (h.stop_code != null ? f[h.stop_code] : "") || "" });
  });

  // Sve vožnje dijele četiri velika polja, pa je spremanje i čitanje modela puno brže.
  const seq = new Int32Array(P.n || 0), st = new Int32Array(P.n || 0), arr = new Int32Array(P.n || 0), dep = new Int32Array(P.n || 0);
  let o = 0;
  for (const t of tripMap.values()) {
    const redci = [];
    for (let i = 0; i < t.raw.length; i += 2) for (let j = t.raw[i]; j < t.raw[i + 1]; j++) if (stopIdx[P.st[j]] >= 0) redci.push(j);
    delete t.raw;
    if (redci.length < 2) continue;
    for (let i = 1; i < redci.length; i++) if (P.seq[redci[i]] < P.seq[redci[i - 1]]) { redci.sort((x, y) => P.seq[x] - P.seq[y]); break; }
    const od = o;
    for (const j of redci) { seq[o] = P.seq[j]; st[o] = stopIdx[P.st[j]]; arr[o] = P.arr[j]; dep[o] = P.dep[j]; o++; }
    t.seq = seq.subarray(od, o); t.st = st.subarray(od, o); t.arr = arr.subarray(od, o); t.dep = dep.subarray(od, o);
    model.trips.push(t);
  }
  tripMap.clear();

  progress("Učitavanje trasa…", 0.88);
  const usedShapes = new Set(model.trips.map((t) => t.shape).filter(Boolean));
  const pts = {};
  eachRow(get("shapes.txt"), (f, h) => {
    const sid = f[h.shape_id];
    if (!usedShapes.has(sid)) return;
    (pts[sid] ||= []).push([+f[h.shape_pt_sequence], +f[h.shape_pt_lat], +f[h.shape_pt_lon]]);
  });
  for (const [sid, lst] of Object.entries(pts)) {
    lst.sort((a, b) => a[0] - b[0]);
    model.shapes[sid] = mkShape(lst.map((p) => p[1]), lst.map((p) => p[2]));
  }

  markNightBuses(model);
  progress("Izračun trasa…", 0.95);
  buildGeometry(model);
  return model;
}

function markNightBuses(model) {
  const starts = {};
  for (const t of model.trips) (starts[t.route] ||= []).push(t.dep[0] % 86400);
  for (const [rid, lst] of Object.entries(starts)) {
    const r = model.routes[rid];
    if (r.kind === "bus" && r.color === BUS_COLOR && lst.every((x) => x >= 22.5 * 3600 || x < 5 * 3600)) {
      r.color = NIGHT_BUS_COLOR; r.text = NIGHT_BUS_TEXT;
    }
  }
}

export function mkShape(lat, lon) {
  if (lat.length === 1) { lat = [lat[0], lat[0]]; lon = [lon[0], lon[0]]; }
  const dist = new Float64Array(lat.length);
  for (let i = 1; i < lat.length; i++) dist[i] = dist[i - 1] + haversine(lat[i - 1], lon[i - 1], lat[i], lon[i]);
  return { lat: Float64Array.from(lat), lon: Float64Array.from(lon), dist };
}

export function pointAt(sh, d) {
  const { lat, lon, dist } = sh;
  const n = lat.length;
  let i;
  if (d <= 0) i = 0;
  else if (d >= dist[n - 1]) i = n - 2;
  else {
    let lo = 0, hi = n - 1;
    while (lo < hi - 1) { const m = (lo + hi) >> 1; if (dist[m] <= d) lo = m; else hi = m; }
    i = lo;
  }
  i = Math.max(0, Math.min(i, n - 2));
  const seg = dist[i + 1] - dist[i];
  const f = seg <= 0 ? 0 : Math.max(0, Math.min(1, (d - dist[i]) / seg));
  const la = lat[i] + (lat[i + 1] - lat[i]) * f, lo2 = lon[i] + (lon[i + 1] - lon[i]) * f;
  const brg = ((Math.atan2((lon[i + 1] - lon[i]) * Math.cos(lat[i] * Math.PI / 180), lat[i + 1] - lat[i]) * 180) / Math.PI + 360) % 360;
  return [la, lo2, brg];
}

function projectStops(sh, pts) {
  const out = [];
  let start = 0;
  const n = sh.lat.length;
  for (const [la, lo] of pts) {
    let bestD = Infinity, bestI = start, bestPos = sh.dist[start];
    const kx = Math.cos((la * Math.PI) / 180) * 111320, ky = 110540;
    for (let i = start; i < n - 1; i++) {
      const ax = (sh.lon[i] - lo) * kx, ay = (sh.lat[i] - la) * ky;
      const bx = (sh.lon[i + 1] - lo) * kx, by = (sh.lat[i + 1] - la) * ky;
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      const f = L2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2));
      const px = ax + f * dx, py = ay + f * dy, dd = px * px + py * py;
      if (dd < bestD) { bestD = dd; bestI = i; bestPos = sh.dist[i] + f * (sh.dist[i + 1] - sh.dist[i]); }
      if (bestD < 900 && sh.dist[i] - bestPos > 1500) break;
    }
    out.push(bestPos);
    start = bestI;
  }
  for (let i = 1; i < out.length; i++) if (out[i] < out[i - 1]) out[i] = out[i - 1];
  return Float32Array.from(out);
}

function buildGeometry(model) {
  const cache = new Map();
  const S = model.stops;
  for (const t of model.trips) {
    if (!model.shapes[t.shape]) {
      const sid = `__auto_${t.route}_${t.st.join("-")}`;
      if (!model.shapes[sid]) model.shapes[sid] = mkShape(Array.from(t.st, (i) => S[i].lat), Array.from(t.st, (i) => S[i].lon));
      t.shape = sid;
    }
    const key = t.shape + "|" + t.st.join(",");
    if (!cache.has(key)) cache.set(key, projectStops(model.shapes[t.shape], Array.from(t.st, (i) => [S[i].lat, S[i].lon])));
    t.dist = cache.get(key);
  }
}

// Douglas–Peucker za lakše crtanje
export function simplify(lat, lon, tol = 0.00004) {
  const n = lat.length;
  if (n < 3) return Array.from(lat, (_, i) => [lat[i], lon[i]]);
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ay = lat[a], ax = lon[a], by = lat[b], bx = lon[b];
    const dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1e-12;
    let idx = -1, dmax = 0;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(dy * lon[i] - dx * lat[i] + bx * ay - by * ax) / L;
      if (d > dmax) { idx = i; dmax = d; }
    }
    if (dmax > tol && idx > 0) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push([+lat[i].toFixed(5), +lon[i].toFixed(5)]);
  return out;
}
