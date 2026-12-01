-- Remove the two Gas rows written by the smoke test (450 -> 451 -> 450).
DELETE FROM "FuelPriceHistory"
WHERE "fuelType" = 'Gas'
  AND "source" = 'price-list'
  AND "createdAt" > NOW() - INTERVAL '20 minutes';

SELECT "fuelType", "quantity" FROM "LubricantStock" ORDER BY "fuelType";
SELECT "fuelType", SUM("litresRemaining") AS layered FROM "FuelTankLayer" GROUP BY "fuelType" ORDER BY "fuelType";
SELECT "fuelType", "previousPrice", "pricePerLitre", "source" FROM "FuelPriceHistory" ORDER BY "createdAt" DESC;
