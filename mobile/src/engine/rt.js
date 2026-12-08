// Dekodiranje ZET-ova GTFS-Realtime feeda (protobuf)
import GtfsRealtimeBindings from "gtfs-realtime-bindings";

const FM = GtfsRealtimeBindings.transit_realtime.FeedMessage;

function tr(ts) {
  const t = ts?.translation || [];
  if (!t.length) return "";
  return (t.find((x) => x.language === "hr") || t.find((x) => !x.language) || t[0]).text || "";
}

export function parseFeed(bytes) {
  const msg = FM.decode(bytes);
  const o = FM.toObject(msg, { longs: Number, enums: String, defaults: false });
  const st = { trips: new Map(), vehicles: new Map(), alerts: [], fetchedAt: Date.now(), feedTs: o.header?.timestamp || 0, ok: true, error: "" };
  for (const e of o.entity || []) {
    const tu = e.tripUpdate;
    if (tu?.trip?.tripId) {
      st.trips.set(tu.trip.tripId, {
        startDate: tu.trip.startDate || "",
        canceled: tu.trip.scheduleRelationship === "CANCELED",
        vehicleId: tu.vehicle ? tu.vehicle.label || tu.vehicle.id || "" : "",
        updates: (tu.stopTimeUpdate || []).map((u) => {
          const ev = u.arrival || u.departure || {};
          return { seq: u.stopSequence ?? null, stopId: u.stopId || null, delay: ev.delay ?? null, time: ev.time || null };
        }),
      });
    }
    const v = e.vehicle;
    if (v?.position && v.trip?.tripId) {
      st.vehicles.set(v.trip.tripId, {
        vehicleId: v.vehicle?.label || v.vehicle?.id || "", lat: v.position.latitude, lon: v.position.longitude,
        bearing: v.position.bearing ?? null,
      });
    }
    const a = e.alert;
    if (a) {
      st.alerts.push({
        id: e.id, title: tr(a.headerText), text: tr(a.descriptionText),
        routes: (a.informedEntity || []).map((x) => x.routeId).filter(Boolean),
        stops: (a.informedEntity || []).map((x) => x.stopId).filter(Boolean),
        periods: (a.activePeriod || []).map((p) => [p.start || 0, p.end || 0]),
        effect: a.effect || "",
      });
    }
  }
  return st;
}
