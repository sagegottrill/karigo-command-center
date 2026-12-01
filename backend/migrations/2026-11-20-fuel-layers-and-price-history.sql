-- TANK PRICE LAYERS + PRICE-CHANGE HISTORY (20 Nov 2026)
--
-- Run once against the live database before the matching API build restarts:
--   psql "$DATABASE_URL" -f 2026-11-20-fuel-layers-and-price-history.sql
--
-- Safe to re-run: every statement is IF NOT EXISTS / guarded.

CREATE TABLE IF NOT EXISTS "FuelPriceHistory" (
  "id"            TEXT NOT NULL,
  "fuelType"      TEXT NOT NULL,
  "pricePerLitre" DOUBLE PRECISION NOT NULL,
  "previousPrice" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "changedBy"     TEXT NOT NULL,
  "source"        TEXT NOT NULL DEFAULT 'price-list',
  "reference"     TEXT,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FuelPriceHistory_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "FuelPriceHistory_fuelType_createdAt_idx"
  ON "FuelPriceHistory" ("fuelType", "createdAt");

CREATE TABLE IF NOT EXISTS "FuelTankLayer" (
  "id"              TEXT NOT NULL,
  "fuelType"        TEXT NOT NULL,
  "reference"       TEXT,
  "litres"          DOUBLE PRECISION NOT NULL,
  "litresRemaining" DOUBLE PRECISION NOT NULL,
  "unitCost"        DOUBLE PRECISION NOT NULL,
  "receivedAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FuelTankLayer_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "FuelTankLayer_fuelType_receivedAt_idx"
  ON "FuelTankLayer" ("fuelType", "receivedAt");

-- BACKFILL THE LAYERS THE TANK IS ACTUALLY HOLDING.
-- The tank's book quantity is covered by the NEWEST priced deliveries (the
-- oldest ones have already been poured), so the window runs newest-first and
-- the boundary delivery keeps only the part that is still in the tank. If the
-- book quantity exceeds everything ever delivered, every delivery is layered
-- in full and the remainder falls back to the blend at pour time.
INSERT INTO "FuelTankLayer" ("id", "fuelType", "reference", "litres", "litresRemaining", "unitCost", "receivedAt", "createdAt")
SELECT
  'layer-' || md5(o."id"),
  o."fuelType",
  o."reference",
  o."quantity",
  LEAST(o."quantity", GREATEST(0, o."tankQty" - (o."cumFromNewest" - o."quantity"))),
  o."unitCost",
  o."createdAt",
  CURRENT_TIMESTAMP
FROM (
  SELECT
    r."id", r."fuelType", r."reference", r."quantity", r."unitCost", r."createdAt",
    SUM(r."quantity") OVER (PARTITION BY r."fuelType" ORDER BY r."createdAt" DESC) AS "cumFromNewest",
    COALESCE((SELECT s."quantity" FROM "LubricantStock" s WHERE s."fuelType" = r."fuelType"), 0) AS "tankQty"
  FROM "LubricantRestock" r
  WHERE r."unitCost" IS NOT NULL AND r."unitCost" > 0
) o
WHERE o."tankQty" > 0
  AND o."tankQty" > o."cumFromNewest" - o."quantity"
  AND LEAST(o."quantity", GREATEST(0, o."tankQty" - (o."cumFromNewest" - o."quantity"))) > 0
  AND NOT EXISTS (
    SELECT 1 FROM "FuelTankLayer" l WHERE l."id" = 'layer-' || md5(o."id")
  );

-- A FIRST HISTORY ROW PER FUEL so the screen is not blank on day one: the
-- price list as it stands now, entered as the starting point.
INSERT INTO "FuelPriceHistory" ("id", "fuelType", "pricePerLitre", "previousPrice", "changedBy", "source", "reference", "createdAt")
SELECT
  'history-' || md5(f."id"),
  f."fuelType",
  f."pricePerLitre",
  0,
  f."updatedBy",
  'price-list',
  NULL,
  f."createdAt"
FROM "FuelPrice" f
WHERE f."pricePerLitre" > 0
  AND NOT EXISTS (
    SELECT 1 FROM "FuelPriceHistory" h WHERE h."id" = 'history-' || md5(f."id")
  );
