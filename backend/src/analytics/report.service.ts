import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../platform/config';
import { JsonLogger } from '../platform/json-logger';
import { problem } from '../platform/problem';
import { type ReportRow, referenceReport } from './report-reference';

export interface Job {
  run: string;
  state: 'running' | 'done' | 'failed';
}

export interface Report {
  job: Job;
  /** The run that produced the rows: an earlier one while a new run works or after it failed. */
  result_run: string | null;
  rows: ReportRow[];
}

interface RunnerJob extends Job {
  script: string;
}

/** The Spark report: started through spark-runner, published by the job as one JSON file. */
@Injectable()
export class ReportService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly logger: JsonLogger,
  ) {}

  private data(...path: string[]): string {
    return join(this.config.analyticsDir, ...path);
  }

  async refresh(): Promise<Job> {
    const args = [
      ...['--history', '/data/report/history.csv', '--hotels', '/data/report/hotels.csv'],
      ...['--format', 'csv', '--out', '/data/reports/main.json', '--run', '{run}'],
    ];
    const response = await this.runner('/jobs', {
      method: 'POST',
      body: JSON.stringify({ script: 'report.py', args }),
    });
    if (response.status === 409) {
      throw problem(409, 'the report is being computed');
    }
    if (response.status !== 202) {
      throw problem(503, `spark-runner answered ${response.status}`);
    }
    const job = (await response.json()) as RunnerJob;
    this.logger.info('report.started', { run: job.run });
    return { run: job.run, state: job.state };
  }

  async report(): Promise<Report> {
    const [published, job] = await Promise.all([this.published(), this.latestJob()]);
    if (!job && !published) {
      throw problem(404, 'no report yet: POST /v1/reports/main/refresh');
    }
    return {
      job: job ?? { run: published!.run, state: 'done' },
      result_run: published?.run ?? null,
      rows: published?.rows ?? [],
    };
  }

  async reference(): Promise<{ rows: ReportRow[] }> {
    try {
      return {
        rows: await referenceReport(
          this.data('report', 'history.csv'),
          this.data('report', 'hotels.csv'),
        ),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw problem(503, 'the data of the report is not generated yet');
      }
      throw error;
    }
  }

  private async published(): Promise<{ run: string; rows: ReportRow[] } | undefined> {
    try {
      const text = await readFile(this.data('reports', 'main.json'), 'utf8');
      return JSON.parse(text) as { run: string; rows: ReportRow[] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  /** The runner forgets its jobs on restart; the published file stays. */
  private async latestJob(): Promise<Job | undefined> {
    const response = await this.runner('/jobs').catch(() => undefined);
    if (!response?.ok) {
      return undefined;
    }
    const { jobs } = (await response.json()) as { jobs: RunnerJob[] };
    const job = jobs.find((each) => each.script === 'report.py');
    return job && { run: job.run, state: job.state };
  }

  private async runner(path: string, init: RequestInit = {}): Promise<Response> {
    try {
      return await fetch(`${this.config.runnerUrl}${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      this.logger.warn(`spark-runner is not reachable: ${String(error)}`);
      throw problem(503, 'spark-runner is not reachable');
    }
  }
}
