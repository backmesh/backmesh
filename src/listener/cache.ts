// The cache's tokens: each runner's own
// Secret, `pending` at submit, `ready` with scoped tokens minted at
// JobStarted, renewed every 10 minutes until its Job ends or 10 minutes after
// JobCompleted (the upload after the job), then deleted.
import { ORPCError } from '@orpc/client';

import type { AnycloudApi } from '../anycloud/client.js';
import {
  bucketName,
  refPrefix,
  SECRET_KEY,
  secretName,
  type CacheFile,
  type RefLabel,
} from '../cache/format.js';
import type { Log } from '../github/retry.js';
import type { JobMessage } from '../github/types.js';
import type { RunFacts } from '../github/runs.js';
import type { Route } from './routes.js';
import { COMPLETED_GRACE_MS } from './scaler.js';
import { sweepBuckets, type SweptBucket } from './sweep.js';

const RENEW_MS = 10 * 60_000;
const RETRY_MS = 30_000;
// A Secret this old whose runner Job isn't listed is an orphan.
const ORPHAN_MS = 10 * 60_000;
const DAY = 24 * 3_600_000;
// A run's facts serve its burst's jobs: one read, not one per job.
const RUN_KEPT_MS = 10 * 60_000;
// The same grants' tokens serve each runner that asks this soon after their
// mint: a run's runners in one region ask for the same, and a GCP mint takes
// seconds (v0.7.3-rc.2's burst: 5.8 s from the start heard to the token's
// save, against 1.5 s on AWS and 0.35 s on Azure). They're renewed on the
// mint's schedule, so each still has over 10 minutes when it's saved.
const SHARED_MS = 2 * 60_000;
const LIFETIME_S = 900;

export type Refs = Partial<Record<RefLabel, string>>;

const PR_EVENTS = [
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
];
const EVENTS = new Set([
  ...PR_EVENTS,
  'push',
  'merge_group',
  'workflow_dispatch',
  'schedule',
]);

// Own, base and default, from GitHub's message and run, never the job's.
export function deriveRefs(
  job: Pick<
    JobMessage,
    'eventName' | 'jobWorkflowRef' | 'ownerName' | 'repositoryName'
  >,
  run: RunFacts,
): Refs {
  const refs: Refs = { default: `refs/heads/${run.defaultBranch}` };
  const repo = `${job.ownerName}/${job.repositoryName}`.toLowerCase();
  const [workflow = '', ref = ''] = job.jobWorkflowRef.split(/@(?=[^@]*$)/);
  const [owner, name, ...path] = workflow.split('/');
  const reusable = path.join('/') !== run.path;
  const pr = Number(/^refs\/pull\/(\d+)\/merge$/.exec(ref)?.[1]);
  const listed = run.pullRequests.find((p) => p.number === pr);
  const isPr = PR_EVENTS.includes(job.eventName);
  const queued =
    /^refs\/heads\/gh-readonly-queue\/(.+)\/pr-\d+-[0-9a-f]+$/.exec(ref);
  if (job.eventName === 'merge_group' && queued)
    refs.base = `refs/heads/${queued[1]}`;
  if (isPr && listed) refs.base = `refs/heads/${listed.baseRef}`;
  if (!EVENTS.has(job.eventName) || `${owner}/${name}`.toLowerCase() !== repo)
    return refs;
  // A fork's pull request reads only, in every repository: its writes could
  // evict the default branch's entries.
  const fork = run.headRepository?.toLowerCase() !== repo;
  if (isPr) {
    return pr && !fork && (!reusable || listed) ? { ...refs, own: ref } : refs;
  }
  const short = /^refs\/(heads|tags)\/(.+)$/.exec(ref)?.[2];
  const ok =
    short === run.headBranch &&
    run.headRepository?.toLowerCase() === repo &&
    !(reusable && ref.startsWith('refs/tags/'));
  return ok ? { ...refs, own: ref } : refs;
}

export interface CacheDeps {
  api: AnycloudApi;
  install: string;
  // Swept daily.
  buckets: readonly SweptBucket[];
  run(owner: string, repo: string, runId: number): Promise<RunFacts>;
  // Where a started runner's VM is.
  region(runner: string): Promise<string | null>;
  log: Log;
  now?: () => number;
}

interface Runner {
  name: string;
  savedAt: number;
  // `at`: when the listener heard of the start; `rest`: GitHub's start, when
  // the REST jobs list told it before JobStarted (`starts.ts`).
  job?: { route: Route; message: JobMessage; at: number; rest?: number };
  // Its first `ready` save is logged, with the time from hearing of the
  // start, from which source, and how long after GitHub's start that was.
  ready?: true;
  grants?: { region: string; bucket: string; refs: Refs };
  next?: number;
  completedAt?: number;
  listed?: boolean;
  // Saves for one runner run one at a time, and none after its Job ended.
  chain: Promise<void>;
  busy?: boolean;
  ended?: boolean;
}

type Minted = Awaited<ReturnType<AnycloudApi['mintStorageTokens']>>;
type Grants = Parameters<AnycloudApi['mintStorageTokens']>[0]['body']['grants'];

export class CacheTokens {
  private readonly runners = new Map<string, Runner>();
  // Default branches' ref prefixes, which the sweep keeps longest.
  private readonly defaults = new Set<string>();
  private sweptAt = -Infinity;
  private readonly runs = new Map<
    string,
    { facts: Promise<RunFacts>; at: number }
  >();
  // Mints by credentials, region and grants.
  private readonly mints = new Map<
    string,
    { tokens: Promise<Minted>; at: number }
  >();

  constructor(private readonly deps: CacheDeps) {}

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private warn(msg: string, runner: string, error: unknown) {
    this.deps.log({ msg, runner, error: String(error) });
  }

  private save(runner: Runner, file: CacheFile): Promise<void> {
    const step = runner.chain.then(async () => {
      if (runner.ended) return;
      await this.deps.api.saveSecret({
        params: { name: secretName(runner.name) },
        body: { values: { [SECRET_KEY]: JSON.stringify(file) } },
      });
    });
    runner.chain = step.catch(() => undefined);
    return step;
  }

  // Before a runner's submit: its Secret, which the Job then names. Without
  // it the Job is submitted with none and its job uses GitHub's cache.
  async prepare(name: string): Promise<string[] | undefined> {
    const runner = { name, savedAt: this.now(), chain: Promise.resolve() };
    const saved = await this.save(runner, { v: 1, state: 'pending' }).then(
      () => this.runners.set(name, runner),
      (error: unknown) => this.warn('cache secret not saved', name, error),
    );
    return saved ? [secretName(name)] : undefined;
  }

  // After any save in flight, so a mint that lands late can't bring the
  // Secret back.
  private async end(runner: Runner): Promise<void> {
    runner.ended = true;
    this.runners.delete(runner.name);
    await runner.chain;
    await this.remove(runner.name);
  }

  // Whether a runner of this listener's is still waiting for its job.
  waiting(name: string): boolean {
    const runner = this.runners.get(name);
    return runner !== undefined && runner.job === undefined;
  }

  // At JobStarted, or the REST jobs list's start first, `rest` its time;
  // whichever comes second mints nothing.
  started(route: Route, message: JobMessage, rest?: number): void {
    const runner = this.runners.get(message.runnerName);
    // Another listener's, or one with no Secret.
    if (!runner) return;
    // A redelivery, or the second source; the two must name one job.
    if (runner.job) {
      if (runner.job.message.jobId !== message.jobId)
        this.deps.log({
          msg: 'cache job mismatch',
          runner: runner.name,
          minted: runner.job.message.jobId,
          started: message.jobId,
        });
      return;
    }
    runner.job = { route, message, at: this.now(), rest };
    void this.mint(runner);
  }

  completed(name: string): void {
    const runner = this.runners.get(name);
    if (runner) runner.completedAt ??= this.now();
  }

  // Each reconcile, with the listed runner Jobs' names: due renewals, ends
  // and the daily sweeps.
  async tick(listed: ReadonlySet<string>): Promise<void> {
    const now = this.now();
    for (const runner of [...this.runners.values()]) {
      if (listed.has(runner.name)) runner.listed = true;
      // Gone from the listing, or never listed (a refused or lost submit).
      else if (runner.listed || now - runner.savedAt > ORPHAN_MS) {
        await this.end(runner);
        continue;
      }
      const over = now - (runner.completedAt ?? now) >= COMPLETED_GRACE_MS;
      if (!over && runner.next !== undefined && runner.next <= now)
        void this.mint(runner);
    }
    if (now - this.sweptAt < DAY) return;
    this.sweptAt = now;
    void sweepBuckets(
      this.deps.api,
      this.deps.buckets,
      this.deps.log,
      undefined,
      undefined,
      this.defaults,
    );
    // This installation's Secrets whose runner Job is gone, past 10 minutes.
    const prefix = secretName(`bm${this.deps.install}-`);
    const secrets = await this.deps.api.listSecrets({}).catch(() => []);
    for (const { name, updatedAt } of secrets) {
      const runner = name.slice(secretName('').length);
      if (
        name.startsWith(prefix) &&
        !listed.has(runner) &&
        !this.runners.has(runner) &&
        now - updatedAt > ORPHAN_MS
      )
        await this.remove(runner);
    }
  }

  // A failure is retried by the daily sweep.
  private async remove(name: string): Promise<void> {
    await this.deps.api
      .deleteSecret({ params: { name: secretName(name) }, query: {} })
      .catch((error: unknown) =>
        this.warn('cache secret not deleted', name, error),
      );
  }

  // A failed read is read again by the next mint.
  private run(m: JobMessage): Promise<RunFacts> {
    const now = this.now();
    for (const [k, { at }] of this.runs)
      if (now - at > RUN_KEPT_MS) this.runs.delete(k);
    const k = `${m.ownerName}/${m.repositoryName}/${m.workflowRunId}`;
    const kept = this.runs.get(k);
    if (kept) return kept.facts;
    const facts = this.deps.run(m.ownerName, m.repositoryName, m.workflowRunId);
    this.runs.set(k, { facts, at: now });
    facts.catch(() => this.runs.delete(k));
    return facts;
  }

  private async grants({ name, job }: Runner) {
    const [region, run] = await Promise.all([
      this.deps.region(name),
      this.run(job!.message),
    ]);
    if (!region) throw new Error('no region yet');
    const refs = deriveRefs(job!.message, run);
    for (const label of Object.keys(refs) as RefLabel[])
      refs[label] = refPrefix(run.repoId, refs[label]!);
    this.defaults.add(refs.default!);
    return { region, bucket: bucketName(this.deps.install, region), refs };
  }

  // One mint for the same grants within SHARED_MS; a failed one is dropped.
  private minted(
    credentialName: string,
    region: string,
    grants: Grants,
  ): { tokens: Promise<Minted>; at: number; shared: boolean } {
    const now = this.now();
    for (const [k, { at }] of this.mints)
      if (now - at > SHARED_MS) this.mints.delete(k);
    const k = JSON.stringify([credentialName, region, grants]);
    const kept = this.mints.get(k);
    if (kept) return { ...kept, shared: true };
    const tokens = this.deps.api.mintStorageTokens({
      params: { credentialName },
      query: { region },
      body: { lifetimeSeconds: LIFETIME_S, grants },
    });
    this.mints.set(k, { tokens, at: now });
    tokens.catch(() => {
      if (this.mints.get(k)?.tokens === tokens) this.mints.delete(k);
    });
    return { tokens, at: now, shared: false };
  }

  // A refused mint (a 4xx but a 401 or a version mismatch) turns the cache
  // off for this runner; anything else is retried in 30 seconds.
  private async mint(runner: Runner): Promise<void> {
    if (runner.busy) return;
    runner.busy = true;
    runner.next = undefined;
    try {
      const { region, bucket, refs } = (runner.grants ??=
        await this.grants(runner));
      // Own first; a prefix two refs share is granted once.
      const prefixes = [
        ...new Set(
          [refs.own, refs.base, refs.default].filter((p) => p !== undefined),
        ),
      ];
      const asked = this.now();
      const minted = this.minted(
        runner.job!.route.credentials,
        region,
        prefixes.map((prefix) =>
          prefix === refs.own
            ? { bucket, prefix, mode: 'readwrite', noDelete: true }
            : { bucket, prefix, mode: 'read' },
        ),
      );
      const response = await minted.tokens;
      const mintMs = this.now() - asked;
      const tokens = response.tokens.map(
        ({ grants, expiresAt, credentials }) => ({
          prefixes: grants.map((i) => prefixes[i]!),
          expiresAt,
          credentials,
        }),
      );
      const m = runner.job!.message;
      await this.save(runner, {
        v: 1,
        state: 'ready',
        cloud: runner.job!.route.cloud,
        bucket,
        ...('region' in response && { region: response.region }),
        ...('accountUrl' in response && { accountUrl: response.accountUrl }),
        prefixes: refs,
        tokens,
        expiresAt: Math.min(...tokens.map((t) => t.expiresAt)),
        job: {
          workflow: m.jobWorkflowRef.replace(/@[^@]*$/, ''),
          name: m.jobDisplayName,
        },
      });
      runner.next = minted.at + RENEW_MS;
      if (!runner.ready) {
        runner.ready = true;
        const { at, rest } = runner.job!;
        const start = rest ?? m.runnerAssignTime;
        // The runner's restores wait for this.
        this.deps.log({
          msg: 'cache token ready',
          runner: runner.name,
          ms: this.now() - at,
          source: rest === undefined ? 'JobStarted' : 'jobs list',
          heard: start === null ? null : at - start,
          // Of `ms`, the mint's, and whether another runner's served it.
          mintMs,
          shared: minted.shared,
        });
      }
    } catch (error) {
      const refused =
        error instanceof ORPCError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 401 &&
        error.code !== 'CLIENT_VERSION_MISMATCH';
      const off = {
        v: 1 as const,
        state: 'off' as const,
        reason: String(refused && error.code),
      };
      if (refused) await this.save(runner, off).catch(() => undefined);
      else runner.next = this.now() + RETRY_MS;
      this.warn(
        refused ? 'cache token refused' : 'cache token retry',
        runner.name,
        error,
      );
    } finally {
      runner.busy = false;
    }
  }
}
