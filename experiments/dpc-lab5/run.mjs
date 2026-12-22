// Experiments of DPC lab 5 on the running stand; see README.md next to this file.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire(new URL('../../backend/package.json', import.meta.url));
const { Kafka, logLevel } = require('kafkajs');

const ROOT = new URL('../../', import.meta.url);
const RESULTS = new URL('results/dpc-lab5/', ROOT);
const COMPUTE = 'http://localhost:8000';
const HEADERS = { Authorization: 'Bearer dev-token' };
const DAY = '2027-03-01';

const step = (name) => console.error(`-- ${name}`);
const save = (name, text) => writeFileSync(new URL(name, RESULTS), text);
const compose = (args, env = {}) =>
  execFileSync('docker', ['compose', ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).toString();

const id = () => randomUUID().slice(0, 8);
const event = (hotel, time, kind = 'check_in') => ({
  event_id: `e-${id()}`,
  booking_id: `b-${id()}`,
  hotel_id: hotel,
  kind,
  event_time: `${DAY}T${time}:00Z`,
});

/** The steps of README.md; a repeated event has the id of its first delivery. */
function scenario() {
  const first = [
    event('h-kyiv', '10:05'),
    event('h-kyiv', '10:20'),
    event('h-lisbon', '10:30'),
    event('h-kyiv', '10:40', 'check_out'),
  ];
  const second = [event('h-kyiv', '10:50'), event('h-lviv', '11:02')];
  return [
    first,
    second,
    [second[1]],
    [event('h-kyiv', '11:20')],
    [event('h-kyiv', '10:58')],
    [event('h-lisbon', '11:12')],
    [event('h-lviv', '12:30'), event('h-kyiv', '11:50')],
    [first[1]],
    [event('h-kyiv', '14:00')],
  ];
}

async function until(condition, what, seconds = 120) {
  for (let attempt = 0; attempt < seconds * 2; attempt += 1) {
    if (await condition()) return;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const streamLog = () =>
  compose(['logs', '--no-log-prefix', 'stream'])
    .split('\n')
    .filter((line) => line.startsWith('{"message"'))
    .map((line) => JSON.parse(line));
const batches = () => streamLog().filter((line) => line.message === 'batch');
// a batch that was replayed after a failure is reported again: count each once
const byBatch = (list) => [...new Map(list.map((b) => [b.batch_id, b])).values()];
const processed = () => byBatch(batches()).reduce((sum, b) => sum + b.input_rows, 0);

const get = async (path) => {
  const response = await fetch(`${COMPUTE}${path}`, { headers: HEADERS });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.json();
};
const panel = async () => (await get('/v1/panel')).windows;
const label = (w) => `${w.hotel_id} ${w.window_start.slice(11, 16)}`;
const counts = (windows) => Object.fromEntries(windows.map((w) => [label(w), w.check_ins]).sort());

async function start(name, watermark) {
  const run = `lab5-${name}-${id()}`;
  compose([
    ...['exec', '-T', 'kafka', '/opt/kafka/bin/kafka-topics.sh'],
    ...['--bootstrap-server', 'localhost:9092', '--create', '--topic', run],
    ...['--partitions', '1', '--replication-factor', '1'],
  ]);
  const env = { STAY_TOPIC: run, STREAM_NAME: run, WATERMARK_MINUTES: String(watermark) };
  compose(['up', '-d', '--wait', '--no-deps', 'compute', 'stream'], env);
  await until(() => streamLog().some((l) => l.message === 'stream.started'), 'the stream');
  return { run, env };
}

/**
 * Sends the steps one microbatch at a time; `before` injects a failure before a step. Records
 * after which step each window became visible.
 */
async function feed(run, steps, producer, before = async () => {}) {
  let sent = 0;
  const appeared = new Map();
  for (const [index, events] of steps.entries()) {
    await before(index + 1);
    await producer.send({
      topic: run,
      messages: events.map((e) => ({ key: e.hotel_id, value: JSON.stringify(e) })),
    });
    sent += events.length;
    const at = Date.now();
    await until(() => processed() >= sent, `step ${index + 1}`);
    // the batch without data that follows emits the windows that the watermark passed
    await sleep(6000);
    for (const window of await panel()) {
      if (!appeared.has(label(window))) {
        appeared.set(label(window), {
          step: index + 1,
          latest_event: steps
            .slice(0, index + 1)
            .flat()
            .map((e) => e.event_time)
            .sort()
            .at(-1),
          wall_ms: Date.parse(window.written_at) - at,
        });
      }
    }
  }
  return appeared;
}

async function measure(name, watermark, steps, producer, before) {
  step(`${name}: allowed lateness ${watermark} min`);
  const { run } = await start(name, watermark);
  const appeared = await feed(run, steps, producer, before);
  const windows = await panel();
  const batch = (await get('/v1/panel/batch')).windows;
  const dropped = byBatch(batches()).reduce((sum, b) => sum + b.dropped_late, 0);
  const distinct = new Set(steps.flat().map((e) => e.event_id)).size;
  return {
    run,
    watermark_minutes: watermark,
    events_sent: steps.flat().length,
    distinct_events: distinct,
    dropped_by_watermark: dropped,
    dropped_share: Number((dropped / steps.flat().length).toFixed(3)),
    windows: counts(windows),
    batch: counts(batch),
    equal_to_batch: JSON.stringify(counts(windows)) === JSON.stringify(counts(batch)),
    appeared: [...appeared].map(([window, at]) => ({
      window,
      ...at,
      // minutes of event time between the end of the window and the event that released it
      event_delay_min:
        (Date.parse(at.latest_event) - Date.parse(`${DAY}T${window.slice(-5)}:00Z`) - 3_600_000) /
        60_000,
    })),
  };
}

const kafka = new Kafka({ brokers: ['localhost:9094'], logLevel: logLevel.NOTHING });
const producer = kafka.producer();
const topics = [];
try {
  await producer.connect();
  const steps = scenario();

  const wide = await measure('wide', 30, steps, producer);
  const narrow = await measure('narrow', 5, steps, producer);

  // the same sequence with two failures: after a write of windows, and a killed container
  let killed = false;
  const failures = await measure('recovery', 30, steps, producer, async (number) => {
    if (number === 5) {
      step('the job stops after writing windows');
      compose(['exec', '-T', 'stream', 'touch', '/faults/stream_after_write']);
    }
    if (number === 8) {
      step('the container is killed');
      compose(['kill', 'stream']);
      compose(['start', 'stream']);
      killed = true;
    }
  });
  topics.push(wide.run, narrow.run, failures.run);
  const lines = streamLog();
  const written = lines.filter((l) => l.message === 'panel.written').map((l) => l.batch_id);
  const hit = lines.find((l) => l.message === 'fault.hit');
  const rows = await panel();
  const recovery = {
    fault_batch_id: hit?.batch_id,
    writes_of_that_batch: written.filter((batch) => batch === hit?.batch_id).length,
    container_killed: killed,
    stream_starts: lines.filter((l) => l.message === 'stream.started').length,
    rows: rows.length,
    distinct_keys: new Set(rows.map(label)).size,
    equal_to_run_without_failures:
      JSON.stringify(failures.windows) === JSON.stringify(wide.windows),
  };

  save(
    'windows.csv',
    `run,window,check_ins,appeared_after_step,event_delay_min,wall_ms\n${Object.entries({
      wide,
      narrow,
      recovery: failures,
    })
      .flatMap(([name, result]) =>
        result.appeared.map((a) =>
          [name, a.window, result.windows[a.window], a.step, a.event_delay_min, a.wall_ms].join(),
        ),
      )
      .join('\n')}\n`,
  );
  const summary = { wide, narrow, recovery };
  save('summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify({ ...summary, failures: undefined }, null, 1));
} finally {
  await producer.disconnect();
  compose(['exec', '-T', 'stream', 'rm', '-f', '/faults/stream_after_write']);
  compose(['up', '-d', '--wait']);
  for (const topic of topics) {
    compose([
      ...['exec', '-T', 'kafka', '/opt/kafka/bin/kafka-topics.sh'],
      ...['--bootstrap-server', 'localhost:9092', '--delete', '--topic', topic],
    ]);
  }
}
