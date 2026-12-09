-- AlterTable
ALTER TABLE "quotes" ADD COLUMN "site_postcode" TEXT;

-- CreateTable
CREATE TABLE "regional_uplifts" (
    "id" BIGSERIAL NOT NULL,
    "postcode" TEXT NOT NULL,
    "locality" TEXT,
    "state" TEXT,
    "hourly_uplift" DECIMAL(12,2) NOT NULL,
    "note" TEXT,
    "deprecated" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "regional_uplifts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "regional_uplifts_postcode_key" ON "regional_uplifts"("postcode");
