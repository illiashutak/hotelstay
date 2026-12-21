-- Demo data: the values of the contract examples must exist here.

INSERT INTO app_user (id, login, name, role) VALUES
  ('u-guest1', 'guest1', 'Олена Коваль', 'user'),
  ('u-guest2', 'guest2', 'Іван Петренко', 'user'),
  ('u-staff',  'admin',  'Адміністратор готелю', 'staff');

INSERT INTO hotel (id, name, tz, currency, check_in_time) VALUES
  ('h-kyiv',   'Дніпро', 'Europe/Kyiv',   'UAH', '14:00'),
  ('h-lisbon', 'Tejo',   'Europe/Lisbon', 'EUR', '15:00');

INSERT INTO room_type (id, hotel_id, name, rooms) VALUES
  ('rt-standard', 'h-kyiv',   'Стандарт', 500),
  ('rt-suite',    'h-kyiv',   'Люкс',     5),
  ('rt-attic',    'h-kyiv',   'Мансарда', 1),
  ('rt-double',   'h-lisbon', 'Double',   50);

-- Friday and Saturday nights cost a fifth more.
INSERT INTO room_night (room_type_id, night, rooms, available, price_minor)
SELECT t.id, d.night::date, t.rooms, t.rooms,
       CASE WHEN extract(isodow FROM d.night) IN (5, 6) THEN p.base * 6 / 5 ELSE p.base END
FROM room_type t
JOIN (VALUES ('rt-standard', 180000::bigint), ('rt-suite', 420000), ('rt-attic', 250000),
             ('rt-double', 9500)) AS p (id, base) ON p.id = t.id
CROSS JOIN generate_series('2026-12-01'::timestamp, '2028-12-31', '1 day') AS d (night);
