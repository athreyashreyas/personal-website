#!/usr/bin/env node
/**
 * A tiny, local-only content editor — a fast alternative to the /keystatic
 * admin for the common case of just editing text/frontmatter/images.
 *
 * Plain node:http, one dependency already in node_modules (js-yaml). No Vite,
 * no React, no @keystar/ui — so it starts instantly instead of paying the
 * Keystatic admin's cold-bundle cost. It only ever touches src/content and
 * public/images (the same paths `npm run content:*` operates on), writes
 * working files only (never commits/pushes — use the content:* scripts for
 * that), and binds to localhost only.
 */
import http from 'node:http';
import { readFile, writeFile, mkdir, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import yaml from 'js-yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 4322;

// ------------------------------------------------------------------ schema
// Mirrors keystatic.config.tsx / src/content.config.ts. Kept in sync by hand
// — this tool intentionally has no dependency on Keystatic's own config
// format, so there is one small, readable source of truth for it here.
//
// It is deliberately a SUBSET: a recommendation's `tags` are ids from the
// controlled vocabulary in src/content/tags, and a free-text box here would
// happily invent `Public Policy` alongside the real `public-policy`. Editing
// those stays in /keystatic, which offers the existing tags as a picker.
// Frontmatter this schema doesn't list is preserved verbatim on save — see
// buildFrontmatter — so an omission here can never delete anything.

const COLLECTIONS = {
  pages: {
    kind: 'singleton',
    label: 'Pages',
    fields: [],
    entries: [
      {
        // Not markdown: the whole YAML file, edited as text so its comments
        // survive. Every heading, subtitle, nav label and footer link.
        id: 'site',
        label: 'Headings & site text',
        file: 'src/content/site.yaml',
        raw: true,
      },
      {
        id: 'home',
        label: 'Home intro',
        file: 'src/content/home.mdx',
        imageDir: 'public/images/home',
        imagePublicPath: '/images/home/',
      },
      {
        id: 'about',
        label: 'About page',
        file: 'src/content/about.mdx',
        imageDir: 'public/images/about',
        imagePublicPath: '/images/about/',
      },
    ],
  },
  writing: {
    kind: 'collection',
    label: 'Writing',
    dir: 'src/content/writing',
    imageDir: 'public/images/writing',
    imagePublicPath: '/images/writing/',
    listColumns: ['title', 'date', 'draft'],
    fields: [
      { name: 'title', label: 'Title', type: 'text', required: true },
      { name: 'date', label: 'Date', type: 'date', required: true, default: 'today' },
      { name: 'dek', label: 'Dek', type: 'text', description: 'Optional one-line summary shown in the list view.' },
      { name: 'tags', label: 'Tags', type: 'tags', description: 'Comma separated.' },
      { name: 'draft', label: 'Draft', type: 'checkbox', description: 'Hidden from the list and from the production build.', default: false },
    ],
  },
  projects: {
    kind: 'collection',
    label: 'Projects',
    dir: 'src/content/projects',
    imageDir: 'public/images/projects',
    imagePublicPath: '/images/projects/',
    listColumns: ['title', 'status'],
    fields: [
      { name: 'title', label: 'Title', type: 'text', required: true },
      { name: 'description', label: 'Description', type: 'textarea', required: true, description: 'One-line summary — shown in the list and as the page lede.' },
      { name: 'status', label: 'Status', type: 'text', description: 'Optional — e.g. active, in progress, archived, complete.' },
      { name: 'date', label: 'Date', type: 'date', description: 'Used for ordering (newest first).', default: 'today' },
      { name: 'links.repo', label: 'Repo URL', type: 'url' },
      { name: 'links.live', label: 'Live URL', type: 'url' },
      { name: 'links.doc', label: 'Write-up URL', type: 'url', description: 'A doc, report, or deck that lives outside this site.' },
    ],
  },
  recommendations: {
    kind: 'collection',
    label: 'Recommendations',
    dir: 'src/content/recommendations',
    imageDir: 'public/images/recommendations',
    imagePublicPath: '/images/recommendations/',
    listColumns: ['title', 'category'],
    fields: [
      { name: 'title', label: 'Title', type: 'text', required: true },
      { name: 'url', label: 'Link', type: 'url', description: 'Optional — where to find it.' },
      { name: 'category', label: 'Category', type: 'text', description: 'Optional — e.g. Book, Article, Tool, Rabbit hole.' },
      { name: 'date', label: 'Date added', type: 'date', required: true, default: 'today' },
    ],
  },
};

// ------------------------------------------------------------- fs helpers

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function isoDate(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value ?? '';
}

/** Splits a `---\nyaml\n---\nbody` file into { data, yamlText, body }. */
function parseFrontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { data: {}, yamlText: '', body: raw };
  const data = yaml.load(m[1]) || {};
  return { data, yamlText: m[1], body: m[2].replace(/^\n/, '') };
}

/**
 * `yamlText`, when given, is written back verbatim instead of re-dumping the
 * data — see writeEntry for why that matters.
 */
function serializeEntry(data, body, yamlText) {
  const front = yamlText ?? yaml.dump(data, { lineWidth: -1 });
  return `---\n${front.replace(/\n?$/, '\n')}---\n\n${body.trim()}\n`;
}

/**
 * Builds the frontmatter object for a collection from posted field values,
 * layered over whatever the file already had.
 *
 * `existing` is not an optimisation — it is what stops this editor destroying
 * data. The schema above is a hand-kept subset of the real one in
 * src/content.config.ts: it has no `tags` for a recommendation and no
 * `links.doc` for a project. Building the frontmatter from the schema alone
 * meant those keys simply weren't in the object that got dumped back out, so
 * renaming a book here deleted every tag on it. (Body-only edits survived by
 * accident, via the yamlText shortcut in writeEntry.) Starting from the file's
 * own data and overwriting only the fields this editor manages means an
 * unknown key rides through untouched.
 */
function buildFrontmatter(collectionKey, values, existing = {}) {
  const def = COLLECTIONS[collectionKey];
  const data = { ...existing };
  for (const field of def.fields) {
    const raw = values[field.name];
    if (field.name.includes('.')) {
      const [group, key] = field.name.split('.');
      // Clone rather than mutate: `existing` is the caller's parsed frontmatter.
      data[group] = { ...(data[group] ?? {}) };
      data[group][key] = raw ?? '';
      continue;
    }
    if (field.type === 'checkbox') {
      data[field.name] = Boolean(raw);
    } else if (field.type === 'tags') {
      data[field.name] = Array.isArray(raw)
        ? raw
        : String(raw ?? '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean);
    } else if (field.type === 'date') {
      data[field.name] = raw && raw.length > 0 ? raw : todayISO();
    } else {
      data[field.name] = raw ?? '';
    }
  }
  return data;
}

/** Reads posted frontmatter back out into flat field values for the client. */
function readFrontmatter(collectionKey, data) {
  const def = COLLECTIONS[collectionKey];
  const values = {};
  for (const field of def.fields) {
    if (field.name.includes('.')) {
      const [group, key] = field.name.split('.');
      values[field.name] = (data[group] && data[group][key]) ?? '';
      continue;
    }
    let v = data[field.name];
    if (field.type === 'date') v = isoDate(v);
    if (field.type === 'tags') v = Array.isArray(v) ? v.join(', ') : (v ?? '');
    values[field.name] = v ?? (field.type === 'checkbox' ? false : '');
  }
  return values;
}

function slugify(title) {
  return String(title)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'untitled';
}

async function uniqueSlug(dir, base) {
  let slug = base;
  let n = 2;
  while (await pathExists(path.join(ROOT, dir, `${slug}.mdx`))) {
    slug = `${base}-${n++}`;
  }
  return slug;
}

async function pathExists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

const IMAGE_EXTENSIONS = ['.webp', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.avif'];

function sanitizeFilename(name) {
  const rawExt = path.extname(name).toLowerCase().replace(/[^a-z0-9.]/g, '');
  // Whatever the picker hands over, only ever land an image extension in
  // public/images — that directory is served verbatim by the site.
  const ext = IMAGE_EXTENSIONS.includes(rawExt) ? rawExt : '.png';
  const base = path
    .basename(name, path.extname(name))
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'image';
  return { base, ext };
}

async function uniqueFilename(dir, base, ext) {
  let name = `${base}${ext}`;
  let n = 2;
  while (await pathExists(path.join(dir, name))) {
    name = `${base}-${n++}${ext}`;
  }
  return name;
}

// ------------------------------------------------------------ entry logic

function collectionOrThrow(key) {
  const def = COLLECTIONS[key];
  if (!def) {
    const err = new Error(`Unknown collection "${key}"`);
    err.status = 404;
    throw err;
  }
  return def;
}

async function listEntries(key) {
  const def = collectionOrThrow(key);
  if (def.kind === 'singleton') {
    return def.entries.map((e) => ({ id: e.id, label: e.label }));
  }
  const dir = path.join(ROOT, def.dir);
  let files = [];
  try {
    files = (await readdir(dir)).filter((f) => /\.(mdx?|MDX?)$/.test(f));
  } catch {
    files = [];
  }
  const entries = await Promise.all(
    files.map(async (file) => {
      const id = file.replace(/\.(mdx|md)$/i, '');
      const raw = await readFile(path.join(dir, file), 'utf8');
      const { data } = parseFrontmatter(raw);
      const values = readFrontmatter(key, data);
      return { id, ...values };
    }),
  );
  entries.sort((a, b) => {
    if (a.date && b.date) return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });
  return entries;
}

/** ids come straight from the URL — keep them from escaping the collection's directory. */
function assertInside(dir, filePath) {
  if (filePath !== dir && !filePath.startsWith(dir + path.sep)) {
    const err = new Error('Invalid id');
    err.status = 400;
    throw err;
  }
  return filePath;
}

function entryFilePath(key, id) {
  const def = collectionOrThrow(key);
  if (def.kind === 'singleton') {
    const e = def.entries.find((x) => x.id === id);
    if (!e) {
      const err = new Error(`Unknown entry "${id}"`);
      err.status = 404;
      throw err;
    }
    return path.join(ROOT, e.file);
  }
  const dir = path.join(ROOT, def.dir);
  return assertInside(dir, path.join(dir, `${id}.mdx`));
}

/** The singleton entry definition for `id`, if this is a singleton. */
function singletonEntry(key, id) {
  const def = collectionOrThrow(key);
  return def.kind === 'singleton' ? def.entries.find((x) => x.id === id) : undefined;
}

/**
 * Checks a site.yaml edit before it touches disk. Only structural — the full
 * per-key validation is src/lib/site.ts, which the dev server runs on reload —
 * but this catches the common slip (an unquoted colon) with a readable message
 * instead of a broken page.
 */
function validateSiteYaml(text) {
  let data;
  try {
    data = yaml.load(text);
  } catch (err) {
    const e = new Error(
      `Not saved: that isn't valid YAML (line ${(err.mark?.line ?? 0) + 1}). ` +
        'Wrap a value in "quotes" if it contains a colon.',
    );
    e.status = 400;
    throw e;
  }
  const missing = ['name', 'description', 'nav', 'footer', 'pages'].filter(
    (k) => !data || typeof data !== 'object' || !(k in data),
  );
  if (missing.length) {
    const e = new Error(`Not saved: missing top-level ${missing.join(', ')}.`);
    e.status = 400;
    throw e;
  }
}

async function readEntry(key, id) {
  const def = collectionOrThrow(key);
  const filePath = entryFilePath(key, id);
  if (singletonEntry(key, id)?.raw) {
    return { id, fields: {}, body: await readFile(filePath, 'utf8') };
  }
  const raw = await readFile(filePath, 'utf8').catch(() => '---\n{}\n---\n\n');
  const { data, body } = parseFrontmatter(raw);
  return {
    id,
    fields: def.kind === 'singleton' ? {} : readFrontmatter(key, data),
    body,
  };
}

async function writeEntry(key, id, fields, body) {
  const def = collectionOrThrow(key);
  const filePath = entryFilePath(key, id);

  if (singletonEntry(key, id)?.raw) {
    validateSiteYaml(body);
    await writeFile(filePath, body.replace(/\n*$/, '\n'), 'utf8');
    return;
  }

  const existing = await readFile(filePath, 'utf8').catch(() => null);
  const previous = existing === null ? null : parseFrontmatter(existing);

  // A singleton's frontmatter is entirely outside this editor's schema (Lab
  // carries `items` and `manualOrder`), so it is carried over wholesale.
  const data =
    def.kind === 'singleton'
      ? { ...(previous?.data ?? {}) }
      : buildFrontmatter(key, fields, previous?.data ?? {});

  // Keep the file's existing frontmatter text when none of its values actually
  // changed. Re-dumping produces valid but differently formatted YAML than
  // Keystatic writes — quoting dates, refolding long descriptions, reindenting
  // nested maps — so without this, fixing one sentence in the body rewrites the
  // whole header too. That shows up as a misleading diff in
  // `npm run content:status`, and flips back and forth as you alternate between
  // this editor and /keystatic.
  let yamlText;
  if (previous && sameFields(key, previous.data, data)) yamlText = previous.yamlText;

  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, serializeEntry(data, body, yamlText), 'utf8');
}

/**
 * Whether two frontmatter objects carry the same values for this collection's
 * fields. Compared through readFrontmatter so both sides are normalized the
 * same way first — YAML parses a bare `2025-05-01` into a Date while the posted
 * value is the string '2025-05-01', and those are the same date.
 */
function sameFields(key, a, b) {
  return (
    JSON.stringify(readFrontmatter(key, a)) === JSON.stringify(readFrontmatter(key, b))
  );
}

async function createEntry(key, fields, body) {
  const def = collectionOrThrow(key);
  if (def.kind !== 'collection') {
    const err = new Error('Cannot create entries in a singleton');
    err.status = 400;
    throw err;
  }
  const title = fields.title || 'untitled';
  const id = await uniqueSlug(def.dir, slugify(title));
  await writeEntry(key, id, fields, body || '');
  return id;
}

async function deleteEntry(key, id) {
  const def = collectionOrThrow(key);
  if (def.kind !== 'collection') {
    const err = new Error('Cannot delete a singleton page');
    err.status = 400;
    throw err;
  }
  const filePath = entryFilePath(key, id);
  await unlink(filePath);
}

// ------------------------------------------------------------ image logic

function imageConfigFor(key, id) {
  const def = collectionOrThrow(key);
  if (def.kind === 'singleton') {
    const e = def.entries.find((x) => x.id === id);
    if (!e) {
      const err = new Error(`Unknown entry "${id}"`);
      err.status = 404;
      throw err;
    }
    return { dir: e.imageDir, publicPath: e.imagePublicPath };
  }
  return { dir: def.imageDir, publicPath: def.imagePublicPath };
}

async function listImages(key, id) {
  const { dir, publicPath } = imageConfigFor(key, id);
  const abs = path.join(ROOT, dir);
  let files = [];
  try {
    files = (await readdir(abs)).filter((f) =>
      IMAGE_EXTENSIONS.includes(path.extname(f).toLowerCase()),
    );
  } catch {
    files = [];
  }
  const withStat = await Promise.all(
    files.map(async (f) => {
      const s = await stat(path.join(abs, f));
      return { name: f, url: publicPath + f, mtime: s.mtimeMs };
    }),
  );
  withStat.sort((a, b) => b.mtime - a.mtime);
  return withStat.map(({ name, url }) => ({ name, url }));
}

async function saveImage(key, id, filename, base64) {
  const { dir, publicPath } = imageConfigFor(key, id);
  const abs = path.join(ROOT, dir);
  await mkdir(abs, { recursive: true });
  const { base, ext } = sanitizeFilename(filename);
  const finalName = await uniqueFilename(abs, base, ext);
  const buffer = Buffer.from(base64, 'base64');
  await writeFile(path.join(abs, finalName), buffer);
  return { name: finalName, url: publicPath + finalName };
}

// ------------------------------------------------------------------ http

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.json': 'application/json; charset=utf-8',
};

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * True only for requests addressed to this server as a local process by a page
 * it served itself.
 *
 * This is a plain HTTP server with no auth that writes files into the repo, so
 * without this any page open in the browser could POST to localhost:4322 and
 * rewrite content (a form post or a `text/plain` fetch skips CORS preflight
 * entirely, and CORS never blocks the request itself — only reading the reply).
 * The Host check additionally rules out DNS rebinding, where a hostile domain
 * resolves to 127.0.0.1 but still carries its own name in Host.
 */
function isLocalRequest(req) {
  const host = req.headers.host;
  if (!host) return false;
  if (!LOCAL_HOSTNAMES.has(host.replace(/:\d+$/, ''))) return false;

  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    try {
      if (new URL(origin).host !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function send(res, status, body, contentType = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': contentType });
  res.end(body);
}

function sendJSON(res, status, obj) {
  send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');
}

async function readJSONBody(req, maxBytes = 30 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Only ever serves files that resolve inside `public/images`. */
async function serveStaticImage(res, urlPath) {
  const rel = decodeURIComponent(urlPath.replace(/^\/images\//, ''));
  const abs = path.join(ROOT, 'public', 'images', rel);
  if (!abs.startsWith(path.join(ROOT, 'public', 'images') + path.sep)) {
    return send(res, 403, 'Forbidden', 'text/plain');
  }
  try {
    const buf = await readFile(abs);
    const ext = path.extname(abs).toLowerCase();
    send(res, 200, buf, MIME[ext] || 'application/octet-stream');
  } catch {
    send(res, 404, 'Not found', 'text/plain');
  }
}

async function serveClientAsset(res, name) {
  const abs = path.join(__dirname, 'editor', name);
  try {
    const buf = await readFile(abs);
    const ext = path.extname(abs).toLowerCase();
    // These are edited in place while the server runs; never let the browser
    // hold on to an older copy.
    res.setHeader('Cache-Control', 'no-store');
    send(res, 200, buf, MIME[ext] || 'application/octet-stream');
  } catch {
    send(res, 404, 'Not found', 'text/plain');
  }
}

function schemaForClient() {
  const out = {};
  for (const [key, def] of Object.entries(COLLECTIONS)) {
    out[key] = {
      kind: def.kind,
      label: def.label,
      fields: def.fields,
      listColumns: def.listColumns,
      entries: def.kind === 'singleton' ? def.entries.map((e) => ({ id: e.id, label: e.label, raw: !!e.raw })) : undefined,
    };
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  try {
    if (!isLocalRequest(req)) {
      return send(res, 403, 'Forbidden', 'text/plain');
    }
    const url = new URL(req.url, `http://${req.headers.host}`);
    const p = url.pathname;

    // --- static: client shell + preview images -------------------------
    if (req.method === 'GET' && p === '/') return serveClientAsset(res, 'index.html');
    if (req.method === 'GET' && p === '/editor.js') return serveClientAsset(res, 'editor.js');
    if (req.method === 'GET' && p === '/editor.css') return serveClientAsset(res, 'editor.css');
    if (req.method === 'GET' && p.startsWith('/images/')) return serveStaticImage(res, p);

    // --- api -------------------------------------------------------------
    if (req.method === 'GET' && p === '/api/schema') return sendJSON(res, 200, schemaForClient());

    let m;
    if (req.method === 'GET' && (m = p.match(/^\/api\/entries\/([^/]+)$/))) {
      return sendJSON(res, 200, await listEntries(m[1]));
    }
    if (req.method === 'GET' && (m = p.match(/^\/api\/entry\/([^/]+)\/([^/]+)$/))) {
      return sendJSON(res, 200, await readEntry(m[1], decodeURIComponent(m[2])));
    }
    if (req.method === 'PUT' && (m = p.match(/^\/api\/entry\/([^/]+)\/([^/]+)$/))) {
      const body = await readJSONBody(req);
      await writeEntry(m[1], decodeURIComponent(m[2]), body.fields || {}, body.body || '');
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'POST' && (m = p.match(/^\/api\/entry\/([^/]+)$/))) {
      const body = await readJSONBody(req);
      const id = await createEntry(m[1], body.fields || {}, body.body || '');
      return sendJSON(res, 200, { ok: true, id });
    }
    if (req.method === 'DELETE' && (m = p.match(/^\/api\/entry\/([^/]+)\/([^/]+)$/))) {
      await deleteEntry(m[1], decodeURIComponent(m[2]));
      return sendJSON(res, 200, { ok: true });
    }
    if (req.method === 'GET' && (m = p.match(/^\/api\/images\/([^/]+)\/([^/]+)$/))) {
      return sendJSON(res, 200, await listImages(m[1], decodeURIComponent(m[2])));
    }
    if (req.method === 'POST' && (m = p.match(/^\/api\/images\/([^/]+)\/([^/]+)$/))) {
      const body = await readJSONBody(req);
      if (!body.filename || !body.dataBase64) {
        return sendJSON(res, 400, { error: 'filename and dataBase64 are required' });
      }
      const saved = await saveImage(m[1], decodeURIComponent(m[2]), body.filename, body.dataBase64);
      return sendJSON(res, 200, { ok: true, ...saved });
    }

    send(res, 404, 'Not found', 'text/plain');
  } catch (err) {
    console.error(err);
    sendJSON(res, err.status || 500, { error: err.message || 'Internal error' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\n  Editor running at \x1b[1m${url}\x1b[0m`);
  console.log('  Writes go straight to src/content and public/images on disk.');
  console.log('  Preview at http://localhost:4321 (npm start runs both), then `npm run publish` when ready.\n');
  if (process.platform === 'darwin' && !process.env.EDITOR_NO_OPEN) {
    exec(`open ${url}`, () => {});
  }
});
