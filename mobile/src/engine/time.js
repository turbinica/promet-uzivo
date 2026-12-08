// Vrijeme po Zagrebu, neovisno o postavkama mobitela
export const TZ = "Europe/Zagreb";

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});

function parts(ms) {
  const o = {};
  for (const p of fmt.formatToParts(new Date(ms))) if (p.type !== "literal") o[p.type] = +p.value;
  return o;
}

/** Pomak zagrebačkog vremena od UTC-a u ms za zadani trenutak. */
export function tzOffset(ms) {
  const p = parts(ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** Kalendarski dan u Zagrebu: {y, m, d, key:"YYYYMMDD", wd: 0=pon … 6=ned} */
export function zgDay(ms) {
  const p = parts(ms);
  return mkDay(p.year, p.month, p.day);
}

export function mkDay(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  y = dt.getUTCFullYear(); m = dt.getUTCMonth() + 1; d = dt.getUTCDate();
  return { y, m, d, key: `${y}${String(m).padStart(2, "0")}${String(d).padStart(2, "0")}`, wd: (dt.getUTCDay() + 6) % 7 };
}

export function addDays(day, n) { return mkDay(day.y, day.m, day.d + n); }

/** Unix ms početka GTFS dana (podne − 12 h), ispravno i za dane promjene sata. */
export function serviceBase(day) {
  const guess = Date.UTC(day.y, day.m - 1, day.d, 12);
  const noon = guess - tzOffset(guess);
  return noon - 12 * 3600 * 1000;
}

export function hhmm(ms) {
  const p = parts(ms);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}
