// The client of POST /v1/compute used by the experiments of DPC lab 2.
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = process.env.COMPUTE_URL ?? 'http://localhost:8000';
const HEADERS = {
  Authorization: `Bearer ${process.env.API_TOKEN ?? 'dev-token'}`,
  'Content-Type': 'application/json',
};

export async function compute(body) {
  const accepted = await fetch(`${BASE}/v1/compute`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify(body),
  });
  if (accepted.status !== 202) {
    throw new Error(`${accepted.status} ${await accepted.text()}`);
  }
  const url = `${BASE}${accepted.headers.get('location')}`;
  for (;;) {
    const job = await (await fetch(url, { headers: HEADERS })).json();
    if (job.state === 'failed') throw new Error(`calculation ${job.id} failed`);
    if (job.state === 'done') return job.result;
    await sleep(50);
  }
}
