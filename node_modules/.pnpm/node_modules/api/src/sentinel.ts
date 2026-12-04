const TOKEN_URL =
  "https://identity.dataspace.copernicus.eu/auth/realms/CDSE/protocol/openid-connect/token";
const STATS_URL = "https://sh.dataspace.copernicus.eu/api/v1/statistics";

let cached: { token: string; expires: number } | null = null;

export async function getToken(): Promise<string> {
  if (cached && Date.now() < cached.expires) return cached.token;
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: process.env.CDSE_CLIENT_ID!,
      client_secret: process.env.CDSE_CLIENT_SECRET!,
    }),
  });
  if (!res.ok) throw new Error(`Token: ${res.status} ${await res.text()}`);
  const json = await res.json();
  cached = {
    token: json.access_token,
    expires: Date.now() + (json.expires_in - 60) * 1000,
  };
  return cached.token;
}

const evalscript = `//VERSION=3
function setup() {
  return {
    input: [{ bands: ["B04","B08","B8A","B11","SCL","dataMask"] }],
    output: [
      { id: "ndvi", bands: 1 },
      { id: "ndmi", bands: 1 },
      { id: "dataMask", bands: 1 }
    ]
  };
}
function evaluatePixel(s) {
  const clear = [4,5,6].includes(s.SCL) ? 1 : 0;
  return {
    ndvi: [(s.B08 - s.B04) / (s.B08 + s.B04)],
    ndmi: [(s.B8A - s.B11) / (s.B8A + s.B11)],
    dataMask: [s.dataMask * clear]
  };
}`;

export type IndexPoint = {
  from: string;
  to: string;
  ndvi: number | null;
  ndmi: number | null;
  coverage: number;
};

export async function fetchRetry(url: string, init: RequestInit, tries = 4): Promise<Response> {
  let last: Response | null = null;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, init);
      if (![429, 502, 503, 504].includes(res.status)) return res;
      last = res;
    } catch (e) {
      if (i === tries - 1) throw e;
    }
    if (i < tries - 1) await new Promise((r) => setTimeout(r, 1500 * 2 ** i)); // 1,5 s, 3 s, 6 s
  }
  return last!;
}

async function getIndicesChunk(
  geometry: unknown,
  fromIso: string,
  toIso: string,
  intervalDays: number
): Promise<IndexPoint[]> {
  const token = await getToken();
  const body = {
    input: {
      bounds: {
        geometry,
        properties: { crs: "http://www.opengis.net/def/crs/EPSG/0/4326" },
      },
      data: [{ type: "sentinel-2-l2a", dataFilter: { maxCloudCoverage: 80 } }],
    },
    aggregation: {
      timeRange: { from: fromIso, to: toIso },
      aggregationInterval: { of: `P${intervalDays}D` },
      evalscript,
      resx: 0.0001,
      resy: 0.0001,
    },
    calculations: { default: {} },
  };

  const res = await fetchRetry(STATS_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Statistics: ${res.status} ${await res.text()}`);
  const json = await res.json();

  return json.data.map((d: any) => {
    const ndvi = d.outputs.ndvi.bands.B0.stats;
    const ndmi = d.outputs.ndmi.bands.B0.stats;
    const total = ndvi.sampleCount;
    const valid = total - ndvi.noDataCount;
    return {
      from: d.interval.from,
      to: d.interval.to,
      ndvi: valid > 0 ? ndvi.mean : null,
      ndmi: valid > 0 ? ndmi.mean : null,
      coverage: total > 0 ? valid / total : 0,
    };
  });
}

const GRID_ORIGIN = Date.parse("2017-01-01T00:00:00Z");

// Début de la période de 5 jours qui contient cette date (grille fixe)
export function snapToGrid(dateStr: string, stepDays = 5): string {
  const DAY = 86400000;
  const t = Date.parse(`${dateStr.slice(0, 10)}T00:00:00Z`);
  const k = Math.floor((t - GRID_ORIGIN) / (stepDays * DAY));
  return new Date(GRID_ORIGIN + k * stepDays * DAY).toISOString().slice(0, 10);
}

export async function getIndices(
  geometry: unknown,
  from: string,
  to: string,
  intervalDays = 5
): Promise<IndexPoint[]> {
  from = snapToGrid(from, intervalDays);
  const DAY = 86400000;
  const CHUNK = 60 * DAY;
  const t0 = Date.parse(`${from}T00:00:00Z`);
  const tEnd = Date.parse(`${to}T23:59:59Z`);
  const iso = (t: number) => new Date(t).toISOString().slice(0, 19) + "Z";

  const out: IndexPoint[] = [];
  for (let s = t0; s < tEnd; s += CHUNK) {
    const e = Math.min(s + CHUNK, tEnd);
    out.push(...(await getIndicesChunk(geometry, iso(s), iso(e), intervalDays)));
  }
  return out;
}
