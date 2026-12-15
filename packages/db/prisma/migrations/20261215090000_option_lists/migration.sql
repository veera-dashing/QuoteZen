-- Feedback #71: drop-down lists maintained by admins (Reference data -> Drop-down lists).
CREATE TABLE "option_lists" (
    "id" BIGSERIAL NOT NULL,
    "list_key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 100,
    "deprecated" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "option_lists_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "option_lists_list_key_value_key" ON "option_lists"("list_key", "value");

-- Starting values: what the wizard offered before, plus Seen's Account Exec names (#5) and the new
-- service / module types (#72). Admins can rename, reorder, hide or add from here.
INSERT INTO "option_lists" ("list_key", "value", "label", "sort_order") VALUES
  ('account_exec', 'Renee Petale', 'Renee Petale', 10),
  ('account_exec', 'Travis Woods', 'Travis Woods', 20),
  ('account_exec', 'Paula Campbell', 'Paula Campbell', 30),
  ('account_exec', 'Michael Jayaranjan', 'Michael Jayaranjan', 40),
  ('service_type', 'either', 'Either', 10),
  ('service_type', 'front', 'Front', 20),
  ('service_type', 'rear', 'Rear', 30),
  ('service_type', 'Hanging front', 'Hanging front', 40),
  ('service_type', 'Hanging rear', 'Hanging rear', 50),
  ('service_type', 'Front stick', 'Front stick', 60),
  ('service_type', 'Rear stick', 'Rear stick', 70),
  ('module_type', 'any', 'Any', 10),
  ('module_type', 'smd', 'Standard (SMD)', 20),
  ('module_type', 'gob', 'GOB', 30),
  ('module_type', 'cob', 'COB', 40),
  ('module_type', 'transparent', 'Transparent', 50),
  ('media_player_supply', 'Seen', 'Seen', 10),
  ('media_player_supply', 'Client-supplied', 'Client-supplied', 20),
  ('media_player_supply', 'Mandated', 'Mandated', 30),
  ('airside_landside', 'Airside', 'Airside', 10),
  ('airside_landside', 'Landside', 'Landside', 20),
  ('airside_landside', 'N/A', 'N/A', 30),
  ('run_time', 'Business hours (16/7)', 'Business hours (16/7)', 10),
  ('run_time', '24/7', '24/7', 20),
  ('run_time', 'Always on (24/7)', 'Always on (24/7)', 30),
  ('lcd_brand', 'Samsung', 'Samsung', 10),
  ('lcd_brand', 'Philips', 'Philips', 20),
  ('lcd_brand', 'Hisense', 'Hisense', 30),
  ('lcd_brand', 'LG', 'LG', 40),
  ('lcd_brand', 'Other', 'Other', 50),
  ('led_brightness', '0-1000', 'Up to 1,000 nits (indoor)', 10),
  ('led_brightness', '1000-2500', '1,000 – 2,500 nits', 20),
  ('led_brightness', '2500-4000', '2,500 – 4,000 nits', 30),
  ('led_brightness', '4000-6000', '4,000 – 6,000 nits (outdoor)', 40),
  ('led_brightness', '6000-', '6,000+ nits (direct sun)', 50),
  ('lcd_brightness', '0-500', 'Up to 500 nits', 10),
  ('lcd_brightness', '500-700', '500 – 700 nits', 20),
  ('lcd_brightness', '700-1500', '700 – 1,500 nits', 30),
  ('lcd_brightness', '1500-2500', '1,500 – 2,500 nits (high bright)', 40),
  ('lcd_brightness', '2500-', '2,500+ nits (direct sun)', 50);
