// The runner image's automatic caches, run by
// runner-job: `node auto-cache.mjs restore <token file> <state dir>` and
// `serve <token file> <state dir>` with the runner, and `save <token file>
// <state dir> <work dir>` after the job.
import { restore } from './restore.js';
import { save } from './save.js';
import { serve } from './serve.js';

const [command, token, state, work] = process.argv.slice(2);
if (command === 'restore' && token && state) {
  // runner-job's TERM after the job: the restores stop and remove their
  // staging directories, within a few seconds, before the save.
  const stop = new AbortController();
  process.once('SIGTERM', () => {
    stop.abort();
    setTimeout(() => process.exit(143), 5000).unref();
  });
  await restore(token, state, process.env, undefined, undefined, stop.signal);
} else if (command === 'serve' && token && state) {
  const server = await serve(token, state);
  process.once('SIGTERM', async () => {
    const all = await server.close();
    for (const [kind, s] of Object.entries(all))
      if (s.hits || s.misses || s.writes || s.dropped || s.errors)
        console.log(
          `backmesh-cache-auto ${kind} hits=${s.hits} misses=${s.misses} writes=${s.writes} bytes=${s.bytesWritten} dropped=${s.dropped} errors=${s.errors}`,
        );
    process.exit(0);
  });
} else if (command === 'save' && token && state && work)
  await save(token, state, work);
else {
  console.error(
    'Usage: auto-cache.mjs restore|serve|save <token> <state> [<work>]',
  );
  process.exitCode = 2;
}
