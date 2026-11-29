# Docker layer cache

The spike behind the automatic Docker layer cache (CI speed #97, row C20,
owner-approved 2026-11-26), and its per-cloud check. The spike ran its
registry proxy and a `docker` shim as job steps. The product is the
registry on the automatic caches' loopback server, `auto-cache.mjs serve`
(`src/cache/auto/registry.ts`), and the runner image's `docker`
(`runner/docker.sh`).

[`clouds.ts`](clouds.ts) runs [`target/docker-cache.yml`](target/docker-cache.yml)
on each of e2e.yml's test-org legs when it's dispatched with
`dockercache=true`:

```sh
gh workflow run e2e.yml -f org=backmesh-dryrun -f version=<release> -f dockercache=true
```

The job builds healthchecks' image three rounds, each in a random order of
`off` (with `BACKMESH_AUTO_CACHE_DOCKER=false`, the VM's Docker's build cache
and images cleared first) and, through the cache on a new tag (a copy of
the Dockerfile), cold, warm and after a small source change. The check
passes when every build did, the server wrote without errors or dropped
writes, and each warm build had `CACHED` steps.

What the registry has to get right, as BuildKit (v0.26.3, buildx 0.19)
behaved in the spike's local tests:

| Registry                                    | The build                                                |
| ------------------------------------------- | -------------------------------------------------------- |
| No token, or a manifest that isn't there    | Passes, without the cache                                |
| Not listening, with `ignore-error=true`     | Passes, without the cache                                |
| Not listening, without `ignore-error`       | Fails: `error writing layer blob ... connection refused` |
| Accepts connections but never answers       | Hangs: killed after 300 s                                |
| Serves a manifest whose layer blob is gone  | Fails: `failed to copy: ... not found`                   |
| Serves a manifest whose config blob is gone | Passes, without the cache                                |

## A/B

[`bench-docker.yml`](../../benchmarks/builds/bench-docker.yml) has two builds:
grafana/k6 v0.54.0's image, whose Dockerfile copies the whole checkout,
`.git` included, before its `go build`, and healthchecks v5.0.3's
`docker/Dockerfile`, which installs its apt packages and builds its Python
wheels before it copies the source. run.ts runs them on two arms,
`<label>/docker-off` (`BACKMESH_AUTO_CACHE_DOCKER=false`) and `docker-on`,
each round on a new branch: cold, warm (an empty commit), and changed (a
comment appended to one source file). The arms' runs of a state are pushed
together, in a random order. k6's Dockerfile trips the per-build gate's
static check, so its `docker-on` should match `docker-off`.

```sh
GITHUB_TOKEN=$(gh auth token) TARGET_REPO=backmesh/benchmarks EXPERIMENT=docker-cache \
LABELS='backmesh-ubuntu-2404-4vcpu/docker-off backmesh-ubuntu-2404-4vcpu/docker-on' \
ROUNDS=8 BACKMESH_VERSION=<release> ANYCLOUD_VERSION=0.1.84 INSTALLATION='backmesh org CI, AWS' \
node benchmarks/builds/run.ts
node experiments/docker-cache/analyze.ts benchmarks/builds/results/experiments/<date>-<version>-docker-cache.json
```

[`results/`](results/) has the spike's 2026-11-27 run, from its three arms
(the third, `docker-container`, ran the cache on a docker-container
builder), 8 rounds on our CI installation
(backmesh 0.7.2, every job on an `m8a.xlarge` in us-east-1 with Docker
29.9.3's containerd image store), and a 1-round sanity run before it, whose
`docker-builder` arm is the docker-container builder without a cache. Its
`docker-on` arm is the later `docker-container`. In the 8-round run, every
`docker-on` job failed its Report step, which read a builder log that arm
doesn't make, after the build had passed; analyze.ts counts a job whose image
was built. The pull request has the tables and the go/no-go.
