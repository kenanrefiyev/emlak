-- Price sorting across currencies: the rent in US dollars at the stored rates.
ALTER TABLE "listings" ADD COLUMN "sort_price" DOUBLE PRECISION;

UPDATE "listings" l SET "sort_price" = l."monthly_rent" / r."per_usd"
FROM "exchange_rates" r
WHERE r."currency" = l."currency" AND r."per_usd" > 0;
