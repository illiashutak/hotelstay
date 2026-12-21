-- Login (lab 3): passwords are stored as scrypt hashes, sessions by the hash of their token.
ALTER TABLE app_user ADD COLUMN password_hash text;

-- Demo passwords of the stand (development values): guest1 / guest1-pass,
-- guest2 / guest2-pass, admin / admin-pass.
UPDATE app_user SET password_hash = 'scrypt$16384$8$1$6uf1866l3CyQwsfEDmL0TA==$rsR2HUIcoUFCqwrvQ0BN/XQOh4xzyqfzdBXuMwsJ2rg='
 WHERE id = 'u-guest1';
UPDATE app_user SET password_hash = 'scrypt$16384$8$1$m0xfxbqHKaVgYxP5ZKMlBA==$sZnmw+xD5Mv3+3JCYXiP6iP5I6QjL0cA8CfQQPAZi9U='
 WHERE id = 'u-guest2';
UPDATE app_user SET password_hash = 'scrypt$16384$8$1$54x3Twl/UppCP2AXCaGXGA==$pn9xzlw2Y7yjvJ7Ip5sNtGX2ilsYtMuVgRwMQHo3Omc='
 WHERE id = 'u-staff';

ALTER TABLE app_user ALTER COLUMN password_hash SET NOT NULL;

CREATE TABLE session (
  -- SHA-256 of the token: the token itself is never stored
  token_hash text        PRIMARY KEY,
  user_id    text        NOT NULL REFERENCES app_user (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX session_user_id ON session (user_id);
