-- Room allocation (lab 6): the resource that only the registered owner of the role may change.

-- the generation the resource accepts; the row is locked by registrations and by writes
CREATE TABLE role_generation (
  role          text PRIMARY KEY,
  owner         text,
  generation    bigint NOT NULL CHECK (generation >= 0),
  registered_at timestamptz
);
INSERT INTO role_generation (role, generation) VALUES ('assigner', 0);

-- The room of a booking, of the site (booking) or of a partner channel (channel_booking). That a
-- room holds one booking a night is kept by the single owner of the role, not by a constraint:
-- it is what the generation check protects.
CREATE TABLE room_assignment (
  booking_id    uuid PRIMARY KEY,
  -- a new one for every change; the Web side applies each once
  assignment_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  source        text NOT NULL CHECK (source IN ('site', 'channel')),
  room_type_id  text NOT NULL REFERENCES room_type (id),
  room_no       integer NOT NULL CHECK (room_no > 0),
  check_in      date NOT NULL,
  nights        integer NOT NULL CHECK (nights BETWEEN 1 AND 30),
  generation    bigint NOT NULL,
  assigned_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX room_assignment_room_type ON room_assignment (room_type_id, check_in);

-- every registration and write, accepted or not
CREATE TABLE operation_history (
  seq          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('register', 'assign')),
  owner        text NOT NULL,
  generation   bigint NOT NULL,
  booking_id   uuid,
  room_type_id text,
  room_no      integer,
  accepted     boolean NOT NULL,
  reason       text,
  at           timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- the number the guest sees: written by the Web side only
ALTER TABLE booking ADD COLUMN room_no integer CHECK (room_no > 0);

-- the guest of a partner request, when the channel knows their account of the hotel
ALTER TABLE channel_request ADD COLUMN guest_id text;
