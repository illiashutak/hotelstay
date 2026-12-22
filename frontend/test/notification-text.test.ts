import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe as suite, it } from 'node:test';
import type { Notification } from '../lib/api.ts';
import { describe } from '../lib/notification-text.ts';

// the payloads of version 1 are saved with the requests of its client
const saved = JSON.parse(
  readFileSync(new URL('../../docs/client-v1.json', import.meta.url), 'utf8'),
) as { events: { booking_confirmed: Pick<Notification, 'kind' | 'payload'> } };
const note = (part: Pick<Notification, 'kind' | 'payload'>): Notification => ({
  position: 1,
  created_at: '2027-01-01T00:00:00.000Z',
  ...part,
});

suite('text of a notification', () => {
  it('reads a confirmation of the old schema and one with packages', () => {
    const old = saved.events.booking_confirmed;
    assert.equal(describe(note(old), new Map()), 'Бронювання b-1 підтверджено.');
    const current = { ...old, payload: { ...old.payload, packages: ['Сніданок', 'Трансфер'] } };
    assert.equal(
      describe(note(current), new Map()),
      'Бронювання b-1 підтверджено. Пакети: Сніданок, Трансфер.',
    );
  });
});
