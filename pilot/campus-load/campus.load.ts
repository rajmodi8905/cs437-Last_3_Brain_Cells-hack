/// <reference types="node" />
// How many students one campus server can serve, with the real server image, PostgreSQL and nginx.
// Everything runs on this machine, the students' devices too, so the server has less of it than a
// server of its own would. HTTPS is not included. Results go to test-evidence/campus-load/.
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { arch, cpus, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { campusServer, docker } from '../campus-e2e/server';
import type { CampusServer } from '../campus-e2e/server';
import { firstSyncs, type FirstSyncs } from './first-syncs';
import { keepsUp, openApps, useUpBurst, type OpenApps } from './open-apps';

/** Numbers from a setting such as LOAD_STEPS=250,500. */
const numbers = (name: string, otherwise: number[]) =>
  process.env[name]?.split(',').map(Number) ?? otherwise;
const STEPS = numbers('LOAD_STEPS', [250, 500, 1000, 1500, 1750]);
const MACHINE_STEPS = numbers(
  'LOAD_MACHINE_STEPS',
  [1000, 2000, 4000, 6000, 8000, 12_000, 16_000, 24_000],
);
const STUDENTS = numbers('LOAD_STUDENTS', [30, 60, 100]);
/**
 * A minute for each step. At 100 requests a second for an address, 1,750 devices are 17 a second
 * too many and are refused within 20 seconds, because each step starts with little saved up.
 */
const [MEASURED_MS] = numbers('LOAD_MEASURED_MS', [60_000]);

const results: Record<string, OpenApps[] | (FirstSyncs & { trouble?: string[] })[]> = {};
let image = process.env.CAMPUS_IMAGE ?? '';
/**
 * The servers' files and databases go here too, on the disk. Many systems keep /tmp in memory,
 * which would count towards the app container's limit until it is stopped, and make the database
 * faster than on a real server.
 */
const FOLDER = 'test-evidence/campus-load';

async function withServer(
  settings: Record<string, string>,
  work: (server: CampusServer) => Promise<void>,
) {
  await mkdir(FOLDER, { recursive: true });
  const server = await campusServer(image, settings, FOLDER);
  try {
    await server.start();
    await work(server);
  } finally {
    await server.remove();
  }
}

/** Goes up until a step does not keep up; that step is in the results too. */
async function climb(
  name: string,
  steps: number[],
  settings: Record<string, string>,
  beforeStep?: (server: CampusServer) => Promise<void>,
) {
  const done: OpenApps[] = (results[name] = []);
  await withServer(settings, async (server) => {
    const cookies = await server.signInMany('open', Math.max(...steps));
    for (const devices of steps) {
      await beforeStep?.(server);
      const step = await openApps(server, cookies.slice(0, devices), MEASURED_MS);
      console.log(name, JSON.stringify(step));
      done.push(step);
      if (!keepsUp(step)) break;
    }
  });
}

beforeAll(async () => {
  if (image) return;
  image = 'anyrecall-campus:load';
  await docker([
    ...['build', '-f', 'pilot/deploy/Dockerfile', '--target', 'runtime', '-t', image, '.'],
  ]);
});

afterAll(async () => {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const machine = {
    date: new Date().toISOString(),
    commit: git('rev-parse', 'HEAD') + (git('status', '--porcelain') ? ' with changes' : ''),
    processor: `${cpus()[0].model}, ${cpus().length} threads, ${arch()}`,
    memoryGiB: Math.round(totalmem() / 2 ** 30),
    kernel: release(),
    node: process.version,
    docker: (await docker(['version', '--format', '{{.Server.Version}}'])).trim(),
    measuredMs: MEASURED_MS,
  };
  await mkdir(FOLDER, { recursive: true });
  const file = join(FOLDER, `${machine.date.replaceAll(':', '-')}.json`);
  await writeFile(file, JSON.stringify({ machine, results }, null, 2) + '\n');
  console.log(`Results: ${file}`);
});

describe('open apps', () => {
  it('behind one address, with the settings of the example', async () => {
    await climb('openAppsOneAddress', STEPS, {}, useUpBurst);
    expect(results.openAppsOneAddress.length).toBeGreaterThan(0);
  });
  it('on this machine, with the limit for an address out of the way', async () => {
    await climb('openAppsMachine', MACHINE_STEPS, { PILOT_REQUESTS_PER_SECOND: '100000' });
    expect(results.openAppsMachine.length).toBeGreaterThan(0);
  });
});

describe('first syncs', () => {
  const syncs: (FirstSyncs & { trouble?: string[] })[] = (results.firstSyncs = []);
  it.each(STUDENTS)('of %i students at the same time', async (students) => {
    await withServer({}, async (server) => {
      const sync = await firstSyncs(server, students);
      console.log('firstSyncs', JSON.stringify(sync));
      syncs.push(sync);
      expect(sync.lost).toEqual([]);
      expect(await server.backup('verify')).toContain('missing: 0');
    });
  });

  it('while a backup is made and the app is restarted', async () => {
    const students = STUDENTS[Math.floor(STUDENTS.length / 2)];
    await withServer({}, async (server) => {
      const trouble: string[] = [];
      const sync = await firstSyncs(server, students, async (arrived) => {
        const from = performance.now();
        const note = (what: string) =>
          trouble.push(
            `${what} after ${Math.round(performance.now() - from)} ms, ${arrived()} files sent`,
          );
        const [, key] = /Stored (\S+)/.exec(await server.backup('now')) ?? [];
        note(`Backup ${key}`);
        // nginx lives in the app's network here, so it has to follow the app.
        await server.compose('restart', 'app', 'nginx');
        note('Containers restarted');
        await server.start();
        note('Answers again');
      });
      console.log('trouble', JSON.stringify({ ...sync, trouble }));
      syncs.push({ ...sync, trouble });
      expect(trouble[0]).toMatch(/^Backup database\//);
      expect(trouble).toHaveLength(3);
      expect(sync.lost).toEqual([]);
      expect(await server.backup('verify')).toContain('missing: 0');
    });
  });
});
