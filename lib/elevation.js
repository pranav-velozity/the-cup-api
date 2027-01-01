// ============================================================
//  Hole elevations — sampled once per pack build from Open-Meteo's
//  free elevation API (Copernicus DEM, ~90m grid) and cached with
//  the pack. Tee, green and two mid-fairway points per hole: enough
//  for a plays-like club adjustment, fetched in two batched calls
//  for a whole course. Failure never blocks the pack.
// ============================================================

const norm = (p) => {
  if (!p) return null;
  const lat = Number(p.lat ?? p.latitude);
  const lng = Number(p.lng ?? p.longitude ?? p.lon);
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
};

export async function holeElevations(holes) {
  const jobs = [];
  holes.forEach((h, i) => {
    const g = h.geometry || {};
    const tee = norm(g.tee);
    if (tee) jobs.push({ i, kind: "tee", pt: tee });
    const gc = norm(g.green?.center);
    if (gc) jobs.push({ i, kind: "green", pt: gc });
    const cl = Array.isArray(g.centerline) ? g.centerline : [];
    if (cl.length > 2) {
      for (const f of [0.35, 0.68]) {
        const p = norm(cl[Math.floor(cl.length * f)]);
        if (p) jobs.push({ i, kind: "path", pt: p });
      }
    }
  });
  if (!jobs.length) return;
  for (let o = 0; o < jobs.length; o += 100) {
    const batch = jobs.slice(o, o + 100);
    const url = "https://api.open-meteo.com/v1/elevation?latitude=" +
      batch.map((j) => j.pt.lat.toFixed(6)).join(",") +
      "&longitude=" + batch.map((j) => j.pt.lng.toFixed(6)).join(",");
    const r = await fetch(url);
    if (!r.ok) throw new Error(`elevation upstream ${r.status}`);
    const d = await r.json();
    const el = Array.isArray(d.elevation) ? d.elevation : [];
    batch.forEach((j, k) => { j.ft = Number(el[k]) * 3.28084; });
  }
  holes.forEach((h, i) => {
    const mine = jobs.filter((j) => j.i === i && Number.isFinite(j.ft));
    if (!mine.length) return;
    h.elevation = {
      samples: mine.map((j) => ({ kind: j.kind, lat: j.pt.lat, lng: j.pt.lng, ft: Math.round(j.ft * 10) / 10 })),
      attribution: "Elevation data by Open-Meteo.com",
    };
  });
}
