// Lit des lignes "lon,lat" (ou "lat,lon") et renvoie un anneau fermé.
// Séparateurs acceptés : virgule, point-virgule, espace, tabulation.
// Le séparateur décimal doit être le point (14.70 et non 14,70).
export function parseCoords(text: string, order: "lonlat" | "latlon"): number[][] {
  const pts: number[][] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const nums = line.split(/[,;\s]+/).filter(Boolean).map(Number);
    if (nums.length < 2 || nums.slice(0, 2).some(Number.isNaN)) {
      if (pts.length === 0) continue; // ligne d'en-tête ignorée
      throw new Error(`Ligne invalide : "${line}"`);
    }
    const [a, b] = nums;
    const [lon, lat] = order === "lonlat" ? [a, b] : [b, a];
    if (lon < -180 || lon > 180 || lat < -90 || lat > 90) {
      throw new Error(`Coordonnées hors limites : "${line}" (ordre lon/lat correct ?)`);
    }
    pts.push([lon, lat]);
  }
  if (pts.length >= 2) {
    const f = pts[0], l = pts[pts.length - 1];
    if (f[0] !== l[0] || f[1] !== l[1]) pts.push([f[0], f[1]]);
  }
  if (pts.length < 4) throw new Error("Il faut au moins 3 points distincts.");
  return pts;
}

// Extrait tous les polygones d'un GeoJSON (Polygon, MultiPolygon, Feature, FeatureCollection).
export function geojsonToPolygons(obj: any): { name?: string; coordinates: number[][][] }[] {
  const out: { name?: string; coordinates: number[][][] }[] = [];
  const handle = (g: any, props: any) => {
    if (!g) return;
    if (g.type === "Polygon") {
      out.push({ name: props?.name, coordinates: g.coordinates });
    } else if (g.type === "MultiPolygon") {
      g.coordinates.forEach((c: number[][][], i: number) =>
        out.push({ name: props?.name ? `${props.name} (${i + 1})` : undefined, coordinates: c })
      );
    } else if (g.type === "GeometryCollection") {
      g.geometries.forEach((x: any) => handle(x, props));
    }
  };
  if (obj?.type === "FeatureCollection") obj.features.forEach((f: any) => handle(f.geometry, f.properties));
  else if (obj?.type === "Feature") handle(obj.geometry, obj.properties);
  else handle(obj, {});
  return out;
}