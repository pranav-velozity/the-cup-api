// GolfKit (golfkit.dev) — server-side client. The API key lives only here, in
// GOLFKIT_API_KEY on Render; image/geometry/scorecard data flows through the
// server so the key never reaches a browser. Every response carries usage
// (costMicros / balanceMicros, 1,000,000 micros = $1), which we log so cost
// per call is always visible in the service logs.

const BASE = "https://api.golfkit.dev/v1/tools";

export function golfkitConfigured() {
  return !!process.env.GOLFKIT_API_KEY;
}

// Call one GolfKit tool by name with a JSON body of arguments.
// Returns the parsed body: { data, usage } on success, { error } on failure.
export async function golfkit(tool, args = {}) {
  if (!golfkitConfigured()) {
    return { error: { code: "not_configured", message: "GOLFKIT_API_KEY is not set" } };
  }
  const res = await fetch(`${BASE}/${tool}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.GOLFKIT_API_KEY,
    },
    body: JSON.stringify(args ?? {}),
  });

  let body;
  try {
    body = await res.json();
  } catch {
    body = { error: { code: "bad_response", message: `GolfKit returned ${res.status} with a non-JSON body` } };
  }

  const cost = res.headers.get("x-grassy-cost-micro");
  const bal = res.headers.get("x-grassy-balance-micro");
  if (cost != null || bal != null) {
    console.log(`[golfkit] ${tool} status=${res.status} costMicros=${cost ?? "?"} balanceMicros=${bal ?? "?"}`);
  }
  if (!res.ok && !body.error) {
    body.error = { code: `http_${res.status}`, message: "GolfKit request failed" };
  }
  return body;
}
