-- Service packages (Web lab 6), the expand step: everything here is compatible with the previous
-- version of the server, which neither reads nor writes what is added.

CREATE TABLE feature_flag (
  name       text PRIMARY KEY,
  enabled    boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO feature_flag (name, enabled) VALUES ('service_packages', false);

CREATE TABLE service_package (
  id          text PRIMARY KEY,
  hotel_id    text NOT NULL REFERENCES hotel (id),
  name        text NOT NULL,
  -- minor units of the currency of the hotel
  price_minor bigint NOT NULL CHECK (price_minor > 0),
  per_night   boolean NOT NULL,
  UNIQUE (hotel_id, name)
);
INSERT INTO service_package (id, hotel_id, name, price_minor, per_night) VALUES
  ('sp-kyiv-breakfast',   'h-kyiv',   'Сніданок',  25000, true),
  ('sp-kyiv-transfer',    'h-kyiv',   'Трансфер',  60000, false),
  ('sp-lisbon-breakfast', 'h-lisbon', 'Breakfast',  1200, true),
  ('sp-lisbon-transfer',  'h-lisbon', 'Transfer',   3500, false);

-- the price of the packages inside total_minor. Nullable without a default: the previous version
-- writes NULL, the new one a number, and the old rows are filled in batches
ALTER TABLE booking ADD COLUMN services_minor bigint CHECK (services_minor >= 0);
CREATE INDEX booking_services_unfilled ON booking (id) WHERE services_minor IS NULL;

CREATE TABLE booking_package (
  booking_id   uuid NOT NULL REFERENCES booking (id),
  package_id   text NOT NULL REFERENCES service_package (id),
  -- the price of the whole stay at the moment of booking
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  PRIMARY KEY (booking_id, package_id)
);
