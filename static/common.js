// Zajedničke pomoćne funkcije
const API = {
  async get(path) {
    const r = await fetch(path, { cache: "no-store" });
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    return r.json();
  },
};

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function badge(l, extra = "") {
  return `<span class="linija ${l.kind === "bus" ? "bus" : ""} ${extra}" style="background:${esc(l.color)};color:${esc(l.text_color)}">${esc(l.line)}</span>`;
}

// "za X min" prikaz
function minute(etaS) {
  if (etaS <= 45) return { tekst: "stiže", stize: true };
  return { tekst: String(Math.max(1, Math.round(etaS / 60))), jed: "min" };
}

function kasnjenje(delay) {
  if (delay == null) return "";
  const m = Math.round(delay / 60);
  if (m >= 2) return `kasni ${m} min`;
  if (m <= -2) return `ranije ${-m} min`;
  return "na vrijeme";
}

const DANI = ["nedjelja", "ponedjeljak", "utorak", "srijeda", "četvrtak", "petak", "subota"];
const MJESECI = ["siječnja", "veljače", "ožujka", "travnja", "svibnja", "lipnja", "srpnja", "kolovoza", "rujna", "listopada", "studenoga", "prosinca"];
function satTekst(d = new Date()) {
  return d.toLocaleTimeString("hr-HR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Zagreb" });
}
function datumTekst(d = new Date()) {
  return `${DANI[d.getDay()]}, ${d.getDate()}. ${MJESECI[d.getMonth()]}`;
}

function fold(s) {
  return String(s).toLowerCase().replace(/[čć]/g, "c").replace(/ž/g, "z").replace(/š/g, "s").replace(/đ/g, "d");
}

const SEV_NAZIV = { critical: "Zastoj", warning: "Upozorenje", info: "Obavijest" };
const IZVOR_NAZIV = { manual: "obavijest dispečera", zet: "ZET", auto: "automatski otkriveno", system: "sustav" };

// Ikona vozila za Leaflet (tramvaj okrugao, autobus zaobljeni kvadrat)
const VRSTA = { tram: { jd: "tramvaj", mn: "tramvaji", gen: "tramvaja" }, bus: { jd: "autobus", mn: "autobusi", gen: "autobusa" } };
function tramIkona(v, mala = false) {
  const vel = mala || v.kind === "bus" ? 26 : 30;
  const cls = `tramvaj ${v.kind === "bus" ? "bus" : ""} ${v.live ? "" : "raspored"}`;
  const html = `<div class="${cls}" style="background:${v.color};color:${v.text_color};--c:${v.kind === "bus" ? "#0e2f5c" : v.color};width:${vel}px;height:${vel}px;font-size:${String(v.line).length > 2 ? 10 : mala ? 11 : 13}px">
      <span class="strelica" style="transform:rotate(${v.bearing}deg)"></span>${esc(v.line)}</div>`;
  return L.divIcon({ className: "tramvaj-ikona", html, iconSize: [vel, vel], iconAnchor: [vel / 2, vel / 2] });
}

// Glatko pomicanje markera između dvaju osvježavanja
function animirajMarker(marker, to, ms = 1500) {
  const from = marker.getLatLng();
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || from.distanceTo(to) > 1500) {
    marker.setLatLng(to);
    return;
  }
  const t0 = performance.now();
  const korak = (t) => {
    const f = Math.min(1, (t - t0) / ms);
    marker.setLatLng([from.lat + (to[0] - from.lat) * f, from.lng + (to[1] - from.lng) * f]);
    if (f < 1) requestAnimationFrame(korak);
  };
  requestAnimationFrame(korak);
}

// Zajednički sloj s tramvajima na karti
class SlojTramvaja {
  constructor(map, { mala = false, onClick = null } = {}) {
    this.map = map; this.mala = mala; this.onClick = onClick;
    this.markeri = new Map();
    this.layer = L.layerGroup().addTo(map);
  }
  azuriraj(vozila, filter = () => true) {
    const vidljivi = new Set();
    for (const v of vozila) {
      if (!filter(v)) continue;
      vidljivi.add(v.id);
      let m = this.markeri.get(v.id);
      const kljuc = `${Math.round(v.bearing / 15)}|${v.live}`;
      if (!m) {
        m = L.marker([v.lat, v.lon], { icon: tramIkona(v, this.mala), keyboard: false, zIndexOffset: 500 }).addTo(this.layer);
        if (this.onClick) m.on("click", () => this.onClick(v.id));
        m._kljuc = kljuc;
        this.markeri.set(v.id, m);
      } else {
        animirajMarker(m, [v.lat, v.lon]);
        if (m._kljuc !== kljuc) { m.setIcon(tramIkona(v, this.mala)); m._kljuc = kljuc; }
      }
      m._v = v;
      const k = v.delay == null ? "prema voznom redu" : kasnjenje(v.delay);
      m.bindTooltip(`<b>${esc(v.line)}</b> → ${esc(v.headsign)}<br>sljedeća: ${esc(v.next_stop)}<br>${k}`, { direction: "top", offset: [0, -14] });
    }
    for (const [id, m] of this.markeri) {
      if (!vidljivi.has(id)) { this.layer.removeLayer(m); this.markeri.delete(id); }
    }
  }
}

// Oznake linija za popis id-jeva linija (najviše n, ostatak kao "+k")
function badgeviZaRute(ids, poId, n = 99) {
  const l = ids.map((id) => poId[id]).filter(Boolean);
  const vise = l.length > n ? `<span class="vise">+${l.length - n}</span>` : "";
  return l.slice(0, n).map((x) => badge(x)).join("") + vise;
}

function brojVozila(n, kind) {
  const v = VRSTA[kind];
  return `${n} ${n % 10 === 1 && n % 100 !== 11 ? v.jd : v.gen}`;
}
