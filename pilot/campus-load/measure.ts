/// <reference types="node" />
// What the load test counts: answer times, and what the containers use meanwhile.
import { docker } from '../campus-e2e/server';
import type { CampusServer } from '../campus-e2e/server';

/** The value that `share` of the sorted values do not exceed. */
export const percentile = (sorted: number[], share: number) =>
  sorted.length ? sorted[Math.max(0, Math.ceil(sorted.length * share) - 1)] : NaN;

/** Requests sent and how they ended. */
export class Answers {
  private times: number[] = [];
  refused = 0;
  failed = 0;

  /**
   * `status` 0 is a request without an answer. A refusal (429) is not an answer time. Any other
   * error counts as failed: a server that turns everyone away answers quickly too.
   */
  add(status: number, milliseconds: number) {
    if (status === 429) this.refused++;
    else if (status < 200 || status >= 400) this.failed++;
    else this.times.push(milliseconds);
  }
  summary() {
    const sorted = [...this.times].sort((a, b) => a - b);
    return {
      requests: sorted.length + this.refused + this.failed,
      medianMs: Math.round(percentile(sorted, 0.5)),
      p99Ms: Math.round(percentile(sorted, 0.99)),
      refused: this.refused,
      failed: this.failed,
    };
  }
}

/** A `fetch` that measures until the answer begins, which for an upload is when it is stored. */
export const measuredFetch =
  (answers: Answers): typeof fetch =>
  async (input, init) => {
    const from = performance.now();
    try {
      const response = await fetch(input, init);
      answers.add(response.status, performance.now() - from);
      return response;
    } catch (cause) {
      answers.add(0, performance.now() - from);
      throw cause;
    }
  };

const UNITS: Record<string, number> = { B: 1, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30 };
const mebibytes = (text: string) => {
  const [, value, unit] = /^([\d.]+)\s*(\w+)/.exec(text.trim()) ?? [];
  return (Number(value) * (UNITS[unit] ?? NaN)) / 2 ** 20;
};

/** Reads `docker stats` for both containers until stopped; 100 % is one processor core. */
export function watchContainers(server: CampusServer) {
  const seen = { app: [] as number[][], postgres: [] as number[][] };
  let stopped = false;
  const watching = (async () => {
    while (!stopped) {
      // Asked again each time: a restart can replace a container.
      const lines = await docker([
        'stats',
        '--no-stream',
        '--format',
        '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}',
        server.container('app'),
        server.container('postgres'),
      ]).catch(() => '');
      for (const line of lines.trim().split('\n')) {
        const [name, cpu, memory] = line.split('\t');
        const service = (['app', 'postgres'] as const).find((s) => name === server.container(s));
        if (service && memory) seen[service].push([parseFloat(cpu), mebibytes(memory)]);
      }
      // Also keeps a Docker that fails at once from taking all of this process's time.
      await new Promise((done) => setTimeout(done, 500));
    }
  })();
  return async () => {
    stopped = true;
    await watching;
    const use = (samples: number[][]) => ({
      samples: samples.length,
      cpuMeanPercent: Math.round(samples.reduce((sum, [cpu]) => sum + cpu, 0) / samples.length),
      cpuMaxPercent: Math.round(Math.max(...samples.map(([cpu]) => cpu))),
      memoryMaxMiB: Math.round(Math.max(...samples.map(([, memory]) => memory))),
    });
    return { app: use(seen.app), postgres: use(seen.postgres) };
  };
}
export type ContainerUse = Awaited<ReturnType<ReturnType<typeof watchContainers>>>;

/** What the server's folders take on the disk, in MB. */
export async function diskUse(server: CampusServer) {
  const text = await server.asRoot('du -sk /server/data/files /server/data/postgres');
  const [files, postgres] = text
    .trim()
    .split('\n')
    .map((line) => Math.round((parseInt(line, 10) * 1024) / 1e6));
  return { filesMB: files, postgresMB: postgres };
}
