import { describe, expect, it } from 'vitest';

import type { GateJob, RunJobs } from '../../../src/github/runs.js';
import type { JobMessage } from '../../../src/github/types.js';
import type { WorkflowRun } from '../../../src/github/checks.js';
import { AFTER_S, Starts, timedSubmits } from '../../../src/listener/starts.js';
import type {
  RunnerJobs,
  RunnerSpec,
} from '../../../src/listener/runner-jobs.js';
import type { Route } from '../../../src/listener/routes.js';
import { retryingFetch } from '../../../src/github/retry.js';
import { runJobs } from '../../../src/github/runs.js';
import { fakeGitHub, json, octokitFor } from '../github/fake-github.js';
import { message, ROUTE } from './fakes.js';

const RUNNER = 'bmabc12-a4-00000001';
const REF = 'acme/app/.github/workflows/ci.yml@refs/heads/main';

const assignedJob = (fields: Partial<JobMessage> = {}) =>
  message('JobAssigned', { jobWorkflowRef: REF, ...fields });
type Listed = GateJob & { attempt: string };
const rest = (fields: Partial<Listed> = {}): Listed => ({
  name: 'test',
  labels: [ROUTE.label],
  runnerName: RUNNER,
  startedAt: 1_000,
  done: false,
  attempt: '1:abc',
  ...fields,
});
const queued = (name = 'test') =>
  rest({ name, runnerName: null, startedAt: null });
const RATE = { remaining: 4_000, limit: 5_000, reset: 3_600_000 };

// `list` answers each read: its jobs, with an ETag and a rate, or a whole
// answer, or throws.
function starts(
  list: (run: WorkflowRun, etag?: string) => Listed[] | RunJobs = () => [],
  boot = (p: number) => p * 100_000,
) {
  let now = 0;
  const reads: { at: number; etag?: string; run: number }[] = [];
  const started: { route: Route; job: JobMessage; startedAt: number }[] = [];
  const logs: Record<string, unknown>[] = [];
  const waiting = new Set([RUNNER]);
  const watch = new Starts({
    jobs: async (run, etag) => {
      reads.push({ at: now, etag, run: run.runId });
      const answer = list(run, etag);
      return Array.isArray(answer)
        ? { etag: `"${reads.length}"`, jobs: answer, rate: RATE }
        : answer;
    },
    waiting: (route, runner) => route.code === 'a4' && waiting.has(runner),
    started: (route, job, startedAt) => {
      waiting.delete(job.runnerName);
      started.push({ route, job, startedAt });
    },
    // The `p` rank of a boot is p × 100 s: 25, 50, 75 and 90 s.
    boot: (_, p) => boot(p),
    log: (entry) => logs.push(entry),
    now: () => now,
  });
  // Polls every second through `to`.
  const until = async (to: number) => {
    for (; now <= to; now += 1_000) await watch.poll();
    now = to;
  };
  const at = (t: number) => (now = t);
  return { watch, reads, started, logs, waiting, until, at };
}

describe('Starts', () => {
  it("starts a job from the REST list, with its JobAssigned message's fields and the list's runner", async () => {
    const s = starts(() => [rest()]);
    const job = assignedJob();
    s.watch.observe(ROUTE, job);
    await s.until(2_000);
    expect(s.reads).toEqual([]);
    await s.until(3_000);
    expect(s.started).toEqual([
      {
        route: ROUTE,
        job: { ...job, messageType: 'JobStarted', runnerName: RUNNER },
        startedAt: 1_000,
      },
    ]);
    // Started: the watch ends, logged with its reads.
    await s.until(100_000);
    expect(s.reads).toHaveLength(1);
    expect(s.logs).toEqual([
      {
        msg: 'job start reads',
        run: 'acme/app/7',
        reads: 1,
        unchanged: 0,
        fromList: 1,
      },
    ]);
  });

  it("reads a run's jobs together after JobAssigned and around each submit's boot, conditional on the last ETag, for 30 minutes", async () => {
    const s = starts((_, etag) =>
      etag === '"1"' ? { etag, jobs: undefined, rate: RATE } : [queued('a')],
    );
    s.watch.observe(ROUTE, assignedJob({ jobId: 'a', jobDisplayName: 'a' }));
    // A second job of the run a second later shares the reads.
    await s.until(1_000);
    s.watch.observe(ROUTE, assignedJob({ jobId: 'b', jobDisplayName: 'a2' }));
    // Its runner's submit, and another route's.
    s.watch.submitted(ROUTE);
    s.watch.submitted({ ...ROUTE, code: 'b8', label: 'other' });
    await s.until(200_000);
    // b isn't listed: it's left to JobStarted after the first read.
    expect(s.reads.map((r) => r.at / 1000)).toEqual([
      ...AFTER_S,
      26,
      51,
      76,
      91,
      101,
      111,
      131,
    ]);
    expect(s.reads.slice(1).every((r) => r.etag === '"1"')).toBe(true);
    expect(s.logs).toEqual([]);
    await s.until(30 * 60_000 + 1_000);
    expect(s.logs).toMatchObject([{ reads: 10, unchanged: 9, fromList: 0 }]);
    // A submit after the watch reads nothing.
    s.watch.submitted(ROUTE);
    await s.until(40 * 60_000);
    expect(s.reads).toHaveLength(10);
  });

  it("spends each submit read time on one of the route's runs, from its job's JobAssigned on", async () => {
    const s = starts(() => [queued()]);
    s.watch.submitted(ROUTE);
    await s.until(30_000);
    s.watch.observe(ROUTE, assignedJob({ workflowRunId: 1 }));
    s.watch.observe(ROUTE, assignedJob({ workflowRunId: 2 }));
    await s.until(200_000);
    // The submit's 25 s time was before either JobAssigned; 50 s and later
    // go to one run each, the one read least recently of two jobs as old.
    const runs = (from: number) =>
      s.reads.filter((r) => r.at >= from).map((r) => [r.at / 1000, r.run]);
    expect(runs(50_000)).toEqual([
      [50, 1],
      [75, 2],
      [90, 1],
      [100, 2],
      [110, 1],
      [130, 2],
    ]);
  });

  it("reads 50 one-job runs under the cap, at most once a submit time, a later run's JobAssigned reads before them", async () => {
    const s = starts(() => [queued()]);
    for (let run = 1; run <= 50; run++) {
      s.watch.observe(ROUTE, assignedJob({ workflowRunId: run }));
      s.watch.submitted(ROUTE);
    }
    await s.until(30_000);
    // The cap: 5 at first, then one a second.
    expect(s.reads.length).toBeLessThanOrEqual(5 + 30);
    // A run assigned now gets its 3 s read on time, ahead of the submits'
    // overdue 25 s times.
    s.watch.observe(ROUTE, assignedJob({ workflowRunId: 51 }));
    await s.until(33_000);
    expect(s.reads.at(-1)).toMatchObject({ at: 33_000, run: 51 });
    // The submits' times, one run each: of jobs as old, the least recently
    // read.
    const before = s.reads.length;
    await s.until(40_000);
    const next = s.reads.slice(before).map((r) => r.run);
    expect(next.length).toBeGreaterThan(0);
    expect(new Set(next).size).toBe(next.length);
    await s.until(30 * 60_000);
    // 3 a job and 7 a submit, at most.
    expect(s.reads.length).toBeLessThanOrEqual(51 * 3 + 50 * 7);
  });

  it("doesn't give every submit read time to a run whose job never starts", async () => {
    const s = starts(() => [queued()]);
    s.watch.observe(ROUTE, assignedJob({ workflowRunId: 1 }));
    await s.until(1_000);
    s.watch.observe(ROUTE, assignedJob({ workflowRunId: 2 }));
    // Two submits 3 s apart: read times in pairs, past the 2 s gap.
    s.watch.submitted(ROUTE);
    await s.until(4_000);
    s.watch.submitted(ROUTE);
    await s.until(200_000);
    const reads = (run: number) =>
      s.reads.filter((r) => r.run === run && r.at > 20_000).length;
    // Run 1 has the older job and takes the first of each pair; run 2 the
    // second.
    expect([reads(1), reads(2)]).toEqual([7, 7]);
  });

  it('reads submit times the cap holds back for up to 60 s, then drops them, and rotates the route read first, so neither builds a backlog', async () => {
    const other = { ...ROUTE, code: 'b8', label: 'other' };
    const s = starts(
      () => [queued()],
      () => 25_000,
    );
    for (let run = 1; run <= 40; run++)
      s.watch.observe(
        run <= 20 ? ROUTE : other,
        assignedJob({ workflowRunId: run }),
      );
    await s.until(20_000);
    // 10 submits a route: 40 read times each at 45 s, far past the cap.
    for (let i = 0; i < 10; i++) {
      s.watch.submitted(ROUTE);
      s.watch.submitted(other);
    }
    const before = s.reads.length;
    await s.until(50_000);
    const runs = s.reads.slice(before).map((r) => r.run);
    // Both routes get reads.
    expect(runs.some((r) => r <= 20)).toBe(true);
    expect(runs.some((r) => r > 20)).toBe(true);
    // Each submit adds times at 45 (four), 55, 65 and 85 s: 140 in all, more
    // than the cap reads by 145 s. Held ones are read one a second for up to
    // 60 s late, then dropped: nothing after the 85 s times' end.
    await s.until(139_000);
    const at139 = s.reads.length;
    await s.until(145_000);
    expect(s.reads.length).toBeGreaterThan(at139);
    const at145 = s.reads.length;
    await s.until(160_000);
    expect(s.reads).toHaveLength(at145);
  });

  it('keeps the submit times a run in its gap could use, until it can read', async () => {
    const s = starts(
      () => [queued()],
      () => 14_000,
    );
    s.watch.observe(ROUTE, assignedJob({ workflowRunId: 1 }));
    s.watch.submitted(ROUTE);
    await s.until(10_000);
    s.watch.observe(ROUTE, assignedJob({ workflowRunId: 2 }));
    // At 14 s, four times are due: run 1 reads one, and run 2, read at 13 s,
    // is in its gap. It reads another of them at 15 s.
    await s.until(15_000);
    expect(
      s.reads.filter((r) => r.at >= 14_000).map((r) => [r.at / 1000, r.run]),
    ).toEqual([
      [14, 1],
      [15, 2],
    ]);
  });

  it('keeps a read time the cap holds back due, and spends it a second later', async () => {
    const s = starts(
      () => [queued()],
      () => 25_000,
    );
    for (let run = 1; run <= 8; run++)
      s.watch.observe(ROUTE, assignedJob({ workflowRunId: run }));
    // JobAssigned's reads are over, and the cap full again.
    await s.until(60_000);
    const before = s.reads.length;
    // Two submits: 8 read times at 85 s.
    s.watch.submitted(ROUTE);
    s.watch.submitted(ROUTE);
    await s.until(88_000);
    const at = s.reads.slice(before).map((r) => r.at / 1000);
    expect(at).toEqual([85, 85, 85, 85, 85, 86, 87, 88]);
    expect(new Set(s.reads.slice(before).map((r) => r.run)).size).toBe(8);
  });

  it('starts a job whose runner the list names only on a later read', async () => {
    let listed = [queued()];
    const s = starts(() => listed);
    s.watch.observe(ROUTE, assignedJob());
    s.watch.submitted(ROUTE);
    await s.until(30_000);
    expect(s.started).toEqual([]);
    listed = [rest({ startedAt: 47_000 })];
    await s.until(50_000);
    expect(s.started).toMatchObject([{ startedAt: 47_000 }]);
    expect(s.reads.map((r) => r.at / 1000)).toEqual([3, 8, 15, 25, 50]);
  });

  it('leaves to JobStarted a job heard started first, a shared name, another attempt, label or runner, or a job missing run fields', async () => {
    const cases: [Partial<JobMessage>, Listed[]][] = [
      [{}, [rest(), rest()]],
      [{}, [rest({ labels: ['other'] })]],
      [{}, [rest({ runnerName: 'bmabc12-b8-00000001' })]],
      [{}, [rest({ runnerName: 'someone-elses' })]],
      [{}, [rest({ done: true })]],
      [{ jobWorkflowRef: '' }, [rest()]],
      [{ eventName: '' }, [rest()]],
    ];
    for (const [fields, listed] of cases) {
      const s = starts(() => listed);
      s.watch.observe(ROUTE, assignedJob(fields));
      await s.until(100_000);
      expect(s.started).toEqual([]);
    }
    // Another attempt than the one first listed.
    let listed = [queued()];
    const s = starts(() => listed);
    s.watch.observe(ROUTE, assignedJob());
    await s.until(3_000);
    listed = [rest({ attempt: '2:def' })];
    await s.until(100_000);
    expect(s.started).toEqual([]);
    expect(s.reads).toHaveLength(2);
    // JobStarted heard first.
    const first = starts(() => [rest()]);
    first.watch.observe(ROUTE, assignedJob());
    first.watch.observe(
      ROUTE,
      message('JobStarted', { jobWorkflowRef: REF, runnerName: RUNNER }),
    );
    await first.until(100_000);
    expect(first.reads).toEqual([]);
    expect(first.logs).toMatchObject([{ reads: 0, fromList: 0 }]);
  });

  it('keeps a redelivered job on its first schedule', async () => {
    const s = starts(() => [queued()]);
    s.watch.observe(ROUTE, assignedJob());
    await s.until(2_000);
    s.watch.observe(ROUTE, assignedJob());
    await s.until(200_000);
    expect(s.reads.map((r) => r.at / 1000)).toEqual(AFTER_S);
  });

  it('reads at most 5 at once, and pauses below the reserve and on a rate-limit refusal', async () => {
    let answer: () => Listed[] | RunJobs = () => [queued()];
    const s = starts(() => answer());
    for (let run = 1; run <= 8; run++)
      s.watch.observe(ROUTE, assignedJob({ workflowRunId: run }));
    s.watch.submitted(ROUTE);
    await s.until(3_000);
    expect(s.reads).toHaveLength(5);
    // The next second's token reads one more.
    await s.until(4_000);
    expect(s.reads).toHaveLength(6);

    answer = () => ({
      etag: undefined,
      jobs: [queued()],
      rate: { remaining: 1_000, limit: 5_000, reset: 60_000 },
    });
    await s.until(5_000);
    expect(s.logs).toContainEqual({
      msg: 'job start reads paused',
      seconds: 55,
    });
    const held = s.reads.length;
    await s.until(59_000);
    expect(s.reads).toHaveLength(held);

    answer = () => {
      throw Object.assign(new Error('limit'), {
        status: 403,
        response: { headers: { 'retry-after': '30' } },
      });
    };
    // The 50 s submit time is 10 s late after the hold, and still read.
    await s.until(61_000);
    expect(s.logs.at(-1)).toEqual({
      msg: 'job start reads paused',
      seconds: 30,
    });
    // Held to 90 s: the 75 s time is too late by then; 90 s's is read.
    const refused = s.reads.length;
    await s.until(89_000);
    expect(s.reads).toHaveLength(refused);
    await s.until(90_000);
    expect(s.reads.length).toBeGreaterThan(refused);
  });

  it("holds its reads on a 429 through the listener's retrying octokit", async () => {
    const { fetch, calls } = fakeGitHub({
      'GET https://api.github.com/repos/acme/app/actions/runs/7/jobs': json(
        429,
        {},
        { 'retry-after': '120' },
      ),
    });
    const octokit = octokitFor(retryingFetch(fetch, { sleep: async () => {} }));
    let now = 0;
    const logs: Record<string, unknown>[] = [];
    const watch = new Starts({
      jobs: runJobs(octokit, fetch),
      waiting: () => true,
      started: () => {},
      boot: () => 60_000,
      log: (entry) => logs.push(entry),
      now: () => now,
    });
    watch.observe(ROUTE, assignedJob());
    // Its reads at 60 s and after are held.
    watch.submitted(ROUTE);
    for (; now <= 120_000; now += 1_000) await watch.poll();
    expect(calls).toHaveLength(1);
    // After the hold, one read for the submit's times still under 60 s late
    // (70 s's on), refused again; past that hold every time is too late.
    for (; now <= 31 * 60_000; now += 10_000) await watch.poll();
    expect(calls).toHaveLength(2);
    expect(logs).toEqual([
      { msg: 'job start reads paused', seconds: 120 },
      { msg: 'job start reads paused', seconds: 120 },
      {
        msg: 'job start reads',
        run: 'acme/app/7',
        reads: 2,
        unchanged: 0,
        fromList: 0,
      },
    ]);
  });
});

describe('timedSubmits', () => {
  it("times reads for the route its runner's name names, once its submit lands", async () => {
    const other = { ...ROUTE, code: 'b8', label: 'other' };
    let fail = false;
    const jobs = {
      submit: async () => {
        if (fail) throw new Error('502');
      },
    } as unknown as RunnerJobs;
    const timed: string[] = [];
    const wrapped = timedSubmits(jobs, 'abc12', [ROUTE, other], {
      submitted: (route) => timed.push(route.code),
    });
    const spec = (id: string): RunnerSpec => ({
      id,
      cloud: 'aws',
      regions: ['us-east-2'],
      credentials: 'bm-aws',
      vmTypes: ['m6a.xlarge'],
      kvm: false,
      vcpus: 4,
      spot: true,
      jitConfig: 'jit',
    });
    await wrapped.submit(spec('bmabc12-b8-00000001'));
    await wrapped.submit(spec('bmabc12-a4-00000002'));
    // Another install's runner, and a route this listener doesn't have.
    await wrapped.submit(spec('bmzzz99-a4-00000003'));
    await wrapped.submit(spec('bmabc12-c2-00000004'));
    expect(timed).toEqual(['b8', 'a4']);
    // A submit that throws times nothing.
    fail = true;
    await expect(wrapped.submit(spec('bmabc12-a4-00000005'))).rejects.toThrow(
      '502',
    );
    expect(timed).toEqual(['b8', 'a4']);
  });
});
