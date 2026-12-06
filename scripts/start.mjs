#!/usr/bin/env node
/**
 * `npm start`: one command from a cold machine to an editable site.
 *
 *   1. Checks the Node version Astro needs.
 *   2. Installs dependencies if node_modules is missing or package-lock.json
 *      has changed since the last install (a fresh clone, a pull that bumped
 *      a dependency, a move to a new folder).
 *   3. Kills any dev server or editor a previous run left behind, so the ports
 *      are free and nothing silently lands on 4323.
 *   4. Starts the site (with the /keystatic CMS) and the quick editor together,
 *      and opens both once the site answers.
 *
 * Ctrl+C stops both. Flags: --no-open (don't open the browser).
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { killStrays } from './clean.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SITE_PORT = 4321;
const EDITOR_PORT = 4322;
const OPEN = !process.argv.includes('--no-open');

const c = {
  b: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  magenta: (s) => `\x1b[35m${s}\x1b[0m`,
};
const step = (msg) => console.log(c.dim('› ') + msg);
const fail = (msg) => {
  console.error(c.red(`\n✗ ${msg}\n`));
  process.exit(1);
};

// ------------------------------------------------------------------ 1. node

function checkNode() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const ok = (major === 20 && minor >= 3) || major === 22 || major >= 24;
  if (!ok) {
    const want = readFileSync(join(ROOT, '.node-version'), 'utf8').trim();
    fail(
      `Node ${process.versions.node} can't run Astro (it needs 20.3+, 22, or 24).\n` +
        `  This project pins Node ${want} in .node-version. Switch with your version manager,\n` +
        `  e.g.  nvm install ${want} && nvm use ${want}`,
    );
  }
}

// ------------------------------------------------------------------ 2. deps

const STAMP = join(ROOT, 'node_modules', '.install-stamp');

function lockHash() {
  return createHash('sha1')
    .update(readFileSync(join(ROOT, 'package-lock.json')))
    .update(process.versions.node.split('.')[0]) // native deps (sharp) are per-major
    .digest('hex');
}

function ensureDeps() {
  const hash = lockHash();
  const installed = existsSync(join(ROOT, 'node_modules', '.bin', 'astro'));
  if (installed && existsSync(STAMP) && readFileSync(STAMP, 'utf8') === hash) return;

  step(installed ? 'Dependencies changed, reinstalling…' : 'Installing dependencies (first run)…');
  // npm's registry fetches time out now and then on this connection; a second
  // attempt almost always goes through, so don't make that the user's job.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const res = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: ROOT, stdio: 'inherit' });
    if (res.status === 0) {
      writeFileSync(STAMP, hash);
      return;
    }
    if (attempt === 1) step(c.yellow('Install failed, retrying once…'));
  }
  fail('npm ci failed twice. Check your connection, then run `npm start` again.');
}

// ------------------------------------------------------------------ 3. ports

/** PIDs listening on `port`, with their command lines. macOS/Linux (lsof). */
function listeners(port) {
  const res = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' });
  return (res.stdout || '')
    .split('\n')
    .filter(Boolean)
    .map((pid) => ({
      pid: Number(pid),
      cmd: spawnSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }).stdout.trim(),
    }));
}

function freePorts() {
  const killed = killStrays({ silent: true });
  if (killed) step(`Stopped ${killed} leftover dev process${killed === 1 ? '' : 'es'} from an earlier run.`);

  for (const port of [SITE_PORT, EDITOR_PORT]) {
    const others = listeners(port);
    if (others.length) {
      fail(
        `Port ${port} is in use by another program:\n` +
          others.map((o) => `    pid ${o.pid}  ${o.cmd.slice(0, 100)}`).join('\n') +
          `\n  Quit it (or: kill ${others.map((o) => o.pid).join(' ')}) and run \`npm start\` again.`,
      );
    }
  }
}

// ------------------------------------------------------------------ 4. run

const children = [];

/**
 * Lines astro prints on every start that are expected here and need no action,
 * hidden so a real warning isn't lost among them. `npm run dev` still shows
 * everything.
 *  - "no adapter": /keystatic's API routes are server-rendered in dev only;
 *    the production build is fully static and needs no adapter.
 *  - "writing" empty: there are no posts yet. It goes away with the first one.
 *  - The upgrade notice: a major-version upgrade is its own piece of work.
 */
const NOISE = [
  /no adapter is installed/,
  /No files found matching .* "src\/content\/writing"/,
  /The collection "writing" does not exist or is empty/,
  /New version of Astro available/,
  /npx @astrojs\/upgrade/,
];

function run(name, color, cmd, args, env = {}) {
  const child = spawn(cmd, args, {
    cwd: ROOT,
    env: { ...process.env, FORCE_COLOR: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true, // own process group, so shutdown takes esbuild with it
  });
  const tag = color(name.padEnd(6));
  const pipe = (stream, out) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (line.trim() && !NOISE.some((re) => re.test(line))) out.write(`${tag} ${line}\n`);
      }
    });
  };
  pipe(child.stdout, process.stdout);
  pipe(child.stderr, process.stderr);
  child.on('exit', (code, signal) => {
    if (shuttingDown) return;
    console.error(c.red(`\n✗ ${name} stopped unexpectedly (${signal ?? `exit ${code}`}). Shutting down.`));
    shutdown(1);
  });
  children.push(child);
  return child;
}

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  setTimeout(() => {
    for (const child of children) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    process.exit(code);
  }, 1500).unref();
}
process.on('SIGINT', () => {
  console.log(c.dim('\nStopping…'));
  shutdown(0);
});
process.on('SIGTERM', () => shutdown(0));

async function waitFor(url, timeoutMs = 120_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until && !shuttingDown) {
    try {
      const res = await fetch(url);
      await res.arrayBuffer();
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

// ------------------------------------------------------------------ main

const started = Date.now();
checkNode();
ensureDeps();
freePorts();

step('Starting the site and the editor…');
run('editor', c.magenta, process.execPath, [join(ROOT, 'scripts', 'editor-server.mjs')], {
  PORT: String(EDITOR_PORT),
  EDITOR_NO_OPEN: '1',
});
run('site', c.cyan, join(ROOT, 'node_modules', '.bin', 'astro'), ['dev', '--port', String(SITE_PORT)]);

const siteUrl = `http://localhost:${SITE_PORT}`;
const editorUrl = `http://localhost:${EDITOR_PORT}`;
if (await waitFor(siteUrl + '/')) {
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    [
      '',
      c.green(`✓ Ready in ${secs}s`),
      '',
      `  ${c.b('Site')}       ${siteUrl}`,
      `  ${c.b('Editor')}     ${editorUrl}   ${c.dim('headings, page text, posts, images')}`,
      `  ${c.b('Full CMS')}   ${siteUrl}/keystatic   ${c.dim('rich editor, tags, ordering')}`,
      '',
      c.dim(`  Edits show up in the site as soon as they're saved.`),
      c.dim(`  When you're done:  ${c.b('npm run publish')}  (in another terminal tab)`),
      c.dim('  Ctrl+C stops everything.'),
      '',
    ].join('\n'),
  );
  if (OPEN && process.platform === 'darwin') {
    spawn('open', [editorUrl], { stdio: 'ignore' });
    spawn('open', [siteUrl], { stdio: 'ignore' });
  }
} else if (!shuttingDown) {
  console.error(c.yellow(`\n! The site hasn't answered at ${siteUrl} yet. Check the [site] lines above.`));
}
