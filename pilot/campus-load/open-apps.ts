/// <reference types="node" />
// Many open apps, each asking for changes every 15 seconds as the app does when nothing changed.
import { Agent, request } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { CampusServer } from '../campus-e2e/server';
import { Answers, watchContainers } from './measure';

const EVERY_MS = 15_000;
const NO_ANSWER_MS = 10_000;

/** One request for changes, on the device's own connection. Resolves to the status, 0 for none. */
const ask = (site: string, agent: Agent, cookie: string) =>
  new Promise<number>((resolve) => {
    const asking = request(
      `${site}/api/v1/changes?epoch=1&after=0`,
      { agent, headers: { cookie: `recall_session=${cookie}` }, timeout: NO_ANSWER_MS },
      (response) => {
        response.on('end', () => resolve(response.statusCode ?? 0));
        response.on('error', () => resolve(0));
        response.resume();
      },
    );
    asking.on('timeout', () => asking.destroy(new Error('No answer.')));
    asking.on('error', () => resolve(0));
    asking.end();
  });

/**
 * Uses up what this address saved for later. The server lets an address save a minute of requests
 * (`main.ts`), so without this, a few devices too many would be refused only minutes later, after
 * the step has ended. Then waits until about three seconds' worth is back, for uneven moments.
 */
export async function useUpBurst(server: CampusServer) {
  let refused = false;
  let sent = 0;
  await Promise.all(
    Array.from({ length: 50 }, async () => {
      while (!refused) {
        if (++sent > 100_000) throw new Error('This address is never refused.');
        const response = await server.fetch('/api/v1/config');
        await response.arrayBuffer();
        if (response.status === 429) refused = true;
      }
    }),
  );
  await new Promise((done) => setTimeout(done, 3000));
}

/**
 * Keeps one app open for each cookie. Requests start on time also when earlier ones are still
 * waiting, so a slow server is not asked less often than real devices would ask it.
 */
export async function openApps(server: CampusServer, cookies: string[], measuredMs: number) {
  const agents = cookies.map(() => new Agent({ keepAlive: true, maxSockets: 1 }));
  const answers = new Answers();
  const inFlight = new Set<Promise<void>>();
  const site = server.site();
  const delay = monitorEventLoopDelay({ resolution: 10 });
  const started = performance.now();
  // The first round makes the accounts and connections. Real devices do that once.
  const measureFrom = started + EVERY_MS;
  const end = measureFrom + measuredMs;
  let stopWatching: ReturnType<typeof watchContainers> | undefined;
  for (let n = 0; ; n++) {
    const due = started + (n * EVERY_MS) / cookies.length;
    if (due >= end) break;
    const wait = due - performance.now();
    if (wait > 1) await new Promise((done) => setTimeout(done, wait));
    else if (n % 50 === 0) await new Promise((done) => setImmediate(done));
    if (due >= measureFrom && !stopWatching) {
      stopWatching = watchContainers(server);
      delay.enable();
    }
    const device = n % cookies.length;
    const from = performance.now();
    const asked = ask(site, agents[device], cookies[device]).then((status) => {
      if (due >= measureFrom) answers.add(status, performance.now() - from);
      inFlight.delete(asked);
    });
    inFlight.add(asked);
  }
  await Promise.all(inFlight);
  delay.disable();
  const containers = await stopWatching!();
  for (const agent of agents) agent.destroy();
  return {
    devices: cookies.length,
    perSecond: Math.round((cookies.length * 1000) / EVERY_MS),
    ...answers.summary(),
    containers,
    // If this is high, the numbers say more about the test's own process than about the server.
    testDelayP99Ms: Math.round(delay.percentile(99) / 1e6),
  };
}
export type OpenApps = Awaited<ReturnType<typeof openApps>>;

/** The issue's limit: 1 in 100 answers takes longer than a second, or requests fail. */
export const keepsUp = (step: OpenApps) =>
  step.p99Ms <= 1000 && step.refused === 0 && step.failed === 0;
