import fastifyStatic from "@fastify/static";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { z } from "zod";
import { getIndices, snapToGrid } from "./sentinel.js";
import { getHeatmap } from "./heatmap.js";
import { pool, initDb, insertParcel } from "./db.js";
import { parseCoords, geojsonToPolygons } from "./geo.js";

const app = Fastify({ logger: true, bodyLimit: 10 * 1024 * 1024 });
// Protection : mot de passe demandé par le navigateur (HTTP Basic), sauf sur /health
const appUser = process.env.APP_USER ?? "demo";
const appPassword = process.env.APP_PASSWORD;
if (appPassword) {
  app.addHook("onRequest", async (req, reply) => {
    if (req.url === "/health") return;
    const [scheme, b64] = (req.headers.authorization ?? "").split(" ");
    const decoded = Buffer.from(b64 ?? "", "base64").toString();
    const i = decoded.indexOf(":");
    const ok = scheme === "Basic" && i > 0 && decoded.slice(0, i) === appUser && decoded.slice(i + 1) === appPassword;
    if (!ok) {
      return reply
        .header("WWW-Authenticate", 'Basic realm="canneWatch"')
        .code(401)
        .send("Authentification requise");
    }
  });
}
await app.register(cors, {
  origin: process.env.CORS_ORIGIN ?? "http://localhost:5173",
  methods: ["GET", "POST", "DELETE"],
});
await initDb();

const polygonSchema = z.object({
  type: z.literal("Polygon"),
  coordinates: z.array(z.array(z.array(z.number()))),
});
const rangeSchema = z.object({ from: z.string(), to: z.string() });

// Message adapté quand Copernicus est en panne
const sentinelError = (e: unknown, fallback: string) => {
  const msg = (e as Error)?.message ?? "";
  return msg.includes("503") || msg.includes("504")
    ? "Le service Copernicus est momentanément indisponible. Réessaie dans quelques minutes."
    : fallback;
};

// ---------- Santé ----------
app.get("/health", async () => ({ ok: true }));

// ---------- Calcul direct sans enregistrer (zone dessinée) ----------
app.post("/indices", async (req, reply) => {
  const parsed = z.object({ geometry: polygonSchema }).merge(rangeSchema).safeParse(req.body);
  if (!parsed.success) return reply.code(400).send(parsed.error.flatten());
  try {
    const series = await getIndices(parsed.data.geometry, parsed.data.from, parsed.data.to);
    return { series };
  } catch (e) {
    req.log.error(e);
    return reply.code(502).send({ error: sentinelError(e, "Erreur Sentinel Hub") });
  }
});

// ---------- Carte de chaleur NDVI / NDMI (avec mémoire des 30 dernières) ----------
const heatCache = new Map<string, any>();

app.post("/heatmap", async (req, reply) => {
  const parsed = z
    .object({
      geometry: polygonSchema,
      index: z.enum(["ndvi", "ndmi"]),
      from: z.string(),
      to: z.string(),
    })
    .safeParse(req.body);
  if (!parsed.success) return reply.code(400).send(parsed.error.flatten());
  try {
    const key = JSON.stringify([
      parsed.data.geometry,
      parsed.data.index,
      parsed.data.from,
      parsed.data.to,
    ]);
    const cached = heatCache.get(key);
    if (cached) return cached;

    const result = await getHeatmap(
      parsed.data.geometry,
      parsed.data.index,
      parsed.data.from,
      parsed.data.to
    );
    heatCache.set(key, result);
    if (heatCache.size > 30) heatCache.delete(heatCache.keys().next().value as string);
    return result;
  } catch (e) {
    req.log.error(e);
    return reply.code(502).send({ error: sentinelError(e, "Erreur Sentinel Hub (carte de chaleur)") });
  }
});

// ---------- Parcelles ----------
app.get("/parcels", async () => {
  const { rows } = await pool.query(
    `SELECT id, name, area_ha, created_at, ST_AsGeoJSON(geom)::json AS geometry
     FROM parcels ORDER BY id DESC`
  );
  return { parcels: rows };
});

app.post("/parcels", async (req, reply) => {
  const parsed = z.object({ name: z.string().min(1), geometry: polygonSchema }).safeParse(req.body);
  if (!parsed.success) return reply.code(400).send(parsed.error.flatten());
  try {
    return await insertParcel(parsed.data.name, parsed.data.geometry.coordinates);
  } catch (e: any) {
    return reply.code(400).send({ error: e.message });
  }
});

app.post("/parcels/import", async (req, reply) => {
  const parsed = z
    .object({
      name: z.string().optional(),
      format: z.enum(["coords", "geojson"]),
      order: z.enum(["lonlat", "latlon"]).default("lonlat"),
      data: z.string().min(1),
    })
    .safeParse(req.body);
  if (!parsed.success) return reply.code(400).send(parsed.error.flatten());
  const { name, format, order, data } = parsed.data;

  try {
    const polys =
      format === "coords"
        ? [{ name, coordinates: [parseCoords(data, order)] }]
        : geojsonToPolygons(JSON.parse(data));
    if (polys.length === 0) throw new Error("Aucun polygone trouvé dans les données.");
    if (polys.length > 200) throw new Error("Maximum 200 polygones par import.");

    const created = [];
    for (let i = 0; i < polys.length; i++) {
      const p = polys[i];
      created.push(await insertParcel(p.name ?? name ?? `Parcelle ${i + 1}`, p.coordinates));
    }
    return { created };
  } catch (e: any) {
    return reply.code(400).send({ error: e.message });
  }
});

app.delete("/parcels/:id", async (req) => {
  const id = Number((req.params as any).id);
  await pool.query("DELETE FROM parcels WHERE id = $1", [id]);
  return { ok: true };
});

// ---------- Calcul incrémental d'une parcelle enregistrée ----------
app.post("/parcels/:id/compute", async (req, reply) => {
  const id = Number((req.params as any).id);
  const parsed = rangeSchema.safeParse(req.body);
  if (!parsed.success) return reply.code(400).send(parsed.error.flatten());
  const { from, to } = parsed.data;

  const { rows } = await pool.query(
    "SELECT ST_AsGeoJSON(geom)::json AS geometry FROM parcels WHERE id = $1",
    [id]
  );
  if (!rows[0]) return reply.code(404).send({ error: "Parcelle introuvable" });

  const DAY = 86400000;
  const STEP = 5 * DAY;
  const gridFrom = snapToGrid(from);
  const startT = Date.parse(`${gridFrom}T00:00:00Z`);
  const endT = Date.parse(`${to}T23:59:59Z`);
  const freshLimit = Date.now() - 20 * DAY; // les 20 derniers jours sont toujours recalculés

  const readStored = async () =>
    (
      await pool.query(
        `SELECT period_from AS "from", period_to AS "to", ndvi, ndmi, coverage
         FROM index_series
         WHERE parcel_id = $1 AND period_from >= $2::timestamptz AND period_from <= $3::timestamptz
         ORDER BY period_from`,
        [id, `${gridFrom}T00:00:00Z`, `${to}T23:59:59Z`]
      )
    ).rows;

  const stored = await readStored();
  const have = new Set(stored.map((r) => new Date(r.from).toISOString().slice(0, 10)));

  // Première période complète qui manque (ou trop récente pour être définitive)
  let firstMissing: number | null = null;
  for (let t = startT; t + STEP <= endT; t += STEP) {
    if (!have.has(new Date(t).toISOString().slice(0, 10)) || t >= freshLimit) {
      firstMissing = t;
      break;
    }
  }

  // Tout est déjà en base : aucun appel à Copernicus
  if (firstMissing === null) {
    return { count: stored.length, fetched: 0, series: stored };
  }

  const fetchFrom = new Date(firstMissing).toISOString().slice(0, 10);
  try {
    const fresh = await getIndices(rows[0].geometry, fetchFrom, to);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `DELETE FROM index_series
         WHERE parcel_id = $1 AND period_from >= $2::timestamptz AND period_from <= $3::timestamptz`,
        [id, `${fetchFrom}T00:00:00Z`, `${to}T23:59:59Z`]
      );
      for (const p of fresh) {
        await client.query(
          `INSERT INTO index_series (parcel_id, period_from, period_to, ndvi, ndmi, coverage)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (parcel_id, period_from) DO UPDATE
           SET period_to = EXCLUDED.period_to, ndvi = EXCLUDED.ndvi,
               ndmi = EXCLUDED.ndmi, coverage = EXCLUDED.coverage`,
          [id, p.from, p.to, p.ndvi, p.ndmi, p.coverage]
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
    const all = await readStored();
    return { count: all.length, fetched: fresh.length, series: all };
  } catch (e) {
    req.log.error(e);
    // Copernicus en panne mais des résultats existent : on les affiche quand même
    if (stored.length > 0) {
      return {
        count: stored.length,
        fetched: 0,
        series: stored,
        warning:
          "Copernicus est indisponible : les résultats déjà enregistrés sont affichés, la mise à jour n'a pas pu être faite.",
      };
    }
    return reply.code(502).send({ error: sentinelError(e, "Erreur Sentinel Hub ou base de données") });
  }
});

// ---------- Résultats déjà stockés ----------
app.get("/parcels/:id/series", async (req) => {
  const id = Number((req.params as any).id);
  const { rows } = await pool.query(
    `SELECT period_from AS "from", period_to AS "to", ndvi, ndmi, coverage
     FROM index_series WHERE parcel_id = $1 ORDER BY period_from`,
    [id]
  );
  return { series: rows };
});

// Sert le site web compilé (apps/web/dist)
const here = path.dirname(fileURLToPath(import.meta.url));
await app.register(fastifyStatic, { root: path.resolve(here, "../../web/dist") });

await app.listen({ port: Number(process.env.PORT ?? 3001), host: "0.0.0.0" });