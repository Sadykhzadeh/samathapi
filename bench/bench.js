// Starts the server the way `npm start` does and measures it from outside:
// how long it takes to answer its first request, how much memory it holds,
// and how many requests per second it serves on keep-alive connections with
// what latency.
//
//   node bench/bench.js                    every scenario, 3 s each
//   node bench/bench.js --seconds 10       longer runs
//   node bench/bench.js --connections 64   more clients at once
//   node bench/bench.js --gzip             ask for gzip, as a browser does
//   node bench/bench.js '/gen?count=100'   one path of your own
//
// The client is Node too, so on a fast machine it runs out of breath before
// the server does: compare runs on one machine, not numbers between machines.
import { fork } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const probe = new URL('./probe.js', import.meta.url).href;

const usage = 'usage: node bench/bench.js [--seconds n] [--connections n] [--gzip] [path ...]';
const fail = (message) => {
  console.error(`${message}\n${usage}`);
  process.exit(1);
};

const args = process.argv.slice(2);
// What follows a `--` is a path even when it starts with a dash, so it is set
// aside before the options are read.
const separator = args.indexOf('--');
const paths = separator === -1 ? [] : args.splice(separator).slice(1);
if (args.includes('--help')) {
  console.log(usage);
  process.exit(0);
}

const option = (name, fallback, valid, rule) => {
  const at = args.indexOf(`--${name}`);
  if (at === -1) return fallback;
  const value = Number(args[at + 1]);
  if (!valid(value)) {
    const sent = args[at + 1] === undefined ? 'nothing' : JSON.stringify(args[at + 1]);
    fail(`--${name} must be ${rule}, not ${sent}`);
  }
  args.splice(at, 2);
  return value;
};
const seconds = option('seconds', 3, (n) => Number.isFinite(n) && n > 0, 'a number above 0');
const connections = option('connections', 16, (n) => Number.isInteger(n) && n > 0, 'a whole number above 0');
const gzip = args.includes('--gzip');
if (gzip) args.splice(args.indexOf('--gzip'), 1);
const unknown = args.find((arg) => arg.startsWith('--'));
if (unknown !== undefined) fail(`unknown option ${unknown}`);

const chosen = [...args, ...paths];
const scenarios = (chosen.length > 0 ? chosen : [
  '/healthz',
  '/gen',
  '/gen?c=true',
  '/gen?seed=2024',
  '/gen?count=20',
  '/gen?count=100',
  '/gen?count=100&seed=2024',
  '/gen?count=100&seed=2024&length=12&brackets=true',
  '/gen?count=100&answerMin=50&answerMax=100',
  '/gen?count=100&length=12&brackets=true',
]).map((path) => {
  // As fetch asks for it, with a space escaped and what follows a # left out: the
  // load below sends a path as it is written, and would measure another answer
  // than the one that was checked.
  const { pathname, search } = new URL(`http://127.0.0.1${path.startsWith('/') ? path : `/${path}`}`);
  return `${pathname}${search}`;
});

const freePort = async () => {
  const probeServer = net.createServer().listen(0, '127.0.0.1');
  await once(probeServer, 'listening');
  const { port } = probeServer.address();
  probeServer.close();
  await once(probeServer, 'close');
  return port;
};

const get = (agent, port, path) => new Promise((resolve, reject) => {
  const headers = gzip ? { 'Accept-Encoding': 'gzip' } : {};
  http.get({ agent, host: '127.0.0.1', port, path, headers }, (res) => {
    let bytes = 0;
    res.on('data', (chunk) => { bytes += chunk.length; });
    res.on('end', () => resolve({ status: res.statusCode, bytes }));
  }).on('error', reject);
});

const rssOf = (child) => new Promise((resolve) => {
  child.once('message', resolve);
  child.send('rss');
});

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

const load = async (port, path) => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: connections });
  const latencies = [];
  let bytes = 0;
  let failed = 0;
  const end = performance.now() + seconds * 1000;
  const worker = async () => {
    while (performance.now() < end) {
      const began = performance.now();
      const res = await get(agent, port, path);
      latencies.push(performance.now() - began);
      bytes += res.bytes;
      if (res.status !== 200) failed++;
    }
  };
  const began = performance.now();
  await Promise.all(Array.from({ length: connections }, worker));
  const took = (performance.now() - began) / 1000;
  agent.destroy();
  latencies.sort((a, b) => a - b);
  return {
    path,
    'req/s': Math.round(latencies.length / took),
    'p50 ms': +percentile(latencies, 0.5).toFixed(2),
    'p99 ms': +percentile(latencies, 0.99).toFixed(2),
    'bytes/res': Math.round(bytes / latencies.length),
    failed,
  };
};

const port = await freePort();
const spawned = performance.now();
const child = fork(root, [], {
  cwd: root,
  env: { ...process.env, PORT: String(port) },
  execArgv: ['--import', probe],
  stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
});

let finished = false;
child.on('exit', (code) => {
  if (finished) return;
  console.error('the server exited with', code);
  process.exit(1);
});

// A run that fails part way must not leave the server it started running.
process.on('exit', () => child.kill());
// A signal ends the run without an exit event of its own, so it is turned into one.
for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

// Cold start: from spawning the process to the first answered request.
const agent = new http.Agent({ keepAlive: false });
for (;;) {
  try {
    if ((await get(agent, port, '/healthz')).status === 200) break;
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const coldStart = performance.now() - spawned;
const idleRss = await rssOf(child);

// A path the server does not answer with 200 is refused rather than measured:
// a 400 is quicker than a task, so its numbers would say nothing about a quiz.
// A server that stops answering part way ends the run with its error, not a stack trace.
const rows = [];
try {
  for (const path of scenarios) {
    const answer = await fetch(`http://127.0.0.1:${port}${path}`);
    const text = await answer.text();
    if (answer.status !== 200) {
      console.error(`${path} answered ${answer.status}, so it is not measured: ${text.trim()}`);
      process.exit(1);
    }
  }
  for (const path of scenarios) {
    await load(port, path).then(() => {}, () => {});
    rows.push(await load(port, path));
  }
} catch (error) {
  console.error(`the server stopped answering: ${error.message}`);
  process.exit(1);
}
const loadedRss = await rssOf(child);

console.log(`node ${process.version}, ${connections} connections${gzip ? ', gzip' : ''}, ${seconds} s per path after a warm-up of the same length`);
console.log(`cold start to first response: ${coldStart.toFixed(0)} ms`);
console.log(`memory: ${(idleRss / 2 ** 20).toFixed(1)} MB at idle, ${(loadedRss / 2 ** 20).toFixed(1)} MB after the run`);
console.table(Object.fromEntries(rows.map(({ path, ...row }) => [path, row])));

finished = true;
child.kill();
await once(child, 'exit');
