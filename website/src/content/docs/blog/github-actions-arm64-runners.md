---
title: 'GitHub Actions arm64 runners: ubuntu-24.04-arm vs Graviton, Axion and Cobalt in your own cloud'
description: GitHub's ubuntu-24.04-arm runner costs $0.005 a minute in private repositories and is free in public ones. What the same arm64 jobs cost on AWS Graviton, GCP Axion or Azure Cobalt spot VMs in your own account, how to build multi-arch Docker images without QEMU, and how RunsOn, Blacksmith and Ubicloud price arm64.
date: 2026-12-17
lastUpdated: 2026-12-17
authors: backmesh
tags:
  - GitHub pricing
  - Comparisons
excerpt: GitHub's ubuntu-24.04-arm is 2 vCPUs and 8 GB at $0.005 a minute in a private repository, and 4 vCPUs free in a public one. A 2-vCPU Graviton spot VM in your own AWS account lists at about $0.0007 a minute. Labels, VM types per cloud, spot capacity, native multi-arch Docker builds and a month of minutes worked through.
head:
  - tag: title
    content: 'GitHub Actions arm64 runners: ubuntu-24.04-arm vs Graviton, Axion, Cobalt (2026) | backmesh'
  - tag: meta
    attrs:
      property: og:title
      content: 'GitHub Actions arm64 runners: ubuntu-24.04-arm vs Graviton, Axion and Cobalt in your own cloud'
  - tag: script
    attrs:
      type: application/ld+json
    content: '{"@context":"https://schema.org","@graph":[{"@type":"BlogPosting","headline":"GitHub Actions arm64 runners: ubuntu-24.04-arm vs Graviton, Axion and Cobalt in your own cloud","datePublished":"2026-12-17","dateModified":"2026-12-17","author":{"@type":"Organization","name":"backmesh","url":"https://backmesh.com/"},"publisher":{"@id":"https://backmesh.com/#organization"},"mainEntityOfPage":"https://backmesh.com/blog/github-actions-arm64-runners/"},{"@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Does GitHub Actions have arm64 runners?","acceptedAnswer":{"@type":"Answer","text":"Yes. The standard Linux arm64 runners use the labels ubuntu-24.04-arm and ubuntu-22.04-arm. In a private repository they have 2 vCPUs, 8 GB of RAM and a 14 GB SSD; in a public repository 4 vCPUs and 16 GB. GitHub also sells larger Linux arm64 runners from 2 to 64 cores."}},{"@type":"Question","name":"How much does ubuntu-24.04-arm cost?","acceptedAnswer":{"@type":"Answer","text":"$0.005 a minute in a private repository (SKU actions_linux_arm), per GitHub''s runner pricing reference read 2026-12-17. Standard runners are free and unlimited in public repositories. Larger arm64 runners cost $0.008 a minute at 4 cores and $0.026 at 16 cores, and are billed in public repositories too."}},{"@type":"Question","name":"Is ubuntu-24.04-arm free for public repositories?","acceptedAnswer":{"@type":"Answer","text":"Yes. GitHub says use of the standard GitHub-hosted runners is free and unlimited on public repositories, and in a public repository ubuntu-24.04-arm has 4 vCPUs and 16 GB. Larger runners are not free in public repositories."}},{"@type":"Question","name":"Can I run a GitHub Actions arm64 runner on AWS Graviton?","acceptedAnswer":{"@type":"Answer","text":"Yes. backmesh''s arm64 labels, backmesh-ubuntu-2404-arm-2vcpu to backmesh-ubuntu-2404-arm-16vcpu, start a spot Graviton VM in your own AWS account for each job: m8g (Graviton4) first, then m7g (Graviton3). High-memory arm64 labels use r8g, then r7g."}},{"@type":"Question","name":"Which VM types do backmesh''s arm64 labels use on GCP and Azure?","acceptedAnswer":{"@type":"Answer","text":"On GCP, Google''s Axion c4a-standard first, then Ampere Altra t2a-standard; the high-memory arm64 labels use c4a-highmem. On Azure, from backmesh v0.7.3, Cobalt 100''s Standard_D<n>ps_v6 first, then Ampere''s Standard_D<n>ps_v5, and Standard_E<n>ps_v6 for high memory."}},{"@type":"Question","name":"How much cheaper is a Graviton spot runner than GitHub''s arm64 runner?","acceptedAnswer":{"@type":"Answer","text":"For 10,000 minutes a month of 2-vCPU jobs: $50 on GitHub at $0.005 a minute, about $7 on a spot m8g.large at $0.0424 an hour and about $15 on demand, from AWS us-east-2 catalog prices on 2026-11-24. That leaves out disks and boots, and about $86 a month of always-on VMs on AWS if arm64 jobs are the only ones you move. These figures are list-price arithmetic."}},{"@type":"Question","name":"Should I build arm64 Docker images with QEMU or on a native arm64 runner?","acceptedAnswer":{"@type":"Answer","text":"Docker''s documentation says emulation with QEMU can be much slower than native builds, most of all for compute-heavy steps. Building each platform on its own native runner and joining them with docker buildx imagetools create avoids emulation."}},{"@type":"Question","name":"What happens when there is no spot Graviton capacity?","acceptedAnswer":{"@type":"Answer","text":"A backmesh spot label falls back to an on-demand VM when its launch is still refused 75 seconds after submit, once every VM type, zone and runner region has been tried. An arm64 job falls back onto arm64, never x86, and bills at the on-demand rate."}},{"@type":"Question","name":"Can public-repository fork pull requests use backmesh''s arm64 labels?","acceptedAnswer":{"@type":"Answer","text":"No. With public repositories turned on, fork pull requests run only on backmesh-ubuntu-2404-public-2vcpu and backmesh-ubuntu-2404-public-4vcpu, which are x86-64. The arm64 labels in a public repository are for the repository''s own runs."}}]}]}'
---

GitHub's arm64 runner for Linux, `ubuntu-24.04-arm`, has 2 vCPUs and 8 GB of
RAM in a private repository and costs $0.005 a minute. In a public repository
it has 4 vCPUs and 16 GB and is free
([docs.github.com](https://docs.github.com/en/actions/reference/runners/github-hosted-runners),
[pricing](https://docs.github.com/en/billing/reference/actions-runner-pricing),
both read 2026-12-17). The other route is a self-hosted runner on an arm64 VM
in your own cloud account: AWS Graviton, Google's Axion or Azure's Cobalt. On
backmesh, a 2-vCPU Graviton spot VM listed at $0.0424 an hour on 2026-11-24,
about $0.0007 a minute ([Cost](/cost/#arm64)). In a public repository,
GitHub's runner costs nothing. In private repositories with more than about
20,000 arm64 minutes a month, your own VMs cost less, after the fixed cost
worked through below.

This post covers GitHub's hosted arm64 runners, native vs emulated multi-arch
Docker builds, backmesh's arm64 labels and VM types on each cloud, spot
capacity, a month of minutes worked through, and three other third-party
options. Every price is a list price with its source and date.

## The options side by side

| Option                                                  | Where jobs run                     | 2 vCPU arm64 price a minute          | Public repositories                    |
| ------------------------------------------------------- | ---------------------------------- | ------------------------------------ | -------------------------------------- |
| GitHub `ubuntu-24.04-arm`                               | GitHub's machines                  | $0.005, 8 GB                         | Free, 4 vCPU and 16 GB                 |
| GitHub larger arm64 runner                              | GitHub's machines                  | $0.005 (`linux_2_core_arm`)          | Billed                                 |
| backmesh `backmesh-ubuntu-2404-arm-2vcpu`               | Spot VMs in your AWS, GCP, Azure   | About $0.0007 on AWS spot, 8 GiB     | Own runs only; fork PRs use x86 labels |
| [RunsOn](https://runs-on.com/runners/linux/)            | EC2 in your AWS account            | Your AWS bill, plus a yearly license | Free license for non-commercial use    |
| [Blacksmith](https://www.blacksmith.sh/pricing)         | Blacksmith's bare-metal fleet      | $0.0025                              | Billed per minute                      |
| [Ubicloud](https://www.ubicloud.com/docs/about/pricing) | Ubicloud's data centers in Germany | $0.00125, 6 GB                       | Billed per minute                      |

GitHub's figures are from its
[runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
and [pricing reference](https://docs.github.com/en/billing/reference/actions-runner-pricing).
The third-party figures are from each vendor's own page, linked in the table.
All were read on 2026-12-17. backmesh's price is from the
[Cost](/cost/#arm64) page.

## GitHub's hosted arm64 runners

GitHub has two kinds of Linux arm64 runner.

The standard runners use the labels `ubuntu-24.04-arm` and `ubuntu-22.04-arm`.
In a private repository each has 2 vCPUs, 8 GB of RAM and a 14 GB SSD; in a
public repository, 4 vCPUs, 16 GB and the same 14 GB SSD
([docs.github.com](https://docs.github.com/en/actions/reference/runners/github-hosted-runners),
read 2026-12-17). GitHub's page says "Use of the standard GitHub-hosted
runners is free and unlimited on public repositories." In a private
repository they bill under the SKU `actions_linux_arm` at $0.005 a minute,
against $0.006 for the standard x64 Linux runner.

The larger arm64 runners are sized by the organization and billed in public
repositories as well ("Larger runners are not free for public repositories").
Their prices, from
[GitHub's pricing reference](https://docs.github.com/en/billing/reference/actions-runner-pricing)
read 2026-12-17:

| Larger runner SKU   | Cores | Price a minute | 10,000 minutes |
| ------------------- | ----- | -------------- | -------------- |
| `linux_2_core_arm`  | 2     | $0.005         | $50            |
| `linux_4_core_arm`  | 4     | $0.008         | $80            |
| `linux_8_core_arm`  | 8     | $0.014         | $140           |
| `linux_16_core_arm` | 16    | $0.026         | $260           |
| `linux_32_core_arm` | 32    | $0.050         | $500           |
| `linux_64_core_arm` | 64    | $0.098         | $980           |

GitHub rounds each job up to a whole minute. For the full price list, x64 and
macOS included, see [GitHub Actions pricing in 2026, per minute](/blog/github-actions-pricing-per-minute/).

## Multi-arch Docker images: QEMU or native

A multi-arch image has a `linux/amd64` and a `linux/arm64` build under one
tag. There are two ways to build the arm64 half.

The first runs on an x86 runner. `docker/setup-qemu-action` installs QEMU, and
`docker buildx build --platform linux/amd64,linux/arm64` builds both images,
the arm64 one under emulation
([setup-qemu-action](https://github.com/docker/setup-qemu-action)). It needs
no arm64 machine. Docker's own documentation warns that "Emulation with QEMU
can be much slower than native builds", most of all for compute-heavy steps
such as compiling, and points to native nodes or cross-compilation instead
([docs.docker.com](https://docs.docker.com/build/building/multi-platform/),
read 2026-12-17).

The second builds each platform on a runner of that architecture, then joins
the two images into one multi-platform tag with
[`docker buildx imagetools create`](https://docs.docker.com/reference/cli/docker/buildx/imagetools/create/).
With backmesh, the x86 half runs on `backmesh-ubuntu-2404-4vcpu` and the arm64
half on `backmesh-ubuntu-2404-arm-4vcpu`:

```yaml
jobs:
  build:
    strategy:
      matrix:
        include:
          - arch: amd64
            runner: backmesh-ubuntu-2404-4vcpu
          - arch: arm64
            runner: backmesh-ubuntu-2404-arm-4vcpu
    runs-on: ${{ matrix.runner }}
    steps:
      - uses: actions/checkout@v6
      # log in to your registry here
      - run: |
          docker build --tag ghcr.io/acme/app:${{ github.sha }}-${{ matrix.arch }} .
          docker push ghcr.io/acme/app:${{ github.sha }}-${{ matrix.arch }}
  manifest:
    needs: build
    runs-on: backmesh-ubuntu-2404-2vcpu
    steps:
      # log in to your registry here
      - run: |
          docker buildx imagetools create \
            --tag ghcr.io/acme/app:${{ github.sha }} \
            ghcr.io/acme/app:${{ github.sha }}-amd64 \
            ghcr.io/acme/app:${{ github.sha }}-arm64
```

The same matrix works with `ubuntu-latest` and `ubuntu-24.04-arm` on
GitHub's runners. The [arm64 labels](/labels/#arm64) page says a job that
builds arm64 images under QEMU on `backmesh-ubuntu-2404-4vcpu` builds them
natively on the arm64 labels.

Each backmesh job starts on a new VM, so no Docker layers carry over between
jobs. See [Cache](/cache/) for caches kept in your own cloud.

## backmesh's arm64 labels

backmesh runs each GitHub Actions job on its own spot VM in your AWS, GCP or
Azure account, deleted when the job ends. Moving a job to it is one
`runs-on` line. The arm64 labels come in four sizes at 4 GiB a vCPU, and four
high-memory sizes at 8 GiB a vCPU ([labels](/labels/#arm64)):

| Label                                     | vCPU | Memory  |
| ----------------------------------------- | ---- | ------- |
| `backmesh-ubuntu-2404-arm-2vcpu`          | 2    | 8 GiB   |
| `backmesh-ubuntu-2404-arm-4vcpu`          | 4    | 16 GiB  |
| `backmesh-ubuntu-2404-arm-8vcpu`          | 8    | 32 GiB  |
| `backmesh-ubuntu-2404-arm-16vcpu`         | 16   | 64 GiB  |
| `backmesh-ubuntu-2404-arm-highmem-2vcpu`  | 2    | 16 GiB  |
| `backmesh-ubuntu-2404-arm-highmem-4vcpu`  | 4    | 32 GiB  |
| `backmesh-ubuntu-2404-arm-highmem-8vcpu`  | 8    | 64 GiB  |
| `backmesh-ubuntu-2404-arm-highmem-16vcpu` | 16   | 128 GiB |

Each has an on-demand twin with `od-` in its name, such as
`backmesh-ubuntu-2404-arm-od-4vcpu`. On a cloud other than the control
plane's, the label names the cloud: `backmesh-gcp-ubuntu-2404-arm-4vcpu`.

An arm64 vCPU is a whole core. The jobs
run the arm64 build of the [runner image](/runner-image/), with the same tools
at the same versions, and setup actions such as `actions/setup-node` pick
arm64 builds by themselves. As on GitHub's arm64 runner, an image with no
arm64 build won't run in a `docker run` or a `container:`.

### VM types on each cloud

Each label tries its cloud's types in order
([AWS](/aws/), [GCP](/gcp/), [Azure](/azure/)):

| Cloud | Standard arm64 labels, in order                                       | High-memory arm64 labels          |
| ----- | --------------------------------------------------------------------- | --------------------------------- |
| AWS   | `m8g` (Graviton4), then `m7g` (Graviton3)                             | `r8g`, then `r7g`                 |
| GCP   | `c4a-standard` (Axion), then `t2a-standard` (Ampere Altra)            | `c4a-highmem`                     |
| Azure | `Standard_D<n>ps_v6` (Cobalt 100), then `Standard_D<n>ps_v5` (Ampere) | `Standard_E<n>ps_v6` (Cobalt 100) |

The Azure arm64 labels arrived in backmesh v0.7.3. These types aren't in
every region. On GCP, `t2a` is offered only in `us-central1` and
`europe-west4` among the runner regions, so an arm64 label's jobs launch in
the regions that offer one of its types, and a cloud whose regions offer none
gets no arm64 labels.

Quotas follow each cloud's rules. AWS's Graviton VMs count against the same
Standard spot and on-demand vCPU quotas as the other AWS labels
([AWS quotas](/aws/#quotas)). GCP's on-demand arm64 VMs count against
`C4A_CPUS` or `T2A_CPUS`. Azure's on-demand arm64 VMs count against their
family's vCPUs, such as "Standard DPSv6 Family vCPUs" ([Azure](/azure/)).

### Speed

anycloud, the open-source layer backmesh is built on, timed backmesh's own
builds on `m8g` and `m8i` at 4 and 16 vCPUs and on `m8a`, the first type
`backmesh-ubuntu-2404-4vcpu` tries
([anycloud#36](https://github.com/anycloud-sh/anycloud/pull/36)). `m8g`
finished close to `m8i`, and `m8a` was faster than both. So the arm64 labels
are for arm64 work. An x86 job won't get faster by moving to Graviton. For
start times and run times of backmesh's labels against GitHub's runners, see
the [benchmarks](/benchmarks/).

## Spot capacity and on-demand fallback

Spot Graviton is harder to get than spot x86 at 4 vCPUs. In three samples
on 2026-11-23 and 2026-11-24, a spot `m8g.xlarge` launched in 42% of the zones
tried, against 81% for `m8i.xlarge`. At 16 vCPUs the two were level:
`m8g.4xlarge` launched in 75% of zones and `m8i.4xlarge` in 72%
([anycloud#36](https://github.com/anycloud-sh/anycloud/pull/36)).

When a spot launch is still refused 75 seconds after its submit, once anycloud
has tried every VM type and zone in the region and backmesh has tried the
label's other regions, the job's runner starts on an on-demand VM of the same
types ([on-demand fallback](/labels/#on-demand-fallback)). An arm64 job falls
back onto arm64, never onto x86, and an arm64 label's spot refusals pause
only the arm64 labels' spot. A job that fell back bills at the on-demand rate.
[`backmesh status`](/status/) counts each label's fallbacks for the day.

A spot reclaim during a job fails it. When reclaims were a run's only
failures, backmesh reruns its failed jobs, preferring an on-demand runner, at
most twice ([FAQ](/faq/)). Jobs that must not be interrupted can use an
`od-` label from the start.

## A month of arm64 minutes, worked through

The prices below are backmesh's catalog prices: AWS `us-east-2` on 2026-11-24
and GCP `us-central1` on 2026-11-25, spot in the lowest zone
([Cost](/cost/#arm64)). Azure's arm64 labels aren't priced there yet, so they
aren't here either.

| Label                                | Type             | Spot $/h | On-demand $/h |
| ------------------------------------ | ---------------- | -------- | ------------- |
| `backmesh-ubuntu-2404-arm-2vcpu`     | `m8g.large`      | 0.0424   | 0.0898        |
| `backmesh-ubuntu-2404-arm-4vcpu`     | `m8g.xlarge`     | 0.0534   | 0.1795        |
| `backmesh-gcp-ubuntu-2404-arm-2vcpu` | `c4a-standard-2` | 0.0536   | 0.0898        |
| `backmesh-gcp-ubuntu-2404-arm-4vcpu` | `c4a-standard-4` | 0.1071   | 0.1796        |

Say a team runs 10,000 minutes a month of arm64 jobs in private repositories.

At 2 vCPUs:

- GitHub `ubuntu-24.04-arm`: 10,000 × $0.005 = $50.
- backmesh on AWS spot `m8g.large`: 10,000 × $0.0424 ÷ 60 = $7.07. On demand,
  $14.97.
- backmesh on GCP spot `c4a-standard-2`: 10,000 × $0.0536 ÷ 60 = $8.93, plus its
  Hyperdisk.
- Blacksmith at $0.0025 a minute: $25. Ubicloud at $0.00125: $12.50.

At 4 vCPUs:

- GitHub `linux_4_core_arm`: 10,000 × $0.008 = $80.
- backmesh on AWS spot `m8g.xlarge`: 10,000 × $0.0534 ÷ 60 = $8.90. On demand,
  $29.92.
- backmesh on GCP spot `c4a-standard-4`: 10,000 × $0.1071 ÷ 60 = $17.85.
  `c4a` takes no pd-ssd, so its runner disk is Hyperdisk Balanced, at about
  $0.0015 a minute against about $0.0004 for `t2a`'s pd-ssd
  ([Cost](/cost/#arm64)).
- Blacksmith at $0.005 a minute: $50. Ubicloud at $0.0025: $25.

These are list-price arithmetic. The backmesh lines leave out disks other
than `c4a`'s, VM boots, spot reruns and on-demand fallbacks. The Blacksmith
and Ubicloud lines leave out their free minutes.

### The fixed part

A self-hosted runner needs something always on to start VMs for jobs.
backmesh's control plane and one org's listener cost about $86 a month on AWS,
$74 on GCP and $111 on Azure ([Cost](/cost/)). If your x86 jobs already run
on backmesh, the arm64 labels share those VMs and add nothing.

If arm64 jobs are all you'd move, add the $86. On AWS spot, a 2-vCPU arm64
minute costs about $0.0043 less than GitHub's, so $86 pays for itself above
about 20,000 minutes a month. At 4 vCPUs the gap against `linux_4_core_arm`
is about $0.0071 a minute, and the point drops to about 12,100 minutes. Below
those volumes, and in any public repository, GitHub's arm64 runner costs less.
Run your own numbers with the [calculator](/calculator/). For the same
question on x86 runners, see
[GitHub-hosted vs self-hosted runner cost](/blog/github-hosted-vs-self-hosted-runner-cost/).

## Other third-party arm64 runners

Three other services run GitHub Actions jobs on arm64. Each fact below is from
the vendor's own page, read 2026-12-17.

### RunsOn

RunsOn starts EC2 instances in your own AWS account and runs on AWS only. Its
arm64 runners use labels such as `2cpu-linux-arm64` and Graviton families
such as `m8g` and `c8g`
([runs-on.com](https://runs-on.com/runners/linux/)). AWS bills you for the
VMs. RunsOn adds a yearly license for commercial use, from $350 a year under
50,000 launches a month to $4,200 at 500,000 or more, and is free for
nonprofits, open-source projects, educators and personal projects
([pricing](https://runs-on.com/pricing/)). For a full comparison, see
[backmesh vs RunsOn](/blog/backmesh-vs-runs-on/).

### Blacksmith

Blacksmith runs jobs in Firecracker microVMs on its own fleet of bare-metal
machines ([docs.blacksmith.sh](https://docs.blacksmith.sh/blacksmith-runners/overview)).
Its arm64 labels go from `blacksmith-2vcpu-ubuntu-2404-arm` (2 vCPU) to
`blacksmith-32vcpu-ubuntu-2404-arm` (32 vCPU). Its pricing page lists
Ubuntu ARM at $0.0025 a minute for 2 vCPUs, $0.005 for 4, $0.01 for 8, $0.02
for 16 and $0.04 for 32, and 3,000 free minutes a month
([pricing](https://www.blacksmith.sh/pricing)).

### Ubicloud

Ubicloud runs jobs on its own VMs in data centers in Germany. Its arm64 labels
go from `ubicloud-standard-2-arm` (2 vCPU, 6 GB) to `ubicloud-standard-30-arm`
(30 vCPU, 90 GB)
([runner types](https://www.ubicloud.com/docs/github-actions-integration/runner-types)),
at $0.00125 a minute for 2 vCPUs, $0.0025 for 4, $0.005 for 8, $0.01 for 16
and $0.01875 for 30. Every account gets a $2.50 monthly credit, which Ubicloud
equates to 1,250 runner minutes
([pricing](https://www.ubicloud.com/docs/about/pricing)).

With Blacksmith and Ubicloud, the jobs run on the vendor's machines and the
vendor bills each minute. With RunsOn and backmesh, the VMs are in your cloud
account, your cloud credits apply, and caches can stay there
([Cache](/cache/)). For more on that trade-off, see
[Blacksmith vs Depot vs your own cloud](/blog/blacksmith-vs-depot-vs-own-cloud-runners/).

## What backmesh's arm64 labels don't cover

- Linux only. There are no macOS or Windows runners, x86 or arm64
  ([FAQ](/faq/)).
- Ubuntu 24.04 only, matching GitHub's `ubuntu-24.04`. There is no 22.04
  arm64 label; a job that needs another release can run in a `container:`.
- Private repositories by default. With
  [public repositories](/public-repos/) turned on, a public repository's own
  runs can use the arm64 labels, but its fork pull requests run only on
  `backmesh-ubuntu-2404-public-2vcpu` and `backmesh-ubuntu-2404-public-4vcpu`,
  which are x86-64.
- Each job waits for its VM to boot, and spot capacity can push a job to the
  on-demand rate.

## Moving a workflow off ubuntu-24.04-arm

The change is the `runs-on` line
([Coming from ubuntu-latest](/from-ubuntu-latest/)):

```yaml
# before
runs-on: ubuntu-24.04-arm
# after
runs-on: backmesh-ubuntu-2404-arm-2vcpu
```

`backmesh-ubuntu-2404-arm-2vcpu` matches the 2 vCPUs `ubuntu-24.04-arm` has
in a private repository. `backmesh-ubuntu-2404-arm-4vcpu` matches the 4 vCPUs
it has in a public one. Language toolchains come from setup actions, as on the
x86 labels.

## FAQ

**Does GitHub Actions have arm64 runners?** Yes. The standard Linux arm64
runners use the labels `ubuntu-24.04-arm` and `ubuntu-22.04-arm`. In a private
repository they have 2 vCPUs, 8 GB of RAM and a 14 GB SSD; in a public
repository 4 vCPUs and 16 GB. GitHub also sells larger Linux arm64 runners
from 2 to 64 cores.

**How much does ubuntu-24.04-arm cost?** $0.005 a minute in a private
repository (SKU `actions_linux_arm`), per GitHub's runner pricing reference
read 2026-12-17. Standard runners are free and unlimited in public
repositories. Larger arm64 runners cost $0.008 a minute at 4 cores and $0.026
at 16 cores, and are billed in public repositories too.

**Is ubuntu-24.04-arm free for public repositories?** Yes. GitHub says use of
the standard GitHub-hosted runners is free and unlimited on public
repositories, and in a public repository `ubuntu-24.04-arm` has 4 vCPUs and 16
GB. Larger runners are not free in public repositories.

**Can I run a GitHub Actions arm64 runner on AWS Graviton?** Yes. backmesh's
arm64 labels, `backmesh-ubuntu-2404-arm-2vcpu` to
`backmesh-ubuntu-2404-arm-16vcpu`, start a spot Graviton VM in your own AWS
account for each job: `m8g` (Graviton4) first, then `m7g` (Graviton3).
High-memory arm64 labels use `r8g`, then `r7g`.

**Which VM types do backmesh's arm64 labels use on GCP and Azure?** On GCP,
Google's Axion `c4a-standard` first, then Ampere Altra `t2a-standard`; the
high-memory arm64 labels use `c4a-highmem`. On Azure, from backmesh v0.7.3,
Cobalt 100's `Standard_D<n>ps_v6` first, then Ampere's `Standard_D<n>ps_v5`,
and `Standard_E<n>ps_v6` for high memory.

**How much cheaper is a Graviton spot runner than GitHub's arm64 runner?** For
10,000 minutes a month of 2-vCPU jobs: $50 on GitHub at $0.005 a minute, about
$7 on a spot `m8g.large` at $0.0424 an hour and about $15 on demand, from AWS
`us-east-2` catalog prices on 2026-11-24. That leaves out disks and boots, and
about $86 a month of always-on VMs on AWS if arm64 jobs are the only ones
you move. These figures are list-price arithmetic.

**Should I build arm64 Docker images with QEMU or on a native arm64 runner?**
Docker's documentation says emulation with QEMU can be much slower than native
builds, most of all for compute-heavy steps. Building each platform on its own
native runner and joining them with `docker buildx imagetools create` avoids
emulation.

**What happens when there is no spot Graviton capacity?** A backmesh spot
label falls back to an on-demand VM when its launch is still refused 75
seconds after submit, once every VM type, zone and runner region has been
tried. An arm64 job falls back onto arm64, never x86, and bills at the
on-demand rate.

**Can public-repository fork pull requests use backmesh's arm64 labels?** No.
With public repositories turned on, fork pull requests run only on
`backmesh-ubuntu-2404-public-2vcpu` and `backmesh-ubuntu-2404-public-4vcpu`,
which are x86-64. The arm64 labels in a public repository are for the
repository's own runs.
