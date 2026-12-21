/** Numbers behind GET /metrics: response times, answers by status and values of the service. */

const WINDOW = 2000;

/** The last values only, so percentiles follow the current load and memory stays bounded. */
export class Sample {
  private readonly values: number[] = [];
  private next = 0;

  add(value: number): void {
    this.values[this.next] = value;
    this.next = (this.next + 1) % WINDOW;
  }

  percentiles(): { p50: number | null; p95: number | null; p99: number | null } {
    const sorted = [...this.values].sort((a, b) => a - b);
    // nearest rank: the smallest value that at least q percent of the sample do not exceed
    const rank = (q: number) => {
      const value = sorted[Math.ceil((q / 100) * sorted.length) - 1];
      return value === undefined ? null : Math.round(value * 1000) / 1000;
    };
    return { p50: rank(50), p95: rank(95), p99: rank(99) };
  }
}

export class Metrics {
  private readonly started = process.hrtime.bigint();
  private readonly latency = new Sample();
  private readonly statuses = new Map<number, number>();
  private readonly gauges = new Map<string, () => number>();
  private readonly samples = new Map<string, Sample>();

  response(status: number, durationMs: number): void {
    this.latency.add(durationMs);
    this.statuses.set(status, (this.statuses.get(status) ?? 0) + 1);
  }

  /** A value of the service read at every GET /metrics. */
  gauge(name: string, read: () => number): void {
    this.gauges.set(name, read);
  }

  /** A second sample of durations, reported as percentiles under its own name. */
  sample(name: string): Sample {
    const sample = this.samples.get(name) ?? new Sample();
    this.samples.set(name, sample);
    return sample;
  }

  snapshot(): Record<string, unknown> {
    return {
      uptime_s: Math.round(Number(process.hrtime.bigint() - this.started) / 1e8) / 10,
      latency_ms: this.latency.percentiles(),
      ...Object.fromEntries([...this.samples].map(([name, s]) => [name, s.percentiles()])),
      ...Object.fromEntries([...this.gauges].map(([name, read]) => [name, read()])),
      responses: Object.fromEntries(this.statuses),
    };
  }

  /** The same numbers in the Prometheus text format. */
  prometheus(): string {
    const lines: string[] = [];
    for (const [name, value] of Object.entries(this.snapshot())) {
      if (typeof value === 'number') {
        lines.push(`${name} ${value}`);
        continue;
      }
      for (const [label, part] of Object.entries(value as Record<string, number | null>)) {
        if (part !== null) {
          const key = name === 'responses' ? 'status' : 'quantile';
          lines.push(`${name}{${key}="${label}"} ${part}`);
        }
      }
    }
    return `${lines.join('\n')}\n`;
  }
}
