import type { Notification } from './api.ts';

/** The sentence of a notification; payloads of the previous server version included. */
export function describe(notification: Notification, roomTypes: Map<string, string>): string {
  const { kind, payload } = notification;
  const text = (name: string) => {
    const value = payload[name];
    return typeof value === 'string' ? value : '';
  };
  const room = (name: string) => roomTypes.get(text(name)) ?? text(name);
  if (kind === 'booking.confirmed') {
    // payloads written by the previous version of the server have no packages
    const packages = Array.isArray(payload['packages']) ? payload['packages'].join(', ') : '';
    return `Бронювання ${text('booking_id')} підтверджено.${packages ? ` Пакети: ${packages}.` : ''}`;
  }
  if (kind === 'prepayment.failed') {
    return `Передоплата бронювання ${text('booking_id')} не вдалася: ${text('reason')}.`;
  }
  if (kind === 'room.ready') {
    return (
      `Номер ${String(payload['room_no'])} (${room('room_type_id')}) готовий до заселення ` +
      `${text('check_in')}, бронювання ${text('booking_id')}.`
    );
  }
  if (kind === 'room_type.closed') {
    const offer = payload['suggested_room_type_id']
      ? ` Пропонуємо: ${room('suggested_room_type_id')}.`
      : '';
    return (
      `${room('room_type_id')} закрито на ${text('from')} — ${text('to')}, ` +
      `бронювання ${text('booking_id')}.${offer}`
    );
  }
  return kind;
}
