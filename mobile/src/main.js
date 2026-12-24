// Promet uživo — mobilna aplikacija (sučelje). Teški izračuni su u worker.js.
import L from "leaflet";
import { Capacitor, CapacitorHttp } from "@capacitor/core";
import { Geolocation } from "@capacitor/geolocation";
import { StatusBar, Style } from "@capacitor/status-bar";
import { SplashScreen } from "@capacitor/splash-screen";
import { IZVORI_VOZNOG_REDA, RT_URL, CARTO_KLJUC } from "./config.js";

const NATIVE = Capacitor.isNativePlatform();
// U pregledniku za razvoj ZET nije dostupan (CORS), pa se koriste lokalne datoteke iz mape dev/
const IZVORI = NATIVE ? IZVORI_VOZNOG_REDA
  : [{ naziv: "ZET (dev)", url: "dev/gtfs.zip", pokusaja: 2 }, { naziv: "zrcalo (dev)", url: "dev/mirror.zip", pokusaja: 1 }];
const URLS = { rt: NATIVE ? RT_URL : "dev/rt.pb" };
const ZIP_MAX_AGE = 20 * 3600 * 1000;
const RT_MS = 20000, VOZILA_MS = 5000;

// ------------------------------------------------------------------ pomoćno
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fold = (s) => String(s).toLowerCase().replace(/[čć]/g, "c").replace(/ž/g, "z").replace(/š/g, "s").replace(/đ/g, "d");
const ls = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
const VRSTA = { tram: { jd: "tramvaj", mn: "Tramvaji", gen: "tramvaja" }, bus: { jd: "autobus", mn: "Autobusi", gen: "autobusa" } };
const brojVozila = (n, k) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? VRSTA[k].jd : VRSTA[k].gen}`;
const SEV_NAZIV = { critical: "Zastoj", warning: "Upozorenje", info: "Obavijest" };
const IZVOR = { zet: "ZET", auto: "automatski otkriveno", system: "aplikacija" };
const badge = (l) => `<span class="linija ${l.kind === "bus" ? "bus" : ""}" style="background:${esc(l.color)};color:${esc(l.text_color)}">${esc(l.line)}</span>`;
function badgevi(ids, n = 99) {
  const l = ids.map((id) => S.poId[id]).filter((x) => x && S.vrste.has(x.kind));
  return l.slice(0, n).map(badge).join("") + (l.length > n ? `<span class="vise">+${l.length - n}</span>` : "");
}
function minute(etaS) { return etaS <= 45 ? null : Math.max(1, Math.round(etaS / 60)); }
function kasnjenje(d) {
  if (d == null) return "prema voznom redu";
  const m = Math.round(d / 60);
  return m >= 2 ? `kasni ${m} min` : m <= -2 ? `ranije ${-m} min` : "na vrijeme";
}
const ZVJ = `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.8l2.8 5.9 6.4.8-4.7 4.4 1.2 6.4L12 17.2l-5.7 3.1 1.2-6.4L2.8 9.5l6.4-.8z"/></svg>`;

// ------------------------------------------------------------------ napredak pri pokretanju
const OBRADA_DO = 0.92;   // do ovog udjela trake ide obrada voznog reda, ostatak je priprema karte
let obradaOd = 0.02;      // odakle kreće obrada (nakon preuzimanja 0.45)
let udioTrake = 0;
/** Traka nikad ne ide unatrag. udio null = mijenja se samo tekst. */
function napredak(tekst, udio) {
  if (tekst != null && $("napredak").textContent !== tekst) $("napredak").textContent = tekst;
  if (udio == null || udio <= udioTrake) return;
  udioTrake = Math.min(1, udio);
  $("traka").style.setProperty("--udio", udioTrake);
  $("traka").setAttribute("aria-valuenow", Math.round(udioTrake * 100));
}
/** Android ne javlja koliko je preuzeto, pa se traka primiče cilju prema proteklom vremenu, a sekunde pokazuju da rad traje. */
async function uzOdbrojavanje(naziv, posao) {
  const t0 = Date.now(), od = udioTrake;
  const korak = () => {
    const s = (Date.now() - t0) / 1000;
    napredak(`${s > 15 ? "Veza je spora, preuzimanje još traje" : naziv}…${s >= 3 ? ` ${Math.round(s)} s` : ""}`, od + (0.44 - od) * (1 - Math.exp(-s / 8)));
  };
  korak();
  const sat = setInterval(korak, 250);
  try { return await posao(); } finally { clearInterval(sat); }
}
const crtajSad = () => new Promise((res) => { requestAnimationFrame(() => setTimeout(res)); setTimeout(res, 100); });

// ------------------------------------------------------------------ worker
const worker = new Worker("worker.js");
let rpcId = 0;
const cekaju = new Map();
worker.onmessage = (e) => {
  const d = e.data;
  if (d.type === "progress") { napredak(d.text, d.udio == null ? null : obradaOd + (OBRADA_DO - obradaOd) * d.udio); return; }
  const p = cekaju.get(d.id);
  if (!p) return;
  cekaju.delete(d.id);
  d.ok ? p.res(d.result) : p.rej(new Error(d.error));
};
function rpc(type, args, transfer) {
  return new Promise((res, rej) => {
    const id = ++rpcId;
    cekaju.set(id, { res, rej });
    worker.postMessage({ id, type, args }, transfer || []);
  });
}

// ------------------------------------------------------------------ mreža
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function preuzmi(url, timeout = 60000) {
  if (NATIVE) {
    const r = await CapacitorHttp.get({ url, responseType: "arraybuffer", connectTimeout: 15000, readTimeout: timeout,
      headers: { "User-Agent": "PrometUzivo/1.0 (Android)" } });
    if (r.status < 200 || r.status >= 300) throw new Error(`HTTP ${r.status}`);
    return typeof r.data === "string" ? b64ToBytes(r.data) : new Uint8Array(r.data);
  }
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

// ------------------------------------------------------------------ stanje
const S = {
  vrste: new Set(ls.get("vrste", ["tram", "bus"])), dostupne: [], skrivene: new Set(ls.get("skrivene", [])),
  omiljene: ls.get("omiljene", []), linije: [], poId: {}, stanice: [], vozila: [], obavijesti: [],
  kartica: "blizu", pogled: { v: "pocetna" }, upit: "", upitLinije: "", polozaj: null, blizu: [],
};

// ------------------------------------------------------------------ karta
const map = L.map("karta", { zoomControl: false, attributionControl: true }).setView([45.8095, 15.98], 13);
// Izgled karte: "dan" (svijetla, moderna), "noc" (tamna) i "game" (tamna s neon-cijan tonom).
// S ključem: CARTO podloge (Voyager i Dark Matter). Bez ključa: OpenStreetMap + CSS filtri.
const CARTO = (stil) => `https://basemaps.cartocdn.com/${stil}/{z}/{x}/{y}{r}.png?key=${CARTO_KLJUC}`;
const OSM = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const IMA_CARTO = !!CARTO_KLJUC;
const IZGLEDI = {
  dan:  { url: IMA_CARTO ? CARTO("rastertiles/voyager") : OSM, naziv: "Dan" },
  noc:  { url: IMA_CARTO ? CARTO("dark_all") : OSM, naziv: "Noć" },
  game: { url: IMA_CARTO ? CARTO("dark_all") : OSM, naziv: "Game" },
};
document.body.dataset.podloga = IMA_CARTO ? "carto" : "osm";
const ATRIBUCIJA = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' +
  (IMA_CARTO ? ' &copy; <a href="https://carto.com/attributions">CARTO</a>' : "") + " | Podaci: ZET";
let izgled = IZGLEDI[ls.get("izgled", "dan")] ? ls.get("izgled", "dan") : "dan";
let podloga = null;
function postaviIzgled(k) {
  izgled = k;
  ls.set("izgled", k);
  if (podloga) podloga.remove();
  podloga = L.tileLayer(IZGLEDI[k].url, { maxZoom: IMA_CARTO ? 20 : 19, attribution: ATRIBUCIJA }).addTo(map);
  podloga.bringToBack();
  document.body.dataset.izgled = k;
  const g = document.getElementById("izgled");
  if (g) { g.setAttribute("aria-label", `Izgled karte: ${IZGLEDI[k].naziv}`); g.dataset.naziv = IZGLEDI[k].naziv; }
}
postaviIzgled(izgled);
const platno = L.canvas({ padding: 0.3 });
const trase = L.layerGroup().addTo(map);
const stanicaSloj = L.layerGroup();
const vozilaSloj = L.layerGroup().addTo(map);
const markeri = new Map();
let oznakaStanice = null, mojaTocka = null;

function ikona(v) {
  const vel = v.kind === "bus" ? 26 : 30;
  const fs = String(v.line).length > 2 ? 10 : 13;
  const c = v.kind === "bus" ? "#0e2f5c" : v.color;
  const html = `<div class="vozilo ${v.kind === "bus" ? "bus" : ""} ${v.live ? "" : "raspored"}" style="background:${v.color};color:${v.text_color};--c:${c};width:${vel}px;height:${vel}px;font-size:${fs}px">
    <span class="strelica" style="transform:rotate(${v.bearing}deg)"></span>${esc(v.line)}</div>`;
  return L.divIcon({ className: "vozilo-ikona", html, iconSize: [vel, vel], iconAnchor: [vel / 2, vel / 2] });
}
const vidljivo = (v) => S.vrste.has(v.kind) && !S.skrivene.has(v.route_id);
function crtajVozila() {
  const vid = new Set();
  const granice = map.getBounds().pad(0.3);
  for (const v of S.vozila) {
    if (!vidljivo(v) || !granice.contains([v.lat, v.lon])) continue;
    vid.add(v.id);
    let m = markeri.get(v.id);
    const kljuc = `${Math.round(v.bearing / 15)}|${v.live}`;
    if (!m) {
      m = L.marker([v.lat, v.lon], { icon: ikona(v), keyboard: false, zIndexOffset: v.kind === "tram" ? 600 : 500 }).addTo(vozilaSloj);
      m.on("click", () => idi({ v: "voznja", id: m._vid }));
      m._k = kljuc; markeri.set(v.id, m);
    } else {
      pomakni(m, [v.lat, v.lon]);
      if (m._k !== kljuc) { m.setIcon(ikona(v)); m._k = kljuc; }
    }
    m._vid = v.id;
  }
  for (const [id, m] of markeri) if (!vid.has(id)) { vozilaSloj.removeLayer(m); markeri.delete(id); }
}
function pomakni(m, to, ms = 1200) {
  const od = m.getLatLng();
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || od.distanceTo(to) > 1500) return m.setLatLng(to);
  const t0 = performance.now();
  const k = (t) => { const f = Math.min(1, (t - t0) / ms); m.setLatLng([od.lat + (to[0] - od.lat) * f, od.lng + (to[1] - od.lng) * f]); if (f < 1) requestAnimationFrame(k); };
  requestAnimationFrame(k);
}
map.on("moveend", crtajVozila);

// Karta je dijelom pokrivena donjom pločom, pa točku postavljamo u sredinu vidljivog dijela
function centriraj(ll, zoom) {
  const vidljivo = innerHeight - Math.min(udio(visina), 0.6) * innerHeight;
  map.setView(ll, zoom ?? map.getZoom(), { animate: false });
  map.panBy([0, innerHeight / 2 - vidljivo / 2], { animate: false });
}

function primijeniFiltre() {
  trase.eachLayer((p) => {
    const vid = S.vrste.has(p.options._kind) && !S.skrivene.has(p.options._rid);
    p.setStyle({ opacity: vid ? (p.options._kind === "bus" ? 0.4 : 0.6) : 0 });
  });
  stanicaSloj.eachLayer((m) => {
    const vid = m.options._kinds.some((k) => S.vrste.has(k));
    m.setStyle({ opacity: vid ? 1 : 0, fillOpacity: vid ? 1 : 0 });
  });
  pokaziStanice();
  crtajVozila();
}
function pokaziStanice() { map.getZoom() >= (S.vrste.has("bus") ? 15 : 14) ? stanicaSloj.addTo(map) : stanicaSloj.remove(); }
map.on("zoomend", pokaziStanice);

// ------------------------------------------------------------------ donja ploča
const VISINE = { mala: 0.3, srednja: 0.55, velika: 0.92 };
let visina = "mala";
let prijeSpustanja = "mala"; // na koju se visinu ploča vraća kad je podignemo
// "spustena": vide se samo ručka i kartice (Stanice, Linije, Poteškoće)
function spustenaPx() {
  let sond = $("sigurno-sonda");
  if (!sond) {
    sond = document.createElement("div");
    sond.id = "sigurno-sonda";
    sond.style.cssText = "position:fixed;bottom:0;left:0;width:1px;height:env(safe-area-inset-bottom,0px);visibility:hidden;pointer-events:none";
    document.body.appendChild(sond);
  }
  const sig = sond.offsetHeight;
  return $("rucka").offsetHeight + $("kartice").offsetHeight + sig + 2;
}
function udio(v) { return v === "spustena" ? spustenaPx() / innerHeight : VISINE[v]; }
function postaviVisinu(v) {
  if (v !== "spustena") prijeSpustanja = v;
  visina = v;
  $("ploca").classList.toggle("spustena", v === "spustena");
  $("ploca").style.setProperty("--visina", v === "spustena" ? `${spustenaPx()}px` : `${VISINE[v] * 100}dvh`);
}
function otvoriPlocu() { if (visina === "mala" || visina === "spustena") postaviVisinu("srednja"); }
(function vucenje() {
  const ploca = $("ploca");
  let y0 = null, h0 = 0, t0 = 0;
  const start = (e) => { y0 = e.touches ? e.touches[0].clientY : e.clientY; h0 = udio(visina) * innerHeight; t0 = Date.now(); ploca.classList.add("vuce"); };
  const pomak = (e) => {
    if (y0 == null) return;
    const y = e.touches ? e.touches[0].clientY : e.clientY;
    const h = Math.max(spustenaPx(), Math.min(innerHeight * 0.92, h0 + (y0 - y)));
    ploca.style.setProperty("--visina", `${h}px`);
  };
  const kraj = (e) => {
    if (y0 == null) return;
    const y = e.changedTouches ? e.changedTouches[0].clientY : e.clientY;
    const dy = y0 - y, brzo = Date.now() - t0 < 250 && Math.abs(dy) > 30;
    const h = h0 + dy;
    ploca.classList.remove("vuce");
    y0 = null;
    // dodir ručke: spusti ploču do kartica, ili je vrati gore
    if (Math.abs(dy) < 6) { postaviVisinu(visina === "spustena" ? prijeSpustanja : "spustena"); return; }
    const redom = ["spustena", "mala", "srednja", "velika"];
    let cilj;
    if (brzo) cilj = redom[Math.max(0, Math.min(3, redom.indexOf(visina) + (dy > 0 ? 1 : -1)))];
    else cilj = redom.slice().sort((a, b) => Math.abs(udio(a) * innerHeight - h) - Math.abs(udio(b) * innerHeight - h))[0];
    postaviVisinu(cilj);
  };
  for (const el of [$("rucka")]) {
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("mousedown", start);
  }
  addEventListener("touchmove", pomak, { passive: true });
  addEventListener("mousemove", pomak);
  addEventListener("touchend", kraj);
  addEventListener("mouseup", kraj);
})();

document.querySelectorAll("#kartice button").forEach((b) => b.addEventListener("click", () => {
  S.kartica = b.dataset.k;
  if (S.pogled.v !== "pocetna") idi({ v: "pocetna" }, true); else crtaj();
  otvoriPlocu();
}));
function oznaciKartice() {
  document.querySelectorAll("#kartice button").forEach((x) => x.setAttribute("aria-selected", S.pogled.v === "pocetna" && x.dataset.k === S.kartica));
}

// ------------------------------------------------------------------ navigacija (tipka Natrag na Androidu)
function idi(pogled, zamijeni = false) {
  S.pogled = pogled;
  zamijeni ? history.replaceState(pogled, "") : history.pushState(pogled, "");
  crtaj();
}
addEventListener("popstate", (e) => { S.pogled = e.state || { v: "pocetna" }; crtaj(); });

function crtaj() {
  oznaciKartice();
  const p = S.pogled;
  $("zaslon").hidden = p.v !== "zaslon";
  if (p.v === "stanica") return prikaziStanicu(p.id, true);
  if (p.v === "voznja") return prikaziVoznju(p.id, true);
  if (p.v === "zaslon") return prikaziZaslon(p.id);
  if (p.v === "trazi") return prikaziPretragu();
  oznakaStanice?.remove();
  if (S.kartica === "blizu") prikaziStanice();
  else if (S.kartica === "linije") prikaziLinije();
  else prikaziPoteskoce();
}

// ------------------------------------------------------------------ pogledi
function staniceHtml(lst) {
  return lst.map((s) => `<li><button data-s="${esc(s.id)}"><span class="ime">${esc(s.name)}${s.dist != null ? `<small>${s.dist < 1000 ? Math.round(s.dist) + " m" : (s.dist / 1000).toFixed(1) + " km"}</small>` : ""}</span>
    <span class="linije">${badgevi(s.routes, 6)}</span></button></li>`).join("");
}
function veziStanice(el) { el.querySelectorAll("button[data-s]").forEach((b) => b.addEventListener("click", () => idi({ v: "stanica", id: b.dataset.s }))); }

function prikaziStanice() {
  const el = $("sadrzaj");
  const om = S.omiljene.map((id) => S.stanice.find((s) => s.id === id)).filter(Boolean);
  const blizu = S.blizu.filter((s) => s.kinds.some((k) => S.vrste.has(k))).slice(0, 12);
  el.innerHTML = `
    ${om.length ? `<div class="podnaslov"><span>Omiljene stanice</span></div><ul class="popis">${staniceHtml(om)}</ul>` : ""}
    <div class="podnaslov"><span>Stanice u blizini</span></div>
    ${blizu.length ? `<ul class="popis">${staniceHtml(blizu)}</ul>`
      : `<p class="prazno">Dodirnite gumb lokacije gore desno za prikaz najbližih stanica, ili upišite naziv stanice u tražilicu.</p>`}`;
  veziStanice(el);
}

function prikaziPretragu() {
  const q = fold(S.upit.trim());
  const el = $("sadrzaj");
  if (!q) { el.innerHTML = `<p class="prazno">Upišite naziv stanice ili broj linije.</p>`; return; }
  const lin = S.linije.filter((l) => S.vrste.has(l.kind) && fold(l.line) === q);
  const st = S.stanice.filter((s) => s.kinds.some((k) => S.vrste.has(k)) && fold(s.name).includes(q)).slice(0, 40);
  el.innerHTML = (lin.length ? `<div class="podnaslov"><span>Linije</span></div>` + lin.map(linijaRed).join("") : "")
    + (st.length ? `<div class="podnaslov"><span>Stanice</span></div><ul class="popis">${staniceHtml(st)}</ul>` : "")
    || `<p class="prazno">Nema stanice ni linije koja odgovara upisu „${esc(S.upit)}“.</p>`;
  veziStanice(el); veziLinije(el);
}

function linijaRed(l) {
  return `<label class="linija-red">${badge(l)}
    <span class="opis">${esc(l.name || "Linija " + l.line)}<small><span class="stanje ${l.status}"></span>${brojVozila(l.vehicles, l.kind)}${l.avg_delay != null ? ", prosječno " + kasnjenje(l.avg_delay) : ""}</small></span>
    <input type="checkbox" data-r="${esc(l.id)}" ${S.skrivene.has(l.id) ? "" : "checked"} aria-label="Prikaži liniju ${esc(l.line)} na karti"></label>`;
}
function veziLinije(el) {
  el.querySelectorAll("input[data-r]").forEach((c) => c.addEventListener("change", () => {
    c.checked ? S.skrivene.delete(c.dataset.r) : S.skrivene.add(c.dataset.r);
    ls.set("skrivene", [...S.skrivene]);
    primijeniFiltre();
  }));
}
function prikaziLinije() {
  const el = $("sadrzaj");
  el.innerHTML = `<input class="trazi-u-ploci" id="trazi-liniju" type="search" placeholder="Broj ili naziv linije" value="${esc(S.upitLinije)}"><div id="popis-linija"></div>`;
  const ui = $("trazi-liniju");
  const nacrtaj = () => {
    const q = fold(S.upitLinije.trim());
    let html = "";
    for (const k of S.dostupne) {
      if (!S.vrste.has(k)) continue;
      const lst = S.linije.filter((l) => l.kind === k && (!q || fold(l.line).startsWith(q) || fold(l.name).includes(q)));
      if (!lst.length) continue;
      html += `<div class="podnaslov"><span>${VRSTA[k].mn}</span><span>${brojVozila(lst.reduce((a, l) => a + l.vehicles, 0), k)} na mreži</span></div>` + lst.map(linijaRed).join("");
    }
    $("popis-linija").innerHTML = html || `<p class="prazno">Nema linije s tim brojem ili nazivom.</p>`;
    veziLinije($("popis-linija"));
  };
  ui.addEventListener("input", () => { S.upitLinije = ui.value; nacrtaj(); });
  nacrtaj();
}

function obavijestHtml(a) {
  return `<article class="obavijest sev-${esc(a.severity)}"><h3>${badgevi(a.routes)} ${esc(a.title)}</h3>${a.text ? `<p>${esc(a.text)}</p>` : ""}
    <div class="izvor">${SEV_NAZIV[a.severity] || "Obavijest"}, izvor: ${IZVOR[a.source] || a.source}</div></article>`;
}
function prikaziPoteskoce() {
  const lst = S.obavijesti.filter((a) => !a.routes.length || a.routes.some((r) => S.vrste.has(S.poId[r]?.kind)));
  $("sadrzaj").innerHTML = lst.length ? lst.map(obavijestHtml).join("") : `<p class="prazno">Promet se odvija bez poznatih poteškoća.</p>`;
}

function dolazakHtml(a) {
  const m = minute(a.eta_s);
  const opis = a.canceled ? "otkazano" : a.live ? kasnjenje(a.delay) : "prema voznom redu";
  return `<li class="dolazak ${a.canceled ? "otkazan" : ""}" data-t="${esc(a.trip_id)}">${badge(a)}
    <span class="smjer">${esc(a.headsign)}<small>${a.live ? '<span class="uzivo"></span> ' : ""}${esc(a.expected)} <span class="${a.delay >= 120 ? "kasni" : ""}">${opis}</span></small></span>
    ${m == null ? `<span class="min stize">stiže</span>` : `<span class="min">${m}<small>min</small></span>`}</li>`;
}

async function prikaziStanicu(id, centrirajKartu) {
  const st = S.stanice.find((s) => s.id === id);
  if (st && centrirajKartu) {
    otvoriPlocu();
    oznakaStanice?.remove();
    oznakaStanice = L.circleMarker([st.lat, st.lon], { radius: 12, color: "#ffc629", weight: 4, fill: false }).addTo(map);
    centriraj([st.lat, st.lon], Math.max(map.getZoom(), 16));
  }
  const [d, al] = await Promise.all([rpc("arrivals", { stop: id, limit: 40 }), rpc("alerts", { stop: id })]);
  if (S.pogled.v !== "stanica" || S.pogled.id !== id || !d) return;
  const om = S.omiljene.includes(id);
  const dol = d.arrivals.filter((a) => S.vrste.has(a.kind));
  $("sadrzaj").innerHTML = `
    <button class="natrag" id="natrag">← Natrag</button>
    <div class="zaglavlje-stanice"><h2>${esc(d.stop.name)}</h2>
      <button class="zvjezdica" id="zvj" aria-pressed="${om}" aria-label="${om ? "Ukloni iz omiljenih" : "Dodaj u omiljene"}">${ZVJ}</button></div>
    <div class="linije-stanice">${badgevi(d.lines.map((l) => l.id))}</div>
    <div class="akcija-red"><button class="gumb" id="puni">Prikaži preko cijelog zaslona</button></div>
    ${al.filter((a) => a.source !== "system").map(obavijestHtml).join("")}
    <ul class="dolasci">${dol.map(dolazakHtml).join("") || `<li class="prazno">U sljedećih 90 minuta nema polazaka s ove stanice.</li>`}</ul>`;
  $("natrag").onclick = () => history.back();
  $("zvj").onclick = () => {
    S.omiljene = om ? S.omiljene.filter((x) => x !== id) : [...S.omiljene, id];
    ls.set("omiljene", S.omiljene);
    prikaziStanicu(id, false);
  };
  $("puni").onclick = () => idi({ v: "zaslon", id });
  document.querySelectorAll(".dolazak[data-t]").forEach((r) => r.addEventListener("click", () => idi({ v: "voznja", id: r.dataset.t })));
}

async function prikaziVoznju(id, centrirajKartu) {
  const t = await rpc("trip", { id });
  if (S.pogled.v !== "voznja" || S.pogled.id !== id) return;
  if (!t) { $("sadrzaj").innerHTML = `<button class="natrag" id="natrag">← Natrag</button><p class="prazno">Ova vožnja je završila.</p>`; $("natrag").onclick = () => history.back(); return; }
  const v = S.vozila.find((x) => x.id === id);
  if (centrirajKartu && v) { otvoriPlocu(); centriraj([v.lat, v.lon]); }
  $("sadrzaj").innerHTML = `
    <div class="ljepljivo"><button class="natrag" id="natrag">← Natrag</button>
    <div class="zaglavlje-stanice" style="align-items:center">${badge(t)}<h2 style="margin:0">${esc(t.headsign)}</h2></div>
    <p style="margin:.3rem 0 0;color:var(--magla)">${t.live ? '<span class="uzivo"></span> ' : ""}${kasnjenje(t.delay)}${v && v.vehicle ? `, vozilo ${esc(v.vehicle)}` : ""}</p></div>
    <ol class="voznja-stanice" style="--boja:${esc(t.kind === "bus" ? "#8fa6c8" : t.color)}">${t.stops.map((s) => `
      <li class="${s.passed ? "prosla" : ""}"><span class="kruzic"></span><span>${esc(s.name)}</span><span class="vrijeme">${esc(s.time)}</span></li>`).join("")}</ol>`;
  $("natrag").onclick = () => history.back();
  const prva = document.querySelector(".voznja-stanice li:not(.prosla)");
  if (centrirajKartu && prva) prva.scrollIntoView({ block: "center" });
}

let zaslonTimer = null;
async function prikaziZaslon(id) {
  clearInterval(zaslonTimer);
  const crtajZ = async () => {
    if (S.pogled.v !== "zaslon") return clearInterval(zaslonTimer);
    const [d, al] = await Promise.all([rpc("arrivals", { stop: id, limit: 30 }), rpc("alerts", { stop: id })]);
    if (!d) return;
    const sat = new Date().toLocaleTimeString("hr-HR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Zagreb" });
    const ob = al.filter((a) => a.source !== "system");
    $("zaslon").innerHTML = `
      <header><h2>${esc(d.stop.name)}</h2><div class="sat">${sat}</div></header>
      <div class="redovi">${d.arrivals.filter((a) => S.vrste.has(a.kind)).slice(0, 12).map((a) => {
        const m = minute(a.eta_s);
        return `<div class="red">${badge(a)}<span class="smjer">${esc(a.headsign)}<small>${a.live ? (Math.abs(a.delay) >= 120 ? kasnjenje(a.delay) : esc(a.expected)) : "prema voznom redu"}</small></span>
          <span class="min">${a.canceled ? "otkazano" : m == null ? "stiže" : `${m}<small>min</small>`}</span></div>`;
      }).join("") || `<p class="prazno">U sljedećih 90 minuta nema polazaka.</p>`}</div>
      <div class="traka sev-${ob[0]?.severity || "ok"}">${ob.length ? ob.map((a) => `<b>${esc(a.title)}.</b> ${esc(a.text || "")}`).join("<br>") : "Linije na ovoj stanici voze bez poznatih poteškoća."}</div>
      <div style="display:flex;justify-content:flex-end;margin-top:.8rem"><button class="zatvori" id="zatvori-z">Zatvori</button></div>`;
    $("zatvori-z").onclick = () => history.back();
  };
  await crtajZ();
  zaslonTimer = setInterval(crtajZ, 15000);
}

// ------------------------------------------------------------------ tražilica, lokacija, vrste
$("trazi").addEventListener("input", (e) => {
  S.upit = e.target.value;
  $("ocisti").hidden = !S.upit;
  if (S.pogled.v !== "trazi") idi({ v: "trazi" }); else crtaj();
  if (visina !== "velika") postaviVisinu("srednja");
});
$("trazi").addEventListener("focus", () => postaviVisinu("velika"));
$("ocisti").addEventListener("click", (e) => { e.preventDefault(); $("trazi").value = ""; S.upit = ""; $("ocisti").hidden = true; if (S.pogled.v === "trazi") history.back(); });

$("lociraj").addEventListener("click", () => lociraj(false));
async function lociraj(tiho = false) {
  try {
    let lat, lon;
    if (NATIVE) {
      const perm = await Geolocation.requestPermissions();
      if (perm.location === "denied") throw new Error("Dopustite aplikaciji pristup lokaciji u postavkama mobitela.");
      const p = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 15000 });
      lat = p.coords.latitude; lon = p.coords.longitude;
    } else {
      const p = await new Promise((res, rej) => navigator.geolocation.getCurrentPosition(res, rej, { timeout: 15000 }));
      lat = p.coords.latitude; lon = p.coords.longitude;
    }
    S.polozaj = [lat, lon];
    mojaTocka?.remove();
    mojaTocka = L.circleMarker(S.polozaj, { radius: 8, color: "#fff", weight: 3, fillColor: "#ffc629", fillOpacity: 1 }).addTo(map);
    S.blizu = await rpc("nearest", { lat, lon });
    S.kartica = "blizu";
    if (S.pogled.v !== "pocetna") idi({ v: "pocetna" }); else crtaj();
    postaviVisinu("srednja");
    centriraj(S.polozaj, 16);
  } catch (e) {
    if (tiho === true) return;
    alert(e.message && !/^\d/.test(e.message) ? e.message : "Lokacija nije dostupna. Uključite lokaciju na mobitelu.");
  }
}

function crtajVrste() {
  const el = $("vrste");
  if (S.dostupne.length < 2) { el.hidden = true; return; }
  el.innerHTML = S.dostupne.map((k) => `<button data-k="${k}" aria-pressed="${S.vrste.has(k)}">${VRSTA[k].mn}</button>`).join("");
  el.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => {
    const k = b.dataset.k;
    if (S.vrste.has(k) && S.vrste.size > 1) S.vrste.delete(k); else S.vrste.add(k);
    ls.set("vrste", [...S.vrste]);
    crtajVrste(); primijeniFiltre(); crtaj();
  }));
}

// ------------------------------------------------------------------ osvježavanje
async function osvjeziVozila() {
  if (document.hidden) return;
  S.vozila = await rpc("vehicles");
  crtajVozila();
  const st = await rpc("status");
  const n = S.dostupne.map((k) => brojVozila(S.vozila.filter((v) => v.kind === k).length, k));
  $("stanje").innerHTML = st.rtOk
    ? `<span class="uzivo"></span><span>uživo</span>`
    : `<span class="uzivo" style="background:var(--upozorenje);animation:none"></span><span>vozni red</span>`;
  $("stanje").title = n.join(", ");
}
async function osvjeziRT() {
  if (document.hidden) return;
  try {
    const bytes = await preuzmi(URLS.rt, 20000);
    await rpc("rt", { bytes }, [bytes.buffer]);
  } catch (e) {
    await rpc("rtFail", { error: e.message });
  }
}
async function osvjeziObavijesti() {
  if (document.hidden) return;
  S.obavijesti = await rpc("alerts", {});
  const linije = await rpc("lines");
  S.linije = linije; S.poId = Object.fromEntries(linije.map((l) => [l.id, l]));
  const n = S.obavijesti.filter((a) => a.severity !== "info" && (!a.routes.length || a.routes.some((r) => S.vrste.has(S.poId[r]?.kind)))).length;
  $("broj-pot").hidden = !n; $("broj-pot").textContent = n;
  if (S.pogled.v === "pocetna" && S.kartica !== "blizu") crtaj();
}
async function osvjeziStanicu() {
  if (document.hidden) return;
  if (S.pogled.v === "stanica") prikaziStanicu(S.pogled.id, false);
  if (S.pogled.v === "voznja") prikaziVoznju(S.pogled.id, false);
}
document.addEventListener("visibilitychange", async () => {
  if (document.hidden) return;
  if (await rpc("needsNewDay")) await rpc("reloadFromCache", { kinds: KINDS }).catch(() => {});
  osvjeziRT().then(osvjeziVozila).then(osvjeziVozniRed);
});

// ------------------------------------------------------------------ pokretanje
const KINDS = ["tram", "bus"];
const SAT = 3600 * 1000;

/** Preuzima prvi ispravan vozni red i predaje ga funkciji obradi(zip). */
async function preuzmiVozniRed(obradi, uz = (naziv, posao) => posao()) {
  let neispravan = false, zadnjaGreska = "";
  for (const izvor of IZVORI) {
    if (!izvor.url) continue;
    for (let i = 0; i < (izvor.pokusaja || 1); i++) {
      try {
        const zip = await uz(`Preuzimanje voznog reda (${izvor.naziv})`, () => preuzmi(izvor.url, 30000));
        const meta = await obradi(zip);
        ls.set("zadnjiPokusaj", 0);
        return meta;
      } catch (e) {
        zadnjaGreska = e.message;
        // isti izvor bi opet dao isti neispravan paket, pa odmah idemo na sljedeći
        if (e.message === "NEISPRAVAN_VOZNI_RED" || e.message === "STARIJA_VERZIJA") { neispravan = true; break; }
      }
    }
  }
  ls.set("zadnjiPokusaj", Date.now());
  if (neispravan) throw new Error("ZET trenutačno objavljuje neispravan vozni red, a rezervni izvor nije dostupan. Pokušajte ponovno kasnije.");
  throw new Error(`Vozni red nije preuzet (${zadnjaGreska}). Provjerite internetsku vezu.`);
}

async function ucitajPodatke() {
  const info = await rpc("cacheInfo", { kinds: KINDS });
  if (info.zipStamp) {
    // Spremljeno se prikazuje odmah; noviji vozni red preuzima se u pozadini (osvjeziVozniRed).
    if (info.modelUpotrebljiv) { try { return await rpc("loadCached", { kinds: KINDS }); } catch {} }
    try { return await rpc("reloadFromCache", { kinds: KINDS }); } catch {}
  }
  return preuzmiVozniRed((zip) => {
    obradaOd = 0.45;
    return rpc("loadZip", { zip, stamp: Date.now(), kinds: KINDS }, [zip.buffer]);
  }, uzOdbrojavanje);
}

/** U pozadini, u zasebnom workeru: preuzmi noviji vozni red ili pripremi model za današnji dan. */
let osvjezavaSe = false;
async function osvjeziVozniRed() {
  if (osvjezavaSe || document.hidden) return;
  osvjezavaSe = true;
  let w;
  const pozovi = (type, args, transfer) => new Promise((res, rej) => {
    w ||= new Worker("worker.js");
    w.onmessage = (e) => { if (e.data.id) e.data.ok ? res(e.data.result) : rej(new Error(e.data.error)); };
    w.onerror = (e) => rej(new Error(e.message));
    w.postMessage({ id: 1, type, args }, transfer || []);
  });
  try {
    const info = await rpc("cacheInfo", { kinds: KINDS });
    const star = Date.now() - info.zipStamp > ZIP_MAX_AGE;
    // nakon neuspjelog pokušaja preuzimamo najviše svaka 3 sata
    const nedavnoPokusano = Date.now() - ls.get("zadnjiPokusaj", 0) < 3 * SAT;
    const staraVerzija = (await rpc("status")).version;
    let meta = null;
    if (star && !nedavnoPokusano) {
      meta = await preuzmiVozniRed((zip) => pozovi("loadZip", { zip, stamp: Date.now(), kinds: KINDS, cekaj: true }, [zip.buffer])).catch(() => null);
    }
    if (!meta && !info.modelSvjez) meta = await pozovi("reloadFromCache", { kinds: KINDS, cekaj: true });
    if (!meta) return;
    await rpc("loadCached", { kinds: KINDS });
    if (meta.version !== staraVerzija) { S.dostupne = meta.kinds; await pripremiKartu(); }
    await osvjeziRT(); await osvjeziVozila();
  } catch (e) { console.warn("Osvježavanje voznog reda:", e.message); }
  finally { w?.terminate(); osvjezavaSe = false; }
}

async function uveziDatoteku(f) {
  if (!f) return;
  $("greska-ucitavanja").innerHTML = "";
  udioTrake = 0; obradaOd = 0.02; $("traka").hidden = false;
  napredak("Učitavanje datoteke…", 0.01);
  try {
    const zip = new Uint8Array(await f.arrayBuffer());
    await rpc("loadZip", { zip, stamp: Date.now(), kinds: KINDS, manual: true, cekaj: true }, [zip.buffer]);
    location.reload();
  } catch (e) {
    $("napredak").textContent = ""; $("traka").hidden = true;
    const poruka = e.message === "NEISPRAVAN_VOZNI_RED" ? "Ova datoteka nema polazaka za danas." : `Datoteka nije ispravan vozni red (${e.message}).`;
    $("greska-ucitavanja").innerHTML = `<p class="greska">${esc(poruka)}</p><button class="gumb" id="natrag-uvoz">Natrag</button>`;
    $("natrag-uvoz").onclick = () => location.reload();
  }
}

async function pripremiKartu() {
  const [shapes, stanice, linije] = await Promise.all([rpc("shapes"), rpc("stops"), rpc("lines")]);
  S.stanice = stanice; S.linije = linije; S.poId = Object.fromEntries(linije.map((l) => [l.id, l]));
  trase.clearLayers(); stanicaSloj.clearLayers();
  for (const s of shapes) {
    const bus = s.kind === "bus";
    L.polyline(s.points, { color: bus ? "#5b7299" : S.poId[s.route_id]?.color, weight: bus ? 2.5 : 4, opacity: bus ? 0.4 : 0.6,
      interactive: false, _rid: s.route_id, _kind: s.kind, renderer: platno }).addTo(trase);
  }
  for (const st of stanice) {
    L.circleMarker([st.lat, st.lon], { radius: 5, color: "#0e2f5c", weight: 2, fillColor: "#fff", fillOpacity: 1, renderer: platno, _kinds: st.kinds })
      .on("click", () => idi({ v: "stanica", id: st.id })).addTo(stanicaSloj);
  }
  crtajVrste(); primijeniFiltre();
}

async function pokreni() {
  if (NATIVE) {
    StatusBar.setStyle({ style: Style.Dark }).catch(() => {});
    StatusBar.setBackgroundColor({ color: "#0a2346" }).catch(() => {});
    SplashScreen.hide().catch(() => {});
  }
  postaviVisinu("mala");
  try {
    const meta = await ucitajPodatke();
    S.dostupne = meta.kinds;
    napredak("Priprema karte…", 0.94);
    await crtajSad();
    await pripremiKartu();
    napredak(null, 1);
    history.replaceState({ v: "pocetna" }, "");
    crtaj();
    $("ucitavanje").hidden = true;
    await osvjeziRT();
    await osvjeziVozila(); osvjeziObavijesti();
    setInterval(osvjeziVozila, VOZILA_MS);
    setInterval(osvjeziRT, RT_MS);
    setInterval(osvjeziObavijesti, 30000);
    setInterval(osvjeziStanicu, 15000);
    setTimeout(osvjeziVozniRed, 4000);
    setInterval(osvjeziVozniRed, SAT);
    if (S.omiljene.length === 0) lociraj(true);
  } catch (e) {
    $("napredak").textContent = ""; $("traka").hidden = true;
    $("greska-ucitavanja").innerHTML = `<p class="greska">${esc(e.message)}</p>
      <div style="display:flex;flex-direction:column;gap:.6rem;align-items:center">
        <button class="gumb" id="ponovo">Pokušaj ponovno</button>
        <label class="gumb sporedni" for="uvoz">Uvezi vozni red iz datoteke (.zip)</label>
        <input type="file" id="uvoz" accept=".zip,application/zip,application/octet-stream" hidden>
      </div>`;
    $("ponovo").onclick = () => location.reload();
    $("uvoz").onchange = () => uveziDatoteku($("uvoz").files[0]);
  }
}
pokreni();

// gumb za izgled karte: Dan → Noć → Game → Dan
document.getElementById("izgled").addEventListener("click", () => {
  const red = Object.keys(IZGLEDI);
  postaviIzgled(red[(red.indexOf(izgled) + 1) % red.length]);
});
