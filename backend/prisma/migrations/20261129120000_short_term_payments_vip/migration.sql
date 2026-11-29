-- CreateEnum
CREATE TYPE "RentalType" AS ENUM ('LONG_TERM', 'SHORT_TERM');

-- CreateEnum
CREATE TYPE "ListingFeeStatus" AS ENUM ('FREE', 'PACKAGE', 'UNPAID', 'PAID');

-- CreateEnum
CREATE TYPE "PaymentPurpose" AS ENUM ('LISTING_FEE', 'VIP');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('PENDING', 'PAID', 'FAILED', 'CANCELLED', 'REFUNDED');

-- AlterEnum
ALTER TYPE "FeaturedSource" ADD VALUE 'PAID';

-- AlterTable
ALTER TABLE "featured_listings" ADD COLUMN     "payment_id" TEXT;

-- AlterTable
ALTER TABLE "listings" ADD COLUMN     "fee_status" "ListingFeeStatus",
ADD COLUMN     "rental_days" INTEGER,
ADD COLUMN     "rental_type" "RentalType" NOT NULL DEFAULT 'LONG_TERM';

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "free_listings_used" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "payments" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "listing_id" TEXT,
    "purpose" "PaymentPurpose" NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'AZN',
    "status" "PaymentStatus" NOT NULL DEFAULT 'PENDING',
    "vip_days" INTEGER,
    "provider" TEXT NOT NULL DEFAULT 'manual',
    "provider_ref" TEXT,
    "note" TEXT,
    "confirmed_by_id" TEXT,
    "paid_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payments_provider_ref_key" ON "payments"("provider_ref");

-- CreateIndex
CREATE INDEX "payments_user_id_created_at_idx" ON "payments"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "payments_status_created_at_idx" ON "payments"("status", "created_at");

-- CreateIndex
CREATE INDEX "payments_listing_id_purpose_status_idx" ON "payments"("listing_id", "purpose", "status");

-- CreateIndex
CREATE UNIQUE INDEX "featured_listings_payment_id_key" ON "featured_listings"("payment_id");

-- CreateIndex
CREATE INDEX "listings_rental_type_status_idx" ON "listings"("rental_type", "status");

-- AddForeignKey
ALTER TABLE "featured_listings" ADD CONSTRAINT "featured_listings_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "listings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "payments_confirmed_by_id_fkey" FOREIGN KEY ("confirmed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- At most one open payment per listing and purpose: a double click or two
-- tabs can never create two charges for the same thing.
CREATE UNIQUE INDEX "payments_one_pending_per_listing_purpose"
  ON "payments"("listing_id", "purpose") WHERE "status" = 'PENDING' AND "listing_id" IS NOT NULL;

-- A short-term listing names its stay (1, 3 or 5 days); a long-term one never does.
ALTER TABLE "listings" ADD CONSTRAINT "listings_rental_days_check"
  CHECK (("rental_type" = 'SHORT_TERM' AND "rental_days" IN (1, 3, 5)) OR ("rental_type" = 'LONG_TERM' AND "rental_days" IS NULL));

-- Existing data: every listing that was ever submitted was published under the
-- old rules, so it is grandfathered as free and counts toward its owner's
-- free allowance. Drafts are decided when they are first submitted.
UPDATE "listings" SET "fee_status" = 'FREE' WHERE "status" <> 'DRAFT';
UPDATE "users" u SET "free_listings_used" = c.n
  FROM (SELECT "owner_id", COUNT(*)::int AS n FROM "listings" WHERE "status" <> 'DRAFT' GROUP BY "owner_id") c
  WHERE u."id" = c."owner_id";
