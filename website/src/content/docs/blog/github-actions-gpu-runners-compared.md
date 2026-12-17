---
title: 'GitHub Actions GPU runners compared: GitHub-hosted, managed providers and your own cloud'
description: Every way to run a GitHub Actions job on a GPU in December 2026. GitHub's hosted T4, AWS CodeBuild, RunsOn, Cirun, terraform-aws-github-runner and backmesh side by side on GPU types, where the VM runs, pricing, spot and setup.
date: 2026-12-17
lastUpdated: 2026-12-17
authors: backmesh
tags:
  - GPU
  - Comparisons
excerpt: GitHub's hosted GPU runner is one T4 at $0.052 a minute on Team and Enterprise plans. CodeBuild bills $0.050 a minute for its small GPU type. RunsOn, Cirun, terraform-aws-github-runner and backmesh start GPU VMs in your own cloud account at that cloud's price. Which GPUs, clouds and spot options each one has.
head:
  - tag: title
    content: 'GitHub Actions GPU runners compared (2026): hosted, CodeBuild, RunsOn, Cirun, backmesh | backmesh'
  - tag: meta
    attrs:
      property: og:title
      content: 'GitHub Actions GPU runners compared (2026): hosted, CodeBuild, RunsOn, Cirun, backmesh | backmesh'
  - tag: script
    attrs:
      type: application/ld+json
    content: '{"@context":"https://schema.org","@graph":[{"@type":"BlogPosting","headline":"GitHub Actions GPU runners compared: GitHub-hosted, managed providers and your own cloud","datePublished":"2026-12-17","dateModified":"2026-12-17","author":{"@type":"Organization","name":"backmesh","url":"https://backmesh.com/"},"publisher":{"@id":"https://backmesh.com/#organization"},"mainEntityOfPage":"https://backmesh.com/blog/github-actions-gpu-runners-compared/"},{"@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Does GitHub Actions have GPU runners?","acceptedAnswer":{"@type":"Answer","text":"Yes. GitHub''s GPU runner has 4 vCPUs, one Tesla T4 with 16 GB of VRAM and 28 GB of RAM, at $0.052 a minute on Linux and $0.102 on Windows, read 2026-12-17. It is a larger runner, available to organizations on the GitHub Team or Enterprise Cloud plans."}},{"@type":"Question","name":"Can I use a GitHub GPU runner on the Free plan?","acceptedAnswer":{"@type":"Answer","text":"Not a GitHub-hosted one. Larger runners, the GPU runner included, need the Team or Enterprise Cloud plan. RunsOn''s GPU page says its GPU runners work on all GitHub plans, Free included, and Cirun''s Open Source plan covers public repositories at $0. Self-hosted runners, including backmesh, work on any plan."}},{"@type":"Question","name":"Which GitHub Actions runners offer GPUs other than a T4?","acceptedAnswer":{"@type":"Answer","text":"RunsOn lists T4, A10G, L4, L40S, M60, V100, A100, H100 and H200 on AWS. terraform-aws-github-runner can request any EC2 GPU type through its accelerator labels. Cirun uses whatever GPU your cloud offers, such as an RTX 4090 on Vast.ai. GitHub-hosted and backmesh offer a T4 only."}},{"@type":"Question","name":"Can I run GitHub Actions GPU jobs on GCP?","acceptedAnswer":{"@type":"Answer","text":"Cirun can, with the gpu field in .cirun.yml, for example nvidia-tesla-t4 on a GCP VM. backmesh runs GPU jobs on AWS and Azure only; its GCP install has no GPU labels yet."}},{"@type":"Question","name":"Do AWS CodeBuild GitHub Actions runners have GPUs?","acceptedAnswer":{"@type":"Answer","text":"Yes. The linux and ubuntu CodeBuild runner images take the instance sizes gpu_small and gpu_large. In us-east-1, gpu1.small (4 vCPUs, 16 GiB) is $0.050 a minute and gpu1.large (32 vCPUs, 255 GiB) $0.30 a minute, from AWS''s price list published 2026-12-09. AWS''s docs don''t name the GPU model."}},{"@type":"Question","name":"Can GPU runners use spot instances?","acceptedAnswer":{"@type":"Answer","text":"GitHub-hosted and CodeBuild have no spot pricing. RunsOn, terraform-aws-github-runner and backmesh can run GPU jobs on spot, and Cirun can on AWS spot and GCP preemptible VMs. A reclaimed spot VM fails the job; backmesh reruns it, preferring an on-demand runner, when reclaims were the run''s only failures."}},{"@type":"Question","name":"Which GPU does backmesh run?","acceptedAnswer":{"@type":"Answer","text":"One NVIDIA T4 with 16 GB of VRAM per job: on AWS a g4dn.xlarge, or a g4dn.2xlarge when none is free, and on Azure a Standard_NC4as_T4_v3. backmesh-ubuntu-2404-gpu-t4 runs on spot and backmesh-ubuntu-2404-gpu-od-t4 on demand. Jobs run on Linux x86-64."}},{"@type":"Question","name":"How much cheaper is a T4 in my own cloud than GitHub''s GPU runner?","acceptedAnswer":{"@type":"Answer","text":"At list prices, GitHub''s T4 is $0.052 a minute. A spot g4dn.xlarge on AWS listed at $0.0046 a minute and a spot Standard_NC4as_T4_v3 on Azure at $0.0029 on 2026-11-18, and both at $0.0088 on demand. Boots, disks and the tool''s fixed cost come on top. This is list-price arithmetic; we haven''t measured a bill."}},{"@type":"Question","name":"Why does my self-hosted GPU job never start?","acceptedAnswer":{"@type":"Answer","text":"GPU quota is 0 on most new AWS accounts and Azure subscriptions, so the cloud refuses the VM and the job waits at GitHub. On AWS, raise \"All G and VT Spot Instance Requests\" or \"Running On-Demand G and VT instances\"; on Azure, \"Standard NCASv3_T4 Family vCPUs\" on demand or \"Total Regional Low-priority vCPUs\" for spot."}}]}]}'
---

This post compares six ways to run a GitHub Actions job on a GPU. GitHub's own
GPU runner is one NVIDIA T4 at $0.052 a minute, for organizations on the Team
or Enterprise Cloud plan. AWS CodeBuild runs GitHub Actions jobs on its GPU
compute at $0.050 a minute for the small type. RunsOn, Cirun and
terraform-aws-github-runner start GPU VMs in your own cloud account, so your
cloud bills you for the instance and you pick the GPU. backmesh does the same
with one NVIDIA T4 per job on AWS or Azure, spot or on demand, under
Apache-2.0. The table below puts them side by side; every figure was read on
2026-12-17 unless a date says otherwise.

For the T4 price arithmetic, see
[GitHub Actions GPU pricing explained](/blog/github-actions-gpu-pricing/); for
a workflow that keeps CPU tests off the GPU, see
[How to run CUDA and PyTorch tests in GitHub Actions](/blog/run-cuda-tests-github-actions/);
for cloud quotas, see
[Getting T4 GPU quota on AWS and Azure for CI](/blog/t4-gpu-quota-aws-azure/).

## The options side by side

| Option                      | GPU types                                                                             | Where the VM runs                                                    | Pricing model                                                                      | Spot                                      | Setup                                                    |
| --------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------- | -------------------------------------------------------- |
| GitHub-hosted               | One Tesla T4, 16 GB VRAM                                                              | GitHub's cloud                                                       | $0.052 a minute on Linux, $0.102 on Windows                                        | No                                        | Create a larger runner, set its label in `runs-on`       |
| AWS CodeBuild               | Not named in AWS's docs; small and large GPU types                                    | CodeBuild's compute, billed to your AWS account                      | $0.050 a minute (`gpu1.small`), $0.30 (`gpu1.large`) in us-east-1                  | No spot rate in the price list            | A CodeBuild runner project and a webhook                 |
| RunsOn                      | T4, A10G, L4, L40S, M60, V100, A100, H100, H200, AMD Radeon Pro V520                  | EC2 in your AWS account                                              | AWS bills the instance; license from $350 a year, free for non-commercial use      | Yes                                       | Install in your AWS account, label in `runs-on`          |
| Cirun                       | Any GPU your cloud offers, such as `nvidia-tesla-t4` on GCP or an RTX 4090 on Vast.ai | Your account on AWS, GCP, Azure, Oracle, OpenStack, Vast.ai and more | The cloud bills the VM; free for public repos, $29 or $79 a month for private ones | Yes on AWS (spot) and GCP (preemptible)   | A `.cirun.yml` in the repo, label in `runs-on`           |
| terraform-aws-github-runner | Any EC2 GPU type, through accelerator labels                                          | EC2 in your AWS account                                              | AWS bills the instances and Lambdas; the module is MIT                             | Yes                                       | Terraform module and a GitHub App; dynamic labels opt-in |
| backmesh                    | One NVIDIA T4 per job                                                                 | Your AWS account (`g4dn`) or Azure subscription (`NC4as_T4_v3`)      | The cloud bills the VM; Apache-2.0, no license fee                                 | Yes, with an on-demand label and fallback | `backmesh install`, then one `runs-on` line              |

## GitHub-hosted GPU runner

GitHub's GPU runner is a larger runner with 4 vCPUs, one Tesla T4 with 16 GB
of VRAM, 28 GB of RAM and a 176 GB SSD, on Ubuntu or Windows
([larger runners](https://docs.github.com/en/actions/reference/runners/larger-runners),
read 2026-12-17). It bills $0.052 a minute on Linux (`linux_4_core_gpu`) and
$0.102 a minute on Windows (`windows_4_core_gpu`)
([runner pricing](https://docs.github.com/en/billing/reference/actions-runner-pricing),
read 2026-12-17). That is $3.12 an hour on Linux.

The same pricing page says larger runners are only available to organizations
and enterprises on the GitHub Team or GitHub Enterprise Cloud plans. A
Free plan organization or a personal account can't use one. The larger
runners page also says a credit card must be on file.

There is one GPU shape. If a model needs more than 16 GB of VRAM, or a newer
GPU than a T4, GitHub-hosted has no option for it.

It fits a team already on Team or Enterprise Cloud that runs a few hundred GPU
minutes a month and wants no cloud account in the loop.

## AWS CodeBuild GPU runners

CodeBuild can run a GitHub Actions job as a build: GitHub sends the queued job
to a CodeBuild project, which starts a runner for it. The `linux` (Amazon
Linux 2023) and `ubuntu` (Ubuntu 22.04) images accept the instance sizes
`gpu_small` and `gpu_large` in the `runs-on` label
([CodeBuild runner images](https://docs.aws.amazon.com/codebuild/latest/userguide/sample-github-action-runners-update-yaml.images.html),
read 2026-12-17).

| CodeBuild type  | vCPU | Memory  | Disk         | $ a minute, us-east-1 |
| --------------- | ---- | ------- | ------------ | --------------------- |
| Linux GPU Small | 4    | 16 GiB  | 235 GB (SSD) | 0.050                 |
| Linux GPU Large | 32   | 255 GiB | 50 GB        | 0.30                  |

Shapes are from the
[compute types page](https://docs.aws.amazon.com/codebuild/latest/userguide/build-env-ref-compute-types.html)
and prices from AWS's CodeBuild price list for US East (N. Virginia),
published 2026-12-09 and read 2026-12-17
([CodeBuild pricing](https://aws.amazon.com/codebuild/pricing/)). AWS's
compute types page doesn't name the GPU model. GPU Small runs in 7 regions:
N. Virginia, Oregon, Tokyo, Canada (Central), Frankfurt, Ireland and London.

The price list has on-demand and reserved capacity rates and no spot rate.
10,000 GPU minutes on `gpu1.small` cost $500, close to GitHub's $520.

It fits a team that wants GPU jobs on its AWS bill with no always-on VMs and
low monthly GPU minutes. Our
[CodeBuild comparison](/blog/codebuild-github-actions-runners-vs-backmesh/)
covers its CPU runners, caching and concurrency quotas.

## RunsOn

RunsOn starts each job on an EC2 instance in your AWS account. Its GPU page
lists NVIDIA T4, A10G, L4, L40S, M60, V100, A100, H100 and H200, plus AMD
Radeon Pro V520, and says it offers the full range of GPU EC2 instances
([RunsOn GPU runners](https://runs-on.com/runners/gpu/), read 2026-12-17).
Its GPU images for Ubuntu 22.04 and 24.04, x64 and arm64, come with the
NVIDIA driver, the CUDA toolkit and the container toolkit. A job picks the
instance family and image in its label:

```yaml
runs-on: runs-on=${{ github.run_id }}/family=g5.xlarge/image=ubuntu24-gpu-x64
```

The same page says the GPU runners work on all GitHub plans, Free included,
and compares its spot price with GitHub's GPU runner. AWS bills you for the
instances. RunsOn's license is $350 a year under 50,000 launches a month,
rising to $4,200 a year above 500,000, with no per-minute fee, and it's free
for non-commercial use such as open-source projects
([RunsOn pricing](https://runs-on.com/pricing/), read 2026-12-17).

It fits a team on AWS that needs a GPU larger than a T4, such as an A10G, L4
or A100, and is fine with a yearly license.
[backmesh vs RunsOn](/blog/backmesh-vs-runs-on/) compares the two for CPU
jobs.

## Cirun

Cirun starts runners in your own cloud account with your credentials, on AWS,
GCP, Azure, Hetzner, DigitalOcean, Oracle, OpenStack or Vast.ai, and removes
them when the job ends ([Cirun docs](https://docs.cirun.io/), read
2026-12-17). Runners are defined in a `.cirun.yml` at the repository's root,
and a job selects one with a label that starts with `cirun-`.

A runner gets a GPU through the `gpu` field, which also installs the NVIDIA
driver on the VM. Cirun's reference shows a GCP runner with
`gpu: nvidia-tesla-t4` and a Vast.ai runner with `instance_type: 1xRTX_4090`.
On AWS it recommends NVIDIA's Deep Learning AMI, which needs no `gpu` field.
The `preemptible` option picks preemptible VMs on GCP and spot on AWS
([.cirun.yml reference](https://docs.cirun.io/reference/yaml), read
2026-12-17).

Cirun's Open Source plan is $0 for unlimited public repositories, with GPU
runners included. Private repositories cost $29 a month for 3 and $79 a month
for 10; Enterprise has custom pricing
([Cirun pricing](https://cirun.io/pricing), read 2026-12-17). Your cloud bills
the VMs.

Of the tools here, Cirun is the one with GPU runners on GCP. It fits an
open-source project that needs a GPU on pull requests, or a team whose GPU
quota or credits sit in GCP.

## terraform-aws-github-runner

The terraform-aws-github-runner module creates auto-scaling self-hosted
runners on EC2 in your AWS account, through the EC2 CreateFleet API, on spot
or on demand. It is MIT licensed
([repository](https://github.com/github-aws-runners/terraform-aws-github-runner)).

GPU instances come through its dynamic labels. A job can ask for
`ghr-ec2-accelerator-types:gpu`, an accelerator count, a manufacturer such as
`nvidia`, names such as `t4;v100`, and a VRAM range in MiB
([configuration](https://github-aws-runners.github.io/terraform-aws-github-runner/configuration/),
read 2026-12-17). The docs call dynamic labels early stage and disabled by
default (`enable_dynamic_labels = true` turns them on). They also warn that
anyone who can edit a workflow can then pick any instance type or AMI, unless
a dynamic labels policy limits the keys. The docs don't describe a GPU image,
so the AMI with the NVIDIA driver is yours to build or pick.

You run the module, its Lambdas and its GitHub App yourself. It fits a
platform team on AWS that already uses Terraform and wants full control of
instance types, AMIs and networking.

## backmesh

backmesh runs each job on its own VM in your cloud account.
`backmesh-ubuntu-2404-gpu-t4` gets one NVIDIA T4 with 16 GB of VRAM and 4
vCPUs, the shape of GitHub's GPU runner, on spot. Its on-demand twin is
`backmesh-ubuntu-2404-gpu-od-t4` ([GPU labels](/labels/#gpu)).

| Cloud | Instance type                    | vCPU | Memory | Spot $/h | On-demand $/h |
| ----- | -------------------------------- | ---- | ------ | -------- | ------------- |
| AWS   | `g4dn.xlarge`                    | 4    | 16 GiB | 0.2732   | 0.526         |
| AWS   | `g4dn.2xlarge`, when no `xlarge` | 8    | 32 GiB | 0.3696   | 0.752         |
| Azure | `Standard_NC4as_T4_v3`           | 4    | 28 GiB | 0.1766   | 0.526         |

Prices are list prices from backmesh's catalog on 2026-11-18, spot in the
lowest zone ([Cost](/cost/#gpu)). AWS spot works out to $0.0046 a minute and
Azure spot to $0.0029, against GitHub's $0.052. Azure's T4 runs in `eastus`,
`centralus`, `eastus2`, `southcentralus`, `westus2` and `westus3`.

Setup is the same as for CPU jobs:

```sh
curl -fsSL https://backmesh.com/install.sh | sh
backmesh install --org acme
```

```yaml
jobs:
  cuda-tests:
    runs-on: backmesh-ubuntu-2404-gpu-t4
    steps:
      - uses: actions/checkout@v6
      - run: nvidia-smi
```

The VM's image has the NVIDIA driver and the NVIDIA container toolkit. The
CUDA toolkit comes from your job's container or from pip wheels such as
PyTorch's ([GPU runners](/gpu/)). When spot T4s are short, a spot job
[falls back on demand](/labels/#on-demand-fallback).

backmesh's GPU support has these limits.

- The GPU is a T4. There are no A10G, L4, A100 or other GPU labels.
- GPU jobs run on AWS and Azure only. GCP has no GPU labels yet, because
  anycloud can't launch a T4 VM there.
- GPU jobs run on Linux x86-64. There are no Windows or macOS runners.
- In a public repository with `--public-repos`, pull requests from forks run
  only on the two public CPU labels, so they can't use the GPU
  ([labels](/labels/)).
- A cold GPU job on AWS waited a median of 130.5 seconds for its VM over 10
  samples on 2026-11-21
  ([GPU benchmark](https://github.com/backmesh/backmesh/tree/main/benchmarks/gpu-t4)).
  Azure wasn't measured. CPU start times are on [benchmarks](/benchmarks/).
- The control plane and one org's listener cost about $86 a month on AWS and
  $111 on Azure. GPU labels share them with the CPU labels, so they add
  nothing if your CPU jobs already run on backmesh.
- GPU quota is 0 on most new AWS accounts and Azure subscriptions; see
  [the quota guide](/blog/t4-gpu-quota-aws-azure/).

It fits a team that wants T4 jobs in its own AWS or Azure account, on spot,
with the same install and labels as its CPU jobs, and no license fee.

## Which one fits

| You need                                                       | Options that fit                                                             |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| A T4 with no cloud account of your own                         | GitHub-hosted (Team or Enterprise Cloud plan)                                |
| A GPU job on GitHub's Free plan                                | Any self-hosted option: RunsOn, Cirun, terraform-aws-github-runner, backmesh |
| A GPU larger than a T4 (A10G, L4, A100, H100)                  | RunsOn, terraform-aws-github-runner, Cirun                                   |
| GPU runners on GCP                                             | Cirun                                                                        |
| T4 runners on Azure                                            | backmesh, Cirun                                                              |
| No always-on VMs and a per-minute AWS bill                     | AWS CodeBuild                                                                |
| Spot T4s with on-demand fallback, CPU and GPU from one install | backmesh                                                                     |
| GPU on Windows                                                 | GitHub-hosted (`windows_4_core_gpu`)                                         |
| Free GPU runners for a public open-source repo                 | Cirun (Open Source plan), RunsOn (non-commercial)                            |

The cost gap depends on GPU minutes a month and on the fixed cost of the
tool that starts the VMs. At 10,000 GPU minutes a month, GitHub's runner costs $520 and CodeBuild's small GPU type $500, while
a spot T4 in your account lists at $46 on AWS and $29 on Azure before boots,
disks and any fixed cost. That fixed cost is a license, a control plane or
Lambdas you run. The
[pricing post](/blog/github-actions-gpu-pricing/) works through where that
fixed cost pays for itself for backmesh, at about 1,900 GPU minutes a month on
AWS spot.

## Options we left out

We checked each vendor's own docs and pricing pages on 2026-12-17 and kept
only those that confirm GPU support for GitHub Actions.

- WarpBuild's feature matrix marks GPU support with an hourglass on
  WarpBuild Cloud and on BYOC for AWS, GCP and Azure, and its pricing page
  lists no GPU runner
  ([feature matrix](https://www.warpbuild.com/docs/ci/feature-matrix)).
- Ubicloud's runner types page lists x64, arm64 and premium x64 runners
  and no GPU label
  ([runner types](https://www.ubicloud.com/docs/github-actions-integration/runner-types)).
- Namespace's docs, read 2026-12-17, describe no GPU runners
  ([Namespace docs](https://namespace.so/docs/solutions/github-actions)).

## FAQ

### Does GitHub Actions have GPU runners?

Yes. GitHub's GPU runner has 4 vCPUs, one Tesla T4 with 16 GB of VRAM and 28
GB of RAM, at $0.052 a minute on Linux and $0.102 on Windows, read
2026-12-17. It is a larger runner, available to organizations on the GitHub
Team or Enterprise Cloud plans.

### Can I use a GitHub GPU runner on the Free plan?

Not a GitHub-hosted one. Larger runners, the GPU runner included, need the
Team or Enterprise Cloud plan. RunsOn's GPU page says its GPU runners work on
all GitHub plans, Free included, and Cirun's Open Source plan covers public
repositories at $0. Self-hosted runners, including backmesh, work on any
plan.

### Which GitHub Actions runners offer GPUs other than a T4?

RunsOn lists T4, A10G, L4, L40S, M60, V100, A100, H100 and H200 on AWS.
terraform-aws-github-runner can request any EC2 GPU type through its
accelerator labels. Cirun uses whatever GPU your cloud offers, such as an RTX
4090 on Vast.ai. GitHub-hosted and backmesh offer a T4 only.

### Can I run GitHub Actions GPU jobs on GCP?

Cirun can, with the `gpu` field in `.cirun.yml`, for example
`nvidia-tesla-t4` on a GCP VM. backmesh runs GPU jobs on AWS and Azure only;
its GCP install has no GPU labels yet.

### Do AWS CodeBuild GitHub Actions runners have GPUs?

Yes. The `linux` and `ubuntu` CodeBuild runner images take the instance sizes
`gpu_small` and `gpu_large`. In us-east-1, `gpu1.small` (4 vCPUs, 16 GiB) is
$0.050 a minute and `gpu1.large` (32 vCPUs, 255 GiB) $0.30 a minute, from
AWS's price list published 2026-12-09. AWS's docs don't name the GPU model.

### Can GPU runners use spot instances?

GitHub-hosted and CodeBuild have no spot pricing. RunsOn,
terraform-aws-github-runner and backmesh can run GPU jobs on spot, and Cirun
can on AWS spot and GCP preemptible VMs. A reclaimed spot VM fails the job;
backmesh reruns it, preferring an on-demand runner, when reclaims were the
run's only failures.

### Which GPU does backmesh run?

One NVIDIA T4 with 16 GB of VRAM per job: on AWS a `g4dn.xlarge`, or a
`g4dn.2xlarge` when none is free, and on Azure a `Standard_NC4as_T4_v3`.
`backmesh-ubuntu-2404-gpu-t4` runs on spot and
`backmesh-ubuntu-2404-gpu-od-t4` on demand. Jobs run on Linux x86-64.

### How much cheaper is a T4 in my own cloud than GitHub's GPU runner?

At list prices, GitHub's T4 is $0.052 a minute. A spot `g4dn.xlarge` on AWS
listed at $0.0046 a minute and a spot `Standard_NC4as_T4_v3` on Azure at
$0.0029 on 2026-11-18, and both at $0.0088 on demand. Boots, disks and the
tool's fixed cost come on top. This is list-price arithmetic; we haven't
measured a bill.

### Why does my self-hosted GPU job never start?

GPU quota is 0 on most new AWS accounts and Azure subscriptions, so the cloud
refuses the VM and the job waits at GitHub. On AWS, raise "All G and VT Spot
Instance Requests" or "Running On-Demand G and VT instances"; on Azure,
"Standard NCASv3_T4 Family vCPUs" on demand or "Total Regional Low-priority
vCPUs" for spot.
