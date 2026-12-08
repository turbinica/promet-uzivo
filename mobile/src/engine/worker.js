// Web Worker: sav teški posao (vozni red, izračuni) radi se izvan sučelja
import { parseGTFS } from "./gtfs.js";
import { Engine } from "./engine.js";
import { parseFeed } from "./rt.js";
import { zgDay, addDays } from "./time.js";

let engine = null;
const MODEL_VERSION = 3; // povećati kad se promijeni oblik spremljenog modela

// ------------------------------------------------------------------ IndexedDB
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open("promet-uzivo", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbGet(k) {
  const d = await db();
  return new Promise((res) => { const q = d.transaction("kv").objectStore("kv").get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(undefined); });
}
async function idbSet(k, v) {
  const d = await db();
  return new Promise((res) => { const t = d.transaction("kv", "readwrite"); t.objectStore("kv").put(v, k); t.oncomplete = () => res(true); t.onerror = () => res(false); });
}

function days() {
  const t = zgDay(Date.now());
  return [addDays(t, -1), t, addDays(t, 1)];
}

function meta(source) {
  const m = engine.m;
  const kinds = [...new Set(Object.values(m.routes).map((r) => r.kind))].sort((a) => (a === "tram" ? -1 : 1));
  return { version: m.version, source, kinds, routes: Object.keys(m.routes).length, trips: m.trips.length, stops: engine.groups.size };
}

function progress(text) { postMessage({ type: "progress", text }); }

async function buildFrom(zip, stamp, kinds) {
  const t0 = performance.now();
  const model = parseGTFS(zip, { kinds, days: days(), progress });
  model.stamp = stamp; model.mv = MODEL_VERSION; model.kindsKey = kinds.join(",");
  engine = new Engine(model);
  progress("Spremanje za brže pokretanje…");
  await idbSet("model", model);
  return performance.now() - t0;
}

const handlers = {
  async cacheInfo({ kinds }) {
    const z = await idbGet("zipStamp");
    const m = await idbGet("modelKey");
    const today = days()[1].key;
    return { zipStamp: z || 0, modelFresh: !!m && m.day === today && m.stamp === z && m.mv === MODEL_VERSION && m.kinds === kinds.join(",") };
  },
  async loadCached({ kinds }) {
    progress("Učitavanje spremljenog voznog reda…");
    const model = await idbGet("model");
    if (!model || model.kindsKey !== kinds.join(",")) throw new Error("Nema spremljenog voznog reda");
    engine = new Engine(model);
    return meta("cache");
  },
  async loadZip({ zip, stamp, kinds, manual }) {
    // ZET povremeno objavi neispravan paket (kalendar bez dana vožnje) ili stariju verziju — takav ne spremamo
    const probe = parseGTFS(zip, { kinds, days: days(), progress });
    if (!probe.trips.length) throw new Error("NEISPRAVAN_VOZNI_RED");
    const stara = (await idbGet("zipVersion")) || "";
    if (!manual && stara && probe.version && probe.version < stara) throw new Error("STARIJA_VERZIJA");
    await idbSet("zipVersion", probe.version || "");
    await idbSet("zip", zip);
    await idbSet("zipStamp", stamp);
    const ms = await buildFrom(zip, stamp, kinds);
    await idbSet("modelKey", { day: days()[1].key, stamp, mv: MODEL_VERSION, kinds: kinds.join(",") });
    return { ...meta("download"), ms: Math.round(ms) };
  },
  async reloadFromCache({ kinds }) {
    const zip = await idbGet("zip"), stamp = await idbGet("zipStamp");
    if (!zip) throw new Error("Vozni red nije preuzet. Provjerite internetsku vezu.");
    const ms = await buildFrom(zip, stamp, kinds);
    await idbSet("modelKey", { day: days()[1].key, stamp, mv: MODEL_VERSION, kinds: kinds.join(",") });
    return { ...meta("cache-rebuild"), ms: Math.round(ms) };
  },
  async touchZip() {
    const stamp = Date.now();
    await idbSet("zipStamp", stamp);
    const k = await idbGet("modelKey");
    if (k) { k.stamp = stamp; await idbSet("modelKey", k); }
    const m = await idbGet("model");
    if (m) { m.stamp = stamp; await idbSet("model", m); }
    return true;
  },
  needsNewDay() { return !engine || engine.m.days[1] !== days()[1].key; },
  rt({ bytes }) {
    try { engine?.setRT(parseFeed(bytes)); return { ok: true }; }
    catch (e) { engine?.setRT({ ok: false, error: "Neispravni podaci uživo: " + e.message }); return { ok: false }; }
  },
  rtFail({ error }) { engine?.setRT({ ok: false, error }); return {}; },
  status() {
    const rt = engine.rt;
    return { rtOk: engine.rtFresh(), rtAge: rt.fetchedAt ? Math.round((Date.now() - rt.fetchedAt) / 1000) : null, rtTrips: rt.trips.size, rtError: rt.error, version: engine.m.version };
  },
  vehicles() { return engine.vehicles(); },
  arrivals({ stop, limit }) { return engine.arrivals(stop, limit); },
  trip({ id }) { return engine.tripDetail(id); },
  alerts({ stop }) {
    let al = engine.alerts();
    if (stop && engine.groups.has(stop)) {
      const rs = new Set(engine.groups.get(stop).routes);
      al = al.filter((a) => !a.routes.length || a.routes.some((r) => rs.has(r)) || a.stops.includes(stop));
    }
    return al;
  },
  lines() { return engine.lines(); },
  stops() { return engine.stops(); },
  nearest({ lat, lon }) { return engine.nearest(lat, lon); },
  shapes() { return engine.shapes(); },
};

onmessage = async (e) => {
  const { id, type, args } = e.data;
  try {
    const result = await handlers[type](args || {});
    postMessage({ id, ok: true, result });
  } catch (err) {
    postMessage({ id, ok: false, error: err.message || String(err) });
  }
};
