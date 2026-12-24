// Web Worker: sav teški posao (vozni red, izračuni) radi se izvan sučelja
import { parseGTFS } from "./gtfs.js";
import { Engine } from "./engine.js";
import { parseFeed } from "./rt.js";
import { zgDay, addDays } from "./time.js";

let engine = null;
const MODEL_VERSION = 4; // povećati kad se promijeni oblik spremljenog modela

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
/** Sve vrijednosti spremaju se odjednom: ili sve ili ništa. */
async function idbSet(o) {
  const d = await db();
  return new Promise((res) => {
    const t = d.transaction("kv", "readwrite"), kv = t.objectStore("kv");
    t.oncomplete = () => res(true); t.onerror = t.onabort = () => res(false);
    for (const [k, v] of Object.entries(o)) kv.put(v, k);
  });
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

function progress(text, udio) { postMessage({ type: "progress", text, udio }); }

/** Model napravljen jučer sadrži i današnje vožnje, pa se s njim može odmah početi. */
function pokrivaDanas(danModela) {
  const [jucer, danas] = days();
  return danModela === danas.key || danModela === jucer.key;
}

function izradi(zip, stamp, kinds, provjeri) {
  const model = parseGTFS(zip, { kinds, days: days(), progress, provjeri });
  if (!model.trips.length) throw new Error("NEISPRAVAN_VOZNI_RED");
  model.stamp = stamp; model.mv = MODEL_VERSION; model.kindsKey = kinds.join(",");
  engine = new Engine(model);
  return { model, modelKey: { day: model.days[1], stamp, mv: MODEL_VERSION, kinds: model.kindsKey } };
}

/** Sprema odmah (cekaj) ili tek kad je karta već prikazana, da korisnik ne čeka na spremanje. */
async function spremi(o, cekaj) {
  if (cekaj) { if (!(await idbSet(o))) throw new Error("Vozni red nije spremljen (nema dovoljno prostora?)"); }
  else setTimeout(() => idbSet(o), 1500);
}

const handlers = {
  async cacheInfo({ kinds }) {
    const z = await idbGet("zipStamp"), m = await idbGet("modelKey");
    const upotrebljiv = !!m && m.mv === MODEL_VERSION && m.kinds === kinds.join(",") && pokrivaDanas(m.day);
    return { zipStamp: z || 0, modelUpotrebljiv: upotrebljiv, modelSvjez: upotrebljiv && m.day === days()[1].key && m.stamp === z };
  },
  async loadCached({ kinds }) {
    progress("Učitavanje spremljenog voznog reda…", 0.1);
    const model = await idbGet("model");
    if (!model || model.kindsKey !== kinds.join(",") || !pokrivaDanas(model.days[1])) throw new Error("Nema spremljenog voznog reda");
    progress("Učitavanje spremljenog voznog reda…", 0.7);
    engine = new Engine(model);
    return meta("cache");
  },
  async loadZip({ zip, stamp, kinds, manual, cekaj }) {
    // ZET povremeno objavi neispravan paket (kalendar bez dana vožnje) ili stariju verziju — takav ne spremamo.
    // Provjera je prije čitanja polazaka, pa se vozni red obrađuje samo jednom.
    const stara = (await idbGet("zipVersion")) || "";
    const novo = izradi(zip, stamp, kinds, (verzija, brojVoznji) => {
      if (!brojVoznji) throw new Error("NEISPRAVAN_VOZNI_RED");
      if (!manual && stara && verzija && verzija < stara) throw new Error("STARIJA_VERZIJA");
    });
    await spremi({ zip, zipStamp: stamp, zipVersion: novo.model.version || "", ...novo }, cekaj);
    return meta("download");
  },
  async reloadFromCache({ kinds, cekaj }) {
    const zip = await idbGet("zip"), stamp = await idbGet("zipStamp");
    if (!zip) throw new Error("Vozni red nije preuzet. Provjerite internetsku vezu.");
    await spremi(izradi(zip, stamp, kinds), cekaj);
    return meta("cache-rebuild");
  },
  needsNewDay() { return !engine || !pokrivaDanas(engine.m.days[1]); },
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
