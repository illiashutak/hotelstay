// Runs inside the compute container under `node --cpu-prof`, then (with `report`) prints what
// each thread spent its time on. See run.mjs.
const fs = require('node:fs');

const DIR = '/tmp/prof';

if (process.argv[2] !== 'report') {
  const { integrate } = require('/app/dist/forecast/integrate.js');
  const problem = { fn: 'rooms', a: 0, b: 365, n: 200_000_000, rooms: 506 };
  integrate({ ...problem, method: 'midpoint', order: 'ascending' }, 4, 'local');
} else {
  for (const file of fs.readdirSync(DIR).sort()) {
    const profile = JSON.parse(fs.readFileSync(`${DIR}/${file}`));
    const self = new Map();
    profile.samples.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + profile.timeDeltas[i]));
    const thread = file.split('.').at(-3);
    const rows = profile.nodes
      .map(({ id, callFrame: f }) => ({
        name: `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`,
        ms: Math.round((self.get(id) ?? 0) / 1000),
      }))
      .sort((x, y) => y.ms - x.ms);
    const total = rows.reduce((sum, row) => sum + row.ms, 0);
    console.log(`thread ${thread}: ${total} ms`);
    for (const row of rows.slice(0, 4))
      console.log(`  ${String(row.ms).padStart(5)} ms  ${row.name}`);
  }
}
