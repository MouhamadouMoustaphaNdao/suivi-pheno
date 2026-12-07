import { useEffect, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import * as turf from "@turf/turf";
import * as XLSX from "xlsx";
import JSZip from "jszip";
import { kml } from "@tmcw/togeojson";

import {
  LineChart, Line, BarChart, Bar, Cell, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
} from "recharts";
import {
  Satellite, Map as MapIcon, Pencil, Check, Undo2, Trash2, Activity, Loader2,
  Upload, Save, FileUp, Crosshair, RefreshCw, Leaf, Layers, Plus, TrendingUp,
  Sprout, Droplets, X, Flame, EyeOff, MapPin, Download, Maximize2,
  Thermometer, CloudSun, MoveHorizontal,
} from "lucide-react";
import "maplibre-gl/dist/maplibre-gl.css";

// En développement : API locale. En production : même adresse que le site.
const API = import.meta.env.DEV ? "http://localhost:3001" : "";
const FILL_OPACITY: any = ["case", ["get", "selected"], 0.3, 0.15];

const fc = (features: any[]) => ({ type: "FeatureCollection", features });
const feat = (geometry: any, properties: any = {}) => ({ type: "Feature", properties, geometry });

const today = new Date().toISOString().slice(0, 10);
const monthsAgo = (n: number) => {
  const d = new Date();
  d.setMonth(d.getMonth() - n);
  return d.toISOString().slice(0, 10);
};
const MIN_DATE = "2017-03-28";
// MapLibre place l'image en projection Mercator : on convertit la latitude pour retrouver le bon pixel
const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
// Rampes de la carte de chaleur (positions : -1 -> 0 %, +1 -> 100 %)
// ---------- Palettes (la même doit rester dans apps/api/src/heatmap.ts) ----------
type Stop = [number, string];
const NDVI_STOPS: Stop[] = [
  [-1, "#b71c1c"], [0, "#e53935"], [0.15, "#f4511e"], [0.3, "#fb8c00"],
  [0.45, "#fdd835"], [0.6, "#9ccc3c"], [0.8, "#43a047"], [1, "#1b5e20"],
];
const NDMI_STOPS: Stop[] = [
  [-1, "#deebf7"], [-0.2, "#9ecae1"], [0.2, "#4292c6"], [0.5, "#08519c"], [1, "#08306b"],
];

const cssGradient = (stops: Stop[]) =>
  `linear-gradient(to right, ${stops.map(([v, c]) => `${c} ${(((v + 1) / 2) * 100).toFixed(1)}%`).join(", ")})`;

const hexRgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

// Couleur d'une valeur sur la palette (interpolation linéaire en RGB, comme Sentinel Hub)
const colorAt = (stops: Stop[], v: number) => {
  if (v <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (v <= stops[i][0]) {
      const [v0, c0] = stops[i - 1];
      const [v1, c1] = stops[i];
      const t = (v - v0) / (v1 - v0);
      const a = hexRgb(c0);
      const b = hexRgb(c1);
      const m = a.map((x, k) => Math.round(x + (b[k] - x) * t));
      return `rgb(${m[0]}, ${m[1]}, ${m[2]})`;
    }
  }
  return stops[stops.length - 1][1];
};

const RAMPS = {
  ndvi: {
    label: "NDVI",
    stops: NDVI_STOPS,
    css: cssGradient(NDVI_STOPS),
    low: "Sol nu, eau, végétation sèche",
    high: "Végétation dense",
  },
  ndmi: {
    label: "NDMI",
    stops: NDMI_STOPS,
    css: cssGradient(NDMI_STOPS),
    low: "Sec",
    high: "Humide",
  },
};

// ---------- Répartition des valeurs de la carte de chaleur ----------
type HeatStats = {
  bins: { label: string; pct: number; ha: number; color: string }[];
  validHa: number;
  areaHa: number | null;
  mean: number;
  pixelM2: number;
};

const computeHeatStats = (
  img: ImageData,
  bbox: number[],
  index: "ndvi" | "ndmi",
  parcelHa: number | null
): HeatStats | null => {
  const [minLon, minLat, maxLon, maxLat] = bbox;
  const midLat = (minLat + maxLat) / 2;
  const wM = (maxLon - minLon) * 111320 * Math.cos((midLat * Math.PI) / 180);
  const hM = (maxLat - minLat) * 110540;
  const pixelM2 = (wM * hM) / (img.width * img.height);
  const pixelHa = pixelM2 / 10000;

  const STEP = 0.1;
  const N = 20; // 20 classes de 0,1, de -1 à +1
  const counts = new Array(N).fill(0);
  let valid = 0;
  let sum = 0;
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue; // nuage ou hors parcelle
    const v = ((d[i] * 256 + d[i + 1]) / 65535) * 2 - 1;
    let b = Math.floor((v + 1) / STEP);
    if (b >= N) b = N - 1;
    if (b < 0) b = 0;
    counts[b]++;
    valid++;
    sum += v;
  }
  if (valid === 0) return null;

  // On ne garde que les classes entre la première et la dernière non vide
  const first = counts.findIndex((c) => c > 0);
  const lastIdx = N - 1 - [...counts].reverse().findIndex((c) => c > 0);
  const stops = RAMPS[index].stops;
  const bins = [];
  for (let b = first; b <= lastIdx; b++) {
    const lo = -1 + b * STEP;
    const hi = lo + STEP;
    bins.push({
      label: `${lo.toFixed(1)} à ${hi.toFixed(1)}`,
      pct: (counts[b] / valid) * 100,
      ha: counts[b] * pixelHa,
      color: colorAt(stops, lo + STEP / 2),
    });
  }
  return { bins, validHa: valid * pixelHa, areaHa: parcelHa, mean: sum / valid, pixelM2 };
};

const ndviText = (v: number) =>
  v > 0.6 ? "Végétation dense" : v > 0.3 ? "Végétation modérée" : v > 0.15 ? "Végétation faible" : "Sol nu ou très peu de végétation";
const ndmiText = (v: number) =>
  v > 0.2 ? "Bonne teneur en eau" : v > 0 ? "Teneur en eau modérée" : "Stress hydrique probable";

export default function App() {
  const mapContainer = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const drawingRef = useRef(false);
  const ptsRef = useRef<number[][]>([]);
  const cursorRef = useRef<number[] | null>(null);
  const heatRef = useRef<{ data: ImageData; bbox: number[]; index: "ndvi" | "ndmi" } | null>(null);
  const [tab, setTab] = useState<"parcelles" | "ajouter" | "analyse">("parcelles");
  const [mapReady, setMapReady] = useState(false);
  const [basemap, setBasemap] = useState<"satellite" | "osm">("satellite");
  const wrapRef = useRef<HTMLDivElement>(null);
const mapBContainer = useRef<HTMLDivElement>(null);
const mapBRef = useRef<maplibregl.Map | null>(null);
const draggingRef = useRef(false);
const compareRef = useRef(false);
const splitRef = useRef(50);
const heatPayloadRef = useRef<{
  url: string;
  coordinates: number[][];
  geometry: any;
  opacity: number;
} | null>(null);

  // Dessin
  const [drawing, setDrawing] = useState(false);
  const [nbPoints, setNbPoints] = useState(0);
  const [drawn, setDrawn] = useState<any>(null);
  const [areaHa, setAreaHa] = useState<number | null>(null);
  const [saveName, setSaveName] = useState("");
  const [weather, setWeather] = useState<
  { date: string; tmean: number | null; tmin: number | null; tmax: number | null; rh: number | null }[]
>([]);
const [weatherLoading, setWeatherLoading] = useState(false);
const [weatherView, setWeatherView] = useState<"both" | "temp" | "rh">("both");
const [compare, setCompare] = useState(false);
const [split, setSplit] = useState(50); // position de la barre, en % depuis la gauche


  // Import
  const [importName, setImportName] = useState("");
  const [importText, setImportText] = useState("");
  const [importOrder, setImportOrder] = useState<"lonlat" | "latlon">("lonlat");
  const [importing, setImporting] = useState(false);
  const [heatStats, setHeatStats] = useState<HeatStats | null>(null);
const [showDist, setShowDist] = useState(false);
  // Parcelles
  const [parcels, setParcels] = useState<any[]>([]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [computingId, setComputingId] = useState<number | null>(null);

  // Résultats
  const [from, setFrom] = useState(monthsAgo(6));
  const [to, setTo] = useState(today);
  const [series, setSeries] = useState<any[]>([]);
  const [seriesLabel, setSeriesLabel] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number; value: number | null; index: "ndvi" | "ndmi" } | null>(null);
  // Graphe : indice affiché / exporté, et fenêtre agrandie
  const [view, setView] = useState<"both" | "ndvi" | "ndmi">("both");
  const [expanded, setExpanded] = useState(false);

  // Carte de chaleur
  const [heatIndex, setHeatIndex] = useState<"off" | "ndvi" | "ndmi">("off");
  const [heatPeriod, setHeatPeriod] = useState("");
  const [heatOpacity, setHeatOpacity] = useState(0.85);
  const [heatLoading, setHeatLoading] = useState(false);

  const selected = parcels.find((p) => p.id === selectedId) ?? null;
  const heatPeriods = series.filter((p) => p.ndvi !== null && p.coverage > 0);
  const valid = series.filter((p) => p.ndvi !== null);
  const last = valid[valid.length - 1];
  compareRef.current = compare;   
splitRef.current = split;       

  // ---------- Carte : utilitaires ----------
  const setSrc = (id: string, data: any) => {
    const src = mapRef.current?.getSource(id) as maplibregl.GeoJSONSource | undefined;
    src?.setData(data as any);
  };

  const zoomTo = (geometry: any) => {
    const [minX, minY, maxX, maxY] = turf.bbox(feat(geometry) as any);
    mapRef.current?.fitBounds([[minX, minY], [maxX, maxY]], { padding: 120, maxZoom: 17, duration: 1200 });
  };

  const toChart = (rows: any[]) =>
    rows.map((p) => ({
      date: String(p.from).slice(0, 10),
      ndvi: p.ndvi,
      ndmi: p.ndmi,
      coverage: p.coverage ?? 0,
      from: p.from,
      to: p.to,
    }));

  // ---------- Export Excel (suit l'indice sélectionné) ----------
  const exportExcel = () => {
    if (series.length === 0) return;
    const name = (seriesLabel || selected?.name || "zone").replace(/[\\/:*?"<>|]/g, "_");

    const rows = series.map((p) => {
      const row: Record<string, any> = {
        "Début période": String(p.from).slice(0, 10),
        "Fin période": String(p.to).slice(0, 10),
      };
      if (view !== "ndmi") row["NDVI"] = p.ndvi === null ? null : Number(Number(p.ndvi).toFixed(4));
      if (view !== "ndvi") row["NDMI"] = p.ndmi === null ? null : Number(Number(p.ndmi).toFixed(4));
      row["Pixels exploitables (%)"] = Math.round((p.coverage ?? 0) * 100);
      return row;
    });

    const ws = XLSX.utils.json_to_sheet(rows);
    ws["!cols"] = [{ wch: 14 }, { wch: 14 }, { wch: 10 }, { wch: 10 }, { wch: 24 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Indices");

    if (weather.length > 0) {
  const wrows = weather.map((w) => ({
    "Date": w.date,
    "Température moyenne (°C)": w.tmean,
    "Température min (°C)": w.tmin,
    "Température max (°C)": w.tmax,
    "Humidité relative moyenne (%)": w.rh,
  }));
  const ws2 = XLSX.utils.json_to_sheet(wrows);
  ws2["!cols"] = [{ wch: 12 }, { wch: 24 }, { wch: 20 }, { wch: 20 }, { wch: 28 }];
  XLSX.utils.book_append_sheet(wb, ws2, "Météo");
}

    const suffix = view === "both" ? "NDVI-NDMI" : view.toUpperCase();
    XLSX.writeFile(wb, `${name}_${suffix}.xlsx`);
  };

  // Ajoute (ou retire) l'image de chaleur et le contour sur la carte jumelle
const applyHeatToB = () => {
  const mb = mapBRef.current;
  if (!mb) return;
  const p = heatPayloadRef.current;
  try {
    if (!p) {
      ["heat-b-layer", "sel-b-casing", "sel-b-line"].forEach((id) => {
        if (mb.getLayer(id)) mb.removeLayer(id);
      });
      ["heat-b", "sel-b"].forEach((id) => {
        if (mb.getSource(id)) mb.removeSource(id);
      });
      return;
    }

    const src = mb.getSource("heat-b") as any;
    if (src) {
      src.updateImage({ url: p.url, coordinates: p.coordinates });
    } else {
      mb.addSource("heat-b", { type: "image", url: p.url, coordinates: p.coordinates } as any);
      mb.addLayer({
        id: "heat-b-layer",
        type: "raster",
        source: "heat-b",
paint: { "raster-opacity": p.opacity, "raster-fade-duration": 0, "raster-resampling": "linear" },      });
    }

    // Contour de la zone, pour qu'il reste visible au-dessus de la chaleur
    const outline = feat(p.geometry) as any;
    const sel = mb.getSource("sel-b") as any;
    if (sel) {
      sel.setData(outline);
    } else {
      mb.addSource("sel-b", { type: "geojson", data: outline } as any);
      mb.addLayer({
        id: "sel-b-casing", type: "line", source: "sel-b",
        layout: { "line-join": "round" },
        paint: { "line-color": "#000000", "line-width": 7, "line-opacity": 0.6 },
      });
      mb.addLayer({
        id: "sel-b-line", type: "line", source: "sel-b",
        layout: { "line-join": "round" },
        paint: { "line-color": "#00e5ff", "line-width": 3 },
      });
    }
  } catch {
    /* carte jumelle pas encore prête : elle réessaiera à son événement "load" */
  }
};

// En mode comparaison, l'image de chaleur de la carte principale est masquée
const applyCompare = (on: boolean) => {
  const map = mapRef.current;
  try {
    if (map?.getLayer("heat-layer")) {
      map.setLayoutProperty("heat-layer", "visibility", on ? "none" : "visible");
    }
  } catch {
    /* ignoré */
  }
};

// Déplacement de la barre
const updateSplit = (clientX: number) => {
  const r = wrapRef.current?.getBoundingClientRect();
  if (!r) return;
  setSplit(Math.min(100, Math.max(0, ((clientX - r.left) / r.width) * 100)));
};
  // ---------- Carte de chaleur ----------
  const clearHeat = () => {
    const map = mapRef.current;
     heatPayloadRef.current = null;   // NOUVEAU
    applyHeatToB();                  // NOUVEAU
    if (!map) return;
    try {
      if (map.getLayer("heat-layer")) map.removeLayer("heat-layer");
      if (map.getSource("heat")) map.removeSource("heat");
      if (map.getLayer("parcels-fill")) map.setPaintProperty("parcels-fill", "fill-opacity", FILL_OPACITY);
    } catch {
      /* style pas encore chargé */
    }
  };

  const hideHeat = () => {
  clearHeat();
  heatRef.current = null;
  setHeatStats(null); 
  setHover(null);
  setCompare(false);   // NOUVEAU
  setHeatIndex("off");
};

  const showHeat = async (index: "ndvi" | "ndmi", periodFrom?: string) => {
    const target = selected?.geometry ?? drawn?.geometry;
    const period = heatPeriods.find((p) => p.from === (periodFrom ?? heatPeriod));
    if (!target) return;
    if (!period) {
      setError("Aucune période avec des pixels exploitables : calcule d'abord les indices.");
      return;
    }
    setHeatLoading(true);
    setError(null);
    try {
      const json = await api("/heatmap", {
        method: "POST",
        body: JSON.stringify({ geometry: target, index, from: period.from, to: period.to }),
      });
      const map = mapRef.current;
      if (!map) return;
      // Charger l'image des valeurs en mémoire pour l'infobulle
const vimg = new Image();
await new Promise<void>((resolve, reject) => {
  vimg.onload = () => resolve();
  vimg.onerror = () => reject(new Error("Image des valeurs illisible"));
  vimg.src = json.values;
});
const cv = document.createElement("canvas");
cv.width = vimg.width;
cv.height = vimg.height;
const ctx = cv.getContext("2d", { willReadFrequently: true })!;
ctx.drawImage(vimg, 0, 0);
const imgData = ctx.getImageData(0, 0, cv.width, cv.height);
heatRef.current = { data: imgData, bbox: json.bbox, index };
const ha = selected?.area_ha ?? areaHa;
setHeatStats(computeHeatStats(imgData, json.bbox, index, ha === null || ha === undefined ? null : Number(ha)));      const [minLon, minLat, maxLon, maxLat] = json.bbox;
      const coordinates = [[minLon, maxLat], [maxLon, maxLat], [maxLon, minLat], [minLon, minLat]];
      const src = map.getSource("heat") as any;
      if (src) {
        src.updateImage({ url: json.image, coordinates });
      } else {
        map.addSource("heat", { type: "image", url: json.image, coordinates } as any);
        map.addLayer(
          {
            id: "heat-layer",
            type: "raster",
            source: "heat",
paint: { "raster-opacity": heatOpacity, "raster-fade-duration": 0, "raster-resampling": "linear" },          },
          "parcels-fill"
        );
      }
      map.setPaintProperty("parcels-fill", "fill-opacity", 0);
      heatPayloadRef.current = { url: json.image, coordinates, geometry: target, opacity: heatOpacity };
applyHeatToB();
applyCompare(compareRef.current);
      setHeatIndex(index);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setHeatLoading(false);
    }
  };

  const changeOpacity = (v: number) => {
  setHeatOpacity(v);
  const map = mapRef.current;
  if (map?.getLayer("heat-layer")) map.setPaintProperty("heat-layer", "raster-opacity", v);
  if (heatPayloadRef.current) heatPayloadRef.current.opacity = v;
  const mb = mapBRef.current;
  try {
    if (mb?.getLayer("heat-b-layer")) mb.setPaintProperty("heat-b-layer", "raster-opacity", v);
  } catch {
    /* ignoré */
  }
};

  // ---------- Dessin ----------
  const refresh = () => {
    const pts = ptsRef.current;
    const cur = cursorRef.current;
    const preview = cur ? [...pts, cur] : pts;

    setSrc("draft-points", fc(pts.map((c) => feat({ type: "Point", coordinates: c }))));
    setSrc(
      "draft-line",
      fc(
        preview.length >= 2
          ? [feat({ type: "LineString", coordinates: preview.length >= 3 ? [...preview, preview[0]] : preview })]
          : []
      )
    );
    setSrc(
      "draft-fill",
      fc(preview.length >= 3 ? [feat({ type: "Polygon", coordinates: [[...preview, preview[0]]] })] : [])
    );
    if (preview.length >= 3) {
      setAreaHa(turf.area(turf.polygon([[...preview, preview[0]]])) / 10000);
    }
    setNbPoints(pts.length);
  };

  const stopDrawing = () => {
    drawingRef.current = false;
    cursorRef.current = null;
    setDrawing(false);
    const map = mapRef.current;
    if (map) {
      map.getCanvas().style.cursor = "";
      map.doubleClickZoom.enable();
    }
  };

  const startDrawing = () => {
    ptsRef.current = [];
    cursorRef.current = null;
    setDrawn(null);
    setAreaHa(null);
    setSelectedId(null);
    setSeries([]);
    setError(null);
    setInfo(null);
    hideHeat();
    drawingRef.current = true;
    setDrawing(true);
    refresh();
    const map = mapRef.current;
    if (map) {
      map.getCanvas().style.cursor = "crosshair";
      map.doubleClickZoom.disable();
    }
  };

  const finishDrawing = () => {
    const pts = ptsRef.current;
    if (pts.length < 3) {
      setError("Il faut au moins 3 points.");
      return;
    }
    const geometry = { type: "Polygon", coordinates: [[...pts, pts[0]]] };
    cursorRef.current = null;
    stopDrawing();
    refresh();
    setDrawn(feat(geometry));
    setAreaHa(turf.area(feat(geometry) as any) / 10000);
    setError(null);
  };

  const undoPoint = () => {
    ptsRef.current.pop();
    refresh();
  };

  const clearDrawing = () => {
    ptsRef.current = [];
    cursorRef.current = null;
    stopDrawing();
    refresh();
    setDrawn(null);
    setAreaHa(null);
    hideHeat();
  };

  // ---------- API ----------
  const api = async (path: string, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    if (init.body) headers["Content-Type"] = "application/json";
    const res = await fetch(API + path, { ...init, headers });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.message ?? json.error ?? "Erreur serveur");
    return json;
  };

  const loadParcels = async () => {
    try {
      const json = await api("/parcels");
      setParcels(json.parcels);
    } catch (e: any) {
      setError(`Impossible de charger les parcelles : ${e.message}`);
    }
  };

  const loadSeries = async (id: number) => {
    try {
      const json = await api(`/parcels/${id}/series`);
      setSeries(toChart(json.series));
    } catch (e: any) {
      setError(e.message);
    }
  };

  const saveDrawn = async () => {
    if (!drawn) return;
    setError(null);
    try {
      const created = await api("/parcels", {
        method: "POST",
        body: JSON.stringify({
          name: saveName.trim() || `Parcelle ${parcels.length + 1}`,
          geometry: drawn.geometry,
        }),
      });
      clearDrawing();
      setSaveName("");
      await loadParcels();
      setSelectedId(created.id);
      setTab("parcelles");
      setInfo(`Parcelle « ${created.name} » enregistrée.`);
    } catch (e: any) {
      setError(e.message);
    }
  };

  const doImport = async () => {
    const text = importText.trim();
    if (!text) {
      setError("Colle des coordonnées ou choisis un fichier.");
      return;
    }
    setImporting(true);
    setError(null);
    setInfo(null);
    try {
      const format = text.startsWith("{") || text.startsWith("[") ? "geojson" : "coords";
      const json = await api("/parcels/import", {
        method: "POST",
        body: JSON.stringify({ name: importName.trim() || undefined, format, order: importOrder, data: text }),
      });
      await loadParcels();
      const created = json.created as any[];
      setImportText("");
      setImportName("");
      setInfo(`${created.length} parcelle(s) importée(s).`);
      if (created.length > 0) setSelectedId(created[created.length - 1].id);
      setTab("parcelles");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setImporting(false);
    }
  };

  // Fichier : GeoJSON, CSV/TXT, KML ou KMZ
  const onFile = async (file?: File) => {
    if (!file) return;
    setError(null);
    setInfo(null);
    const ext = file.name.split(".").pop()?.toLowerCase();
    const baseName = file.name.replace(/\.[^.]+$/, "");
    try {
      let text: string;
      if (ext === "kmz" || ext === "kml") {
        let kmlText: string;
        if (ext === "kmz") {
          const zip = await JSZip.loadAsync(await file.arrayBuffer());
          const entry = zip.file("doc.kml") ?? zip.file(/\.kml$/i)[0];
          if (!entry) throw new Error("Aucun fichier .kml trouvé dans ce KMZ.");
          kmlText = await entry.async("string");
        } else {
          kmlText = await file.text();
        }
        const dom = new DOMParser().parseFromString(kmlText, "text/xml");
        const geojson: any = kml(dom);
        geojson.features = geojson.features.filter((f: any) =>
          ["Polygon", "MultiPolygon", "GeometryCollection"].includes(f.geometry?.type)
        );
        if (geojson.features.length === 0) {
          throw new Error("Aucun polygone dans ce fichier (seulement des points ou des lignes ?).");
        }
        text = JSON.stringify(geojson);
      } else {
        text = await file.text();
      }
      setImportText(text);
      if (!importName) setImportName(baseName);
    } catch (e: any) {
      setError(e.message);
    }
  };

  const computeSaved = async (id: number) => {
    setComputingId(id);
    setError(null);
    setInfo(null);
    try {
      const json = await api(`/parcels/${id}/compute`, {
        method: "POST",
        body: JSON.stringify({ from, to }),
      });
      setSelectedId(id);
      setSeries(toChart(json.series));
      if (json.warning) setError(json.warning);
else if (json.fetched === 0) setInfo("Résultats déjà à jour : aucun appel à Copernicus nécessaire.");
else setInfo(`${json.fetched} période(s) récupérée(s), ${json.count} au total.`);
      setTab("analyse");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setComputingId(null);
    }
  };

  const computeDrawn = async () => {
    if (!drawn) return;
    setLoading(true);
    setError(null);
    try {
      const json = await api("/indices", {
        method: "POST",
        body: JSON.stringify({ geometry: drawn.geometry, from, to }),
      });
      setSeries(toChart(json.series));
      setSeriesLabel("Zone dessinée (non enregistrée)");
      setTab("analyse");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  const loadWeather = async () => {
  const geom = selected?.geometry ?? drawn?.geometry;
  if (!geom || series.length === 0) return;
  setWeatherLoading(true);
  setError(null);
  try {
    const [lon, lat] = (turf.centroid(feat(geom) as any) as any).geometry.coordinates;

    // Même plage que la série NDVI/NDMI, limitée à ~5 jours avant aujourd'hui
    // (l'archive météo a quelques jours de retard)
    const start = String(series[0].from).slice(0, 10);
    const lastEnd = String(series[series.length - 1].to).slice(0, 10);
    const limit = new Date();
    limit.setDate(limit.getDate() - 5);
    const limitStr = limit.toISOString().slice(0, 10);
    const end = lastEnd < limitStr ? lastEnd : limitStr;
    if (start > end) throw new Error("Période trop récente : l'archive météo a quelques jours de retard.");

    const url =
      `https://archive-api.open-meteo.com/v1/archive?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
      `&start_date=${start}&end_date=${end}&hourly=temperature_2m,relative_humidity_2m&timezone=auto`;
    const res = await fetch(url);
    const json = await res.json();
    if (!res.ok || json.error) throw new Error(json.reason ?? "Erreur du service météo");

    // Moyennes journalières calculées à partir des valeurs horaires
    const days = new Map<string, { t: number[]; h: number[] }>();
    (json.hourly.time as string[]).forEach((ts, i) => {
      const d = ts.slice(0, 10);
      if (!days.has(d)) days.set(d, { t: [], h: [] });
      const t = json.hourly.temperature_2m[i];
      const h = json.hourly.relative_humidity_2m[i];
      if (typeof t === "number") days.get(d)!.t.push(t);
      if (typeof h === "number") days.get(d)!.h.push(h);
    });
    const mean = (a: number[]) =>
      a.length ? Number((a.reduce((s, v) => s + v, 0) / a.length).toFixed(1)) : null;

    setWeather(
      [...days.entries()].map(([date, v]) => ({
        date,
        tmean: mean(v.t),
        tmin: v.t.length ? Math.min(...v.t) : null,
        tmax: v.t.length ? Math.max(...v.t) : null,
        rh: mean(v.h),
      }))
    );
  } catch (e: any) {
    setError(e.message);
  } finally {
    setWeatherLoading(false);
  }
};

  const removeParcel = async (id: number) => {
    if (!confirm("Supprimer cette parcelle et ses résultats ?")) return;
    try {
      await api(`/parcels/${id}`, { method: "DELETE" });
      if (selectedId === id) {
        setSelectedId(null);
        setSeries([]);
      }
      await loadParcels();
    } catch (e: any) {
      setError(e.message);
    }
  };

  const selectParcel = (p: any) => {
    setSelectedId(p.id);
    zoomTo(p.geometry);
  };

  const switchBasemap = (b: "satellite" | "osm") => {
    const map = mapRef.current;
    if (!map) return;
    map.setLayoutProperty("satellite", "visibility", b === "satellite" ? "visible" : "none");
    map.setLayoutProperty("osm", "visibility", b === "osm" ? "visible" : "none");
    map.setLayoutProperty("labels", "visibility", b === "satellite" ? "visible" : "none");
    setBasemap(b);
  };

  // ---------- Effets ----------
  useEffect(() => {
    if (!mapContainer.current) return;
    const empty = { type: "FeatureCollection", features: [] };

    const map = new maplibregl.Map({
      container: mapContainer.current,
      style: {
        version: 8,
        sources: {
          satellite: {
            type: "raster",
            tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"],
            tileSize: 256,
            maxzoom: 18,
            attribution: "Imagery © Esri, Maxar, Earthstar Geographics",
          },
          osm: {
            type: "raster",
            tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
            tileSize: 256,
            attribution: "© OpenStreetMap",
          },
          labels: {
            type: "raster",
            tiles: ["https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}"],
            tileSize: 256,
            maxzoom: 18,
          },
          parcels: { type: "geojson", data: empty },
          "focus-box": { type: "geojson", data: empty },
          "draft-fill": { type: "geojson", data: empty },
          "draft-line": { type: "geojson", data: empty },
          "draft-points": { type: "geojson", data: empty },
        },
        layers: [
          { id: "satellite", type: "raster", source: "satellite" },
          { id: "osm", type: "raster", source: "osm", layout: { visibility: "none" } },
          { id: "labels", type: "raster", source: "labels" },
          {
            id: "parcels-fill", type: "fill", source: "parcels",
            paint: {
              "fill-color": ["case", ["get", "selected"], "#00e5ff", "#76ff03"],
              "fill-opacity": FILL_OPACITY,
            },
          },
          {
            id: "parcels-casing", type: "line", source: "parcels",
            layout: { "line-join": "round", "line-cap": "round" },
            paint: {
              "line-color": "#000000",
              "line-width": ["case", ["get", "selected"], 8, 4],
              "line-opacity": 0.6,
            },
          },
          {
            id: "parcels-line", type: "line", source: "parcels",
            layout: { "line-join": "round", "line-cap": "round" },
            paint: {
              "line-color": ["case", ["get", "selected"], "#00e5ff", "#76ff03"],
              "line-width": ["case", ["get", "selected"], 4, 2],
            },
          },
          {
            id: "focus-box-line", type: "line", source: "focus-box",
            paint: { "line-color": "#ffffff", "line-width": 2, "line-dasharray": [2, 2] },
          },
          {
            id: "draft-fill", type: "fill", source: "draft-fill",
            paint: { "fill-color": "#ffeb3b", "fill-opacity": 0.25 },
          },
          {
            id: "draft-line-casing", type: "line", source: "draft-line",
            layout: { "line-join": "round", "line-cap": "round" },
            paint: { "line-color": "#000000", "line-width": 7, "line-opacity": 0.6 },
          },
          {
            id: "draft-line", type: "line", source: "draft-line",
            layout: { "line-join": "round", "line-cap": "round" },
            paint: { "line-color": "#ffeb3b", "line-width": 3 },
          },
          {
            id: "draft-points", type: "circle", source: "draft-points",
            paint: {
              "circle-radius": 6,
              "circle-color": "#ffffff",
              "circle-stroke-color": "#f57f17",
              "circle-stroke-width": 2,
            },
          },
        ],
      } as any,
      center: [-16.5, 14.7],
      zoom: 12,
    });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl(), "top-right");
    map.addControl(new maplibregl.ScaleControl(), "bottom-left");

    map.on("styledata", () => {
      if (map.getSource("parcels")) setMapReady(true);
    });

    map.on("click", "parcels-fill", (e) => {
      if (drawingRef.current) return;
      const id = e.features?.[0]?.properties?.id;
      if (id !== undefined && id !== null) setSelectedId(Number(id));
    });
    map.on("mouseenter", "parcels-fill", () => {
      if (!drawingRef.current) map.getCanvas().style.cursor = "pointer";
    });
    map.on("mouseleave", "parcels-fill", () => {
      if (!drawingRef.current) map.getCanvas().style.cursor = "";
    });

    map.on("mousemove", (e) => {
      if (!drawingRef.current || ptsRef.current.length === 0) return;
      if (
  compareRef.current &&
  wrapRef.current &&
  e.point.x < (splitRef.current / 100) * wrapRef.current.clientWidth
) {
  setHover((prev) => (prev ? null : prev));
  return;
}
      cursorRef.current = [e.lngLat.lng, e.lngLat.lat];
      refresh();
    });
    map.on("mouseout", () => {
      if (!drawingRef.current) return;
      cursorRef.current = null;
      refresh();
    });
    map.on("click", (e) => {
      if (!drawingRef.current) return;
      ptsRef.current.push([e.lngLat.lng, e.lngLat.lat]);
      refresh();
    });
    map.on("dblclick", (e) => {
      if (!drawingRef.current) return;
      e.preventDefault();
      ptsRef.current.pop();
      finishDrawing();
    });
// Infobulle : valeur de l'indice sous le curseur
map.on("mousemove", (e) => {
  const h = heatRef.current;
  if (!h || drawingRef.current) {
    setHover((prev) => (prev ? null : prev));
    return;
  }
  const [minLon, minLat, maxLon, maxLat] = h.bbox;
  const { lng, lat } = e.lngLat;
  const fx = (lng - minLon) / (maxLon - minLon);
  const fy = (mercY(maxLat) - mercY(lat)) / (mercY(maxLat) - mercY(minLat));
  if (fx < 0 || fx >= 1 || fy < 0 || fy >= 1) {
    setHover((prev) => (prev ? null : prev));
    return;
  }
  const w = h.data.width;
  const px = Math.floor(fx * w);
  const py = Math.floor(fy * h.data.height);
  const i = (py * w + px) * 4;
  const d = h.data.data;
  const value = d[i + 3] === 0 ? null : ((d[i] * 256 + d[i + 1]) / 65535) * 2 - 1;
  setHover({ x: e.point.x, y: e.point.y, value, index: h.index });
});
map.on("mouseout", () => setHover(null));
// Carte jumelle du comparateur : même caméra, seulement la carte de chaleur
const mapB = new maplibregl.Map({
  container: mapBContainer.current!,
  style: { version: 8, sources: {}, layers: [] } as any,
  center: [-16.5, 14.7],
  zoom: 12,
  interactive: false,
  attributionControl: false,
});
mapBRef.current = mapB;
const syncB = () =>
  mapB.jumpTo({
    center: map.getCenter(),
    zoom: map.getZoom(),
    bearing: map.getBearing(),
    pitch: map.getPitch(),
  });
map.on("move", syncB);
mapB.on("load", () => {
  syncB();
  applyHeatToB();
});
    return () => {
  mapB.remove();
  mapBRef.current = null;
  map.remove();
  mapRef.current = null;
};
  }, []);

  useEffect(() => {
    loadParcels();
  }, []);

  // Parcelles + cadre de la parcelle sélectionnée
  useEffect(() => {
    if (!mapReady) return;
    setSrc("parcels", fc(parcels.map((p) => feat(p.geometry, { id: p.id, selected: p.id === selectedId }))));
    const sel = parcels.find((p) => p.id === selectedId);
    if (sel) {
      const [minX, minY, maxX, maxY] = turf.bbox(feat(sel.geometry) as any);
      const padX = (maxX - minX) * 0.15 || 0.0005;
      const padY = (maxY - minY) * 0.15 || 0.0005;
      setSrc("focus-box", fc([turf.bboxPolygon([minX - padX, minY - padY, maxX + padX, maxY + padY])]));
    } else {
      setSrc("focus-box", fc([]));
    }
  }, [parcels, selectedId, mapReady]);

  // Changement de parcelle : on retire la carte de chaleur et on charge les résultats stockés
  useEffect(() => {
    hideHeat();
    setExpanded(false);
    if (selectedId === null) return;
    setSeriesLabel(parcels.find((p) => p.id === selectedId)?.name ?? "");
    setSeries([]);
    loadSeries(selectedId);
  }, [selectedId]);

  useEffect(() => {
  applyCompare(compare);
  const a = mapRef.current;
  const b = mapBRef.current;
  if (compare && a && b) {
    b.resize();
    b.jumpTo({ center: a.getCenter(), zoom: a.getZoom(), bearing: a.getBearing(), pitch: a.getPitch() });
  }
}, [compare, heatIndex]);

  // Période par défaut de la carte de chaleur : la plus récente assez dégagée
  useEffect(() => {
    if (heatPeriods.length === 0) {
      setHeatPeriod("");
      return;
    }
    const good = [...heatPeriods].reverse().find((p) => p.coverage >= 0.3) ?? heatPeriods[heatPeriods.length - 1];
    setHeatPeriod(good.from);
  }, [series]);

  // Fermer le graphe agrandi avec Échap
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);
  useEffect(() => {
  setWeather([]);
}, [series]);

  // ---------- Éléments d'interface réutilisables ----------
  const ramp = heatIndex === "off" ? null : RAMPS[heatIndex];
  const drawAreaText = areaHa !== null && (drawing || drawn) ? `${areaHa.toFixed(2)} ha` : "";

  const viewSwitch = (
    <div className="seg" role="group" aria-label="Indice affiché">
      <button aria-pressed={view === "both"} onClick={() => setView("both")}>
        NDVI + NDMI
      </button>
      <button aria-pressed={view === "ndvi"} onClick={() => setView("ndvi")}>
        <Sprout size={14} /> NDVI
      </button>
      <button aria-pressed={view === "ndmi"} onClick={() => setView("ndmi")}>
        <Droplets size={14} /> NDMI
      </button>
    </div>
  );

  // wide = true : chaque point garde au moins 56 px, avec défilement horizontal si besoin
 const renderChart = (height: number, wide: boolean) => (
  <div style={wide ? { overflowX: "auto", overflowY: "hidden", maxWidth: "100%", minWidth: 0 } : undefined}>
    <div
      style={{
        height,
        width: wide ? Math.min(Math.max(series.length * 40, 700), 12000) : undefined,
      }}
    >
      <ResponsiveContainer>
        <LineChart data={series} margin={{ top: 8, right: 16, left: 0, bottom: wide ? 16 : 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#dfe6e1" />
          <XAxis
            dataKey="date"
            tick={{ fontSize: wide ? 12 : 10 }}
            interval={wide ? 0 : "preserveEnd"}
            angle={wide ? -45 : 0}
            textAnchor={wide ? "end" : "middle"}
            height={wide ? 70 : 30}
          />
          <YAxis domain={[-0.2, 1]} tick={{ fontSize: 11 }} />
          <Tooltip formatter={(v: any) => (typeof v === "number" ? v.toFixed(2) : "—")} />
          <Legend verticalAlign="top" />
          {view !== "ndmi" && (
            <Line type="monotone" dataKey="ndvi" name="NDVI" stroke="#5ea53a" strokeWidth={2.5} dot={{ r: wide ? 3 : 2 }} connectNulls />
          )}
          {view !== "ndvi" && (
            <Line type="monotone" dataKey="ndmi" name="NDMI" stroke="#2f6fa8" strokeWidth={2.5} dot={{ r: wide ? 3 : 2 }} connectNulls />
          )}
        </LineChart>
      </ResponsiveContainer>
    </div>
  </div>
);

  const periodSection = (
    <div className="section">
      <h2>Période d'analyse</h2>
      <p className="hint">Sentinel-2 est disponible à partir de 2017 pour une série fiable.</p>
      <div className="row">
        <label className="field">
          Du
          <input className="input" type="date" min={MIN_DATE} max={today} value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="field">
          Au
          <input className="input" type="date" min={MIN_DATE} max={today} value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
      </div>
      <div className="chips">
        <button className="chip" onClick={() => { setFrom(monthsAgo(3)); setTo(today); }}>3 derniers mois</button>
        <button className="chip" onClick={() => { setFrom(monthsAgo(6)); setTo(today); }}>6 derniers mois</button>
        <button className="chip" onClick={() => { setFrom(monthsAgo(12)); setTo(today); }}>12 derniers mois</button>
      </div>
    </div>
  );

  // ---------- Interface ----------
  return (
    <div className="app">
      <div className="map-wrap" ref={wrapRef}>
        <div ref={mapContainer} className="map" />
        <div
  ref={mapBContainer}
  className="map"
  style={{
    zIndex: 2,
    pointerEvents: "none",
    visibility: compare && heatIndex !== "off" ? "visible" : "hidden",
    clipPath: `inset(0 0 0 ${split}%)`,
  }}
/>

{compare && heatIndex !== "off" && (
  <>
    <div className="compare-label" style={{ top: 58, left: 12 }}>
      {basemap === "satellite" ? "Image satellite" : "Plan"}
    </div>
    <div className="compare-label" style={{ top: 12, right: 60 }}>
      Carte de chaleur {heatIndex.toUpperCase()}
    </div>

    <div
      role="slider"
      aria-label="Comparer l'image réelle et la carte de chaleur"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(split)}
      tabIndex={0}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        draggingRef.current = true;
        updateSplit(e.clientX);
      }}
      onPointerMove={(e) => {
        if (draggingRef.current) updateSplit(e.clientX);
      }}
      onPointerUp={() => {
        draggingRef.current = false;
      }}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") setSplit((s) => Math.max(0, s - 2));
        if (e.key === "ArrowRight") setSplit((s) => Math.min(100, s + 2));
      }}
      style={{
        position: "absolute",
        top: 0,
        bottom: 0,
        left: `${split}%`,
        width: 28,
        marginLeft: -14,
        zIndex: 4,
        display: "flex",
        justifyContent: "center",
        cursor: "ew-resize",
        touchAction: "none",
      }}
    >
      <div style={{ width: 3, height: "100%", background: "#fff", boxShadow: "0 0 5px rgba(0,0,0,0.7)" }} />
      <div
        style={{
          position: "absolute",
          top: "50%",
          left: "50%",
          transform: "translate(-50%, -50%)",
          display: "grid",
          placeItems: "center",
          width: 38,
          height: 38,
          borderRadius: "50%",
          background: "#fff",
          boxShadow: "0 1px 6px rgba(0,0,0,0.5)",
          color: "#1f4d3a",
        }}
      >
        <MoveHorizontal size={20} />
      </div>
    </div>
  </>
)}
          {hover && (
  <div
    style={{
      position: "absolute",
      left: hover.x + 14,
      top: hover.y + 14,
      transform: hover.x > (mapContainer.current?.clientWidth ?? 0) - 280 ? "translateX(calc(-100% - 28px))" : undefined,
      zIndex: 5,
      pointerEvents: "none",
      padding: "6px 10px",
      borderRadius: 6,
      background: "rgba(20, 30, 25, 0.92)",
      color: "#fff",
      fontSize: 13,
      whiteSpace: "nowrap",
      boxShadow: "0 2px 8px rgba(0, 0, 0, 0.4)",
    }}
  >
    <strong>{hover.index.toUpperCase()}</strong>{" "}
    {hover.value === null ? (
      <span style={{ opacity: 0.8 }}>pas de donnée (nuage ou hors parcelle)</span>
    ) : (
      <>
        {hover.value.toFixed(3)}{" "}
        <span style={{ opacity: 0.75 }}>
          {hover.index === "ndvi" ? ndviText(hover.value) : ndmiText(hover.value)}
        </span>
      </>
    )}
  </div>
)}
        <div className="map-tools">
          <button aria-pressed={basemap === "satellite"} onClick={() => switchBasemap("satellite")}>
            <Satellite size={16} /> Satellite
          </button>
          <button aria-pressed={basemap === "osm"} onClick={() => switchBasemap("osm")}>
            <MapIcon size={16} /> Plan
          </button>
        </div>

        {drawing && (
          <div className="draw-hint">
            <Pencil size={16} />
            {nbPoints} point(s) posé(s). Double-clic pour terminer.
            {drawAreaText && <span className="area">{drawAreaText}</span>}
          </div>
        )}
      </div>

      <aside className="panel">
        <div className="panel-head">
          <div className="logo"><Leaf size={20} /></div>
          <div>
            <h1>CanneWatch</h1>
          </div>
        </div>

        <div className="tabs" role="tablist">
          <button className="tab" role="tab" aria-selected={tab === "parcelles"} onClick={() => setTab("parcelles")}>
            <Layers size={16} /> Parcelles <span className="count">{parcels.length}</span>
          </button>
          <button className="tab" role="tab" aria-selected={tab === "ajouter"} onClick={() => setTab("ajouter")}>
            <Plus size={16} /> Ajouter
          </button>
          <button className="tab" role="tab" aria-selected={tab === "analyse"} onClick={() => setTab("analyse")}>
            <TrendingUp size={16} /> Analyse
          </button>
        </div>

        <div className="panel-body">
          {error && (
            <div className="banner error">
              <span>{error}</span>
              <button onClick={() => setError(null)} aria-label="Fermer"><X size={16} /></button>
            </div>
          )}
          {info && (
            <div className="banner info">
              <span>{info}</span>
              <button onClick={() => setInfo(null)} aria-label="Fermer"><X size={16} /></button>
            </div>
          )}

          {/* ---------- Onglet Parcelles ---------- */}
          {tab === "parcelles" && (
            <>
              {periodSection}
              <div className="section">
                <div className="row between">
                  <h2>Parcelles enregistrées</h2>
                  <button className="btn icon small" onClick={loadParcels} title="Rafraîchir" aria-label="Rafraîchir">
                    <RefreshCw size={15} />
                  </button>
                </div>

                {parcels.length === 0 ? (
                  <div className="empty">
                    <MapPin size={26} />
                    <strong>Aucune parcelle pour l'instant</strong>
                    Dessine une zone ou importe un fichier pour commencer.
                    <div style={{ marginTop: 10 }}>
                      <button className="btn primary" onClick={() => setTab("ajouter")}>
                        <Plus size={16} /> Ajouter une parcelle
                      </button>
                    </div>
                  </div>
                ) : (
                  parcels.map((p) => (
                    <div
                      key={p.id}
                      className={`parcel${p.id === selectedId ? " active" : ""}`}
                      onClick={() => selectParcel(p)}
                    >
                      <div className="name">{p.name}</div>
                      <div className="meta">{Number(p.area_ha).toFixed(2)} ha</div>
                      <div className="actions" onClick={(e) => e.stopPropagation()}>
                        <button className="btn small" onClick={() => selectParcel(p)}>
                          <Crosshair size={15} /> Zoom
                        </button>
                        <button
                          className="btn small primary"
                          onClick={() => computeSaved(p.id)}
                          disabled={computingId !== null}
                        >
                          {computingId === p.id ? <Loader2 size={15} className="spin" /> : <Activity size={15} />}
                          Calculer
                        </button>
                        <button className="btn small" onClick={() => { selectParcel(p); setTab("analyse"); }}>
                          <TrendingUp size={15} /> Résultats
                        </button>
                        <button className="btn small icon danger" onClick={() => removeParcel(p.id)} title="Supprimer" aria-label="Supprimer">
                          <Trash2 size={15} />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {/* ---------- Onglet Ajouter ---------- */}
          {tab === "ajouter" && (
            <>
              {periodSection}

              <div className="section">
                <h2><Pencil size={17} /> Dessiner une zone</h2>
                <p className="hint">Zoome sur la parcelle, pose les sommets sur la carte, double-clique pour fermer.</p>
                <div className="row">
                  <button className="btn primary" onClick={startDrawing} disabled={drawing}>
                    <Pencil size={16} /> Dessiner
                  </button>
                  <button className="btn" onClick={finishDrawing} disabled={!drawing || nbPoints < 3}>
                    <Check size={16} /> Terminer
                  </button>
                  <button className="btn" onClick={undoPoint} disabled={!drawing || nbPoints === 0}>
                    <Undo2 size={16} /> Annuler point
                  </button>
                  <button className="btn" onClick={clearDrawing}>
                    <Trash2 size={16} /> Effacer
                  </button>
                </div>
                {drawAreaText && <p className="hint" style={{ marginTop: 8 }}>Surface : {drawAreaText}</p>}

                {drawn && (
                  <div className="card stack" style={{ marginTop: 10 }}>
                    <input
                      className="input"
                      placeholder="Nom de la parcelle"
                      value={saveName}
                      onChange={(e) => setSaveName(e.target.value)}
                    />
                    <div className="row">
                      <button className="btn primary" onClick={saveDrawn}>
                        <Save size={16} /> Enregistrer
                      </button>
                      <button className="btn" onClick={computeDrawn} disabled={loading}>
                        {loading ? <Loader2 size={16} className="spin" /> : <Activity size={16} />}
                        Calculer sans enregistrer
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="section">
                <h2><Upload size={17} /> Importer des zones</h2>
                <p className="hint">
                  Colle des coordonnées (une ligne par sommet, 3 minimum, séparateur décimal : le point)
                  ou charge un fichier GeoJSON, KML ou KMZ.
                </p>
                <div className="stack">
                  <input
                    className="input"
                    placeholder="Nom (optionnel)"
                    value={importName}
                    onChange={(e) => setImportName(e.target.value)}
                  />
                  <textarea
                    className="textarea"
                    placeholder={"-16.50,14.70\n-16.49,14.70\n-16.49,14.71\n-16.50,14.71"}
                    value={importText}
                    onChange={(e) => setImportText(e.target.value)}
                  />
                  <div className="row">
                    <label className="field" style={{ flexDirection: "row", alignItems: "center", flex: "none" }}>
                      Ordre
                      <select className="select" value={importOrder} onChange={(e) => setImportOrder(e.target.value as any)}>
                        <option value="lonlat">longitude, latitude</option>
                        <option value="latlon">latitude, longitude</option>
                      </select>
                    </label>
                    <label className="btn">
                      <FileUp size={16} /> Fichier
                      <input
                        type="file"
                        accept=".geojson,.json,.csv,.txt,.kml,.kmz"
                        style={{ display: "none" }}
                        onChange={(e) => {
                          onFile(e.target.files?.[0]);
                          e.target.value = "";
                        }}
                      />
                    </label>
                  </div>
                  <div>
                    <button className="btn primary" onClick={doImport} disabled={importing}>
                      {importing ? <Loader2 size={16} className="spin" /> : <Upload size={16} />}
                      Importer
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* ---------- Onglet Analyse ---------- */}
          {tab === "analyse" && (
            <>
              {series.length === 0 ? (
                <div className="empty">
                  <TrendingUp size={26} />
                  <strong>Pas encore de résultats</strong>
                  Sélectionne une parcelle dans l'onglet Parcelles, puis clique sur Calculer.
                </div>
              ) : (
                <>
                  <div className="section">
                    <h2>{seriesLabel || selected?.name}</h2>
                    {last && <p className="hint">Dernière mesure exploitable : {last.date}</p>}

                    {last && (
                      <div className="stats">
                        <div className="stat ndvi">
                          <div className="label"><Sprout size={15} /> NDVI</div>
                          <div className="value">{Number(last.ndvi).toFixed(2)}</div>
                          <div className="note">{ndviText(last.ndvi)}</div>
                        </div>
                        <div className="stat ndmi">
                          <div className="label"><Droplets size={15} /> NDMI</div>
                          <div className="value">{last.ndmi === null ? "—" : Number(last.ndmi).toFixed(2)}</div>
                          <div className="note">{last.ndmi === null ? "Pas de valeur" : ndmiText(last.ndmi)}</div>
                        </div>
                      </div>
                    )}

                    <div className="row between" style={{ margin: "8px 0" }}>
                      {viewSwitch}
                      <div className="row">
                        <button className="btn small" onClick={() => setExpanded(true)} title="Voir le graphe en grand">
                          <Maximize2 size={15} /> Agrandir
                        </button>
                        <button className="btn small" onClick={exportExcel} title="Télécharger les données du graphe">
                          <Download size={15} /> Excel
                        </button>
                      </div>
                    </div>

                    {renderChart(270, false)}

                    <p className="legend-note">
                    </p>
                  </div>
                      {/* Météo */}
<div className="section">
  <h2><CloudSun size={18} /> Météo de la zone</h2>
  <p className="hint">
    Température et humidité relative de l'air à 2 m, moyennes journalières au centre de la zone.
  </p>

  {weather.length === 0 ? (
    <button className="btn" onClick={loadWeather} disabled={weatherLoading}>
      {weatherLoading ? <Loader2 size={16} className="spin" /> : <Thermometer size={16} />}
      Charger la météo
    </button>
  ) : (
    <>
      <div className="seg" role="group" aria-label="Variable météo" style={{ marginBottom: 8 }}>
        <button aria-pressed={weatherView === "both"} onClick={() => setWeatherView("both")}>
          Les deux
        </button>
        <button aria-pressed={weatherView === "temp"} onClick={() => setWeatherView("temp")}>
          <Thermometer size={14} /> Température
        </button>
        <button aria-pressed={weatherView === "rh"} onClick={() => setWeatherView("rh")}>
          <Droplets size={14} /> Humidité
        </button>
      </div>

      <div style={{ height: 250 }}>
        <ResponsiveContainer>
          <LineChart data={weather} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#dfe6e1" />
            <XAxis dataKey="date" tick={{ fontSize: 10 }} minTickGap={40} />
            {weatherView !== "rh" && (
              <YAxis yAxisId="t" tick={{ fontSize: 11 }} unit="°" domain={["auto", "auto"]} />
            )}
            {weatherView !== "temp" && (
              <YAxis yAxisId="h" orientation={weatherView === "both" ? "right" : "left"} domain={[0, 100]} tick={{ fontSize: 11 }} unit="%" />
            )}
            <Tooltip formatter={(v: any) => (typeof v === "number" ? v.toFixed(1) : "—")} />
            <Legend verticalAlign="top" />
            {weatherView !== "rh" && (
              <Line yAxisId="t" type="monotone" dataKey="tmean" name="Température moy. (°C)" stroke="#d9622b" strokeWidth={2} dot={false} connectNulls />
            )}
            {weatherView !== "temp" && (
              <Line yAxisId="h" type="monotone" dataKey="rh" name="Humidité relative (%)" stroke="#2f9ea8" strokeWidth={2} dot={false} connectNulls />
            )}
          </LineChart>
        </ResponsiveContainer>
      </div>

      <p className="legend-note">
        Données de modèle (réanalyse ERA5 via Open-Meteo), pas de station de mesure. Mailles d'environ 10 à 25 km.
      </p>
    </>
  )}
</div>
                  {/* Carte de chaleur */}
                  <div className="section">
                    <h2><Flame size={18} /> Carte de chaleur</h2>
                    <p className="hint">
                      Colore chaque pixel de 10 m de la zone selon sa valeur. Le résultat s'affiche sur la carte.
                    </p>

                    {heatPeriods.length === 0 ? (
                      <p className="hint">Aucune période avec des pixels exploitables sur cette plage de dates.</p>
                    ) : (
                      <div className="stack">
                        <label className="field">
                          Image utilisée
                          <select
                            className="select"
                            value={heatPeriod}
                            onChange={(e) => {
                              setHeatPeriod(e.target.value);
                              if (heatIndex !== "off") showHeat(heatIndex, e.target.value);
                            }}
                          >
                            {heatPeriods.map((p) => (
                              <option key={p.from} value={p.from}>
                                {p.date} - {Math.round(p.coverage * 100)} % de pixels exploitables
                              </option>
                            ))}
                          </select>
                        </label>

                        <div className="row">
                          <button
                            className={`btn${heatIndex === "ndvi" ? " primary" : ""}`}
                            onClick={() => showHeat("ndvi")}
                            disabled={heatLoading}
                          >
                            {heatLoading && heatIndex !== "ndmi" ? <Loader2 size={16} className="spin" /> : <Sprout size={16} />}
                            NDVI
                          </button>
                          <button
                            className={`btn${heatIndex === "ndmi" ? " primary" : ""}`}
                            onClick={() => showHeat("ndmi")}
                            disabled={heatLoading}
                          >
                            <Droplets size={16} /> NDMI
                          </button>
                          <button className="btn" onClick={hideHeat} disabled={heatIndex === "off"}>
                            <EyeOff size={16} /> Masquer
                          </button>
                        </div>

                        {ramp && (
                          <div className="card">
                            <strong>{ramp.label}</strong>
                            <div className="legend-bar" style={{ background: ramp.css }} />
                            <div className="legend-scale">
                              <span>-1</span>
                              <span>0</span>
                              <span>1</span>
                            </div>
                            <div className="legend-scale">
                              <span>{ramp.low}</span>
                              <span>{ramp.high}</span>
                            </div>
                            <label className="field" style={{ marginTop: 10 }}>
                            {heatStats && (
  <div style={{ marginTop: 12 }}>
    <button className="btn small" onClick={() => setShowDist((s) => !s)}>
      <Layers size={15} /> {showDist ? "Masquer la répartition" : "Répartition des valeurs"}
    </button>

    {showDist && (
      <div style={{ marginTop: 10 }}>
        <p className="hint" style={{ margin: "0 0 6px" }}>
          Valeur moyenne : <strong>{heatStats.mean.toFixed(2)}</strong>
          <br />
          Surface exploitable : <strong>{heatStats.validHa.toFixed(2)} ha</strong>
          {heatStats.areaHa ? ` sur ${heatStats.areaHa.toFixed(2)} ha` : ""}
          {heatStats.areaHa ? ` (${Math.min(100, Math.round((heatStats.validHa / heatStats.areaHa) * 100))} %)` : ""}
          <br />
          Un pixel couvre environ {Math.round(heatStats.pixelM2)} m².
        </p>

        <div style={{ height: 220 }}>
          <ResponsiveContainer>
            <BarChart data={heatStats.bins} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#dfe6e1" vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 10 }} interval={0} angle={-40} textAnchor="end" height={55} />
              <YAxis tick={{ fontSize: 11 }} unit="%" />
              <Tooltip
                formatter={(v: any, _n: any, item: any) => [
                  `${Number(v).toFixed(1)} % (${item.payload.ha.toFixed(2)} ha)`,
                  "Surface",
                ]}
              />
              <Bar dataKey="pct" radius={[3, 3, 0, 0]}>
                {heatStats.bins.map((b, i) => (
                  <Cell key={i} fill={b.color} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>

        <table style={{ width: "100%", fontSize: 12.5, borderCollapse: "collapse", marginTop: 6 }}>
          <thead>
            <tr style={{ textAlign: "left", color: "#5b6b63" }}>
              <th style={{ padding: "3px 0" }}>Classe</th>
              <th style={{ textAlign: "right" }}>Surface</th>
              <th style={{ textAlign: "right" }}>Part</th>
            </tr>
          </thead>
          <tbody>
            {heatStats.bins.map((b, i) => (
              <tr key={i} style={{ borderTop: "1px solid #eef2ee" }}>
                <td style={{ padding: "3px 0" }}>
                  <span
                    style={{
                      display: "inline-block",
                      width: 12,
                      height: 12,
                      borderRadius: 3,
                      background: b.color,
                      marginRight: 8,
                      verticalAlign: "middle",
                    }}
                  />
                  {b.label}
                </td>
                <td style={{ textAlign: "right" }}>{b.ha.toFixed(2)} ha</td>
                <td style={{ textAlign: "right" }}>{b.pct.toFixed(1)} %</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}
  </div>
)}
                              Opacité
                              <label className="switch">
  <input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} />
  <span className="track" />
  <span>Comparer avec l'image réelle</span>
</label>
                              <input
                                type="range"
                                min={0.2}
                                max={1}
                                step={0.05}
                                value={heatOpacity}
                                onChange={(e) => changeOpacity(Number(e.target.value))}
                              />
                            </label>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </aside>

    {/* ---------- Graphe agrandi ---------- */}
{expanded && series.length > 0 && (
  <div
    onClick={() => setExpanded(false)}
    style={{
      position: "fixed",
      inset: 0,
      zIndex: 1000,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: 16,
      background: "rgba(10, 25, 18, 0.6)",
    }}
  >
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Graphe agrandi"
      onClick={(e) => e.stopPropagation()}
      style={{
        position: "relative",
        width: "min(1250px, 100%)",
        minWidth: 0,
        overflow: "hidden",
        padding: "40px 20px 16px",
        borderRadius: 10,
        background: "#fff",
        boxShadow: "0 12px 40px rgba(0, 0, 0, 0.35)",
      }}
    >
      <button
        className="btn small icon"
        onClick={() => setExpanded(false)}
        aria-label="Fermer"
        title="Fermer (Échap)"
        style={{ position: "absolute", top: 8, right: 8 }}
      >
        <X size={16} />
      </button>

      {renderChart(Math.round(window.innerHeight * 0.65), true)}
    </div>
  </div>
)}
    </div>
  );
}