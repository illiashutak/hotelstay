-- Finalized windows of the streaming job (DPC lab 5). The key makes a replayed microbatch
-- replace its rows instead of adding them.
CREATE TABLE panel_window (
  stream       text        NOT NULL,
  hotel_id     text        NOT NULL,
  window_start timestamptz NOT NULL,
  window_end   timestamptz NOT NULL,
  check_ins    bigint      NOT NULL,
  batch_id     bigint      NOT NULL,
  written_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (stream, hotel_id, window_start)
);
