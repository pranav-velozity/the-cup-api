// ============================================================
//  Course packs — the on-course bundle, fetched ONCE per
//  course+tee per day and shared by the whole field:
//    scorecard + rating, and per hole: geometry (tee / green
//    F-C-B / centerline) + a pre-rendered satellite map with
//    yardage overlays baked in and pixel↔lat/long anchors.
//  Everything at runtime (GPS numbers, plays-like, taps) is
//  local math on this pack. Mapbox/OSM attribution rides in
//  each hole's terms and must stay visible wherever the map is.
// ============================================================

import { holeElevations } from "./elevation.js";
import { golfkit, golfkitConfigured } from "./golfkit.js";
import { buildScorecard } from "./courses.js";
import { query } from "../db/pool.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAP_OPTS = { width: 640, retina: false, format: "jpeg" };

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }));
  return out;
}

async function buildPack(courseId, tee, gender) {
  const scorecard = await buildScorecard(courseId, tee, gender);
  const holes = await mapLimit(Array.from({ length: 18 }, (_, k) => k + 1), 6, async (n) => {
    const [geo, map] = await Promise.all([
      golfkit("get_hole", { courseId, hole: n }),
      golfkit("get_hole_map", { courseId, hole: n, ...MAP_OPTS }),
    ]);
    const g = geo?.data && !geo.error ? geo.data : null;
    let m = null;
    if (map?.data && !map.error) {
      const { mapImages, ...rest } = map.data;
      const img = Array.isArray(mapImages) ? mapImages[0] : null;
      m = { ...rest, image: img ? { data: img.data, mimeType: img.mimeType || "image/jpeg", width: img.width, height: img.height } : null };
    }
    return {
      number: n,
      par: scorecard.par[n - 1],
      yards: scorecard.yards[n - 1],
      si: scorecard.si[n - 1],
      geometry: g,
      map: m,
    };
  });
  try { await holeElevations(holes); }
  catch (e) { console.warn("[pack] elevation skipped:", e.message); }
  const missing = holes.filter((h) => !h.geometry && !h.map).length;
  if (missing === 18)
    throw Object.assign(new Error("This course has no hole geometry yet"), { status: 422 });
  return { courseId: String(courseId), tee, gender: gender || null, scorecard, holes, builtAt: new Date().toISOString() };
}

// Serve a fresh pack: from cache when younger than 24h, else build + store.
export async function freshPack(courseId, tee, gender) {
  if (!golfkitConfigured())
    throw Object.assign(new Error("Course data isn't configured"), { status: 503 });
  const g = gender === "F" ? "F" : gender === "M" ? "M" : null;
  const { rows } = await query(
    `SELECT * FROM course_packs WHERE course_id=$1 AND tee_name=$2 AND tee_gender IS NOT DISTINCT FROM $3`,
    [String(courseId), String(tee), g]);
  const row = rows[0];
  if (row && Date.now() - new Date(row.fetched_at).getTime() < DAY_MS) return row.pack;

  const pack = await buildPack(String(courseId), String(tee), g);
  const body = JSON.stringify(pack);
  await query(
    `INSERT INTO course_packs (course_id, tee_name, tee_gender, pack, bytes)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (course_id, tee_name, tee_gender)
       DO UPDATE SET pack=EXCLUDED.pack, bytes=EXCLUDED.bytes, fetched_at=now()`,
    [String(courseId), String(tee), g, body, body.length]);
  // Opportunistic sweep: packs nobody refreshed in a week go.
  query(`DELETE FROM course_packs WHERE fetched_at < now() - interval '7 days'`).catch(() => {});
  return pack;
}

// Wind: live, tiny, cached in-process for 30 minutes per course, and
// NORMALIZED here so the client gets one guaranteed shape whatever GolfKit's
// field names are: { holes: [{hole, speedMph, fromDeg, compass}], attribution }.
const COMPASS = { N:0, NNE:22.5, NE:45, ENE:67.5, E:90, ESE:112.5, SE:135, SSE:157.5,
  S:180, SSW:202.5, SW:225, WSW:247.5, W:270, WNW:292.5, NW:315, NNW:337.5 };
function pickNum(o, keys) {
  for (const k of keys) { const v = Number(o?.[k]); if (Number.isFinite(v)) return v; }
  return null;
}
function normalizeWindEntry(w) {
  let speed = pickNum(w, ["speedMph","windSpeedMph","speed_mph","mph","speedMPH","speed","windSpeed"]);
  const kph = pickNum(w, ["speedKph","speed_kph","kph","windSpeedKph"]);
  const ms = pickNum(w, ["speedMs","speed_ms","windSpeedMs"]);
  if (speed == null && kph != null) speed = kph * 0.621371;
  if (speed == null && ms != null) speed = ms * 2.23694;
  let dir = pickNum(w, ["directionFromDeg","directionDeg","windDirectionDeg","fromDeg","direction_degrees","directionDegrees","bearingDeg","bearing","direction","windDirection"]);
  const compass = [w?.compass, w?.directionCompass, w?.cardinal, typeof w?.direction === "string" ? w.direction : null,
    typeof w?.windDirection === "string" ? w.windDirection : null].find((x) => typeof x === "string" && COMPASS[x.toUpperCase()] !== undefined) || null;
  if (dir == null && compass) dir = COMPASS[compass.toUpperCase()];
  if (speed == null) return null;
  const out = { speedMph: Math.round(speed), fromDeg: dir, compass: compass ||
    (typeof w?.directionFrom === "string" ? w.directionFrom : null) };
  // GolfKit's round_wind pre-computes the shot-relative numbers per hole with
  // pace-adjusted tee times — better than any client heuristic. Pass through.
  const rel = w?.relative;
  if (rel && Number.isFinite(Number(rel.headwindMph))) {
    out.headwindMph = Math.round(Number(rel.headwindMph));
    out.crosswindMph = Math.round(Number(rel.crosswindMph) || 0);
    if (typeof rel.label === "string") out.label = rel.label.slice(0, 40);
    if (typeof rel.crossDirection === "string") out.crossDirection = rel.crossDirection.slice(0, 12);
  }
  const gust = pickNum(w, ["gustMph","gust_mph"]);
  if (gust != null) out.gustMph = Math.round(gust);
  return out;
}
function normalizeWind(data) {
  const out = { holes: [], attribution: "Weather data by Open-Meteo.com \u00b7 Data by GolfKit" };
  const list = [data?.holes, data?.byHole, data?.perHole, data?.wind?.holes, Array.isArray(data) ? data : null]
    .find(Array.isArray) || [];
  for (const w of list) {
    const n = normalizeWindEntry(w?.wind && typeof w.wind === "object" ? { ...w.wind, ...w } : w);
    const hole = Number(w?.hole ?? w?.number ?? w?.holeNumber);
    if (n && hole >= 1 && hole <= 18) out.holes.push({ hole, ...n });
  }
  if (!out.holes.length) {
    const flat = normalizeWindEntry(data?.now || data?.current || data?.wind || data || {});
    if (flat) out.holes = Array.from({ length: 18 }, (_, i) => ({ hole: i + 1, ...flat }));
  }
  return out;
}
// Green pack: the lidar height grid + slope summary for one hole's green,
// fetched ONCE per course-hole per day and shared. Putt reads, heatmaps and
// break lines all render client-side from this — zero API during the round.
export async function freshGreen(courseId, hole) {
  if (!golfkitConfigured())
    throw Object.assign(new Error("Course data isn't configured"), { status: 503 });
  const h = parseInt(hole, 10);
  if (!(h >= 1 && h <= 18)) throw Object.assign(new Error("hole must be 1..18"), { status: 400 });
  const { rows } = await query(
    `SELECT * FROM green_packs WHERE course_id=$1 AND hole=$2`, [String(courseId), h]);
  const row = rows[0];
  if (row && Date.now() - new Date(row.fetched_at).getTime() < DAY_MS) return row.data;

  const [g3, slope] = await Promise.all([
    golfkit("get_green_3d", { courseId: String(courseId), hole: h }),
    golfkit("get_green_slope", { courseId: String(courseId), hole: h }),
  ]);
  if (g3.error) throw Object.assign(new Error(g3.error.message || "Green data unavailable"), { status: 502 });
  const data = { ...g3.data, slopeSummary: slope?.data && !slope.error ? {
    overallSlopePercent: slope.data.overallSlopePercent,
    fallLine: slope.data.fallLine,
    localSlopePercent: slope.data.localSlopePercent,
    tierLikely: slope.data.tierLikely,
  } : null };
  await query(
    `INSERT INTO green_packs (course_id, hole, data) VALUES ($1,$2,$3)
     ON CONFLICT (course_id, hole) DO UPDATE SET data=EXCLUDED.data, fetched_at=now()`,
    [String(courseId), h, JSON.stringify(data)]);
  query(`DELETE FROM green_packs WHERE fetched_at < now() - interval '7 days'`).catch(() => {});
  return data;
}

const windCache = new Map();
export async function freshWind(courseId) {
  const key = String(courseId);
  const hit = windCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.data;
  const out = await golfkit("get_round_wind", {
    courseId: key, teeTime: new Date().toISOString(), holes: 18,
  });
  if (out.error) throw Object.assign(new Error(out.error.message || "Wind lookup failed"), { status: 502 });
  const norm = normalizeWind(out.data);
  windCache.set(key, { at: Date.now(), data: norm });
  return norm;
}
