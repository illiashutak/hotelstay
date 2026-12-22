-- One-time tickets of the WebSocket channel (lab 5). A ticket belongs to the session that asked
-- for it and disappears with it on logout.
CREATE TABLE ws_ticket (
  ticket_hash  text        PRIMARY KEY,
  session_hash text        NOT NULL REFERENCES session (token_hash) ON DELETE CASCADE,
  user_id      text        NOT NULL,
  expires_at   timestamptz NOT NULL
);

CREATE INDEX ws_ticket_session ON ws_ticket (session_hash);
