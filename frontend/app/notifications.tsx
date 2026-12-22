'use client';

import { useEffect, useRef, useState } from 'react';
import type { Api, Notification } from '../lib/api';
import { type FeedStatus, followNotifications, type Socket } from '../lib/feed';

const STATUS: Record<FeedStatus, string> = {
  connecting: 'підключення…',
  live: 'наживо',
  reconnecting: 'зв’язок утрачено, перепідключення…',
};
const SHOWN = 20;

function describe(notification: Notification, roomTypes: Map<string, string>): string {
  const { kind, payload } = notification;
  const text = (name: string) => {
    const value = payload[name];
    return typeof value === 'string' ? value : '';
  };
  const room = (name: string) => roomTypes.get(text(name)) ?? text(name);
  if (kind === 'booking.confirmed') {
    return `Бронювання ${text('booking_id')} підтверджено.`;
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

/** The notifications of the user, newest first; they arrive by themselves. */
export function Notifications({
  api,
  url,
  roomTypes,
  onArrival,
  onSessionEnded,
}: {
  api: Api;
  /** Address of the Web API; the channel is the same host over ws. */
  url: string;
  roomTypes: Map<string, string>;
  onArrival: () => void;
  onSessionEnded: () => void;
}) {
  const [items, setItems] = useState<Notification[]>([]);
  const [status, setStatus] = useState<FeedStatus>('connecting');
  const callbacks = useRef({ onArrival, onSessionEnded });

  useEffect(() => {
    callbacks.current = { onArrival, onSessionEnded };
  });

  useEffect(() => {
    setItems([]);
    const channel = `${url.replace(/^http/, 'ws')}/v1/ws`;
    const feed = followNotifications({
      source: {
        ticket: () => api.wsTicket(),
        head: () => api.notificationsHead(),
        history: (after) => api.notifications(after),
      },
      // the browser adds Origin itself; the ticket is the only credential in the address
      connect: (ticket) =>
        new WebSocket(`${channel}?ticket=${encodeURIComponent(ticket)}`) as unknown as Socket,
      onNotification: (notification, live) => {
        setItems((shown) => [notification, ...shown].slice(0, SHOWN));
        if (live) {
          callbacks.current.onArrival();
        }
      },
      onStatus: setStatus,
      onSessionEnded: () => callbacks.current.onSessionEnded(),
    });
    return feed.stop;
  }, [api, url]);

  return (
    <section>
      <h2>Сповіщення</h2>
      <p role="status">Канал: {STATUS[status]}</p>
      {items.length === 0 ? (
        <p>Сповіщень ще немає.</p>
      ) : (
        <ul>
          {items.map((notification) => (
            <li key={notification.position}>
              <time dateTime={notification.created_at}>
                {new Date(notification.created_at).toLocaleString('uk-UA')}
              </time>
              : {describe(notification, roomTypes)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
