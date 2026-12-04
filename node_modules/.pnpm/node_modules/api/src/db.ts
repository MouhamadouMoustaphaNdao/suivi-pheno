import pg from "pg";

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const schema = `
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS parcels (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  geom geometry(Polygon, 4326) NOT NULL,
  area_ha DOUBLE PRECISION,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS parcels_geom_idx ON parcels USING GIST (geom);

CREATE TABLE IF NOT EXISTS index_series (
  parcel_id INT NOT NULL REFERENCES parcels(id) ON DELETE CASCADE,
  period_from TIMESTAMPTZ NOT NULL,
  period_to TIMESTAMPTZ NOT NULL,
  ndvi DOUBLE PRECISION,
  ndmi DOUBLE PRECISION,
  coverage DOUBLE PRECISION,
  PRIMARY KEY (parcel_id, period_from)
);
`;

export async function initDb() {
  await pool.query(schema);
}

// Enregistre un polygone (coordonnées GeoJSON, WGS84). Refuse les géométries invalides.
export async function insertParcel(name: string, coordinates: number[][][]) {
  const geojson = JSON.stringify({ type: "Polygon", coordinates });
  const { rows } = await pool.query(
    `WITH g AS (
       SELECT ST_Force2D(ST_SetSRID(ST_GeomFromGeoJSON($2::text), 4326)) AS geom
     )
     INSERT INTO parcels (name, geom, area_ha)
     SELECT $1::text, geom, ST_Area(geom::geography) / 10000 FROM g
     WHERE ST_IsValid(geom)
     RETURNING id, name, area_ha`,
    [name, geojson]
  );
  if (!rows[0]) throw new Error("Polygone invalide (côtés qui se croisent ?)");
  return rows[0];
}