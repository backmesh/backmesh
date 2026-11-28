// The control-plane burst (README.md): pushes the cue benchmark's target
// (benchmarks/cue/target) to a burst/<nonce> branch of the test org's
// repository as one workflow of JOBS jobs on LABEL, or with RUNS=true as
// JOBS workflows of one job each, so they queue at once, and reads their
// times from the rows its report.mjs writes. Run by e2e.yml's test-org leg,
// with `burst`, on the leg's installation:
//
//   TARGET_REPO=backmesh-dryrun/e2e LABEL=backmesh-ubuntu-2404-4vcpu JOBS=60 \
//   GIT_SSH_COMMAND='ssh -i <deploy key>' OUTPUT_DIR=… \
//     node benchmarks/control-plane-burst/run.ts
//
// On a timeout or a cancel it pushes burst-cancel/<nonce>, whose workflow
// cancels the burst's runs, so no queued job is left for the next leg's
// runners on the same label; then it deletes both branches.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const repo = env('TARGET_REPO');
const label = env('LABEL');
const jobs = Number(env('JOBS'));
const out = env('OUTPUT_DIR');
// Seconds each job sleeps after Marker, so a late cache token still lands
// in the job and its time shows in the job's log; 0 adds no step.
const hold = Number(process.env.HOLD ?? 0);
// JOBS one-job runs instead of one run, for the listener's reads across
// many runs waiting on one label.
const runs = process.env.RUNS === 'true';
// report.mjs reads one page of the run's jobs.
if (!Number.isInteger(jobs) || jobs < 1 || jobs > 99) {
  throw new Error('JOBS takes 1 to 99 jobs: report.mjs reads 100 at most');
}
// The burst on a small spot quota queues in waves.
const RESULT_WAIT_MS = 120 * 60_000;
const target = new URL('../cue/target/', import.meta.url).pathname;
const nonce = randomUUID();
const BRANCH = `burst/${nonce}`;
const CANCEL = `burst-cancel/${nonce}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const work = await mkdtemp(join(tmpdir(), 'burst-'));
const git = async (...args: string[]) =>
  (await run('git', args, { cwd: work })).stdout.trim();

await git('clone', '-q', '--depth=1', `git@github.com:${repo}.git`, '.');
await git('config', 'user.name', 'backmesh control-plane burst');
await git('config', 'user.email', 'burst@users.noreply.github.com');
// report.mjs writes its rows to the results branch, which must exist.
if (!(await git('ls-remote', 'origin', 'refs/heads/results'))) {
  await git('switch', '-q', '--orphan', 'results');
  await git('commit', '-q', '--allow-empty', '-m', 'Burst results');
  await git('push', '-q', 'origin', 'HEAD:refs/heads/results');
}
// Only the target's files: the repository's own workflows don't run.
await git('switch', '-q', '--orphan', 'burst');
await mkdir(join(work, '.github/workflows'), { recursive: true });
for (const file of ['package.json', 'yarn.lock', 'report.mjs']) {
  await copyFile(join(target, file), join(work, file));
}
const bench = await readFile(join(target, 'bench.yml'), 'utf8');
const shards = Array.from({ length: jobs }, (_, i) => i + 1);
// Each run's row is results/<sha>.json, or results/<sha>-<shard>.json for
// one of the one-job runs.
const workflow = (shards: number[], row?: number) =>
  bench
    .replace('__LABEL__', label)
    .replace('__BRANCH__', BRANCH)
    .replace('__SHARDS__', JSON.stringify(shards))
    .replace(
      '        run: echo marker\n',
      `        run: echo marker\n${hold > 0 ? `\n      - name: Hold\n        run: sleep ${hold}\n` : ''}`,
    )
    .replace(
      '          GH_TOKEN: ${{ github.token }}\n',
      `          GH_TOKEN: \${{ github.token }}\n${row ? `          RESULT: \${{ github.sha }}-${row}\n` : ''}`,
    );
if (runs) {
  for (const shard of shards) {
    await writeFile(
      join(work, `.github/workflows/bench-${label}-r${shard}.yml`),
      workflow([shard], shard),
    );
  }
} else {
  await writeFile(
    join(work, `.github/workflows/bench-${label}-w${jobs}.yml`),
    workflow(shards),
  );
}
await writeFile(
  join(work, '.github/workflows/cancel.yml'),
  `name: Cancel burst
on:
  push:
    branches: [${CANCEL}]
permissions: {}
jobs:
  cancel:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      actions: write
    steps:
      - env:
          GH_TOKEN: \${{ github.token }}
          GH_REPO: \${{ github.repository }}
        run: gh run list --branch ${BRANCH} --limit 200 --json databaseId --jq '.[].databaseId' | xargs -rn1 gh run cancel
`,
);
await git('add', '-A');
await git('commit', '-q', '-m', BRANCH);
const sha = await git('rev-parse', 'HEAD');

// Cancels the burst's run, then deletes both branches; a failed delete
// only warns.
let done = false;
async function cleanUp(cancel: boolean) {
  if (cancel) await git('push', '-q', 'origin', `HEAD:refs/heads/${CANCEL}`);
  for (const branch of cancel ? [BRANCH, CANCEL] : [BRANCH]) {
    await git('push', '-q', 'origin', '--delete', branch).catch((e: unknown) =>
      console.log(`::warning::couldn't delete ${branch}: ${String(e)}`),
    );
  }
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    if (!done) void cleanUp(true).finally(() => process.exit(130));
  });
}

interface Step {
  name: string;
  startedAt: string | null;
  conclusion: string | null;
}
type Job = { createdAt: string; startedAt: string | null; steps: Step[] };

// Every run's row, merged.
const names = runs ? shards.map((s) => `${sha}-${s}`) : [sha];
const rows = new Map<string, Job[]>();
let row: { jobs: Job[] } | undefined;
// A failed push or fetch cleans up too.
try {
  await git('push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
  const deadline = Date.now() + RESULT_WAIT_MS;
  while (rows.size < names.length && Date.now() < deadline) {
    await sleep(15_000);
    await git('fetch', '-q', 'origin', 'results');
    for (const name of names.filter((n) => !rows.has(n))) {
      const text = await git('show', `FETCH_HEAD:results/${name}.json`).catch(
        () => undefined,
      );
      if (text) rows.set(name, (JSON.parse(text) as { jobs: Job[] }).jobs);
    }
  }
  if (rows.size === names.length) row = { jobs: [...rows.values()].flat() };
} finally {
  done = true;
  await cleanUp(!row);
}
if (!row) {
  throw new Error(
    `${rows.size} of ${names.length} rows for ${sha} within ${RESULT_WAIT_MS / 60_000} min`,
  );
}

// Nearest rank, over whole seconds, as GitHub's times are.
const seconds = (from: string, to: string | null | undefined) =>
  to ? Math.round((Date.parse(to) - Date.parse(from)) / 1000) : undefined;
const figure = (values: (number | undefined)[]) => {
  const s = values.filter((v) => v !== undefined).sort((a, b) => a - b);
  const at = (p: number) => s[Math.max(0, Math.ceil(p * s.length) - 1)];
  return { p50: at(0.5), p90: at(0.9), max: s.at(-1) };
};
const marker = (job: Job) => job.steps.find((s) => s.name === 'Marker');
const result = {
  label,
  failed: row.jobs.filter((j) => marker(j)?.conclusion !== 'success').length,
  queuedToAssigned: figure(
    row.jobs.map((j) => seconds(j.createdAt, j.startedAt)),
  ),
  queuedToFirstStep: figure(
    row.jobs.map((j) => seconds(j.createdAt, marker(j)?.startedAt)),
  ),
};
await writeFile(
  join(out, 'result.json'),
  `${JSON.stringify({ ...result, row }, null, 2)}\n`,
);
const { failed, queuedToAssigned: a, queuedToFirstStep: f } = result;
const summary = `Burst of ${jobs} jobs${runs ? ', one a run,' : ''} on \`${label}\`: ${failed} failed; queued to assigned p50 ${a.p50} s, p90 ${a.p90} s, max ${a.max} s; queued to first step p50 ${f.p50} s, p90 ${f.p90} s, max ${f.max} s.\n`;
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) {
  await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
}
