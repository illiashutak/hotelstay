// Experiments of DPC lab 4 on the running stand; see README.md next to this file.
import { execFile, execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { zstdDecompressSync } from 'node:zlib';

const ROOT = new URL('../../', import.meta.url);
const RESULTS = new URL('results/dpc-lab4/', ROOT);
const ROWS = 2_000_000;
const PARTITIONS = 16;
const SALT = 8;

const step = (name) => console.error(`-- ${name}`);
const save = (name, text) => writeFileSync(new URL(name, RESULTS), text);
const options = { cwd: ROOT, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] };
const compose = (...args) => execFileSync('docker', ['compose', ...args], options);
const composeAsync = (...args) => promisify(execFile)('docker', ['compose', ...args], options);
const runner = (...command) => compose('exec', '-T', 'spark-runner', ...command).toString();
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

function submit(out, salt) {
  return [
    ...['exec', '-T', '-e', 'SPARK_AQE=off', '-e', 'BROADCAST_THRESHOLD=-1', 'spark-runner'],
    ...['spark-submit', '--master', 'spark://spark-master:7077'],
    ...['--conf', 'spark.executor.memory=1g', '/jobs/report.py'],
    ...['--history', '/data/bench/history.parquet', '--hotels', '/data/bench/hotels.parquet'],
    ...['--out', out, '--partitions', String(PARTITIONS), '--salt', String(salt)],
    ...['--plan', `/data/bench/plan-${salt ? 'salt' : 'base'}.txt`],
  ];
}

/** The events that Spark wrote about one application. */
function eventLog(application) {
  const folder = `/data/spark-events/eventlog_v2_${application}`;
  const files = runner('sh', '-c', `ls ${folder}/events_*`).trim().split('\n');
  return files.flatMap((file) => {
    const raw = compose('exec', '-T', 'spark-runner', 'cat', file);
    const text = file.endsWith('.zstd') ? zstdDecompressSync(raw) : raw;
    return String(text)
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  });
}

/** Tasks of the stage that reads the most shuffle records: the join by hotel. */
function measure(events) {
  const tasks = events
    .filter((e) => e.Event === 'SparkListenerTaskEnd')
    .map((e) => ({
      stage: e['Stage ID'],
      failed: e['Task End Reason'].Reason !== 'Success',
      ms: e['Task Info']['Finish Time'] - e['Task Info']['Launch Time'],
      records: e['Task Metrics']?.['Shuffle Read Metrics']?.['Total Records Read'] ?? 0,
    }));
  const read = new Map();
  for (const task of tasks) read.set(task.stage, (read.get(task.stage) ?? 0) + task.records);
  const [stage, records] = [...read].sort((a, b) => b[1] - a[1])[0];
  const info = events.find(
    (e) => e.Event === 'SparkListenerStageCompleted' && e['Stage Info']['Stage ID'] === stage,
  )['Stage Info'];
  const jobs = events.filter((e) => e.Event === 'SparkListenerJobStart');
  const ends = events.filter((e) => e.Event === 'SparkListenerJobEnd');
  const joined = tasks.filter((task) => task.stage === stage && !task.failed);
  return {
    tasks: joined,
    stage_records: records,
    largest_task_share: Math.max(...joined.map((t) => t.records)) / records,
    empty_tasks: joined.filter((t) => t.records === 0).length,
    largest_task_ms: Math.max(...joined.map((t) => t.ms)),
    median_task_ms: median(joined.map((t) => t.ms)),
    stage_ms: info['Completion Time'] - info['Submission Time'],
    job_ms: ends.at(-1)['Completion Time'] - jobs[0]['Submission Time'],
    failed_tasks: tasks.filter((task) => task.failed).length,
    executors_removed: events.filter((e) => e.Event === 'SparkListenerExecutorRemoved').length,
  };
}

const read = (path) => JSON.parse(runner('cat', path));

/** The calculation without Spark, the code of GET /v1/reports/main/reference. */
function referenceReport(history, hotels) {
  const program = `require('/app/dist/analytics/report-reference.js')
    .referenceReport('${history}', '${hotels}')
    .then((rows) => process.stdout.write(JSON.stringify(rows)));`;
  return JSON.parse(compose('exec', '-T', 'compute', 'node', '-e', program));
}

function differences(report, reference) {
  const rows = new Map(report.rows.map((row) => [`${row.hotel_id} ${row.month}`, row]));
  const differs = (expected) => {
    const row = rows.get(`${expected.hotel_id} ${expected.month}`);
    return Object.entries(expected).some(([name, value]) =>
      typeof value === 'number'
        ? Math.abs(value - row?.[name]) > 1e-9 * Math.max(1, Math.abs(value))
        : value !== row?.[name],
    );
  };
  return reference.filter(differs).length + Math.abs(report.rows.length - reference.length);
}

async function run(variant, salt, number, reference) {
  step(`${variant}, run ${number}`);
  const out = `/data/bench/${variant}.json`;
  const output = (await composeAsync(...submit(out, salt))).stdout;
  const application = output.match(/application (app-[\w-]+)/)[1];
  const measured = measure(eventLog(application));
  return { variant, run: number, ...measured, differences: differences(read(out), reference) };
}

/** One executor process of spark-worker-1 is killed while the tasks of the report run. */
async function executorLoss(reference) {
  step('an executor is killed during the computation');
  const out = '/data/bench/loss.json';
  const running = composeAsync(...submit(out, 0));
  const executor = () => {
    try {
      compose('exec', '-T', 'spark-worker-1', 'pgrep', '-f', 'CoarseGrainedExecutorBackend');
      return true;
    } catch {
      return false;
    }
  };
  while (!executor()) await sleep(200);
  await sleep(2500);
  compose('exec', '-T', 'spark-worker-1', 'pkill', '-9', '-f', 'CoarseGrainedExecutorBackend');
  const output = (await running).stdout;
  const application = output.match(/application (app-[\w-]+)/)[1];
  const { tasks, ...measured } = measure(eventLog(application));
  return {
    executors_removed: measured.executors_removed,
    failed_tasks: measured.failed_tasks,
    job_ms: measured.job_ms,
    join_tasks_succeeded: tasks.length,
    differences: differences(read(out), reference),
  };
}

try {
  compose('stop', 'stream');
  step(`generate ${ROWS} rows`);
  const data = JSON.parse(
    runner('python', '/jobs/generate_history.py', '--rows', String(ROWS), '--out', '/data/bench'),
  );
  step('reference without Spark');
  const reference = referenceReport('/data/bench/history.csv', '/data/bench/hotels.csv');

  const runs = [];
  for (let number = 1; number <= 3; number += 1) {
    runs.push(await run('base', 0, number, reference));
    runs.push(await run('salt', SALT, number, reference));
  }
  save(
    'tasks.csv',
    `variant,run,task,duration_ms,shuffle_records\n${runs
      .flatMap((r) => r.tasks.map((t, i) => [r.variant, r.run, i + 1, t.ms, t.records].join()))
      .join('\n')}\n`,
  );
  const of = (variant) => {
    const own = runs.filter((r) => r.variant === variant);
    const middle = (name) => median(own.map((r) => r[name]));
    return {
      largest_task_share: Number(own[0].largest_task_share.toFixed(3)),
      empty_tasks: own[0].empty_tasks,
      join_tasks: own[0].tasks.length,
      largest_task_ms: middle('largest_task_ms'),
      median_task_ms: middle('median_task_ms'),
      stage_ms: middle('stage_ms'),
      job_ms: middle('job_ms'),
      job_ms_all: own.map((r) => r.job_ms),
      differences: own.reduce((sum, r) => sum + r.differences, 0),
    };
  };
  const summary = {
    data,
    report_rows: reference.length,
    join_records: runs[0].stage_records,
    base: of('base'),
    salt: of('salt'),
    executor_loss: await executorLoss(reference),
  };
  for (const variant of ['base', 'salt']) {
    save(`plan-${variant}.txt`, runner('cat', `/data/bench/plan-${variant}.txt`));
  }
  save('summary.json', `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify(summary, null, 2));
} finally {
  compose('up', '-d', '--wait');
}
