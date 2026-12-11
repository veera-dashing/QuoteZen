-- Feedback #46 / #22 / #50: keep the requirements an LED screen was chosen with (service type,
-- module type, cut cabinets) so re-editing the screen does not reset them.
ALTER TABLE "quote_led_screens"
  ADD COLUMN "service_type" TEXT,
  ADD COLUMN "module_type" TEXT,
  ADD COLUMN "allow_cut_cabinets" BOOLEAN;
