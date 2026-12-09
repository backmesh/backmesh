// A job's start, from the REST jobs list ahead of its JobStarted, for its
// cache token: GitHub sends JobStarted to the listener late and in batches
// (v0.7.2: the token came a median 21 s into the job, the mint and the
// Secret's delivery under 2 s of that), while the list names the job's
// runner about 2 s after its start (#94's measurement, 2026-11-22).
// JobAssigned names no runner, and a cold runner takes its job when it's up,
// so each run with a job assigned to this listener and not yet started is
// read, one read for all of the run's jobs, a few seconds after the job's
// JobAssigned (`AFTER_S`), for a runner already waiting, and around when each
// runner this listener submits on the job's route should be up (`BOOT_RANKS`
// of the planner's boot estimate, then `PAST_BOOT_S`), for a cold one. A
// runner the cloud refuses waits minutes for its launch, so a job's start
// follows its runner, not its JobAssigned: on v0.7.3-rc.2's GCP and Azure
// bursts only 9 and 5 of 50 started within 90 s of it, against 1-4 s after
// their VM ran. A job is watched until it's started, or for `WATCH_MS`;
// JobStarted stays the fallback.
//
// The cost: at most `AFTER_S.length` reads a run's wave, and
// `BOOT_RANKS.length + PAST_BOOT_S.length` a runner submitted, each read
// time spent on one of the route's watched runs, the oldest job's first, so
// many runs waiting on one route don't multiply it. Each read is conditional
// on the run's last ETag (a 304 costs none of the hourly limit); at most 60 a
// minute, 5 at once, for GitHub's secondary limits; none below a reserve of
// the hourly limit, nor while GitHub asks for a pause. Each run's watch logs
// its reads as `job start reads`.
import { setTimeout as sleep } from 'node:timers/promises';

import type { WorkflowRun } from '../github/checks.js';
import type { Log } from '../github/retry.js';
import type { RunJobs } from '../github/runs.js';
import type { JobMessage } from '../github/types.js';
import { codeOf, type Route } from './routes.js';
import type { RunnerJobs } from './runner-jobs.js';

// Seconds from a job's JobAssigned, for a runner already waiting. One the
// limits held back longer than LATE_MS is skipped: that runner's job would
// have started by then.
export const AFTER_S = [3, 8, 15];
const LATE_MS = 5_000;
// From each submit on the route: these ranks of the planner's boot estimate
// for the route's label (the one a cue's runner is timed by), then these
// seconds past the last, for a boot slower than most.
export const BOOT_RANKS = [0.25, 0.5, 0.75, 0.9];
export const PAST_BOOT_S = [10, 20, 40];
// A submit's read time the limits hold back stays due this long, then is
// dropped, so a burst past the cap holds at most about a minute of reads
// back rather than building an ever longer backlog. Longer than LATE_MS: when
// many runs' runners start within seconds, reading the held times in turn is
// what catches their starts (v0.7.4-rc.3's 5 s and rc.4's 15 s cut the
// token's pooled p50 in a 50-run burst from rc.2's 7.1 s to 8.7 and 11.0 s).
const BOOT_LATE_MS = 60_000;
// A job not started by then is left to JobStarted.
const WATCH_MS = 30 * 60_000;
// A run's due reads a little apart share one.
const GAP_MS = 2_000;
// About one submit's read times apart: a run read this recently lets the
// others have them.
const RECENT_MS = 10_000;
const PER_MS = 60 / 60_000;
const AT_ONCE = 5;
const READ_TIMEOUT_MS = 10_000;
// Kept for the listener's other reads: 1,500 of 5,000, 2,500 of 12,500.
const RESERVE = (limit: number) => Math.max(1_500, limit * 0.2);
// A refusal for the rate limit with no retry-after.
const PAUSE_MS = 60_000;

export interface StartsDeps {
  jobs(run: WorkflowRun, etag?: string, signal?: AbortSignal): Promise<RunJobs>;
  // Whether `runner` is one of `route`'s still waiting for its job.
  waiting(route: Route, runner: string): boolean;
  // The `p` rank of the route's boot, submit to taking a job (ms).
  boot(route: Route, p: number): number;
  // `startedAt`: GitHub's, from the list.
  started(route: Route, job: JobMessage, startedAt: number): void;
  log: Log;
  now?: () => number;
}

interface Watched {
  route: Route;
  job: JobMessage;
  at: number;
  // The run attempt and head SHA the list first named it with.
  attempt?: string;
}

interface Run {
  key: string;
  run: WorkflowRun;
  jobs: Map<string, Watched>;
  // The last read's start.
  last: number;
  etag?: string;
  reading?: true;
  // Logged when its watch ends: reads, 304s among them, tokens started.
  counts: { reads: number; unchanged: number; fromList: number };
}

const key = (job: JobMessage) =>
  `${job.ownerName}/${job.repositoryName}/${job.workflowRunId}`;

export class Starts {
  private readonly runs = new Map<string, Run>();
  // Each route's read times from its submits not yet spent, by route code,
  // ascending.
  private readonly boots = new Map<string, number[]>();
  private tokens = AT_ONCE;
  private reading = 0;
  private filledAt: number;
  private heldUntil = -Infinity;
  // Which route's submit times go first this poll.
  private turn = 0;
  private reset = -Infinity;

  constructor(private readonly deps: StartsDeps) {
    this.filledAt = this.now();
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  observe(route: Route, job: JobMessage): void {
    if (job.messageType === 'JobAssigned') {
      // Never a job whose run or ref can't be read.
      if (
        !job.jobId ||
        !job.ownerName ||
        !job.repositoryName ||
        !job.workflowRunId ||
        !job.jobWorkflowRef ||
        !job.eventName
      )
        return;
      let run = this.runs.get(key(job));
      if (!run) {
        run = {
          key: key(job),
          run: {
            owner: job.ownerName,
            repo: job.repositoryName,
            runId: job.workflowRunId,
          },
          jobs: new Map(),
          last: -Infinity,
          counts: { reads: 0, unchanged: 0, fromList: 0 },
        };
        this.runs.set(key(job), run);
      }
      // A redelivery keeps the job's schedule.
      if (run.jobs.has(job.jobId)) return;
      run.jobs.set(job.jobId, { route, job, at: this.now() });
    } else if (
      job.messageType === 'JobStarted' ||
      job.messageType === 'JobCompleted'
    ) {
      const run = this.runs.get(key(job));
      if (run?.jobs.delete(job.jobId)) this.end(run);
    }
  }

  // After each runner's submit on `route`: read times around when it should
  // be up, each one read of the route's watched runs.
  submitted(route: Route): void {
    const now = this.now();
    const boots = BOOT_RANKS.map((p) => now + this.deps.boot(route, p));
    const last = Math.max(...boots);
    const at = [...boots, ...PAST_BOOT_S.map((s) => last + s * 1000)];
    this.boots.set(
      route.code,
      [...(this.boots.get(route.code) ?? []), ...at].sort((a, b) => a - b),
    );
  }

  // A run's next read after its jobs' JobAssigned: their first time since
  // its last read and not too late, at least a gap after that read.
  private early(run: Run, now: number): number {
    let due = Infinity;
    for (const w of run.jobs.values()) {
      const after = Math.max(run.last, w.at, now - LATE_MS);
      const at = AFTER_S.map((s) => w.at + s * 1000).find((t) => t > after);
      due = Math.min(due, at ?? Infinity);
    }
    return Math.max(due, run.last + GAP_MS);
  }

  // The route's runs to read for its submits' due read times, one run a
  // time: those with a job assigned by the latest, each at least a gap after
  // its last read. Runs read within RECENT_MS go last, so a run whose job
  // never starts doesn't take every time; then the oldest job's run first,
  // then the least recently read. `all`: whether every such run is ready,
  // none reading or within its gap.
  private forBoots(
    code: string,
    due: number[],
  ): { ready: Run[]; all: boolean } {
    const oldest = (run: Run) =>
      Math.min(
        ...[...run.jobs.values()]
          .filter((w) => w.route.code === code && w.at < due.at(-1)!)
          .map((w) => w.at),
      );
    const runs = [...this.runs.values()].filter((run) =>
      Number.isFinite(oldest(run)),
    );
    const now = this.now();
    const recent = (run: Run) => Number(now - run.last < RECENT_MS);
    const ready = runs
      .filter((run) => !run.reading && now >= run.last + GAP_MS)
      .sort(
        (a, b) =>
          recent(a) - recent(b) || oldest(a) - oldest(b) || a.last - b.last,
      );
    return { ready, all: ready.length === runs.length };
  }

  // Ends a run's watch, logging its reads, once no job is left.
  private end(run: Run) {
    if (run.jobs.size > 0 || run.reading) return;
    this.runs.delete(run.key);
    const { owner, repo, runId } = run.run;
    this.deps.log({
      msg: 'job start reads',
      run: `${owner}/${repo}/${runId}`,
      ...run.counts,
    });
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      void this.poll();
      await sleep(1_000, undefined, { signal }).catch(() => undefined);
    }
  }

  // Starts the due reads while the limits allow.
  poll(): Promise<void> {
    const now = this.now();
    this.tokens = Math.min(
      AT_ONCE,
      this.tokens + (now - this.filledAt) * PER_MS,
    );
    this.filledAt = now;
    for (const run of this.runs.values()) {
      for (const [id, w] of run.jobs)
        if (!run.reading && now - w.at > WATCH_MS) run.jobs.delete(id);
      this.end(run);
    }
    if (now < this.heldUntil) return Promise.resolve();
    const reads: Promise<void>[] = [];
    const read = (run: Run) => {
      if (this.tokens < 1 || this.reading >= AT_ONCE) return false;
      this.tokens -= 1;
      reads.push(this.read(run));
      return true;
    };
    // JobAssigned's reads first, the earliest due first: they're few, and
    // a runner already waiting starts its job at once.
    const early = [...this.runs.values()]
      .filter((run) => !run.reading)
      .map((run) => ({ run, at: this.early(run, now) }))
      .filter(({ at }) => at <= now)
      .sort((a, b) => a.at - b.at);
    for (const { run } of early) if (!read(run)) break;
    // Then the submits', a different route first each poll. Each run read
    // spends one due time. A time the limits hold back, or that waits for a
    // run reading or in its gap, stays due until BOOT_LATE_MS late.
    const codes = [...this.boots.keys()];
    const first = this.turn++ % Math.max(1, codes.length);
    for (const code of [...codes.slice(first), ...codes.slice(0, first)]) {
      const times = this.boots.get(code)!.filter((t) => t > now - BOOT_LATE_MS);
      const due = times.filter((t) => t <= now);
      const { ready, all } = due.length
        ? this.forBoots(code, due)
        : { ready: [], all: true };
      const n = Math.min(ready.length, due.length);
      let spent = 0;
      while (spent < n && read(ready[spent]!)) spent++;
      // Every run that could use a time was read: the rest are spent too.
      // Otherwise they wait for a run that's reading or in its gap, until
      // BOOT_LATE_MS.
      if (all && spent === n) spent = due.length;
      const left = times.slice(spent);
      if (left.length) this.boots.set(code, left);
      else this.boots.delete(code);
    }
    return Promise.all(reads).then(() => undefined);
  }

  private async read(run: Run): Promise<void> {
    run.reading = true;
    run.last = this.now();
    this.reading++;
    run.counts.reads++;
    let listed: RunJobs | undefined;
    try {
      listed = await this.deps.jobs(
        run.run,
        run.etag,
        AbortSignal.timeout(READ_TIMEOUT_MS),
      );
    } catch (error) {
      this.refused(error);
    }
    delete run.reading;
    this.reading--;
    if (listed) this.listed(run, listed);
    this.end(run);
  }

  private refused(error: unknown) {
    const { status, response } = error as {
      status?: number;
      response?: { headers?: Record<string, unknown> };
    };
    const after = Number(response?.headers?.['retry-after']);
    const remaining = Number(response?.headers?.['x-ratelimit-remaining']);
    if (status === 429 || (status === 403 && (after > 0 || remaining === 0)))
      this.hold(
        after > 0
          ? this.now() + after * 1000
          : this.reset > this.now()
            ? this.reset
            : this.now() + PAUSE_MS,
      );
  }

  private hold(until: number) {
    if (until <= this.heldUntil) return;
    this.heldUntil = until;
    this.deps.log({
      msg: 'job start reads paused',
      seconds: Math.ceil((until - this.now()) / 1000),
    });
  }

  private listed(run: Run, listed: RunJobs) {
    run.etag = listed.etag;
    if (listed.rate) {
      this.reset = listed.rate.reset;
      if (listed.rate.remaining < RESERVE(listed.rate.limit))
        this.hold(listed.rate.reset);
    }
    if (!listed.jobs) {
      run.counts.unchanged++;
      return;
    }
    // Those still watched once the list answered: a JobStarted heard
    // meanwhile has started its job.
    const watched = [...run.jobs.values()];
    for (const w of watched) {
      const name = w.job.jobDisplayName;
      const named = listed.jobs.filter((job) => job.name === name);
      const [job] = named;
      // A name two jobs share can't say which one started, nor a run moved
      // to another attempt which job was assigned; JobStarted can.
      w.attempt ??= job?.attempt;
      if (
        !job ||
        named.length !== 1 ||
        watched.filter((o) => o.job.jobDisplayName === name).length !== 1 ||
        job.attempt !== w.attempt ||
        job.done
      ) {
        run.jobs.delete(w.job.jobId);
        continue;
      }
      if (!job.runnerName || job.startedAt === null) continue;
      run.jobs.delete(w.job.jobId);
      if (
        job.labels.includes(w.route.label) &&
        this.deps.waiting(w.route, job.runnerName)
      ) {
        run.counts.fromList++;
        this.deps.started(
          w.route,
          { ...w.job, messageType: 'JobStarted', runnerName: job.runnerName },
          job.startedAt,
        );
      }
    }
  }
}

// `jobs` whose each submit that lands times `starts`' reads for the
// runner's route, found by its name's code.
export function timedSubmits(
  jobs: RunnerJobs,
  install: string,
  routes: readonly Route[],
  starts: Pick<Starts, 'submitted'>,
): RunnerJobs {
  return {
    ...jobs,
    submit: async (spec) => {
      await jobs.submit(spec);
      const route = routes.find((r) => r.code === codeOf(install, spec.id));
      if (route) starts.submitted(route);
    },
  };
}
