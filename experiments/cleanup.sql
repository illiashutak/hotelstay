-- Removes what the experiments created (room types rt-lab-*), so the catalogue keeps only the
-- demo data.
DELETE FROM operation_history WHERE room_type_id LIKE 'rt-lab-%';
DELETE FROM room_assignment WHERE room_type_id LIKE 'rt-lab-%';
DELETE FROM channel_effect WHERE request_id IN
  (SELECT request_id FROM channel_request WHERE room_type_id LIKE 'rt-lab-%');
DELETE FROM channel_booking WHERE room_type_id LIKE 'rt-lab-%';
DELETE FROM channel_request WHERE room_type_id LIKE 'rt-lab-%';
DELETE FROM idempotency_key WHERE response ->> 'room_type_id' LIKE 'rt-lab-%';
DELETE FROM notification WHERE data ->> 'booking_id' IN
  (SELECT id::text FROM booking WHERE room_type_id LIKE 'rt-lab-%');
DELETE FROM operation WHERE booking_id IN
  (SELECT id FROM booking WHERE room_type_id LIKE 'rt-lab-%');
DELETE FROM booking_package WHERE booking_id IN
  (SELECT id FROM booking WHERE room_type_id LIKE 'rt-lab-%');
DELETE FROM booking WHERE room_type_id LIKE 'rt-lab-%';
DELETE FROM room_night WHERE room_type_id LIKE 'rt-lab-%';
DELETE FROM room_type WHERE id LIKE 'rt-lab-%';
