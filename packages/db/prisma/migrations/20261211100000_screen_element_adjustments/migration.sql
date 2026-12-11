-- Feedback #44: fixed $ adjustments on one element of a screen's price (e.g. metalwork -500).
ALTER TABLE "quote_led_screens" ADD COLUMN "element_adjustments" JSONB;
ALTER TABLE "quote_lcd_screens" ADD COLUMN "element_adjustments" JSONB;
