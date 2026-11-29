import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { StatusReport } from '../../../src/cli/status.js';
import { StepFailed } from '../../../src/anycloud/binary.js';
import { GitHubError } from '../../../src/app/github.js';
import { NeedsPlan, PlanChanged, UsageError } from '../../../src/cli/errors.js';
import {
  ON_DEMAND_FALLBACK_LINE,
  PUBLIC_REPOS_LINE,
  ROLE_SETUP,
} from '../../../src/cli/install.js';
import { OLDEST, upgrade, type UpgradeDeps } from '../../../src/cli/upgrade.js';
import { ANYCLOUD_PREVIOUS_VERSION } from '../../../src/anycloud/contract.generated.js';
import { parseRoutes } from '../../../src/listener/routes.js';
import { planClasses } from '../../../src/runners/classes.js';
import { awsInRegions, CATALOG, catalogs } from '../runners/fixtures.js';
import {
  fakeApi,
  fakeBinary,
  fakeExec,
  fakeWorker,
  listenerVm,
  githubOrg,
  INSTALL_KEY,
  PUBLIC_REPOS,
  DEVICE,
  GITHUB_TOKEN,
  NEXT_DEVICE,
  SIGNED_IN,
  versionMismatch,
} from './fakes.js';

const HOSTED = 'https://c1.anycloud.sh';
const RELEASE = {
  backmesh: '1.1.0',
  anycloud: '0.1.72',
  runnerImage: `ghcr.io/backmesh/backmesh-runner@sha256:${'a'.repeat(64)}`,
  listenerImage: `ghcr.io/backmesh/backmesh-listener@sha256:${'b'.repeat(64)}`,
};
const OLD_LISTENER = `ghcr.io/backmesh/backmesh-listener@sha256:${'c'.repeat(64)}`;
const STATUS = { warnings: [] } as unknown as StatusReport;
// The classes install plans for aws:us-east-2 (BACKMESH_RUNNERS).
const RUNNERS = JSON.stringify(
  planClasses(
    [{ cloud: 'aws', region: 'us-east-2', credentials: 'bm-aws' }],
    catalogs({ aws: CATALOG.aws }),
    'aws',
  ).classes,
);
// The Worker's status answer for an accepted key.
const ACCEPTED = { org_id: 7 };

const watched = (state: string, lastError: string | null = null) =>
  [
    { healthy: true, release: { upgrade: { state: 'starting' } } },
    { healthy: true, release: { upgrade: { state, lastError } } },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n');

// The control plane's quota status: each region's spot and on-demand
// vCPU limits, as anycloud keys them.
function quotaStatus(
  routes: object,
  limits: Record<string, [spot: number, onDemand: number]>,
) {
  const current = (region: string, resourceKey: string, limit: number) => ({
    cloud: 'AWS',
    kind: 'current',
    region,
    resourceKey,
    resourceName: resourceKey,
    status: 'CURRENT',
    currentLimit: limit,
  });
  (routes as Record<string, unknown>)['GET /v1/quota/status'] = {
    entries: Object.entries(limits).flatMap(([region, [spot, onDemand]]) => [
      current(region, 'aws:l-34b43a08', spot),
      current(region, 'aws:l-1216c47a', onDemand),
    ]),
  };
}

// Each org's listener VM, and what its Secret holds beside the runners.
const VM: Record<string, string> = {
  acme: 'bml-l8u5e-aaaaaa',
  beta: 'bml-8278o-bbbbbb',
};
const TAG: Record<string, string> = { acme: 'l8u5e', beta: '8278o' };
const ORG_ID: Record<string, number> = { acme: 7, beta: 8 };
const GROUP = 'backmesh-l8u5e-k3j9x0';
const TOKEN = 'acapi_service';
// The org's Secret as upgrade saves it for this release.
const secretOf = (org: string, over: Record<string, string> = {}) => ({
  ORG: org,
  ORG_ID: String(ORG_ID[org]),
  BACKMESH_INSTALL: TAG[org]!,
  BACKMESH_LISTENER_IMAGE: RELEASE.listenerImage,
  BACKMESH_RUNNER_GROUP: GROUP,
  ANYCLOUD_API_URL: HOSTED,
  ANYCLOUD_API_TOKEN: TOKEN,
  BACKMESH_RUNNER_IMAGE: RELEASE.runnerImage,
  BACKMESH_INSTALL_KEY: INSTALL_KEY,
  BACKMESH_RUNNERS: RUNNERS,
  ...over,
});
const LISTENING = {
  installed: true,
  broker: null,
  runners: 0,
  cap: 500,
  scaleSets: [],
};
// The values a roll's command writes, base64 in it (`rollCommand`).
const rolledValues = (command: string) => {
  const b64 = /printf %s '([^']*)' \| base64 -d/.exec(command)?.[1];
  if (b64 === undefined) return undefined;
  return Object.fromEntries(
    Buffer.from(b64, 'base64')
      .toString()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const i = line.indexOf('=');
        return [line.slice(0, i), line.slice(i + 1)];
      }),
  );
};

// One listener as `anycloud exec` reaches it: its environment, whether it
// answers, and its `/status`.
interface Host {
  org: string;
  env?: Record<string, string>;
  // The Secret as the VM got it at create (`vm --secret`).
  created?: Record<string, string>;
  up: boolean;
  // A listener that never answers, even started again.
  stuck?: boolean;
  body: object;
}

function setUp({
  version = '0.1.70',
  image = OLD_LISTENER,
  runnerImage = 'ghcr.io/backmesh/backmesh-runner@sha256:old',
  watch = watched('running'),
  keyStatus = Response.json(ACCEPTED),
  installs,
  // 'down' answers nothing, even started again; 'no-key' is a listener
  // from before install keys.
  listener,
  // A second org's listener on the same control plane.
  beta = false,
  // The listener's BACKMESH_RUNNERS; null: one from before VM Jobs.
  runners = RUNNERS as string | null,
  // The install region's catalog.
  catalog = CATALOG.aws,
  // An unfinished `rotate-key` rotation's marker, already on the listener.
  rotatingFrom,
  // bm-aws's cache buckets, when an install made them.
  cacheBuckets,
  // acme's listener's VM, or a VM anycloud found gone.
  host = 'vm',
  // acme's listener's `/status` beyond its defaults.
  body = {},
}: {
  cacheBuckets?: string[];
  catalog?: typeof CATALOG.aws;
  beta?: boolean;
  runners?: string | null;
  installs?: (Response | Error)[];
  listener?: 'down' | 'no-key';
  version?: string;
  image?: string;
  // null: a listener from before the release Secret.
  runnerImage?: string | null;
  watch?: string;
  keyStatus?: Response | Error | (Response | Error)[];
  rotatingFrom?: string;
  host?: 'vm' | 'lost';
  body?: object;
} = {}) {
  const envOf = (org: string, mine: boolean): Record<string, string> => ({
    ORG: org,
    ...(mine
      ? {
          ...(runnerImage !== null && { BACKMESH_RUNNER_IMAGE: runnerImage }),
          ...(listener !== 'no-key' && { BACKMESH_INSTALL_KEY: INSTALL_KEY }),
        }
      : {
          BACKMESH_RUNNER_IMAGE: RELEASE.runnerImage,
          BACKMESH_INSTALL_KEY: INSTALL_KEY,
        }),
    ...(runners !== null && { BACKMESH_RUNNERS: runners }),
    ...(rotatingFrom && { BACKMESH_ROTATING_FROM: rotatingFrom }),
    BACKMESH_LISTENER_IMAGE: mine ? image : OLD_LISTENER,
    BACKMESH_RUNNER_GROUP: GROUP,
    ANYCLOUD_API_TOKEN: TOKEN,
  });
  const hosts = new Map<string, Host>();
  hosts.set(VM.acme!, {
    org: 'acme',
    env: host === 'lost' ? undefined : envOf('acme', true),
    up: host !== 'lost' && listener !== 'down',
    stuck: listener === 'down',
    body: { ...LISTENING, ...body },
  });
  if (beta) {
    hosts.set(VM.beta!, {
      org: 'beta',
      env: envOf('beta', false),
      up: true,
      body: LISTENING,
    });
  }
  // Each org's Secret as last saved; a lost VM's was saved before it.
  const secrets: Record<string, Record<string, string>> = {
    ...(host === 'lost' && { 'backmesh-acme': envOf('acme', true) }),
  };
  const workloads: object[] = [
    host === 'vm'
      ? listenerVm('acme', VM.acme!)
      : // Whatever size its install took there.
        listenerVm('acme', VM.acme!, {
          state: 'failed',
          region: 'us-east-2',
          vmType: 't3.medium',
        }),
    ...(beta ? [listenerVm('beta', VM.beta!)] : []),
  ];
  const binary = fakeBinary({
    'vm-types aws us-east-2': JSON.stringify(catalog),
    'vm-types aws us-east-1': JSON.stringify(CATALOG.aws),
    'vm-types aws us-west-2': JSON.stringify(CATALOG.aws),
    'vm-types aws eu-central-1': JSON.stringify(CATALOG.aws),
    'vm-types aws eu-west-1': JSON.stringify(CATALOG.aws),
    'vm-types gcp us-central1': JSON.stringify(CATALOG.gcp),
    'vm-types azure westus2': JSON.stringify(CATALOG.azure),
    'api status --json': JSON.stringify({ url: HOSTED }),
    'api token': 't0ken',
    'api status --watch --json': watch,
    'api access add --service': JSON.stringify({ token: 'acapi_issued' }),
    'api token rotate --service': JSON.stringify({ token: 'acapi_rotated' }),
    'credentials list --json': JSON.stringify([{ name: 'bm-aws' }]),
  });
  // The API serves `version` until `api upgrade`, and refuses this
  // release's client on every read before then if it's older.
  let served = version;
  // A request at the served version is taken, as is any once it's this
  // release's.
  const refusal = (request?: Request) =>
    served === RELEASE.anycloud ||
    request?.headers.get('anycloud-client-version') === served
      ? undefined
      : versionMismatch(RELEASE.anycloud, served);
  const { calls } = binary;
  const run = async (args: string[]) => {
    const out = await binary.run(args);
    if (args[0] === 'api' && args[1] === 'upgrade') served = RELEASE.anycloud;
    // The binary's reads through the hosted API (`cluster list`).
    const refused = args[0] === 'cluster' && refusal();
    if (refused) {
      throw new Error(((await refused.json()) as { message: string }).message);
    }
    if (args[0] === 'vm') {
      const id = args[args.indexOf('--id') + 1]!;
      const secret = args[args.indexOf('--secret') + 1]!;
      const org = secret.replace('backmesh-', '');
      hosts.set(id, {
        org,
        created: secrets[secret],
        up: false,
        body: LISTENING,
      });
      workloads.push(listenerVm(org, id));
    }
    return out;
  };
  // Hooks a test sets: a roll's values that fail, a start that fails.
  const hooks: {
    roll?: (values: Record<string, string>) => boolean;
  } = {};
  // `anycloud exec`'s route, as each listener answers it; recorded in
  // `calls` as `status <id>`, `roll <id>`, `start <id>` or `logs <id>`.
  const { exec } = fakeExec((id, command) => {
    const refused = refusal();
    if (refused) return new Error('Client/API version mismatch.');
    const target = hosts.get(id);
    if (!target) return new Error(`Workload not found`);
    const values = rolledValues(command);
    if (values) {
      calls.push(`roll ${id}`);
      if (hooks.roll?.(values))
        return { code: 1, stdout: '', stderr: 'Error: rollout failed\n' };
      target.env = values;
      target.up = !target.stuck;
      return '';
    }
    if (command.startsWith('docker logs')) {
      calls.push(`logs ${id}`);
      return '';
    }
    if (command.startsWith('set -e')) {
      calls.push(`start ${id}`);
      target.env ??= target.created;
      target.up = !target.stuck;
      return '';
    }
    calls.push(`status ${id}`);
    if (!target.up) {
      return { code: 1, stdout: '', stderr: 'Error: No such container\n' };
    }
    return JSON.stringify({ code: 200, env: target.env, body: target.body });
  });
  const routes: Record<string, unknown> = {
    // The connections, as an older API lists them too: bm-aws a key, as
    // our CI's override makes.
    'GET /v1/credentials': [{ name: 'bm-aws', cloudProvider: 'AWS' }],
    'GET /v1/workloads': () => workloads,
    'GET /v1/secrets': () =>
      Object.keys(secrets).map((name) => ({
        name,
        createdAt: 1,
        updatedAt: 1,
      })),
    ...(cacheBuckets && {
      'GET /v1/credentials/bm-aws/buckets': {
        buckets: cacheBuckets.map((name) => ({
          name,
          region: null,
          createdAt: null,
        })),
        nextCursor: null,
      },
    }),
    'PUT /v1/secrets/backmesh-acme': (body: string) => {
      secrets['backmesh-acme'] = JSON.parse(body).values;
      return {};
    },
    'PUT /v1/secrets/backmesh-beta': (body: string) => {
      secrets['backmesh-beta'] = JSON.parse(body).values;
      return {};
    },
  };
  const { api, requests } = fakeApi(routes, refusal);
  const lines: string[] = [];
  // The broker mints each org's token in turn, as its App is installed.
  const token = (login: string) =>
    Response.json({
      token: 'ghs_1',
      expires_at: '2026-11-06T13:00:00Z',
      permissions: {},
      org: { id: 7, login },
    });
  const worker = fakeWorker({
    status: Array.isArray(keyStatus) ? keyStatus : [keyStatus],
    installs,
    tokens: beta ? [token('acme'), token('beta')] : [token('acme')],
    // The first code expires before anyone enters it.
    codes: [Response.json(DEVICE), Response.json(NEXT_DEVICE)],
    polls: [Response.json({ error: 'expired_token' }), GITHUB_TOKEN],
  });
  // The user's cloud CLIs, signed in to the roles' account and project.
  const command = async (args: string[]) => {
    calls.push(args.join(' '));
    if (args[0] === 'aws') return JSON.stringify({ Account: '111122223333' });
    return args[0] === 'gcloud' ? 'proj-1\n' : '{}';
  };
  const deps: UpgradeDeps = {
    // No saved anycloud files, whatever this machine holds.
    env: { BACKMESH_ANYCLOUD_DIR: mkdtempSync(join(tmpdir(), 'backmesh-')) },
    signInCheck: async () => ({ login: 'octocat', appIds: [] }),
    run,
    command,
    runLong: run,
    release: async () => RELEASE,
    status: async () => STATUS,
    print: (line) => lines.push(line),
    // An older client's reads go to the same routes with its header.
    api: (_url, _token, _fetch, _refresh, clientVersion) =>
      clientVersion ? fakeApi(routes, refusal, clientVersion).api : api,
    exec: () => exec,
    fetch: async (url, init) =>
      /^https:\/\/(api(-staging)?\.backmesh\.com|github\.com)\//.test(
        String(url),
      )
        ? worker.fetch(url, init)
        : String(url).startsWith('https://api.github.com/')
          ? githubOrg(new URL(String(url)).pathname)
          : Response.json({ version: served }),
    wait: async () => {},
    // `version`'s default, two releases before RELEASE.anycloud.
    oldest: '0.1.70',
    previous: '0.1.71',
    // As if RELEASE.anycloud changed the role setup, as 0.1.81 does.
    roleSetup: { ...ROLE_SETUP, since: RELEASE.anycloud },
    features: {
      'release-1': '0.1.0',
      c26: '0.1.0',
      'role-connections': '0.1.0',
      'role-apply': '0.1.0',
      'vm-job-regions': undefined,
      'service-tokens': '0.1.0',
      c28: undefined,
      arm64: '0.1.0',
      'azure-arm64': '0.1.0',
    },
  };
  return {
    deps,
    calls,
    requests,
    lines,
    worker,
    routes,
    hooks,
    hosts,
    workloads,
    secrets,
  };
}

const ROLL = `roll ${VM.acme}`;
const rolledAny = (calls: string[]) => calls.some((c) => c.startsWith('roll '));
const mutations = (calls: string[]) =>
  calls.filter((c) =>
    /^(api upgrade|api status --watch|api access|api token rotate|credentials new|vm |roll |start )/.test(
      c,
    ),
  );
// The values each PUT of `name`'s Secret saved.
const saved = (requests: string[], name = 'backmesh-acme') =>
  requests
    .filter((r) => r.startsWith(`PUT /v1/secrets/${name} `))
    .map(
      (r) =>
        (
          JSON.parse(r.slice(r.indexOf(' {'))) as {
            values: Record<string, string>;
          }
        ).values,
    );

describe('upgrade', () => {
  it('signs in again when the hosted API refuses its token, as status and uninstall do', async () => {
    const { deps, lines } = setUp();
    const api = deps.api!;
    let refresh: ((refusal: unknown) => Promise<string>) | undefined;
    deps.api = (...args) => {
      refresh = args[3];
      return api(...args);
    };
    // anycloud's login relays a device code until backmesh has signed in.
    const dir = deps.env.BACKMESH_ANYCLOUD_DIR!;
    writeFileSync(join(dir, '.token'), 'ghu_revoked\n');
    deps.signInCheck = async (token) => {
      if (token === 'ghu_revoked')
        throw new GitHubError(401, 'Bad credentials');
      return { login: 'octocat', appIds: [] };
    };
    const run = deps.run;
    const logins: string[] = [];
    deps.run = async (args) => {
      if (args[0] !== 'login') return run(args);
      logins.push(args.join(' '));
      if (readFileSync(join(dir, '.token'), 'utf8').startsWith('ghu_revoked')) {
        throw Object.assign(new Error('Command failed: anycloud login'), {
          stdout: `${JSON.stringify({ actionRequired: { code: 'GITHUB_SIGN_IN_REQUIRED' } })}\n`,
        });
      }
      return '';
    };
    await upgrade(deps);
    // The fake API never refuses, so the refusal is handed in.
    await refresh!(undefined);
    expect(logins).toEqual([`login ${HOSTED}`, `login ${HOSTED}`]);
    expect(lines).toContain(
      `The saved GitHub sign-in expired or was revoked. backmesh signs in again.`,
    );
    expect(readFileSync(join(dir, '.token'), 'utf8')).toBe(`${SIGNED_IN}\n`);
  });

  it('keeps the listener on the Worker the CLI signs in through', async () => {
    const { deps, requests } = setUp();
    deps.env.BACKMESH_API_URL = 'https://api-staging.backmesh.com';
    await upgrade(deps);
    const secret = requests.find((r) =>
      r.startsWith('PUT /v1/secrets/backmesh-acme '),
    )!;
    expect(JSON.parse(secret.split(' ')[2]!).values).toMatchObject({
      BACKMESH_API_URL: 'https://api-staging.backmesh.com',
    });
  });

  it("upgrades the API, then rolls the listener with this release's classes", async () => {
    const { deps, calls, requests, hosts } = setUp();
    const result = await upgrade(deps);

    expect(mutations(calls)).toEqual([
      'api upgrade --sign-in-apps 5622376',
      'api status --watch --json',
      ROLL,
    ]);
    // The Secret, then the same values written to the VM.
    expect(saved(requests)).toEqual([secretOf('acme')]);
    expect(hosts.get(VM.acme!)!.env).toEqual(secretOf('acme'));
    // A listener from before the cache gets its region's bucket, checked
    // with a test mint.
    expect(requests.filter((r) => /^(POST|PUT \/v1\/cred)/.test(r))).toEqual([
      'PUT /v1/credentials/bm-aws/buckets/bm-cache-l8u5e-us-east-2?region=us-east-2',
      `POST /v1/credentials/bm-aws/storage-tokens?region=us-east-2 ${JSON.stringify({ lifetimeSeconds: 60, grants: [{ bucket: 'bm-cache-l8u5e-us-east-2', prefix: 'cache/', mode: 'read' }] })}`,
    ]);
    expect(result).toMatchObject({
      controlPlane: { from: '0.1.70', to: '0.1.72', upgraded: true },
      listeners: [{ org: 'acme', rolled: true }],
      status: STATUS,
    });
  });

  it('says a cancel came after it started a listener again', async () => {
    const { deps, routes, hosts } = setUp({
      version: RELEASE.anycloud,
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
    });
    quotaStatus(routes, { 'us-east-2': [2, 2] });
    hosts.get(VM.acme!)!.up = false;
    deps.confirm = async () => false;
    await expect(upgrade(deps)).rejects.toThrow(
      "Upgrade cancelled after acme's listener started again, with no other listener changed; raise the quotas named above",
    );
  });

  it('names a label that would start no runners, and asks before anything changes, no unless yes', async () => {
    const { deps, calls, lines, routes } = setUp({
      version: RELEASE.anycloud,
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
    });
    const tight = { 'us-east-2': [2, 2] as [number, number] };
    quotaStatus(routes, tight);
    const confirm = vi.fn(async () => false);
    deps.confirm = confirm;
    await expect(upgrade(deps)).rejects.toThrow(
      'Upgrade cancelled before anything changed. Raise the quotas named above, then run `backmesh upgrade` again.',
    );
    expect(lines).toContain(
      "acme: backmesh-ubuntu-2404-4vcpu would start no runners: every runner region's spot quota is under one 4-vCPU runner (us-east-2 2 vCPU); raise L-34B43A08 in us-east-2 to use it.",
    );
    expect(confirm).toHaveBeenCalledOnce();
    expect(mutations(calls)).toEqual([]);
    // Without a terminal it says so and goes on.
    const plain = setUp({
      version: RELEASE.anycloud,
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
    });
    quotaStatus(plain.routes, tight);
    await upgrade(plain.deps);
    expect(plain.lines.some((l) => l.includes('would start no runners'))).toBe(
      true,
    );
    // `--yes` at a terminal doesn't ask either.
    const yes = setUp({
      version: RELEASE.anycloud,
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
    });
    quotaStatus(yes.routes, tight);
    const unasked = vi.fn(async () => false);
    yes.deps.confirm = unasked;
    await upgrade(yes.deps, { yes: true });
    expect(unasked).not.toHaveBeenCalled();
    // After the control plane moved, the cancel says so.
    const moved = setUp();
    quotaStatus(moved.routes, tight);
    moved.deps.confirm = async (q) => q === 'Proceed?';
    await expect(upgrade(moved.deps)).rejects.toThrow(
      'Upgrade cancelled after the control plane updated, with no listener changed; raise the quotas named above, then run `backmesh upgrade` again.',
    );
    expect(mutations(moved.calls)).toContain(
      'api upgrade --sign-in-apps 5622376',
    );
    expect(rolledAny(moved.calls)).toBe(false);
  });

  it("upgrades an older API first, checks every org's key, then rolls each org's listener in turn", async () => {
    const { deps, calls, requests } = setUp({ beta: true });
    const result = await upgrade(deps);

    const order = calls.filter((c) => /^(status|api upgrade|roll)/.test(c));
    // An older API reads nothing for this release's client until it moves.
    expect(order[0]).toBe('api upgrade --sign-in-apps 5622376');
    // Every org is read once before any roll; each roll is then read again.
    expect(order.slice(1)).toEqual([
      `status ${VM.acme}`,
      `status ${VM.beta}`,
      ROLL,
      `status ${VM.acme}`,
      `roll ${VM.beta}`,
      `status ${VM.beta}`,
    ]);
    expect(saved(requests, 'backmesh-beta')).toEqual([secretOf('beta')]);
    expect(result.listeners).toEqual([
      { org: 'acme', image: RELEASE.listenerImage, rolled: true },
      { org: 'beta', image: RELEASE.listenerImage, rolled: true },
    ]);
  });

  it("stops at the first org whose roll fails, before the next org's", async () => {
    const { deps, calls, hooks } = setUp({ beta: true });
    hooks.roll = (values) =>
      values.ORG === 'acme' &&
      values.BACKMESH_LISTENER_IMAGE === RELEASE.listenerImage;
    await expect(upgrade(deps)).rejects.toThrow("acme's listener's roll");
    expect(calls).not.toContain(`roll ${VM.beta}`);
  });

  it("starts a listener that doesn't answer again, and refuses before any roll when it still doesn't", async () => {
    const { deps, calls, hosts } = setUp({
      version: RELEASE.anycloud,
      beta: true,
    });
    Object.assign(hosts.get(VM.beta!)!, { up: false, stuck: true });
    await expect(upgrade(deps)).rejects.toThrow(
      `beta's listener didn't start on ${VM.beta}.`,
    );
    expect(mutations(calls)).toEqual([`start ${VM.beta}`]);

    // One that answers once started goes on as any other.
    const restarted = setUp({ version: RELEASE.anycloud, beta: true });
    restarted.hosts.get(VM.beta!)!.up = false;
    await upgrade(restarted.deps);
    expect(mutations(restarted.calls)).toEqual([
      `start ${VM.beta}`,
      ROLL,
      `roll ${VM.beta}`,
    ]);
    expect(restarted.lines).toContain(
      `Starting beta's listener on ${VM.beta} again.`,
    );
  });

  it('changes nothing when the API, the images and the classes already match', async () => {
    const { deps, calls, requests } = setUp({
      version: '0.1.72',
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
      cacheBuckets: ['bm-cache-l8u5e-us-east-2'],
    });
    const result = await upgrade(deps);
    expect(mutations(calls)).toEqual([]);
    expect(requests.filter((r) => !r.startsWith('GET'))).toEqual([]);
    expect(result).toMatchObject({
      controlPlane: { upgraded: false },
      listeners: [{ org: 'acme', rolled: false }],
    });
  });

  it("keeps an install's public classes (install --public-repos)", async () => {
    const withPublic = JSON.stringify(
      planClasses(
        [{ cloud: 'aws', region: 'us-east-2', credentials: 'bm-aws' }],
        catalogs({ aws: CATALOG.aws }),
        'aws',
        true,
      ).classes,
    );
    const { deps, calls, requests } = setUp({
      version: '0.1.72',
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
      runners: withPublic,
      cacheBuckets: ['bm-cache-l8u5e-us-east-2'],
    });
    await upgrade(deps);
    expect(mutations(calls)).toEqual([]);
    expect(requests.filter((r) => !r.startsWith('GET'))).toEqual([]);
  });

  // Our own installs gain them this way: install refuses a re-run's
  // sign-in that upgrade takes.
  it('adds the public classes with --public-repos, and names the public repos that need them', async () => {
    PUBLIC_REPOS.acme = ['acme/site'];
    try {
      const { deps, lines, secrets } = setUp({
        version: '0.1.72',
        image: RELEASE.listenerImage,
        runnerImage: RELEASE.runnerImage,
        cacheBuckets: ['bm-cache-l8u5e-us-east-2'],
      });
      await upgrade(deps, { plan: true });
      expect(lines).toContain(ON_DEMAND_FALLBACK_LINE);
      expect(lines).toContain(
        "acme: 1 public repository (such as acme/site) can't use these runners, and their jobs wait at GitHub. `backmesh upgrade --public-repos` adds backmesh-ubuntu-2404-public-2vcpu and backmesh-ubuntu-2404-public-4vcpu for them to use.",
      );
      lines.length = 0;
      const plan = await upgrade(deps, { plan: true, publicRepos: true });
      expect(lines).toContain(PUBLIC_REPOS_LINE);
      expect(lines.join('\n')).not.toContain('public repository (such as');
      expect(lines.join('\n')).toContain('backmesh-ubuntu-2404-public-4vcpu');
      await upgrade(deps, {
        publicRepos: true,
        yes: true,
        planId: 'planId' in plan ? plan.planId : '',
      });
      const publicRoutes = () =>
        parseRoutes(secrets['backmesh-acme']!.BACKMESH_RUNNERS!)
          .filter((r) => r.public)
          .map(({ label, retiring }) => [label, !!retiring]);
      expect(publicRoutes()).toEqual([
        ['backmesh-ubuntu-2404-public-2vcpu', false],
        ['backmesh-ubuntu-2404-public-4vcpu', false],
      ]);

      // --no-public-repos retires them like any dropped class.
      const off = await upgrade(deps, { plan: true, publicRepos: false });
      await upgrade(deps, {
        publicRepos: false,
        yes: true,
        planId: 'planId' in off ? off.planId : '',
      });
      expect(publicRoutes()).toEqual([
        ['backmesh-ubuntu-2404-public-2vcpu', true],
        ['backmesh-ubuntu-2404-public-4vcpu', true],
      ]);
    } finally {
      delete PUBLIC_REPOS.acme;
    }
  });

  it("rolls a current listener whose classes this release's catalog changes", async () => {
    const stale = JSON.parse(RUNNERS) as { vmTypes: string[] }[];
    stale[0]!.vmTypes = ['m5.large'];
    const { deps, calls, requests } = setUp({
      version: '0.1.72',
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
      runners: JSON.stringify(stale),
    });
    // A label's new VM types are a change to the runners: it asks first.
    const asked: string[] = [];
    deps.confirm = async (question) => {
      asked.push(question);
      return true;
    };
    const result = await upgrade(deps);
    expect(asked).toEqual(['Proceed?']);
    expect(mutations(calls)).toEqual([ROLL]);
    expect(
      requests.findLast((r) => r.startsWith('PUT /v1/secrets/')),
    ).toContain(JSON.stringify(RUNNERS).slice(1, -1));
    expect(result.listeners).toEqual([
      { org: 'acme', image: RELEASE.listenerImage, rolled: true },
    ]);
  });

  it('rolls on a VM type reorder alone, with no consent asked', async () => {
    // Same types as RUNNERS, reversed order: a reorder like the release's own
    // GCP and AWS-KVM ones, with nothing added or removed.
    const reordered = (
      JSON.parse(RUNNERS) as { label: string; vmTypes: string[] }[]
    ).map((c) =>
      c.label === 'backmesh-ubuntu-2404-4vcpu'
        ? { ...c, vmTypes: [...c.vmTypes].reverse() }
        : c,
    );
    const { deps, calls, requests, lines } = setUp({
      version: '0.1.72',
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
      runners: JSON.stringify(reordered),
      cacheBuckets: ['bm-cache-l8u5e-us-east-2'],
    });
    const asked: string[] = [];
    deps.confirm = async (question) => {
      asked.push(question);
      return true;
    };
    // `--plan` itself says a reorder is coming too, not nothing, even
    // though it can't yet know the account-allowed narrowing.
    await upgrade(deps, { plan: true });
    expect(lines).toContain("acme's VM type order updated; no consent needed.");
    expect(
      lines.filter(
        (l) => l === "acme's VM type order updated; no consent needed.",
      ),
    ).toHaveLength(1);
    lines.length = 0;
    const result = await upgrade(deps);
    expect(asked).toEqual([]);
    // Printed exactly once by the real run too (its later, narrowed
    // check), not also by its early, optimistic one.
    expect(
      lines.filter(
        (l) => l === "acme's VM type order updated; no consent needed.",
      ),
    ).toHaveLength(1);
    expect(mutations(calls)).toEqual([ROLL]);
    expect(
      requests.findLast((r) => r.startsWith('PUT /v1/secrets/')),
    ).toContain(JSON.stringify(RUNNERS).slice(1, -1));
    expect(result.listeners).toEqual([
      { org: 'acme', image: RELEASE.listenerImage, rolled: true },
    ]);
  });

  const twoRegions = () =>
    JSON.stringify(
      planClasses(
        [{ cloud: 'aws', region: 'us-east-2', credentials: 'bm-aws' }],
        new Map([
          [
            'aws',
            new Map([
              ['us-east-2', CATALOG.aws],
              ['us-west-2', CATALOG.aws],
            ]),
          ],
        ]),
        'aws',
      ).classes,
    );

  describe('the plan, when the runners change', () => {
    // multiRegion is off by default (RELEASED's 'vm-job-regions':
    // undefined): an org on two regions narrows to its anchor alone, with
    // no --runners needed, since regions are never chosen on the command
    // line (owner, 2026-11-13).
    const twoToOne = () =>
      setUp({
        version: RELEASE.anycloud,
        image: RELEASE.listenerImage,
        runnerImage: RELEASE.runnerImage,
        runners: twoRegions(),
      });

    it('prints it before any sign-in or change', async () => {
      const { deps, calls, worker, lines } = twoToOne();
      const plan = await upgrade(deps, { plan: true });
      expect(plan).toMatchObject({
        planId: expect.stringMatching(/^p-[0-9a-f]{12}$/),
        anycloud: { from: '0.1.72', to: '0.1.72' },
        orgs: [{ org: 'acme', changes: { regions: [{ cloud: 'aws' }] } }],
      });
      expect(lines).toEqual(
        expect.arrayContaining(["acme's aws runners leave us-west-2."]),
      );
      expect(worker.calls).toEqual([]);
      expect(mutations(calls)).toEqual([]);
    });

    it('needs the agreement without a terminal, and changes nothing before it', async () => {
      const { deps, calls, worker } = twoToOne();
      const error = await upgrade(deps).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NeedsPlan);
      expect((error as NeedsPlan).code).toBe('needs_plan');
      expect(worker.calls).toEqual([]);
      expect(mutations(calls)).toEqual([]);

      // --yes alone isn't an agreement to a plan.
      await expect(upgrade(twoToOne().deps, { yes: true })).rejects.toThrow(
        'pass --plan-id with --yes',
      );

      // At a terminal, a no stops it.
      const declined = twoToOne();
      declined.deps.confirm = async () => false;
      await expect(upgrade(declined.deps)).rejects.toThrow(
        'Upgrade cancelled before anything changed.',
      );
      expect(mutations(declined.calls)).toEqual([]);
    });

    it('applies the plan --plan-id names, and refuses another', async () => {
      const { planId } = (await upgrade(twoToOne().deps, {
        plan: true,
      })) as { planId: string };
      const { deps, calls } = twoToOne();
      await upgrade(deps, { yes: true, planId });
      expect(mutations(calls)).toContain(ROLL);

      // --plan-id alone still asks, and needs a terminal for it.
      const alone = twoToOne();
      await expect(upgrade(alone.deps, { planId })).rejects.toThrow(NeedsPlan);
      expect(mutations(alone.calls)).toEqual([]);
    });

    it('asks nothing when only the release moves', async () => {
      const { deps, calls } = setUp();
      await upgrade(deps);
      expect(mutations(calls)).toContain('api upgrade --sign-in-apps 5622376');
    });
  });

  it("keeps every label named when the control plane's cloud has no runners", async () => {
    const prefixed = JSON.stringify(
      planClasses(
        [{ cloud: 'aws', region: 'us-east-2', credentials: 'bm-aws' }],
        catalogs({ aws: CATALOG.aws }),
        undefined,
      ).classes,
    );
    const { deps, calls } = setUp({
      runners: prefixed,
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
      version: RELEASE.anycloud,
    });
    const result = await upgrade(deps);
    expect(result.listeners?.[0]?.rolled).toBe(false);
    expect(rolledAny(calls)).toBe(false);
  });

  it('refuses a --runners value with a region: regions are fixed, not chosen', async () => {
    const { deps, calls, worker } = setUp();
    await expect(upgrade(deps, { runners: ['aws:us-east-2'] })).rejects.toThrow(
      'takes a cloud only, not a region',
    );
    expect(worker.calls).toEqual([]);
    expect(mutations(calls)).toEqual([]);
  });

  it("refuses --runners for a cloud the runners don't use, before any sign-in", async () => {
    const { deps, calls, worker } = setUp({ version: RELEASE.anycloud });
    const error = await upgrade(deps, { runners: ['gcp'] }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(UsageError);
    expect((error as Error).message).toBe(
      "acme's runners don't use gcp: `backmesh install` adds a cloud.",
    );
    expect(mutations(calls)).toEqual([]);
    expect(worker.calls).toEqual([]);
  });

  describe('a cloud --runners leaves out', () => {
    // aws, the control plane's cloud, and gcp, as install plans them.
    const awsAndGcp = JSON.stringify(
      planClasses(
        [
          { cloud: 'aws', region: 'us-east-2', credentials: 'bm-aws' },
          { cloud: 'gcp', region: 'us-central1', credentials: 'bm-gcp' },
        ],
        catalogs({ aws: CATALOG.aws, gcp: CATALOG.gcp }),
        'aws',
      ).classes,
    );
    const labelsOf = (cloud: string) =>
      parseRoutes(awsAndGcp)
        .filter((r) => r.cloud === cloud)
        .map((r) => r.label);
    const both = () =>
      setUp({
        version: RELEASE.anycloud,
        image: RELEASE.listenerImage,
        runnerImage: RELEASE.runnerImage,
        runners: awsAndGcp,
      });
    const routesPut = (requests: string[]) =>
      parseRoutes(
        JSON.parse(
          requests
            .find((r) => r.startsWith('PUT /v1/secrets/backmesh-acme '))!
            .split(' ')[2]!,
        ).values.BACKMESH_RUNNERS,
      );
    // Anything but a read, or the listener's roll.
    const controlPlaneChanges = (calls: string[], requests: string[]) => [
      ...mutations(calls).filter((c) => !c.startsWith('roll ')),
      ...requests.filter((r) => /cluster/.test(r) && !r.startsWith('GET ')),
    ];

    it('shows the removal in the plan, and changes nothing', async () => {
      const { deps, calls, worker } = both();
      const plan = await upgrade(deps, {
        runners: ['aws'],
        plan: true,
      });
      expect(plan).toMatchObject({
        orgs: [
          {
            org: 'acme',
            changes: {
              added: [],
              removed: ['gcp'],
              labelsAdded: [],
              labelsRemoved: labelsOf('gcp'),
            },
          },
        ],
      });
      expect(labelsOf('gcp').length).toBeGreaterThan(0);
      expect(worker.calls).toEqual([]);
      expect(mutations(calls)).toEqual([]);
    });

    it('drains its labels once the plan is agreed, keeping the others', async () => {
      const options = { runners: ['aws'] };
      // Without a terminal, the removal needs the plan.
      const unagreed = both();
      await expect(upgrade(unagreed.deps, options)).rejects.toThrow(NeedsPlan);
      expect(mutations(unagreed.calls)).toEqual([]);

      const { planId } = (await upgrade(both().deps, {
        ...options,
        plan: true,
      })) as { planId: string };
      const { deps, calls, requests } = both();
      await upgrade(deps, { ...options, yes: true, planId });
      const routes = routesPut(requests);
      // gcp's classes retire: their scale sets drain, then go.
      expect(
        routes.filter((r) => r.cloud === 'gcp').map((r) => r.label),
      ).toEqual(labelsOf('gcp'));
      expect(
        routes.filter((r) => r.cloud === 'gcp').every((r) => r.retiring),
      ).toBe(true);
      expect(routes.filter((r) => !r.retiring).map((r) => r.label)).toEqual(
        labelsOf('aws'),
      );
      expect(rolledAny(calls)).toBe(true);
      expect(controlPlaneChanges(calls, requests)).toEqual([]);
    });

    it("drains the control plane's cloud's runners without touching the control plane", async () => {
      const { planId } = (await upgrade(both().deps, {
        runners: ['gcp'],
        plan: true,
      })) as { planId: string; orgs: unknown[] };
      const { deps, calls, requests } = both();
      await upgrade(deps, { runners: ['gcp'], yes: true, planId });
      const routes = routesPut(requests);
      expect(
        routes.filter((r) => r.cloud === 'aws').every((r) => r.retiring),
      ).toBe(true);
      // gcp's labels keep their names: aws stays the control plane's cloud.
      expect(routes.filter((r) => !r.retiring).map((r) => r.label)).toEqual(
        labelsOf('gcp'),
      );
      expect(controlPlaneChanges(calls, requests)).toEqual([]);
    });

    // The public labels are the control plane's cloud's, as install's.
    it("refuses --public-repos without runners on the control plane's cloud", async () => {
      await expect(
        upgrade(both().deps, { runners: ['gcp'], publicRepos: true }),
      ).rejects.toThrow(
        "--public-repos needs runners on the control plane's cloud",
      );
    });

    it('keeps every cloud without --runners', async () => {
      const { deps } = both();
      const plan = await upgrade(deps, { plan: true });
      expect(plan).toMatchObject({
        orgs: [{ changes: { removed: [], labelsRemoved: [] } }],
      });
      const applied = both();
      await upgrade(applied.deps);
      expect(rolledAny(applied.calls)).toBe(false);
      expect(mutations(applied.calls)).toEqual([]);
    });
  });

  it("checks the quotas of the regions it's upgrading to, before any sign-in", async () => {
    const { deps, lines, routes } = setUp({
      version: RELEASE.anycloud,
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
      runners: twoRegions(),
      listener: 'no-key',
    });
    // us-east-2 fits no runner, us-west-2 fits them all.
    const limits = {
      'us-east-2': [2, 2] as [number, number],
      'us-west-2': [400, 400] as [number, number],
    };
    quotaStatus(routes, limits);
    // Yes to the runner change, no to the quota question. multiRegion is
    // off by default: the runners narrow to us-east-2 alone, which fits
    // no runner.
    const confirm = vi.fn(async (q: string) => q === 'Proceed?');
    deps.confirm = confirm;
    await expect(upgrade(deps)).rejects.toThrow(
      'Upgrade cancelled before anything changed.',
    );
    expect(
      lines.some((l) =>
        l.includes('backmesh-ubuntu-2404-4vcpu would start no runners'),
      ),
    ).toBe(true);
    // Asked before the sign-in an install without a key needs.
    expect(lines.some((l) => l.includes('so upgrade asks for it now'))).toBe(
      false,
    );
    // With multiRegion on, the runners keep both; us-west-2 fits: nothing
    // to ask.
    const both = setUp({
      version: RELEASE.anycloud,
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
      runners: twoRegions(),
    });
    both.deps.features = {
      ...both.deps.features!,
      'vm-job-regions': '0.1.0',
      'service-tokens': '0.1.0',
    };
    quotaStatus(both.routes, limits);
    both.deps.confirm = confirm;
    await upgrade(both.deps);
    expect(confirm.mock.calls.filter(([q]) => q !== 'Proceed?')).toHaveLength(
      1,
    );
  });

  describe('with VM Job region lists', () => {
    // An install from before fixed regions: one region, though the
    // others offer the same types too (owner, 2026-11-13).
    const wide = () =>
      setUp({
        version: '0.1.72',
        image: RELEASE.listenerImage,
        runnerImage: RELEASE.runnerImage,
        catalog: awsInRegions({ 'us-east-1': 1, 'us-west-2': 1 }),
      });
    const regions = (deps: UpgradeDeps) => {
      deps.features = { ...deps.features!, 'vm-job-regions': '0.1.0' };
    };

    it('widens to every fixed candidate region once this control plane takes a list', async () => {
      const { deps, calls, lines } = wide();
      regions(deps);
      deps.confirm = async () => true;
      const result = await upgrade(deps);
      expect(calls).toContain('vm-types aws us-west-2 --details --json');
      expect(lines).toContain("acme's aws runners add us-east-1, us-west-2.");
      expect(result.listeners?.[0]?.rolled).toBe(true);
    });

    it("moves the runners to --runner-geo's regions", async () => {
      const { deps, calls, lines } = wide();
      regions(deps);
      deps.confirm = async () => true;
      const result = await upgrade(deps, { runnerGeo: 'eu' });
      expect(calls).toContain('vm-types aws eu-central-1 --details --json');
      expect(calls).not.toContain('vm-types aws us-west-2 --details --json');
      expect(lines).toContain(
        "acme's aws runners add eu-central-1, eu-west-1 and leave us-east-2.",
      );
      expect(result.listeners?.[0]?.rolled).toBe(true);
    });

    it('starts --runner-region first, keeps it on the next upgrade, and refuses one outside the geo before any change', async () => {
      const { deps, lines, requests } = wide();
      regions(deps);
      deps.confirm = async () => true;
      await upgrade(deps, { runnerRegions: ['aws:us-west-2'] });
      expect(lines).toContain(
        "acme: aws's runners start in us-west-2 first, for its cache, and in us-east-1, us-east-2 only when aws refuses them there.",
      );
      expect(lines).toContain("acme's aws runners start in us-west-2 first.");
      const runners = JSON.parse(
        requests
          .find((r) => r.startsWith('PUT /v1/secrets/backmesh-acme '))!
          .split(' ')[2]!,
      ).values.BACKMESH_RUNNERS as string;
      const routes = parseRoutes(runners).filter((r) => !r.retiring);
      expect(
        routes.every((r) => r.preferred && r.regions[0] === 'us-west-2'),
      ).toBe(true);

      const again = setUp({
        version: RELEASE.anycloud,
        image: RELEASE.listenerImage,
        runnerImage: RELEASE.runnerImage,
        runners,
        catalog: awsInRegions({ 'us-east-1': 1, 'us-west-2': 1 }),
      });
      regions(again.deps);
      await upgrade(again.deps);
      expect(again.lines.some((l) => l.includes('runners start in'))).toBe(
        true,
      );
      expect(again.lines.some((l) => l.includes('first.'))).toBe(false);

      for (const [value, message] of [
        [
          'aws:eu-west-1',
          "--runner-region aws:eu-west-1: not one of aws's us runner regions: us-east-1, us-east-2, us-west-2.",
        ],
        [
          'gcp:us-east4',
          "--runner-region gcp:us-east4: no org's runners are on that cloud.",
        ],
      ]) {
        const { deps, calls } = wide();
        regions(deps);
        await expect(
          upgrade(deps, { runnerRegions: [value!] }),
        ).rejects.toThrow(message);
        expect(mutations(calls)).toEqual([]);
      }
    });

    it('refuses a --runner-geo it has no regions for, before any change', async () => {
      const { deps, calls } = wide();
      await expect(upgrade(deps, { runnerGeo: 'asia' })).rejects.toThrow(
        '--runner-geo asia: expected one of us, eu, such as --runner-geo eu.',
      );
      expect(mutations(calls)).toEqual([]);
    });

    it('stays on the single anchor region without that feature, no --runners needed', async () => {
      const { deps, calls, lines } = wide();
      const result = await upgrade(deps);
      expect(calls).not.toContain('vm-types aws us-west-2 --details --json');
      expect(lines.some((l) => l.includes('runners add'))).toBe(false);
      expect(result.listeners?.[0]?.rolled).toBe(false);
    });
  });

  it('refuses a listener from before VM Jobs before any sign-in or change', async () => {
    // No classes and no install key: the refusal comes before the key's sign-in.
    const { deps, calls, requests, lines } = setUp({
      version: RELEASE.anycloud,
      runners: null,
      listener: 'no-key',
    });
    await expect(upgrade(deps)).rejects.toThrow(
      "acme's listener has no labels, so it's from before VM Jobs. Run `backmesh uninstall`, then `backmesh install`.",
    );
    expect(lines).toEqual([]);
    expect(mutations(calls)).toEqual([]);
    expect(requests.filter((r) => !r.startsWith('GET'))).toEqual([]);
  });

  it('refuses a local API before reading its token', async () => {
    const { deps, calls } = setUp();
    const run = deps.run;
    deps.run = async (args) =>
      args.join(' ') === 'api status --json'
        ? JSON.stringify({ url: 'http://localhost:8080' })
        : run(args);
    await expect(upgrade(deps)).rejects.toThrow(/has no backmesh installation/);
    expect(mutations(calls)).toEqual([]);
  });

  it('refuses an API newer than this release pins', async () => {
    const { deps, calls } = setUp({ version: '0.2.0' });
    await expect(upgrade(deps)).rejects.toThrow(/ahead of this backmesh/);
    expect(mutations(calls)).toEqual([]);
  });

  it('leaves the old listener when the API upgrade fails', async () => {
    const { deps, calls } = setUp({
      watch: watched('failed', 'chart refused'),
    });
    await expect(upgrade(deps)).rejects.toThrow(
      'The control plane upgrade failed: chart refused; run `backmesh upgrade` again.',
    );
    expect(rolledAny(calls)).toBe(false);
  });

  it('rolls back to the old image when the roll fails', async () => {
    const { deps, calls, requests, hooks, hosts } = setUp({
      version: '0.1.72',
    });
    hooks.roll = (values) =>
      values.BACKMESH_LISTENER_IMAGE === RELEASE.listenerImage;
    await expect(upgrade(deps)).rejects.toThrow(
      `failed, and it's back on ${OLD_LISTENER}. Run upgrade again.`,
    );
    expect(mutations(calls)).toEqual([ROLL, ROLL]);
    // The old listener gets its own image and runner image back.
    const old = {
      BACKMESH_LISTENER_IMAGE: OLD_LISTENER,
      BACKMESH_RUNNER_IMAGE: 'ghcr.io/backmesh/backmesh-runner@sha256:old',
    };
    expect(saved(requests).at(-1)).toEqual(secretOf('acme', old));
    expect(hosts.get(VM.acme!)!.env).toEqual(secretOf('acme', old));
  });

  // rollListener's restore must still run when only the runners (classes)
  // changed and the image didn't: converge.ts's "nothing to restore"
  // no-op check (added for rotate-key, whose two calls never change the
  // image, runner image or classes together) must not also skip a real
  // prior state `upgrade` has to roll back to.
  it('rolls back to the old runners when the roll fails and only the runners changed, with the image unchanged', async () => {
    const { deps, requests, hooks } = setUp({
      version: '0.1.72',
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
      runners: twoRegions(),
    });
    deps.confirm = async () => true;
    let rolls = 0;
    // Only the first (forward) roll fails; the restore attempt, which
    // rolls to the very same image, succeeds.
    hooks.roll = () => ++rolls === 1;

    await expect(upgrade(deps)).rejects.toThrow(
      `failed, and it's back on ${RELEASE.listenerImage}. Run upgrade again.`,
    );

    expect(rolls).toBe(2);
    // The Secret rolls back to the old runners (both regions), not the
    // narrowed one the failed roll attempted.
    const secret = requests
      .filter((r) => r.startsWith('PUT /v1/secrets/backmesh-acme '))
      .at(-1)!;
    const routes = parseRoutes(
      JSON.parse(secret.split(' ')[2]!).values.BACKMESH_RUNNERS,
    );
    expect(routes[0]).toMatchObject({ regions: ['us-east-2', 'us-west-2'] });
  });

  it('rolls a listener from before the release Secret back without a runner image', async () => {
    const { deps, requests, hooks } = setUp({
      version: '0.1.72',
      runnerImage: null,
    });
    hooks.roll = (values) =>
      values.BACKMESH_LISTENER_IMAGE === RELEASE.listenerImage;
    await expect(upgrade(deps)).rejects.toThrow(`it's back on ${OLD_LISTENER}`);
    // Its built-in runner image applies again; the org stays.
    const { BACKMESH_RUNNER_IMAGE: _, ...restored } = secretOf('acme', {
      BACKMESH_LISTENER_IMAGE: OLD_LISTENER,
    });
    expect(saved(requests).at(-1)).toEqual(restored);
  });

  it.each([
    ['accepted', Response.json(ACCEPTED)],
    ['unreachable', new TypeError('fetch failed')],
    ['answering 500', new Response('', { status: 500 })],
    ['malformed', Response.json({ state: 'paid' })],
  ])(
    'proceeds with no new sign-in when the key check is %s',
    async (_, keyStatus) => {
      const { deps, calls, worker } = setUp({ keyStatus });

      await upgrade(deps);

      expect(mutations(calls)).toHaveLength(3);
      expect(worker.calls).toEqual(['GET /v1/status', 'POST /v1/token']);
    },
  );

  const savedKey = (requests: string[]) => {
    const saved = requests.find((r) =>
      r.startsWith('PUT /v1/secrets/backmesh-acme'),
    );
    return JSON.parse(saved!.split(' ')[2]!).values.BACKMESH_INSTALL_KEY;
  };

  // Images already current: only the new key makes the roll.
  const current = {
    image: RELEASE.listenerImage,
    runnerImage: RELEASE.runnerImage,
  };
  const rolled = rolledAny;

  it('signs an older install in once, saves the new key and rolls', async () => {
    const { deps, calls, requests, worker } = setUp({
      ...current,
      listener: 'no-key',
    });

    await upgrade(deps);

    expect(worker.calls).toEqual([
      // The first code expires before anyone enters it.
      'POST github.com/login/device/code',
      'POST github.com/login/oauth/access_token',
      'POST github.com/login/device/code',
      'POST github.com/login/oauth/access_token',
      'POST /v1/installs',
      'GET /v1/status',
      'POST /v1/token',
    ]);
    expect(savedKey(requests)).toBe(INSTALL_KEY);
    expect(rolled(calls)).toBe(true);
  });

  it("carries an unfinished rotate-key rotation's marker through its own roll, never dropping it", async () => {
    const rotatingFrom = 'cd'.repeat(16);
    const { deps, requests, calls } = setUp({ rotatingFrom });

    await upgrade(deps);

    expect(rolled(calls)).toBe(true);
    const saved = requests.find((r) =>
      r.startsWith('PUT /v1/secrets/backmesh-acme'),
    );
    expect(
      JSON.parse(saved!.split(' ')[2]!).values.BACKMESH_ROTATING_FROM,
    ).toBe(rotatingFrom);
  });

  // The Worker may answer with another install (a disowned one gets a new
  // ID); the CLI saves whatever key it returns.
  const refusedKey = () =>
    setUp({
      ...current,
      keyStatus: [
        Response.json({ error: 'unknown key' }, { status: 401 }),
        Response.json(ACCEPTED),
      ],
      installs: [
        Response.json({
          install: 'cd'.repeat(16),
          key: replaced,
        }),
      ],
    });
  const replaced = `bmk_${'cd'.repeat(16)}${'ef'.repeat(16)}`;

  it('signs in again for a refused key, on a fresh code once the first expires, saves the replacement and rolls', async () => {
    const { deps, calls, requests, worker } = refusedKey();

    await upgrade(deps);

    expect(worker.signIns()).toHaveLength(2);
    expect(worker.bodies).toEqual([
      { org: 'acme', github_token: SIGNED_IN, install: 'ab'.repeat(16) },
    ]);
    expect(savedKey(requests)).toBe(replaced);
    expect(rolled(calls)).toBe(true);
    // With no sign-in saved, the key's sign-in is the control plane's too.
    const saved = join(deps.env.BACKMESH_ANYCLOUD_DIR!, '.token');
    expect(readFileSync(saved, 'utf8').trim()).toBe(SIGNED_IN);
  });

  it("keeps the control plane's sign-in when one is saved or GITHUB_TOKEN is set", async () => {
    const saved = refusedKey();
    const token = join(saved.deps.env.BACKMESH_ANYCLOUD_DIR!, '.token');
    writeFileSync(token, 'ghu_owner\n');
    await upgrade(saved.deps);
    expect(readFileSync(token, 'utf8')).toBe('ghu_owner\n');

    const ci = refusedKey();
    ci.deps.env.GITHUB_TOKEN = 'ghu_ci';
    await upgrade(ci.deps);
    const ciToken = join(ci.deps.env.BACKMESH_ANYCLOUD_DIR!, '.token');
    expect(existsSync(ciToken)).toBe(false);

    // A blank GITHUB_TOKEN is no sign-in: the key's is saved.
    const blank = refusedKey();
    blank.deps.env.GITHUB_TOKEN = ' ';
    await upgrade(blank.deps);
    const blankToken = join(blank.deps.env.BACKMESH_ANYCLOUD_DIR!, '.token');
    expect(readFileSync(blankToken, 'utf8').trim()).toBe(SIGNED_IN);
  });

  it("refuses an older install's upgrade when backmesh.com can't be reached, changing nothing", async () => {
    const { deps, calls, requests } = setUp({
      version: RELEASE.anycloud,
      listener: 'no-key',
      installs: [new TypeError('fetch failed')],
    });

    await expect(upgrade(deps)).rejects.toThrow(/reachable/);
    expect(mutations(calls)).toEqual([]);
    expect(requests.filter((r) => !r.startsWith('GET'))).toEqual([]);
  });

  describe('from an older control plane', () => {
    // The API reads nothing for this release's client until it moves.
    it('moves the API before any read, then plans and rolls', async () => {
      // The fakes refuse every read before `api upgrade`, as 0.1.73 does.
      const { deps, calls } = setUp();
      await upgrade(deps);
      expect(
        calls.findIndex((c) => c === 'api upgrade --sign-in-apps 5622376'),
      ).toBeLessThan(calls.findIndex((c) => c.startsWith('status')));
      expect(mutations(calls)).toContain(ROLL);
    });

    it("can't plan, and changes nothing", async () => {
      const { deps, calls, worker } = setUp();
      const error = await upgrade(deps, { plan: true }).catch(
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).toMatch(
        /`--plan` works only after it updates/,
      );
      const planned = setUp();
      await expect(
        upgrade(planned.deps, { yes: true, planId: 'p-000000000000' }),
      ).rejects.toThrow(PlanChanged);
      expect([...mutations(calls), ...mutations(planned.calls)]).toEqual([]);
      expect(worker.calls).toEqual([]);
    });

    it('says the runners pause from a move past the window until the rolls', async () => {
      const { deps, lines } = setUp();
      await upgrade(deps);
      expect(lines).toContain(
        "The control plane's update pauses runner starts until each org's listener rolls, below; queued jobs wait at GitHub.",
      );
    });

    // One behind, as 0.1.85 to 0.1.86: the old listener is in the new API's
    // window, so nothing pauses.
    it('moves an API one release behind without a pause', async () => {
      const { deps, calls, lines } = setUp({
        version: '0.1.71',
        listener: 'down',
      });
      await expect(upgrade(deps)).rejects.toThrow(
        new RegExp(`^acme's listener didn't start on ${VM.acme}\\.$`),
      );
      expect(mutations(calls)).toContain('api upgrade --sign-in-apps 5622376');
      expect(lines.some((l) => l.includes('pauses runner starts'))).toBe(false);
    });

    // A regenerated contract moves ANYCLOUD_PREVIOUS_VERSION: decide OLDEST
    // again, as the release that backmesh last pinned.
    it('starts from the release backmesh v0.5.7 pinned, under the real constants', async () => {
      expect(ANYCLOUD_PREVIOUS_VERSION).toBe('0.1.85');
      expect(OLDEST).toBe('0.1.80');
      const at = (version: string) => {
        const { deps, calls, lines } = setUp({ version, listener: 'down' });
        delete deps.oldest;
        delete deps.previous;
        deps.release = async () => ({ ...RELEASE, anycloud: '0.1.86' });
        return { deps, calls, lines };
      };
      // 0.1.85, which no backmesh release pinned, is in 0.1.86's window: no
      // pause. backmesh v0.7.2's 0.1.84 is past it, and pauses.
      const last = at('0.1.85');
      await expect(upgrade(last.deps)).rejects.toThrow(
        new RegExp(`^acme's listener didn't start on ${VM.acme}\\.$`),
      );
      expect(mutations(last.calls)).toContain(
        'api upgrade --sign-in-apps 5622376',
      );
      expect(last.lines.some((l) => l.includes('pauses runner starts'))).toBe(
        false,
      );
      const v072 = at('0.1.84');
      await expect(upgrade(v072.deps)).rejects.toThrow(
        "an org whose listener hasn't rolled starts no runners",
      );
      const old = at('0.1.79');
      await expect(upgrade(old.deps)).rejects.toThrow(
        /too old for this backmesh to upgrade/,
      );
      expect(mutations(old.calls)).toEqual([]);
      const oldest = at(OLDEST);
      await expect(upgrade(oldest.deps)).rejects.toThrow(
        "an org whose listener hasn't rolled starts no runners",
      );
      expect(mutations(oldest.calls)).toContain(
        'api upgrade --sign-in-apps 5622376',
      );
    });

    it('refuses a control plane older than the oldest a move starts from', async () => {
      const { deps, calls, worker } = setUp({ version: '0.1.69' });
      const error = await upgrade(deps).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).toMatch(
        /too old for this backmesh to upgrade/,
      );
      expect(mutations(calls)).toEqual([]);
      expect(worker.calls).toEqual([]);
    });

    it('refuses a control plane with no backmesh listener before moving it', async () => {
      const { deps, calls, workloads } = setUp();
      workloads.length = 0;
      await expect(upgrade(deps)).rejects.toThrow("There's no listener on");
      expect(mutations(calls)).toEqual([]);
    });

    it('says the API moved when the runner change is declined, and a re-run finishes without moving it again', async () => {
      const twoToOne = () =>
        setUp({
          image: RELEASE.listenerImage,
          runnerImage: RELEASE.runnerImage,
          runners: twoRegions(),
        });
      const { deps, calls } = twoToOne();
      deps.confirm = async () => false;
      await expect(upgrade(deps)).rejects.toThrow(
        "Upgrade cancelled after the control plane updated, with no listener changed; run `backmesh upgrade` again to finish.\nUntil a `backmesh upgrade` run finishes, an org whose listener hasn't rolled starts no runners: its jobs wait queued at GitHub, and its running jobs keep going without backmesh's cache.",
      );
      expect(mutations(calls)).toEqual([
        'api upgrade --sign-in-apps 5622376',
        'api status --watch --json',
      ]);

      // A fresh setup whose control plane has moved already.
      const again = twoToOne();
      const run = again.deps.run;
      let moved = false;
      again.deps.run = async (args) => {
        if (!moved) {
          moved = true;
          await run(['api', 'upgrade']);
          again.calls.length = 0;
        }
        return run(args);
      };
      again.deps.confirm = async () => true;
      const result = await upgrade(again.deps);
      expect(again.calls).not.toContain('api upgrade --sign-in-apps 5622376');
      expect(result).toMatchObject({ controlPlane: { upgraded: false } });
      expect(mutations(again.calls)).toContain(ROLL);
    });

    it('leaves the new API with the old listener when a later check refuses', async () => {
      const { deps, calls } = setUp({ listener: 'down' });
      await expect(upgrade(deps)).rejects.toThrow(
        `acme's listener didn't start on ${VM.acme}.\nUntil a \`backmesh upgrade\` run finishes, an org whose listener hasn't rolled starts no runners`,
      );
      expect(mutations(calls)).toEqual([
        'api upgrade --sign-in-apps 5622376',
        'api status --watch --json',
        `start ${VM.acme}`,
      ]);
    });

    it('asks before changing the runners only after the API moves', async () => {
      const { deps, calls } = setUp({
        image: RELEASE.listenerImage,
        runnerImage: RELEASE.runnerImage,
        runners: twoRegions(),
      });
      await expect(upgrade(deps)).rejects.toThrow(NeedsPlan);
      expect(mutations(calls)).toEqual([
        'api upgrade --sign-in-apps 5622376',
        'api status --watch --json',
      ]);
    });
  });

  it("refuses when the listener doesn't answer even started again, changing nothing else", async () => {
    const { deps, calls, requests } = setUp({
      version: RELEASE.anycloud,
      listener: 'down',
    });

    await expect(upgrade(deps)).rejects.toThrow("didn't start");
    expect(mutations(calls)).toEqual([`start ${VM.acme}`]);
    expect(requests.filter((r) => !r.startsWith('GET'))).toEqual([]);
  });

  describe("a listener's VM", () => {
    const current = {
      version: RELEASE.anycloud,
      image: RELEASE.listenerImage,
      runnerImage: RELEASE.runnerImage,
      cacheBuckets: ['bm-cache-l8u5e-us-east-2'],
    };

    it('refuses --plan and --plan-id while a listener must start again first, changing nothing', async () => {
      for (const host of ['lost', 'vm'] as const) {
        const { deps, calls, hosts } = setUp({ ...current, host });
        if (host === 'vm') hosts.get(VM.acme!)!.up = false;
        await expect(upgrade(deps, { plan: true })).rejects.toThrow(
          host === 'lost'
            ? `acme's listener VM ${VM.acme} is gone, so \`--plan\` works only after upgrade starts it again`
            : `acme's listener on ${VM.acme} isn't answering, so \`--plan\``,
        );
        await expect(
          upgrade(deps, { yes: true, planId: 'p-000000000000' }),
        ).rejects.toThrow(PlanChanged);
        expect(mutations(calls)).toEqual([]);
      }
    });

    it('creates a lost VM again from the Secret, where it was and at its size, and reads it there', async () => {
      const { deps, calls, lines, hosts } = setUp({
        ...current,
        host: 'lost',
      });
      const result = await upgrade(deps);
      const moves = mutations(calls);
      const id = /--id (bml-l8u5e-[a-z0-9]{6})/.exec(moves.join('\n'))?.[1];
      expect(id).not.toBe(VM.acme);
      expect(moves).toEqual([
        expect.stringMatching(
          new RegExp(
            `^vm \\S+ --id ${id} --credentials bm-aws --region us-east-2 --vm-type t3.medium --secret backmesh-acme --wait$`,
          ),
        ),
        `start ${id}`,
      ]);
      expect(lines).toContain(
        `acme's listener VM ${VM.acme} is gone; creating ${id} on aws us-east-2.`,
      );
      // Its listener starts from the Secret it was created with.
      expect(hosts.get(id!)!.env).toMatchObject({ ORG: 'acme' });
      expect(result.listeners).toEqual([
        { org: 'acme', image: RELEASE.listenerImage, rolled: false },
      ]);
    });

    it('issues a new service token when the control plane refuses the old one, and rolls it in', async () => {
      const { deps, calls, requests } = setUp({
        ...current,
        body: {
          anycloud: { since: '2026-11-05T11:00:00.000Z', error: 'HTTP 401' },
        },
      });
      const result = await upgrade(deps);
      expect(mutations(calls)).toEqual([
        'api token rotate --service backmesh-acme --json',
        ROLL,
      ]);
      expect(saved(requests)).toEqual([
        secretOf('acme', { ANYCLOUD_API_TOKEN: 'acapi_rotated' }),
      ]);
      expect(result.listeners).toEqual([
        { org: 'acme', image: RELEASE.listenerImage, rolled: true },
      ]);
    });
  });

  describe("the runner clouds' role setup", () => {
    const awsAndGcp = JSON.stringify(
      planClasses(
        [
          { cloud: 'aws', region: 'us-east-2', credentials: 'bm-aws' },
          { cloud: 'gcp', region: 'us-central1', credentials: 'bm-gcp' },
        ],
        catalogs({ aws: CATALOG.aws, gcp: CATALOG.gcp }),
        'aws',
      ).classes,
    );
    const AWS_ROLE = {
      name: 'bm-aws',
      cloudProvider: 'AWS',
      kind: 'role',
      roleArn: 'arn:aws:iam::111122223333:role/anycloud-role',
    };
    const GCP_ROLE = {
      name: 'bm-gcp',
      cloudProvider: 'GCP',
      kind: 'role',
      serviceAccountEmail: 'anycloud-role@proj-1.iam.gserviceaccount.com',
    };
    // Role connections, as the API and the binary list them, and each
    // re-apply's environment; a re-apply answers the account it applied in.
    const withRoles = (
      over: Parameters<typeof setUp>[0] = {},
      listed: object[] = [AWS_ROLE, GCP_ROLE],
      applied: Record<string, string> = {},
    ) => {
      const set = setUp({ runners: awsAndGcp, ...over });
      set.routes['GET /v1/credentials'] = listed;
      const run = set.deps.run;
      const envs: Record<string, NodeJS.ProcessEnv | undefined> = {};
      const answer = async (args: string[], env?: NodeJS.ProcessEnv) => {
        // The binary lists the same connections.
        if (args.join(' ') === 'credentials list --json') {
          await run(args);
          return JSON.stringify(listed);
        }
        if (args[0] === 'credentials' && args[1] === 'new') {
          envs[args[2]!] = env;
          await run(args);
          const account =
            applied[args[2]!] ??
            { 'bm-aws': '111122223333', 'bm-gcp': 'proj-1' }[args[2]!];
          return JSON.stringify({ name: args[2], account });
        }
        return run(args);
      };
      set.deps.run = set.deps.runLong = answer;
      return { ...set, envs };
    };
    const REAPPLIED = [
      'credentials new bm-aws --provider aws --role --apply --json',
      'credentials new bm-gcp --provider gcp --role --apply --project-id proj-1 --json',
    ];
    it('re-applies each role connection right after the API moves, before any roll', async () => {
      const { deps, calls, envs, lines } = withRoles();
      await upgrade(deps);
      expect(mutations(calls)).toEqual([
        'api upgrade --sign-in-apps 5622376',
        'api status --watch --json',
        ...REAPPLIED,
        ROLL,
      ]);
      // The AWS stack's region, as install's.
      expect(envs['bm-aws']).toEqual({ AWS_REGION: 'us-east-2' });
      expect(lines).toEqual(
        expect.arrayContaining([
          "aws's role connection bm-aws in account 111122223333 (its stack in us-east-2): upgrade re-applies its setup through your aws CLI, for this release's runner permissions.",
          "gcp's role connection bm-gcp in project proj-1: upgrade re-applies its setup through your gcloud CLI, for this release's runner permissions.",
        ]),
      );
    });

    it('re-applies it on a re-run with the API already current', async () => {
      const { deps, calls } = withRoles({
        version: RELEASE.anycloud,
        image: RELEASE.listenerImage,
        runnerImage: RELEASE.runnerImage,
      });
      await upgrade(deps);
      expect(mutations(calls)).toEqual(REAPPLIED);
    });

    it('names it in the plan, which changes nothing', async () => {
      const { deps, calls, lines } = withRoles({
        version: RELEASE.anycloud,
        image: RELEASE.listenerImage,
      });
      const plan = await upgrade(deps, { plan: true });
      expect(plan).toMatchObject({
        roles: [
          { cloud: 'aws', credentials: 'bm-aws', account: '111122223333' },
          { cloud: 'gcp', credentials: 'bm-gcp', account: 'proj-1' },
        ],
      });
      expect(lines).toContain(
        "aws's role connection bm-aws in account 111122223333 (its stack in us-east-2): upgrade re-applies its setup through your aws CLI, for this release's runner permissions.",
      );
      expect(mutations(calls)).toEqual([]);
    });

    it("names the grants a key connection's identity needs, as our CI's, and re-applies nothing", async () => {
      const { deps, calls, lines } = withRoles({}, [
        { name: 'bm-aws', cloudProvider: 'AWS', accessKeyId: 'AK1' },
        { name: 'bm-gcp', cloudProvider: 'GCP', clientEmail: 'x@proj-1' },
      ]);
      await upgrade(deps);
      expect(calls.some((c) => /^(credentials new|aws|gcloud)/.test(c))).toBe(
        false,
      );
      expect(lines).toEqual(
        expect.arrayContaining([
          `aws's key connection bm-aws has no setup to re-apply, and its runners need ec2:CreateVpc, ec2:CreateSubnet, ec2:CreateInternetGateway, ec2:AttachInternetGateway, ec2:CreateRoute, ec2:DescribeAvailabilityZones, ec2:DescribeInternetGateways, ec2:DescribeRouteTables, ec2:DescribeSubnets. Unless its identity anycloud-bm-aws has them, grant them, signed in to the account install used:
  aws iam put-user-policy --user-name anycloud-bm-aws --policy-name AnycloudJobsNetwork --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["ec2:CreateVpc","ec2:CreateSubnet","ec2:CreateInternetGateway","ec2:AttachInternetGateway","ec2:CreateRoute","ec2:DescribeAvailabilityZones","ec2:DescribeInternetGateways","ec2:DescribeRouteTables","ec2:DescribeSubnets"],"Resource":"*"}]}'`,
          `gcp's key connection bm-gcp has no setup to re-apply, and its runners need compute.networks.create, compute.networks.get. Unless its identity anycloud-bm-gcp has them, grant them, signed in to the project install used:
  PROJECT=$(gcloud config get-value project); gcloud iam roles describe anycloudJobsNetwork --project "$PROJECT" --format none || gcloud iam roles create anycloudJobsNetwork --project "$PROJECT" --permissions compute.networks.create,compute.networks.get --format none; gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:anycloud-bm-gcp@$PROJECT.iam.gserviceaccount.com" --role "projects/$PROJECT/roles/anycloudJobsNetwork" --condition None --format none`,
        ]),
      );
    });

    it("leaves Azure's role connection, whose setup this release doesn't change, and its CLI alone", async () => {
      const azure = JSON.stringify(
        planClasses(
          [{ cloud: 'azure', region: 'westus2', credentials: 'bm-azure' }],
          catalogs({ azure: CATALOG.azure }),
          'azure',
        ).classes,
      );
      const { deps, calls } = withRoles({ runners: azure }, [
        {
          name: 'bm-azure',
          cloudProvider: 'Azure',
          kind: 'role',
          subscriptionId: 'sub-1',
        },
      ]);
      await upgrade(deps);
      expect(calls.some((c) => /^(credentials new|az )/.test(c))).toBe(false);
    });

    it('re-applies again on a re-run on the pinned release, which retries a failed one', async () => {
      const { deps, calls } = withRoles({
        version: RELEASE.anycloud,
        image: RELEASE.listenerImage,
        runnerImage: RELEASE.runnerImage,
      });
      await upgrade(deps);
      expect(calls.filter((c) => c.startsWith('credentials new'))).toEqual(
        REAPPLIED,
      );
    });

    it('re-applies nothing and checks no CLI for a setup no move crosses', async () => {
      const { deps, calls, lines, requests } = withRoles();
      // A change at the oldest release a move starts from is already there.
      deps.roleSetup = { ...ROLE_SETUP, since: '0.1.70' };
      await upgrade(deps);
      expect(calls.some((c) => /^(credentials new|aws|gcloud)/.test(c))).toBe(
        false,
      );
      expect(requests.some((r) => /^GET \/v1\/credentials( |$)/.test(r))).toBe(
        false,
      );
      expect(lines.some((l) => l.includes('role connection'))).toBe(false);
    });

    it('re-applies a connection two orgs share once', async () => {
      const { deps, calls } = withRoles({ beta: true });
      await upgrade(deps);
      expect(calls.filter((c) => c.startsWith('credentials new'))).toEqual(
        REAPPLIED,
      );
    });

    it("stops before the API moves when a role cloud's CLI is signed out", async () => {
      const { deps, calls } = withRoles();
      const command = deps.command;
      deps.command = async (args, env) => {
        if (args.join(' ') === 'gcloud auth print-access-token') {
          throw new Error('Command failed: not signed in');
        }
        return command(args, env);
      };
      await expect(upgrade(deps)).rejects.toThrow(
        "gcloud isn't signed in: run `gcloud auth login`.",
      );
      expect(mutations(calls)).toEqual([]);
    });

    it("stops before the API moves when aws is signed in to another account than the role's", async () => {
      const { deps, calls } = withRoles();
      deps.command = async () => JSON.stringify({ Account: '444455556666' });
      await expect(upgrade(deps)).rejects.toThrow(
        "aws's CLI is signed in to account 444455556666, not 111122223333, where bm-aws's role is: sign it in to 111122223333, then run `backmesh upgrade` again.",
      );
      expect(mutations(calls)).toEqual([]);
    });

    it('stops before any roll when a re-apply lands in another account', async () => {
      const { deps, calls } = withRoles({}, undefined, {
        'bm-gcp': 'proj-2',
      });
      await expect(upgrade(deps)).rejects.toThrow(
        "gcp's CLI re-applied the role setup in project proj-2, not proj-1, where bm-gcp's role is. Sign it in to proj-1. This release's runners need its role setup; run `backmesh upgrade` again.",
      );
      expect(rolledAny(calls)).toBe(false);
    });

    it('stops before any roll when a re-apply fails, saying to run upgrade again', async () => {
      const { deps, calls } = withRoles();
      const run = deps.runLong;
      deps.run = deps.runLong = async (args, env) => {
        if (args[2] !== 'bm-gcp') return run(args, env);
        calls.push(args.join(' '));
        const stdout = `${JSON.stringify({ actionRequired: { command: 'gcloud auth login' } })}\n`;
        throw new StepFailed(args, stdout, '', { cause: new Error('exit') });
      };
      await expect(upgrade(deps)).rejects.toThrow(
        "gcp's CLI needs a sign-in to project proj-1: run `gcloud auth login`. This release's runners need its role setup; run `backmesh upgrade` again.",
      );
      expect(rolledAny(calls)).toBe(false);
    });
  });
});
