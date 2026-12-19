# sccache

The spike behind the automatic sccache cache (CI speed #97, row C26,
owner-approved 2026-11-26), and its per-cloud check. The spike ran its proxy
as a job step; the product is `auto-cache.mjs serve` (`src/cache/auto/serve.ts`),
which runner-job starts with the restorer, before the runner, and the
image's rustc wrapper (`runner/rustc-wrapper.sh`), which cargo runs from the
image's `$CARGO_HOME/config.toml`.

[`clouds.ts`](clouds.ts) runs [`target/sccache.yml`](target/sccache.yml)
on each of e2e.yml's test-org legs when it's dispatched with `sccache=true`:

```sh
gh workflow run e2e.yml -f org=backmesh-dryrun -f version=<release> -f sccache=true
```

The job does a cold nushell build through the wrapper and the server. Once
the listener has renewed the job's token (every 10 minutes), it repeats the
build after `cargo clean`, reading its objects back from the bucket. The
check passes when the job did, the cold build wrote, the warm build hit, the
server reported no errors or dropped writes, and the token was renewed
before the warm build.

[`benchmarks/builds`](../../benchmarks/builds/README.md) has the A/B's
`<label>/sccache` and `<label>/rust` arms: the cache on, and off with
`BACKMESH_AUTO_CACHE_SCCACHE=false`. The results below, before the product,
are the spike's proxy's, which uploaded each write before it answered and
dropped those before the token.

## Results

### 2026-11-26, AWS, backmesh 0.7.2

`run.ts` with `<label>/sccache` and `<label>/rust` on our own CI installation,
`backmesh-ubuntu-2404-4vcpu` (every job on an `m8a.xlarge`), 5 rounds, both arms
at once
([results](../../benchmarks/builds/results/experiments/2026-11-26-0.7.2-sccache.json)).
Each round is a cold run on a new branch, then a warm run on the same branch,
which reads the cold run's objects under its own prefix. The figures are the
Build step (`cargo build --release --locked`), the median over 5 rounds, with
p90 (nearest rank) and range.

| nushell 0.116.1      | sccache off              | sccache on               | Change      |
| -------------------- | ------------------------ | ------------------------ | ----------- |
| Warm build           | 221 s (p90 232, 218–232) | 145 s (p90 149, 140–149) | −76 s, −34% |
| Cold build           | 219 s (p90 220, 217–220) | 283 s (p90 288, 274–288) | +64 s, +29% |
| Warm, queued to done | 270 s (p90 279)          | 207 s (p90 213)          | −63 s, −23% |
| Cold, queued to done | 267 s (p90 269)          | 341 s (p90 350)          | +74 s, +28% |

In each comparison every round of one arm beats every round of the other:
the exact two-sided Mann–Whitney p is 0.008 (2 of 252).

- **Hits.** The warm runs hit 4,651 of 4,765 cacheable compiles (97.6%; 952,
  886, 932, 929 and 952 of 953). Each round's misses match the writes its cold
  run dropped before the job's token was ready (0, 67, 17, 24 and 0).
- **Writes.** A cold run wrote a median of 937 objects (887–954) and 535 MB
  (490–544 MB) under the branch's prefix: the bucket's size per branch, as
  nothing else writes there. A warm run wrote 2 to 68 objects, its misses.
- **ripgrep 14.1.1** gained nothing: its build starts 2 s into the job and
  takes 20 s, and the job's token wasn't ready during it in any of the 10
  runs, so every write was dropped and every read missed (the 0 or 9 objects
  of a cold run). In round 1, the nushell jobs first used the token 36 and 17 s in.
  With a token, its 20 s build has little to save.

### 2026-11-27, each cloud's per-job token

[e2e run 45940765577](https://github.com/backmesh/backmesh/actions/runs/45940765577)
with `sccache=true`, backmesh v0.7.2 on the test org, one job per leg (the
`sccache-<cloud>-1` artifacts). It passed on all three clouds:

| Cloud (label, bucket)   | Token    | Cold build                  | Warm build              | Tokens used (requests each) |
| ----------------------- | -------- | --------------------------- | ----------------------- | --------------------------- |
| AWS (4 vCPU, us-east-1) | STS keys | 280 s, 953 writes, 546 MB   | 137 s, 952 hits, 1 miss | 2 (2,876; 971)              |
| Azure (2 vCPU, westus2) | SAS      | 1,113 s, 953 writes, 546 MB | 493 s, 952 hits, 1 miss | 3 (2,746; 130; 971)         |
| GCP (4 vCPU, us-south1) | bearer   | 576 s, 953 writes, 546 MB   | 263 s, 952 hits, 1 miss | 2 (2,873; 971)              |

There were no write or read errors and no proxy errors. On Azure the
listener renewed the token mid-build: the cold build ran from 05:37 to about
05:55, the second token landed at 05:47:57 and served 130 of its requests,
and a third token served the probe and the warm build. On AWS and GCP the
renewal came after the cold build, and the renewed token served the probe and
the whole warm build. Each warm build read its objects back from the bucket
after `cargo clean`.

### What else the spike found

- **sccache fails the build if its storage check can't reach the
  endpoint** when its server starts (`Server startup failed: cache storage
failed to read`), `SCCACHE_IGNORE_SERVER_IO_ERROR=1` or not. A proxy that
  goes away after the server started only turns hits into misses: the build
  passes with cache errors (checked locally). So the proxy must be listening
  before the job's first rustc.
- **Port 4226 is sccache's own server's**, so the proxy is on 4230.
- **The sweep** (`src/listener/sweep.ts`) treats `cache/<repo>/<ref>/sccache/…`
  as objects outside an entry: each goes 1 day after its write, reads don't
  extend that, and none counts toward the repository's cap. A default branch's
  objects are gone after a quiet day, and the cap doesn't bound a busy
  repository's branches. Each object is also one `deleteBucketObject` call
  through anycloud's API: about 950 a day for each branch nushell is built on.
