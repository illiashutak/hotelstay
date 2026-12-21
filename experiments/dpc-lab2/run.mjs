// Experiments of DPC lab 2 on the running stand; see README.md next to this file.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { compute } from './compute.mjs';

const ROOT = new URL('../../', import.meta.url);
const RESULTS = new URL('results/dpc-lab2/', ROOT);
const step = (name) => console.error(`-- ${name}`);
const save = (name, text) => writeFileSync(new URL(name, RESULTS), text);
const csv = (rows) => `${Object.keys(rows[0])}\n${rows.map((r) => Object.values(r)).join('\n')}\n`;
const round = (value, digits = 3) => Number(value.toFixed(digits));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const sum = (values) => values.reduce((total, value) => total + value, 0);
const YEAR = { a: 0, b: 365 };

const container = (args, input) =>
  execFileSync('docker', ['compose', 'exec', '-T', 'compute', ...args], { cwd: ROOT, input })
    .toString()
    .trim();

/** O2.1: the same parameters on 1, 2 and 4 threads. */
async function values() {
  step('values');
  const rows = [];
  for (const workers of [1, 2, 4]) {
    const r = await compute({ ...YEAR, n: 20_000_000, workers });
    rows.push({
      workers,
      value: r.value,
      reference: r.reference,
      relative_error: r.relative_error,
    });
  }
  return rows;
}

/** Bound of the method error: (b − a) · h^order / divisor · max |derivative of that order|. */
const RULES = {
  midpoint: { order: 2, divisor: 24 },
  trapezoid: { order: 2, divisor: 12 },
  simpson: { order: 4, divisor: 2880 },
};
/** max |f⁽ᵏ⁾|: eˣ on [0; 1], and N · 0.3 · (2π / 365)ᵏ for the card function with 506 rooms. */
const derivative = (fn, k) => (fn === 'exp' ? Math.E : 506 * 0.3 * ((2 * Math.PI) / 365) ** k);

/** O2.2: errors for n and 2n. The card function is exact over a year, so `exp` shows orders. */
async function accuracy() {
  step('accuracy');
  const rows = [];
  const study = async (label, body, ns) => {
    const { order, divisor } = RULES[body.method];
    let previous = 0;
    for (const n of ns) {
      const r = await compute({ ...body, n, workers: 1 });
      const h = (body.b - body.a) / n;
      const bound =
        ((body.b - body.a) * h ** order * derivative(body.function, order)) /
        divisor /
        Math.abs(r.reference);
      rows.push({
        case: label,
        n,
        relative_error: r.relative_error.toExponential(3),
        ratio: previous && r.relative_error ? round(previous / r.relative_error, 2) : '',
        relative_bound: bound.toExponential(3),
      });
      previous = r.relative_error;
    }
  };
  const test = { a: 0, b: 1, function: 'exp' };
  await study('exp midpoint', { ...test, method: 'midpoint' }, [50, 100, 200, 400]);
  await study('exp trapezoid', { ...test, method: 'trapezoid' }, [50, 100, 200, 400]);
  await study('exp simpson', { ...test, method: 'simpson' }, [2, 4, 8, 16]);
  await study('rooms midpoint [0;365]', { ...YEAR, method: 'midpoint' }, [10, 20]);
  await study('rooms midpoint [0;90]', { a: 0, b: 90, method: 'midpoint' }, [50, 100, 200]);
  save('accuracy.csv', csv(rows));
  return rows;
}

/** O2.3: several runs for 1, 2 and 4 threads with each split of the parts. */
async function speedup({ n, runs }) {
  const rows = [];
  for (let run = 1; run <= runs; run += 1) {
    step(`speed-up, run ${run}`);
    // the settings take turns, so a slow period of the machine touches all of them
    for (const split of ['block', 'cyclic']) {
      for (const workers of [1, 2, 4]) {
        const r = await compute({ ...YEAR, n, workers, split });
        rows.push({
          split,
          workers,
          run,
          wall_s: round(r.wall_s),
          spawn_s: round(r.spawn_s),
          compute_s: round(r.compute_s),
          slowest_thread_s: round(Math.max(...r.threads_s)),
          fastest_thread_s: round(Math.min(...r.threads_s)),
          all_threads_s: round(sum(r.threads_s)),
        });
      }
    }
  }
  save('speedup.csv', csv(rows));
  const summary = [];
  for (const split of ['block', 'cyclic']) {
    let t1;
    for (const workers of [1, 2, 4]) {
      const same = rows.filter((row) => row.split === split && row.workers === workers);
      const column = (name) => same.map((row) => row[name]);
      const t = median(column('wall_s'));
      t1 ??= t;
      summary.push({
        split,
        workers,
        median_s: t,
        min_s: Math.min(...column('wall_s')),
        max_s: Math.max(...column('wall_s')),
        speedup: round(t1 / t, 2),
        efficiency: round(t1 / t / workers, 2),
        spawn_s: median(column('spawn_s')),
        slowest_thread_s: median(column('slowest_thread_s')),
        fastest_thread_s: median(column('fastest_thread_s')),
        all_threads_s: median(column('all_threads_s')),
      });
    }
  }
  save('speedup-summary.csv', csv(summary));
  return { n, runs, summary };
}

/** O2.4: one shared sum without and with a lock, and local sums. */
async function sharedSum({ n, runs }) {
  step('shared sum');
  const rows = [];
  for (const mode of ['none', 'lock', 'local']) {
    for (let run = 1; run <= runs; run += 1) {
      const r = await compute({ ...YEAR, n, workers: 4, mode });
      rows.push({
        mode,
        run,
        value: round(r.value, 6),
        reference: r.reference,
        relative_error: r.relative_error.toExponential(3),
        wall_s: round(r.wall_s),
      });
    }
  }
  save('shared-sum.csv', csv(rows));
  return { n, runs, rows };
}

function profile() {
  step('profile');
  const script = readFileSync(new URL('profile.cjs', import.meta.url), 'utf8');
  container(['sh', '-c', 'rm -rf /tmp/prof && cat > /tmp/profile.cjs'], script);
  container(['node', '--cpu-prof', '--cpu-prof-dir=/tmp/prof', '/tmp/profile.cjs']);
  save('profile.txt', `${container(['node', '/tmp/profile.cjs', 'report'])}\n`);
}

const summary = {
  environment: {
    cpu: os.cpus()[0].model,
    host_cores: os.cpus().length,
    container_cores: Number(container(['nproc'])),
    node_in_container: container(['node', '--version']),
    docker: execFileSync('docker', ['version', '-f', '{{.Server.Version}}']).toString().trim(),
  },
  values: await values(),
  accuracy: await accuracy(),
  speedup: await speedup({ n: 200_000_000, runs: 5 }),
  shared_sum: await sharedSum({ n: 2_000_000, runs: 5 }),
};
profile();
save('summary.json', `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary.speedup.summary));
