-- Feedback #6 + #37: airside/landside and per-side space around the screen, per screen.
ALTER TABLE "quote_led_screens"
  ADD COLUMN "space_top_mm" INTEGER,
  ADD COLUMN "space_bottom_mm" INTEGER,
  ADD COLUMN "space_left_mm" INTEGER,
  ADD COLUMN "space_right_mm" INTEGER,
  ADD COLUMN "airside_landside" TEXT;

ALTER TABLE "quote_lcd_screens"
  ADD COLUMN "space_top_mm" INTEGER,
  ADD COLUMN "space_bottom_mm" INTEGER,
  ADD COLUMN "space_left_mm" INTEGER,
  ADD COLUMN "space_right_mm" INTEGER,
  ADD COLUMN "airside_landside" TEXT;

-- Copy the existing quote-level value onto each of the quote's screens.
UPDATE "quote_led_screens" s SET "airside_landside" = q."airside_landside"
  FROM "quotes" q WHERE s."quote_id" = q."id" AND q."airside_landside" IS NOT NULL;
UPDATE "quote_lcd_screens" s SET "airside_landside" = q."airside_landside"
  FROM "quotes" q WHERE s."quote_id" = q."id" AND q."airside_landside" IS NOT NULL;
