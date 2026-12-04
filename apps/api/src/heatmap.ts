import { getToken, fetchRetry } from "./sentinel.js";

const PROCESS_URL = "https://sh.dataspace.copernicus.eu/api/v1/process";

// Rampes de couleurs : [valeur, 0xRRGGBB]
const RAMPS = {
 ndvi: `[
  [-1.0, 0xb71c1c], [0.0, 0xe53935], [0.15, 0xf4511e], [0.3, 0xfb8c00],
  [0.45, 0xfdd835], [0.6, 0x9ccc3c], [0.8, 0x43a047], [1.0, 0x1b5e20]
]`,
  ndmi: `[
    [-1.0, 0xdeebf7], [-0.2, 0x9ecae1], [0.2, 0x4292c6],
    [0.5, 0x08519c], [1.0, 0x08306b]
  ]`,
};

const EXPR = {
  ndvi: "(s.B08 - s.B04) / (s.B08 + s.B04)",
  ndmi: "(s.B8A - s.B11) / (s.B8A + s.B11)",
};
const DEN = {
  ndvi: "(s.B08 + s.B04)",
  ndmi: "(s.B8A + s.B11)",
};

// mode "color"  : image colorisée pour l'affichage
// mode "values" : la valeur de l'indice codée sur 16 bits (R = octet haut, G = octet bas)
function evalscript(index: "ndvi" | "ndmi", mode: "color" | "values") {
  const output = mode === "values" ? `{ bands: 4, sampleType: "UINT8" }` : `{ bands: 4 }`;
  const header =
    mode === "color" ? `const viz = new ColorRampVisualizer(${RAMPS[index]});` : "";
  const result =
    mode === "color"
      ? `const c = viz.process(${EXPR[index]});
      return [c[0], c[1], c[2], 1];`
      : `const v = Math.max(-1, Math.min(1, ${EXPR[index]}));
      const n = Math.round(((v + 1) / 2) * 65535);
      return [Math.floor(n / 256), n % 256, 0, 255];`;

  return `//VERSION=3
function setup() {
  return {
    input: [{ bands: ["B04","B08","B8A","B11","SCL","dataMask"] }],
    output: ${output},
    mosaicking: "ORBIT"
  };
}
${header}
function evaluatePixel(samples) {
  // Image la plus récente où le pixel est exploitable (sans nuage)
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.dataMask === 1 && [4, 5, 6].includes(s.SCL) && ${DEN[index]} !== 0) {
      ${result}
    }
  }
  return [0, 0, 0, 0]; // transparent : nuage ou hors parcelle
}`;
}

const iso = (d: string, end = false) =>
  d.includes("T") ? d : `${d}T${end ? "23:59:59" : "00:00:00"}Z`;

export async function getHeatmap(
  geometry: any,
  index: "ndvi" | "ndmi",
  from: string,
  to: string
) {
  const token = await getToken();

  // Emprise du polygone
  const pts: number[][] = geometry.coordinates.flat();
  const lons = pts.map((p) => p[0]);
  const lats = pts.map((p) => p[1]);
  const minLon = Math.min(...lons), maxLon = Math.max(...lons);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats);

  // Taille de l'image : 10 m par pixel, plafonnée à ~2000 px
  const midLat = (minLat + maxLat) / 2;
  const wM = (maxLon - minLon) * 111320 * Math.cos((midLat * Math.PI) / 180);
  const hM = (maxLat - minLat) * 110540;
  const res = Math.max(10, Math.max(wM, hM) / 2000);
  const width = Math.max(8, Math.round(wM / res));
  const height = Math.max(8, Math.round(hM / res));

  const call = async (mode: "color" | "values") => {
    const body = {
      input: {
        bounds: {
          bbox: [minLon, minLat, maxLon, maxLat],
          geometry,
          properties: { crs: "http://www.opengis.net/def/crs/EPSG/0/4326" },
        },
        data: [
          {
            type: "sentinel-2-l2a",
            dataFilter: {
              timeRange: { from: iso(from), to: iso(to, true) },
              maxCloudCoverage: 90,
              mosaickingOrder: "mostRecent",
            },
          },
        ],
      },
      output: {
        width,
        height,
        responses: [{ identifier: "default", format: { type: "image/png" } }],
      },
      evalscript: evalscript(index, mode),
    };

    const res = await fetchRetry(PROCESS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "image/png",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Process (${mode}): ${res.status} ${await res.text()}`);
    const png = Buffer.from(await res.arrayBuffer());
    return `data:image/png;base64,${png.toString("base64")}`;
  };

  const [image, values] = await Promise.all([call("color"), call("values")]);

  return { image, values, bbox: [minLon, minLat, maxLon, maxLat], width, height };
}