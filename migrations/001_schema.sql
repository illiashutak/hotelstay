-- HotelStay: hotels, sellable nights and bookings of the site.
-- Money is kept in integer minor units with the currency of the hotel.

CREATE TABLE app_user (
  id    text PRIMARY KEY,
  login text NOT NULL UNIQUE,
  name  text NOT NULL,
  role  text NOT NULL CHECK (role IN ('user', 'staff'))
);

CREATE TABLE hotel (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  -- IANA zone name; check_in_time is the local time of the hotel
  tz            text NOT NULL,
  currency      char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  check_in_time time NOT NULL
);

CREATE TABLE room_type (
  id       text PRIMARY KEY,
  hotel_id text NOT NULL REFERENCES hotel (id),
  name     text NOT NULL,
  rooms    integer NOT NULL CHECK (rooms > 0),
  UNIQUE (hotel_id, name),
  UNIQUE (id, rooms)
);

-- One row per room type and night: the resource that both the site and the partner channels spend.
CREATE TABLE room_night (
  room_type_id text NOT NULL,
  night        date NOT NULL,
  rooms        integer NOT NULL,
  available    integer NOT NULL,
  price_minor  bigint NOT NULL CHECK (price_minor > 0),
  closed       boolean NOT NULL DEFAULT false,
  PRIMARY KEY (room_type_id, night),
  FOREIGN KEY (room_type_id, rooms) REFERENCES room_type (id, rooms) ON UPDATE CASCADE,
  -- neither an oversale nor a night returned twice can be stored
  CHECK (available BETWEEN 0 AND rooms)
);

CREATE TABLE booking (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          text NOT NULL REFERENCES app_user (id),
  room_type_id     text NOT NULL REFERENCES room_type (id),
  check_in         date NOT NULL,
  nights           integer NOT NULL CHECK (nights BETWEEN 1 AND 30),
  guest_name       text NOT NULL CHECK (char_length(guest_name) BETWEEN 1 AND 200),
  total_minor      bigint NOT NULL CHECK (total_minor > 0),
  prepayment_minor bigint NOT NULL CHECK (prepayment_minor > 0),
  currency         char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status           text NOT NULL CHECK (status IN ('held', 'confirmed', 'cancelled', 'expired')),
  version          integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz,
  CHECK (prepayment_minor <= total_minor),
  CHECK (status <> 'held' OR expires_at IS NOT NULL)
);

-- the list of a user's bookings, newest first
CREATE INDEX booking_user_page ON booking (user_id, created_at DESC, id DESC);
-- the search for holds that have run out
CREATE INDEX booking_held_until ON booking (room_type_id, expires_at) WHERE status = 'held';
