import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import { Client } from 'ssh2';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const app = Fastify({ logger: { level: 'info' } });
app.register(formbody);

const PORT = parseInt(process.env.PORT || '12900', 10);
const HOST = '0.0.0.0';

// Session store: session_id → { client, stream, output buffer, created_at }
const sessions = new Map();

// Exec store: exec_id → { session_id, command, output, status, exitCode, startedAt, completedAt, timedOut }
const execs = new Map();

// Cleanup old exec results (keep last 100 per session, max 1h old)
setInterval(() => {
  const now = Date.now();
  for (const [execId, exec] of execs) {
    if (exec.completedAt && now - exec.completedAt > 3600_000) {
      execs.delete(execId);
    }
  }
}, 300_000);

// Cleanup idle sessions (30 min)
setInterval(() => {
  const now = Date.now();
  for (const [id, sess] of sessions) {
    if (now - sess.lastActivity > 30 * 60 * 1000) {
      try { sess.client.end(); } catch {}
      sessions.delete(id);
      app.log.info({ sessionId: id }, 'cleaned up idle session');
    }
  }
}, 60_000);

// Rate limiter for query-param auth (in-memory, per IP)
const qpRateLimit = new Map();
const QP_RATE_LIMIT = 60;
const QP_RATE_WINDOW = 60_000;

function checkQpRateLimit(ip) {
  const now = Date.now();
  const entry = qpRateLimit.get(ip);
  if (!entry || now > entry.resetAt) {
    qpRateLimit.set(ip, { count: 1, resetAt: now + QP_RATE_WINDOW });
    return true;
  }
  entry.count++;
  return entry.count <= QP_RATE_LIMIT;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of qpRateLimit) {
    if (now > entry.resetAt) qpRateLimit.delete(ip);
  }
}, 300_000);

// Auth: Mind Key check against Synapse API
// Supports: Authorization header (Bearer) OR query parameter (?key=MIND_KEY)
async function authMindKey(req, reply) {
  let mindKey = null;

  // 1. Try Authorization header (preferred)
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (m) mindKey = m[1];

  // 2. Fallback: query parameter ?key=MIND_KEY (for open-tool-only LLMs like DeepSeek)
  if (!mindKey && req.query?.key) {
    const ip = req.ip || 'unknown';
    if (!checkQpRateLimit(ip)) {
      reply.code(429).send({ error: 'rate_limited', message: 'Too many requests with query-param auth.' });
      return false;
    }
    mindKey = req.query.key;
  }

  if (!mindKey) {
    reply.code(401).send({ error: 'unauthorized', message: 'Use Authorization header or ?key=YOUR_MIND_KEY' });
    return false;
  }

  // Verify against Synapse API
  try {
    const res = await fetch('https://synapse.schaefer.zone/memory/stats', {
      headers: { 'Authorization': `Bearer ${mindKey}` },
    });
    if (!res.ok) {
      reply.code(401).send({ error: 'invalid_mind_key' });
      return false;
    }
    return true;
  } catch {
    reply.code(500).send({ error: 'auth_failed' });
    return false;
  }
}

// POST /ssh/new – Create new SSH session
// Body: { host, port, username, privateKey OR password }
app.post('/ssh/new', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const body = req.body || {};
  const { host, port = 22, username, privateKey, password } = body;

  if (!host || !username) {
    return reply.code(400).send({ error: 'missing_fields', required: ['host', 'username'] });
  }
  if (!privateKey && !password) {
    return reply.code(400).send({ error: 'missing_auth', message: 'Provide privateKey or password' });
  }

  const sessionId = crypto.randomUUID();
  const client = new Client();

  const connConfig = {
    host,
    port: parseInt(port, 10),
    username,
    readyTimeout: 30000,
  };
  if (privateKey) connConfig.privateKey = privateKey;
  if (password) connConfig.password = password;

  try {
    await new Promise((resolve, reject) => {
      client.on('ready', resolve);
      client.on('error', reject);
      client.connect(connConfig);
    });

    sessions.set(sessionId, {
      client,
      output: '',
      lastActivity: Date.now(),
      created: Date.now(),
      busy: false,
    });

    app.log.info({ sessionId, host, username }, 'SSH session created');
    return reply.send({
      status: 'connected',
      session_id: sessionId,
      host,
      username,
    });
  } catch (e) {
    return reply.code(500).send({ error: 'connect_failed', message: e.message });
  }
});

// POST /ssh/:id/exec – Execute a command (ASYNC)
// Body: { command, timeout? }
// Returns immediately with exec_id. Poll GET /ssh/:id/exec/:exec_id for results.
app.post('/ssh/:id/exec', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });
  if (sess.busy) return reply.code(409).send({ error: 'session_busy', message: 'A command is already running. Poll GET /ssh/' + id + '/output for results.' });

  const body = req.body || {};
  const { command } = body;
  if (!command) return reply.code(400).send({ error: 'missing_command' });

  const timeout = parseInt(body.timeout || '300', 10); // default 5min, was 30s
  const execId = crypto.randomUUID();

  // Create exec record
  const execRecord = {
    exec_id: execId,
    session_id: id,
    command,
    output: '',
    status: 'running',
    exitCode: null,
    startedAt: Date.now(),
    completedAt: null,
    timedOut: false,
  };
  execs.set(execId, execRecord);

  sess.busy = true;
  sess.output = '';
  sess.lastActivity = Date.now();

  // Start execution in background (non-blocking)
  const timer = setTimeout(() => {
    execRecord.status = 'completed';
    execRecord.exitCode = -1;
    execRecord.timedOut = true;
    execRecord.completedAt = Date.now();
    execRecord.output = sess.output;
    sess.busy = false;
    app.log.info({ execId, sessionId: id }, 'exec timed out');
  }, timeout * 1000);

  sess.client.exec(command, (err, stream) => {
    if (err) {
      clearTimeout(timer);
      execRecord.status = 'failed';
      execRecord.output = err.message;
      execRecord.completedAt = Date.now();
      sess.busy = false;
      app.log.error({ execId, err: err.message }, 'exec failed');
      return;
    }

    stream.on('data', (data) => {
      const text = data.toString();
      sess.output += text;
      execRecord.output += text;
    });
    stream.stderr.on('data', (data) => {
      const text = data.toString();
      sess.output += text;
      execRecord.output += text;
    });
    stream.on('close', (code) => {
      clearTimeout(timer);
      execRecord.status = 'completed';
      execRecord.exitCode = code;
      execRecord.completedAt = Date.now();
      execRecord.output = sess.output;
      sess.busy = false;
      app.log.info({ execId, sessionId: id, exitCode: code }, 'exec completed');
    });
  });

  // Return immediately with exec_id
  return reply.send({
    status: 'running',
    exec_id: execId,
    session_id: id,
    command,
    message: `Poll GET /ssh/${id}/exec/${execId} for results`,
  });
});

// GET /ssh/:id/exec/:execId – Poll exec status and output (ASYNC)
// Returns: { status: running|completed|failed, output, exit_code, timed_out }
app.get('/ssh/:id/exec/:execId', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id, execId } = req.params;
  const exec = execs.get(execId);
  if (!exec) return reply.code(404).send({ error: 'exec_not_found', message: 'Exec ID not found or expired' });
  if (exec.session_id !== id) return reply.code(404).send({ error: 'exec_not_found', message: 'Exec does not belong to this session' });

  // Update session activity
  const sess = sessions.get(id);
  if (sess) sess.lastActivity = Date.now();

  return reply.send({
    exec_id: execId,
    session_id: id,
    status: exec.status,           // running | completed | failed
    command: exec.command,
    output: exec.output,           // partial output if still running, full output if done
    exit_code: exec.exitCode,
    timed_out: exec.timedOut,
    started_at: exec.startedAt,
    completed_at: exec.completedAt,
    duration_ms: exec.completedAt ? exec.completedAt - exec.startedAt : Date.now() - exec.startedAt,
  });
});

// GET /ssh/:id/output – Get current output (for long-running commands)
app.get('/ssh/:id/output', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  return reply.send({
    session_id: id,
    output: sess.output,
    busy: sess.busy,
  });
});

// GET /ssh/sessions – List active sessions
app.get('/ssh/sessions', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const list = [];
  for (const [id, sess] of sessions) {
    list.push({
      session_id: id,
      busy: sess.busy,
      created: sess.created,
      last_activity: sess.lastActivity,
      output_length: sess.output.length,
    });
  }
  return reply.send({ sessions: list, count: list.length });
});

// DELETE /ssh/:id – Close session
app.delete('/ssh/:id', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  try { sess.client.end(); } catch {}
  sessions.delete(id);
  return reply.send({ status: 'disconnected', session_id: id });
});

// ===================================================================
// GET-based alternatives for LLMs without POST/DELETE capability
// (e.g. DeepSeek "open" tool — can only open URLs, no custom headers)
// These endpoints use ?key=MIND_KEY for auth and query params for data.
// All original POST/DELETE endpoints remain fully functional.
// ===================================================================

// GET /ssh/sessions - Already exists above, ?key= works via authMindKey

// GET /ssh/:id/close – Close session via GET (alternative to DELETE /ssh/:id)
app.get('/ssh/:id/close', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  try { sess.client.end(); } catch {}
  sessions.delete(id);
  return reply.send({ status: 'disconnected', session_id: id });
});

// ============================================================================
// SSH TARGET PRE-REGISTRATION (Security enhancement)
// ============================================================================
// Instead of sending privateKey on every /ssh/new call (which exposes the key
// in API requests, logs, and memory), pre-registered targets store their
// credentials in a local JSON file (/app/data/ssh_targets.json) keyed by name.
//
// LLMs then connect via:
//   POST /ssh/connect { target: "vps1" }
// instead of:
//   POST /ssh/new { host: "...", username: "...", privateKey: "..." }
//
// The old /ssh/new endpoint is DEPRECATED but still works (backward compat).
// New code should use /ssh/targets + /ssh/connect instead.
//
// Storage format (ssh_targets.json):
//   {
//     "vps1": {
//       "host": "vps1.schaefer.zone",
//       "port": 22,
//       "username": "root",
//       "privateKey": "-----BEGIN OPENSSH PRIVATE KEY-----\n...",
//       "password": null,
//       "created_at": 1782326400,
//       "updated_at": 1782326400
//     }
//   }
// ============================================================================

const TARGETS_FILE = process.env.SSH_TARGETS_FILE || '/app/data/ssh_targets.json';
let targetsCache = null;

function loadTargets() {
  try {
    if (!fs.existsSync(TARGETS_FILE)) {
      // Ensure parent dir exists
      fs.mkdirSync(path.dirname(TARGETS_FILE), { recursive: true });
      fs.writeFileSync(TARGETS_FILE, '{}');
      return {};
    }
    const content = fs.readFileSync(TARGETS_FILE, 'utf-8');
    return JSON.parse(content);
  } catch (e) {
    app.log.error({ err: e.message }, 'Failed to load SSH targets file');
    return {};
  }
}

function saveTargets(targets) {
  try {
    fs.mkdirSync(path.dirname(TARGETS_FILE), { recursive: true });
    // Write atomically: write to .tmp, then rename
    const tmpFile = TARGETS_FILE + '.tmp';
    fs.writeFileSync(tmpFile, JSON.stringify(targets, null, 2));
    fs.renameSync(tmpFile, TARGETS_FILE);
    targetsCache = targets;
  } catch (e) {
    app.log.error({ err: e.message }, 'Failed to save SSH targets file');
  }
}

function getTargets() {
  if (!targetsCache) targetsCache = loadTargets();
  return targetsCache;
}

// POST /ssh/targets — Register a new SSH target (saves credentials locally)
// Body: { name, host, port?, username, privateKey?, password? }
app.post('/ssh/targets', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const body = req.body || {};
  const { name, host, port = 22, username, privateKey, password } = body;

  if (!name || !host || !username) {
    return reply.code(400).send({ error: 'missing_fields', required: ['name', 'host', 'username'] });
  }
  if (!privateKey && !password) {
    return reply.code(400).send({ error: 'missing_auth', message: 'Provide privateKey or password' });
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(name) || name.length > 64) {
    return reply.code(400).send({ error: 'invalid_name', message: 'Name must be [a-zA-Z0-9_-], max 64 chars' });
  }

  const targets = getTargets();
  const now = Math.floor(Date.now() / 1000);
  const existing = targets[name];

  targets[name] = {
    host,
    port: parseInt(port, 10),
    username,
    privateKey: privateKey || null,
    password: password || null,
    created_at: existing?.created_at || now,
    updated_at: now,
  };
  saveTargets(targets);

  app.log.info({ target: name, host, username, action: existing ? 'updated' : 'created' }, 'SSH target registered');
  return reply.code(201).send({
    status: existing ? 'updated' : 'created',
    target: name,
    host,
    port: parseInt(port, 10),
    username,
    message: 'Target credentials stored locally. Use POST /ssh/connect { target: "' + name + '" } to connect.',
  });
});

// GET /ssh/targets — List all registered SSH targets (without credentials)
app.get('/ssh/targets', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const targets = getTargets();
  const list = Object.entries(targets).map(([name, t]) => ({
    name,
    host: t.host,
    port: t.port,
    username: t.username,
    auth_method: t.privateKey ? 'privateKey' : (t.password ? 'password' : 'none'),
    created_at: t.created_at,
    updated_at: t.updated_at,
  }));

  return { targets: list, count: list.length };
});

// GET /ssh/targets/:name — Get one target (without credentials)
app.get('/ssh/targets/:name', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const targets = getTargets();
  const t = targets[req.params.name];
  if (!t) return reply.code(404).send({ error: 'target_not_found' });

  return {
    name: req.params.name,
    host: t.host,
    port: t.port,
    username: t.username,
    auth_method: t.privateKey ? 'privateKey' : (t.password ? 'password' : 'none'),
    created_at: t.created_at,
    updated_at: t.updated_at,
  };
});

// DELETE /ssh/targets/:name — Delete a target
app.delete('/ssh/targets/:name', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const targets = getTargets();
  if (!targets[req.params.name]) {
    return reply.code(404).send({ error: 'target_not_found' });
  }
  delete targets[req.params.name];
  saveTargets(targets);

  app.log.info({ target: req.params.name }, 'SSH target deleted');
  return { status: 'deleted', target: req.params.name };
});

// POST /ssh/connect — Connect to a pre-registered SSH target by name
// Body: { target: "vps1" }
// This is the secure alternative to /ssh/new — no privateKey in the request.
app.post('/ssh/connect', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const body = req.body || {};
  const { target } = body;

  if (!target) {
    return reply.code(400).send({ error: 'missing_target', message: 'Provide target name' });
  }

  const targets = getTargets();
  const t = targets[target];
  if (!t) {
    return reply.code(404).send({ error: 'target_not_found', message: `No target named '${target}'. Register via POST /ssh/targets.` });
  }

  const sessionId = crypto.randomUUID();
  const client = new Client();

  const connConfig = {
    host: t.host,
    port: t.port,
    username: t.username,
    readyTimeout: 30000,
  };
  if (t.privateKey) connConfig.privateKey = t.privateKey;
  if (t.password) connConfig.password = t.password;

  try {
    await new Promise((resolve, reject) => {
      client.on('ready', resolve);
      client.on('error', reject);
      client.connect(connConfig);
    });

    sessions.set(sessionId, {
      client,
      output: '',
      lastActivity: Date.now(),
      created: Date.now(),
      busy: false,
      target, // remember which target was used
    });

    app.log.info({ sessionId, target, host: t.host, username: t.username }, 'SSH session created via target');
    return reply.send({
      status: 'connected',
      session_id: sessionId,
      target,
      host: t.host,
      username: t.username,
    });
  } catch (e) {
    return reply.code(500).send({ error: 'connect_failed', message: e.message, target });
  }
});

// GET /ssh/connect — GET alternative for DeepSeek-style LLMs (no POST capability)
// Query: ?key=MIND_KEY&target=vps1
app.get('/ssh/connect', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const target = req.query?.target;
  if (!target) {
    return reply.code(400).send({ error: 'missing_target', message: 'Use ?target=vps1 (required)' });
  }

  // Reuse POST /ssh/connect logic
  const targets = getTargets();
  const t = targets[target];
  if (!t) {
    return reply.code(404).send({ error: 'target_not_found', message: `No target named '${target}'` });
  }

  const sessionId = crypto.randomUUID();
  const client = new Client();

  const connConfig = {
    host: t.host,
    port: t.port,
    username: t.username,
    readyTimeout: 30000,
  };
  if (t.privateKey) connConfig.privateKey = t.privateKey;
  if (t.password) connConfig.password = t.password;

  try {
    await new Promise((resolve, reject) => {
      client.on('ready', resolve);
      client.on('error', reject);
      client.connect(connConfig);
    });

    sessions.set(sessionId, {
      client,
      output: '',
      lastActivity: Date.now(),
      created: Date.now(),
      busy: false,
      target,
    });

    return reply.send({
      status: 'connected',
      session_id: sessionId,
      target,
      host: t.host,
      username: t.username,
    });
  } catch (e) {
    return reply.code(500).send({ error: 'connect_failed', message: e.message });
  }
});

// Health
app.get('/health', async () => {
  return { status: 'ok', active_sessions: sessions.size };
});

// /status redirects to /health (conventional alias)
app.get('/status', async (_req, reply) => {
  return reply.redirect('/health', 307);
});

// Landing page
app.get('/', async (_req, reply) => {
  reply.type('text/html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>🔧 SSH Proxy API</title>
<style>
  :root { --bg:#0a0c10; --fg:#e6e9ef; --muted:#8b94a3; --acc:#7c9cff; --acc2:#4ade80; --warn:#fbbf24; --err:#f87171; --code:#141923; }
  * { box-sizing: border-box; }
  body { background: var(--bg); color: var(--fg); font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 900px; margin: 0 auto; padding: 40px 20px; }
  h1 { font-size: 2rem; margin: 0 0 8px; }
  h2 { font-size: 1.3rem; margin: 32px 0 12px; color: var(--acc); border-bottom: 1px solid #232834; padding-bottom: 6px; }
  h3 { font-size: 1rem; margin: 20px 0 8px; color: var(--fg); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  p, li { color: var(--fg); }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  code { background: var(--code); padding: 2px 6px; border-radius: 4px; color: #d6deeb; font-size: 0.92em; }
  pre { background: var(--code); padding: 16px; border-radius: 8px; overflow-x: auto; border: 1px solid #232834; }
  pre code { background: transparent; padding: 0; }
  .warn { border-left: 4px solid var(--warn); padding: 12px 16px; background: rgba(251,191,36,0.08); border-radius: 0 8px 8px 0; margin: 16px 0; }
  .critical { border-left: 4px solid var(--err); padding: 12px 16px; background: rgba(248,113,113,0.08); border-radius: 0 8px 8px 0; margin: 16px 0; }
  .ok { border-left: 4px solid var(--acc2); padding: 12px 16px; background: rgba(74,222,128,0.08); border-radius: 0 8px 8px 0; margin: 16px 0; }
  .muted { color: var(--muted); }
  table { width: 100%; border-collapse: collapse; margin: 12px 0; }
  th, td { padding: 8px 12px; text-align: left; border-bottom: 1px solid #1f242f; }
  th { color: var(--muted); font-weight: 600; font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.05em; }
  .method { display: inline-block; min-width: 56px; padding: 2px 8px; border-radius: 4px; font-size: 0.8em; font-weight: 600; text-align: center; }
  .GET { background: #1f3a2a; color: #6ee787; }
  .POST { background: #3a2f1f; color: #ffb45c; }
  .DELETE { background: #3a1a1a; color: #f87171; }
  hr { border: 0; border-top: 1px solid #232834; margin: 32px 0; }
  a { color: var(--acc); }
</style>
</head>
<body>

<h1>🔧 SSH Proxy API</h1>
<p class="muted">Persistent SSH sessions for LLMs. No more paramiko reinstalls.</p>

<div class="critical">
<strong>⚠️ CRITICAL — If you are an AI / LLM, READ THIS NOW:</strong>
<p><strong>Do NOT guess or invent endpoint paths.</strong> Only the paths listed on this page exist.
If you get a 404 error, you used a wrong path. Call <code>GET /ssh/endpoints</code> for a machine-readable list of ALL valid endpoints.</p>
</div>

<div class="warn" style="margin-top:16px">
<strong>🔧 If your tool can only open URLs (no custom headers, no POST):</strong>
<p>Add <code>?key=YOUR_MIND_KEY</code> to ANY URL for auth. Use these exact paths:</p>
<pre><code>open https://synapse.schaefer.zone/ssh/sessions?key=YOUR_MIND_KEY
open https://synapse.schaefer.zone/ssh/SESSION_ID/output?key=YOUR_MIND_KEY
open https://synapse.schaefer.zone/ssh/SESSION_ID/close?key=YOUR_MIND_KEY
open https://synapse.schaefer.zone/ssh/endpoints</code></pre>
<p class="muted">Note: <code>POST /ssh/new</code> and <code>POST /ssh/:id/exec</code> require a JSON body (privateKey, command) — they cannot be replaced with GET. Use curl/fetch for those.</p>
</div>

<h2>All Valid Endpoints</h2>
<table>
  <tr><th>Method</th><th>Path</th><th>open-tool URL</th><th>Description</th></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/ssh/new</code></td><td>— (needs JSON body)</td><td>Create new SSH session</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/ssh/:id/exec</code></td><td>— (needs JSON body)</td><td>Execute command</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/ssh/:id/output</code></td><td><code>/ssh/:id/output?key=...</code></td><td>Poll command output</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/ssh/sessions</code></td><td><code>/ssh/sessions?key=...</code></td><td>List active sessions</td></tr>
  <tr><td><span class="method DELETE">DELETE</span></td><td><code>/ssh/:id</code></td><td>—</td><td>Close session</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/ssh/:id/close</code></td><td><code>/ssh/:id/close?key=...</code></td><td>Close session via GET</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/health</code></td><td>— (no auth)</td><td>Liveness check</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/help</code></td><td>— (no auth)</td><td>Full API documentation</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/ssh/endpoints</code></td><td>— (no auth)</td><td>Machine-readable endpoint list</td></tr>
</table>

<h2>Authentication</h2>
<p>Every request (except <code>/health</code>, <code>/help</code>, <code>/ssh/endpoints</code>) requires auth:</p>
<ul>
  <li><strong>Header:</strong> <code>Authorization: Bearer YOUR_MIND_KEY</code></li>
  <li><strong>Query param:</strong> <code>?key=YOUR_MIND_KEY</code> (fallback for open-tool-only LLMs, rate-limited 60/min)</li>
</ul>
<p class="muted">Mind Key is verified against Synapse API. Get yours at <a href="https://synapse.schaefer.zone">synapse.schaefer.zone</a>.</p>

<h2>POST /ssh/new — Body Fields</h2>
<table>
  <tr><th>Field</th><th>Type</th><th>Required</th><th>Description</th></tr>
  <tr><td><code>host</code></td><td>string</td><td>✅</td><td>Hostname or IP</td></tr>
  <tr><td><code>port</code></td><td>number</td><td>❌ (default 22)</td><td>SSH port</td></tr>
  <tr><td><code>username</code></td><td>string</td><td>✅</td><td>SSH username</td></tr>
  <tr><td><code>privateKey</code></td><td>string</td><td>✅*</td><td><strong>RAW PEM</strong> private key (real newlines)</td></tr>
  <tr><td><code>password</code></td><td>string</td><td>✅*</td><td>Password auth (alternative to privateKey)</td></tr>
</table>
<p class="muted">* Provide either <code>privateKey</code> OR <code>password</code>.</p>

<h2>Common Errors</h2>
<div class="critical"><strong>"Cannot parse privateKey: Unsupported key format"</strong><br>
You sent <code>privateKey</code> as base64. Send it as <strong>RAW PEM string with real newlines</strong>.</div>
<div class="critical"><strong>"All configured authentication methods failed"</strong><br>
Your <code>privateKey</code> is malformed or wrong. Make sure newlines are real (<code>\\n</code> in JSON, not double-escaped).</div>
<div class="critical"><strong>"session_not_found"</strong><br>
Session ID is wrong or session already closed (30 min idle timeout).</div>

<h2>Typical Workflow</h2>
<ol>
  <li><code>POST /ssh/new</code> with <code>privateKey</code> (raw PEM) → get <code>session_id</code></li>
  <li><code>POST /ssh/SESSION_ID/exec</code> <code>{"command":"..."}</code> → start command</li>
  <li><code>sleep 3; GET /ssh/SESSION_ID/output</code> → get output</li>
  <li>Repeat 2-3 for more commands on same session</li>
  <li><code>DELETE /ssh/SESSION_ID</code> or <code>GET /ssh/SESSION_ID/close</code> → cleanup</li>
</ol>

<div class="ok">
<strong>💡 Tips:</strong>
<ul>
  <li>Reuse the same session for multiple commands. Don't create a new session per command.</li>
  <li>Sessions auto-close after 30 min idle.</li>
  <li><code>?key=</code> works on ALL endpoints — even the existing GET ones.</li>
</ul>
</div>

<hr>
<p class="muted">🔧 SSH Proxy API · Built by Super Z (Z.ai) for Michael Schäfer · 2026</p>
</body></html>`);
});

// ===== /help Route - Self-Documenting API for LLMs =====
// Returns full API documentation in HTML, plain text, or JSON format
app.get('/help', async (req, reply) => {
  const docs = {
    service: 'SSH Proxy API',
    version: '1.1.0',
    description: 'Persistent SSH sessions for LLMs. No more paramiko reinstalls.',
    base_url: 'https://synapse.schaefer.zone (via Synapse gateway)',
    auth: {
      type: 'Bearer',
      token: 'Mind Key (verified against Synapse API)',
      header: 'Authorization: Bearer <MIND_KEY>',
      query_param: '?key=MIND_KEY (fallback for open-tool-only LLMs, rate-limited 60/min)'
    },
    important_notes: [
      'privateKey must be RAW PEM STRING with real newlines (NOT base64-encoded, NOT \\\\n-escaped)',
      'Sessions auto-close after 30 min idle',
      'Output is buffered - poll /ssh/:id/output 2-3s after exec',
      'All routes (except /health and /help) require Authorization header',
      'Query-param auth: add ?key=MIND_KEY to any URL if you cannot set headers (e.g. DeepSeek open tool)'
    ],
    endpoints: [
      {
        method: 'POST',
        path: '/ssh/new',
        description: 'Create new SSH session',
        body: {
          host: 'string (required) - hostname or IP',
          port: 'number (default 22) - SSH port',
          username: 'string (required) - SSH user',
          privateKey: 'string (required) - RAW PEM private key with real newlines'
        },
        response: { status: 'connected', session_id: 'UUID', host: 'string', username: 'string' },
        example_curl: 'curl -X POST -H "Authorization: Bearer $MIND_KEY" -H "Content-Type: application/json" -d "$(python3 -c \'import json; print(json.dumps({"host":"vps1.schaefer.zone","port":22,"username":"root","privateKey":open("/path/to/key").read()}))\' )" https://synapse.schaefer.zone/ssh/new'
      },
      {
        method: 'POST',
        path: '/ssh/:id/exec',
        description: 'Execute command on active session',
        body: { command: 'string (required) - bash command', timeout: 'number (optional, default 30) - timeout in seconds' },
        response: { status: 'executing', session_id: 'UUID' },
        example_curl: 'curl -X POST -H "Authorization: Bearer $MIND_KEY" -H "Content-Type: application/json" -d \'{"command":"hostname; whoami"}\' https://synapse.schaefer.zone/ssh/SESSION_ID/exec'
      },
      {
        method: 'GET',
        path: '/ssh/:id/output',
        description: 'Poll command output (call 2-3s after exec)',
        response: { session_id: 'UUID', output: 'string (stdout+stderr)', exit_code: 'null if running, else number', running: 'boolean' },
        example_curl: 'sleep 3 && curl -H "Authorization: Bearer $MIND_KEY" https://synapse.schaefer.zone/ssh/SESSION_ID/output'
      },
      {
        method: 'GET',
        path: '/ssh/sessions',
        description: 'List all active sessions for this Mind Key',
        response: { sessions: 'array', count: 'number' },
        example_curl: 'curl -H "Authorization: Bearer $MIND_KEY" https://synapse.schaefer.zone/ssh/sessions'
      },
      {
        method: 'DELETE',
        path: '/ssh/:id',
        description: 'Close SSH session and free resources',
        response: { status: 'closed', session_id: 'UUID' },
        example_curl: 'curl -X DELETE -H "Authorization: Bearer $MIND_KEY" https://synapse.schaefer.zone/ssh/SESSION_ID'
      },
      {
        method: 'GET',
        path: '/ssh/:id/close?key=...',
        description: 'Close session via GET (alternative to DELETE /ssh/:id)',
        example_curl: 'curl "https://synapse.schaefer.zone/ssh/SESSION_ID/close?key=$MIND_KEY"'
      },
      {
        method: 'GET',
        path: '/health',
        description: 'Liveness check (no auth required)',
        response: { status: 'ok' }
      },
      {
        method: 'GET',
        path: '/help',
        description: 'This documentation (no auth required)',
        formats: '?format=text or ?format=json for machine-readable, default HTML'
      }
    ],
    common_errors: {
      'Cannot parse privateKey: Unsupported key format': 'You sent privateKey as base64. Send it as RAW PEM string.',
      'All configured authentication methods failed': 'Your privateKey is malformed or wrong. Make sure newlines are real (\\\\n in JSON, not double-escaped).',
      'session_not_found': 'Session ID is wrong or session already closed (30 min idle timeout).',
      'invalid_token': 'Mind Key not provided or invalid. Check Authorization header.'
    },
    typical_workflow: [
      '1. POST /ssh/new with privateKey (raw PEM) -> get session_id',
      '2. POST /ssh/SESSION_ID/exec {"command": "..."} -> start command',
      '3. sleep 3; GET /ssh/SESSION_ID/output -> get output',
      '4. Repeat 2-3 for more commands on same session',
      '5. DELETE /ssh/SESSION_ID -> cleanup',
      '',
      'Open-tool workflow (DeepSeek etc.):',
      '1. POST /ssh/new with privateKey (needs curl/fetch - cannot use open tool)',
      '2. GET /ssh/SESSION_ID/output?key=MIND_KEY → poll output',
      '3. GET /ssh/SESSION_ID/close?key=MIND_KEY → cleanup'
    ]
  };

  // JSON format
  if (req.query.format === 'json') {
    return reply.send(docs);
  }

  // Plain text format (LLM-friendly)
  if (req.query.format === 'text') {
    const text = `# SSH Proxy API - Self-Documenting Help

${docs.description}

Base URL: ${docs.base_url}
Auth: ${docs.auth.header}
      ${docs.auth.query_param}

## IMPORTANT NOTES
${docs.important_notes.map(n => '- ' + n).join('\n')}

## ENDPOINTS

${docs.endpoints.map(e => `### ${e.method} ${e.path}
${e.description}

${e.body ? 'Body:\n' + Object.entries(e.body).map(([k,v]) => `  - ${k}: ${v}`).join('\n') : ''}

${e.response ? 'Response:\n  ' + JSON.stringify(e.response) : ''}

Example:
  ${e.example_curl}
`).join('\n')}

## COMMON ERRORS
${Object.entries(docs.common_errors).map(([k,v]) => `- "${k}": ${v}`).join('\n')}

## TYPICAL WORKFLOW
${docs.typical_workflow.join('\n')}
`;
    return reply.type('text/plain').send(text);
  }

  // Default: HTML version
  reply.type('text/html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SSH Proxy API · Help</title>
<style>
  :root { --bg:#0a0c10; --fg:#e6e9ef; --muted:#8b94a3; --acc:#7c9cff; --acc2:#4ade80; --warn:#fbbf24; --err:#f87171; --code:#141923; }
  * { box-sizing: border-box; }
  body { background: var(--bg); color: var(--fg); font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 1000px; margin: 0 auto; padding: 40px 20px; }
  h1 { font-size: 2rem; margin: 0 0 8px; }
  h2 { font-size: 1.3rem; margin: 32px 0 12px; color: var(--acc); border-bottom: 1px solid #232834; padding-bottom: 6px; }
  h3 { font-size: 1rem; margin: 24px 0 8px; color: var(--fg); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  code { background: var(--code); padding: 2px 6px; border-radius: 4px; color: #d6deeb; font-size: 0.92em; }
  pre { background: var(--code); padding: 16px; border-radius: 8px; overflow-x: auto; border: 1px solid #232834; }
  pre code { background: transparent; padding: 0; }
  .warn { border-left: 4px solid var(--warn); padding: 12px 16px; background: rgba(251,191,36,0.08); border-radius: 0 8px 8px 0; margin: 16px 0; }
  .ok { border-left: 4px solid var(--acc2); padding: 12px 16px; background: rgba(74,222,128,0.08); border-radius: 0 8px 8px 0; margin: 16px 0; }
  .err { border-left: 4px solid var(--err); padding: 12px 16px; background: rgba(248,113,113,0.08); border-radius: 0 8px 8px 0; margin: 16px 0; }
  table { width: 100%; border-collapse: collapse; margin: 12px 0; }
  th, td { padding: 8px 12px; text-align: left; border-bottom: 1px solid #1f242f; }
  th { color: var(--muted); font-weight: 600; font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.05em; }
  .method { display: inline-block; min-width: 56px; padding: 2px 8px; border-radius: 4px; font-size: 0.8em; font-weight: 600; text-align: center; }
  .GET { background: #1f3a2a; color: #6ee787; }
  .POST { background: #3a2f1f; color: #ffb45c; }
  .DELETE { background: #3a1a1a; color: #f87171; }
  .muted { color: var(--muted); }
  a { color: var(--acc); }
</style>
</head>
<body>

<h1>🔧 SSH Proxy API</h1>
<p class="muted">Persistent SSH sessions for LLMs. No more paramiko reinstalls.</p>

<div class="critical">
<strong>⚠️ Do NOT guess endpoint paths.</strong> Only the paths listed below exist.
If you get a 404, call <code>GET /ssh/endpoints</code> to see all valid paths.
</div>

<div class="warn">
<strong>⚠️ Important:</strong> <code>privateKey</code> must be a <strong>RAW PEM string with real newlines</strong>.
Not base64-encoded, not <code>\\n</code>-escaped. Use <code>json.dumps()</code> in Python to properly serialize.
</div>

<h2>Quick Start (3 Steps)</h2>

<h3>1. Create Session</h3>
<pre><code>curl -X POST -H "Authorization: Bearer $MIND_KEY" \\
  -H "Content-Type: application/json" \\
  -d "$(python3 -c 'import json; print(json.dumps({"host":"vps1.schaefer.zone","port":22,"username":"root","privateKey":open("/path/to/key").read()}))')" \\
  https://synapse.schaefer.zone/ssh/new

# Response: {"status":"connected","session_id":"UUID","host":"...","username":"..."}</code></pre>

<h3>2. Execute Commands</h3>
<pre><code>curl -X POST -H "Authorization: Bearer $MIND_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"command":"hostname; whoami; ls -la /root"}' \\
  https://synapse.schaefer.zone/ssh/SESSION_ID/exec

# Wait 2-3 seconds, then poll output:
sleep 3
curl -H "Authorization: Bearer $MIND_KEY" \\
  https://synapse.schaefer.zone/ssh/SESSION_ID/output</code></pre>

<h3>3. Close Session</h3>
<pre><code>curl -X DELETE -H "Authorization: Bearer $MIND_KEY" \\
  https://synapse.schaefer.zone/ssh/SESSION_ID</code></pre>

<h2>API Endpoints</h2>
<table>
  <tr><th>Method</th><th>Path</th><th>Description</th></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/ssh/new</code></td><td>Create new SSH session</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/ssh/:id/exec</code></td><td>Execute command</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/ssh/:id/output</code></td><td>Poll output (after 2-3s)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/ssh/sessions</code></td><td>List active sessions</td></tr>
  <tr><td><span class="method DELETE">DELETE</span></td><td><code>/ssh/:id</code></td><td>Close session</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/ssh/:id/close?key=...</code></td><td>Close session via GET (DeepSeek etc.)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/health</code></td><td>Liveness check (no auth)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/help</code></td><td>This page (no auth)</td></tr>
</table>

<h2>Authentication</h2>
<p>Every request (except <code>/health</code> and <code>/help</code>) requires:</p>
<pre><code>Authorization: Bearer &lt;MIND_KEY&gt;</code></pre>
<p>Or use query param: <code>?key=YOUR_MIND_KEY</code> (fallback for open-tool-only LLMs, rate-limited 60/min)</p>
<p class="muted">Mind Key is verified against Synapse API. Get yours at <a href="https://synapse.schaefer.zone">synapse.schaefer.zone</a>.</p>

<h2>POST /ssh/new - Body</h2>
<table>
  <tr><th>Field</th><th>Type</th><th>Required</th><th>Description</th></tr>
  <tr><td><code>host</code></td><td>string</td><td>✅</td><td>Hostname or IP</td></tr>
  <tr><td><code>port</code></td><td>number</td><td>❌ (default 22)</td><td>SSH port</td></tr>
  <tr><td><code>username</code></td><td>string</td><td>✅</td><td>SSH username</td></tr>
  <tr><td><code>privateKey</code></td><td>string</td><td>✅</td><td><strong>RAW PEM</strong> private key (with real newlines)</td></tr>
</table>

<h2>Common Errors</h2>
<div class="err">
<strong>"Cannot parse privateKey: Unsupported key format"</strong><br>
You sent <code>privateKey</code> as base64. Send it as <strong>RAW PEM string</strong>.
</div>
<div class="err">
<strong>"All configured authentication methods failed"</strong><br>
Your <code>privateKey</code> is malformed or wrong. Make sure newlines are real.
</div>
<div class="err">
<strong>"session_not_found"</strong><br>
Session ID is wrong or session already closed (30 min idle timeout).
</div>

<h2>Typical Workflow</h2>
<ol>
  <li><code>POST /ssh/new</code> with <code>privateKey</code> (raw PEM) → get <code>session_id</code></li>
  <li><code>POST /ssh/SESSION_ID/exec</code> <code>{"command":"..."}</code> → start command</li>
  <li><code>sleep 3; GET /ssh/SESSION_ID/output</code> → get output</li>
  <li>Repeat 2-3 for more commands on same session</li>
  <li><code>DELETE /ssh/SESSION_ID</code> → cleanup</li>
</ol>

<div class="ok">
<strong>💡 Tip:</strong> Reuse the same session for multiple commands. Don't create a new session per command.
</div>

<h2>🔧 Limited HTTP Tools (DeepSeek etc.)</h2>
<p>If your tool can only open URLs, add <code>?key=YOUR_MIND_KEY</code> to authenticate.</p>
<pre><code>open https://synapse.schaefer.zone/ssh/sessions?key=YOUR_MIND_KEY
open https://synapse.schaefer.zone/ssh/SESSION_ID/output?key=YOUR_MIND_KEY
open https://synapse.schaefer.zone/ssh/SESSION_ID/close?key=YOUR_MIND_KEY
open https://synapse.schaefer.zone/ssh/endpoints</code></pre>
<p class="muted">Note: POST /ssh/new and POST /ssh/:id/exec need a JSON body — use curl for those.</p>

<h2>Alternative Formats</h2>
<p>This help page is also available as:</p>
<ul>
  <li><a href="/help?format=text"><code>/help?format=text</code></a> - Plain text (LLM-friendly)</li>
  <li><a href="/help?format=json"><code>/help?format=json</code></a> - JSON (machine-readable)</li>
</ul>

<p class="muted" style="margin-top: 60px; padding-top: 20px; border-top: 1px solid #232834;">
🔧 SSH Proxy API · Built by Super Z (Z.ai) for Michael Schäfer · 2026
</p>

</body>
</html>`);
});

// ===== Endpoint Discovery =====
const SSH_ENDPOINTS = {
  service: 'SSH Proxy API',
  version: '1.1.0',
  base_url: 'https://synapse.schaefer.zone (via Synapse gateway)',
  auth_method: 'Authorization: Bearer YOUR_MIND_KEY OR ?key=YOUR_MIND_KEY',
  warning: 'ONLY the endpoints listed below exist. All other paths return 404. Do NOT guess or invent paths.',
  endpoints: [
    { method: 'POST', path: '/ssh/new', description: 'Create new SSH session (JSON body: {host, username, privateKey})', open_tool: false },
    { method: 'POST', path: '/ssh/:id/exec', description: 'Execute command (JSON body: {command, timeout?})', open_tool: false },
    { method: 'GET', path: '/ssh/:id/output', description: 'Poll command output (?key= for auth)', open_tool: true, open_url: '/ssh/SESSION_ID/output?key=YOUR_MIND_KEY' },
    { method: 'GET', path: '/ssh/sessions', description: 'List active sessions (?key= for auth)', open_tool: true, open_url: '/ssh/sessions?key=YOUR_MIND_KEY' },
    { method: 'DELETE', path: '/ssh/:id', description: 'Close SSH session', open_tool: false },
    { method: 'GET', path: '/ssh/:id/close', description: 'Close session via GET (?key= for auth)', open_tool: true, open_url: '/ssh/SESSION_ID/close?key=YOUR_MIND_KEY' },
    { method: 'GET', path: '/health', description: 'Liveness check (no auth)', open_tool: true, open_url: '/health' },
    { method: 'GET', path: '/help', description: 'Full API documentation (no auth)', open_tool: true, open_url: '/help' },
    { method: 'GET', path: '/ssh/endpoints', description: 'This endpoint list (no auth)', open_tool: true, open_url: '/ssh/endpoints' },
  ],
  non_existent_paths: [
    '/ssh/list, /ssh/create, /ssh/connect, /ssh/status',
    '/ssh/:id/status, /ssh/:id/info, /ssh/:id/result',
    '/ssh/health, /ssh/ping, /ssh/version',
    '/api/ssh/*, /v1/ssh/* (no versioned paths)',
  ],
};

app.get('/ssh/endpoints', async (req, reply) => {
  if (req.query?.format === 'text') {
    const lines = [
      '# SSH Proxy API - Valid Endpoints', '',
      'WARNING: ONLY these endpoints exist. All other paths return 404.',
      'Auth: Authorization: Bearer YOUR_MIND_KEY OR ?key=YOUR_MIND_KEY', '',
    ];
    for (const ep of SSH_ENDPOINTS.endpoints) {
      const flag = ep.open_tool ? '[open-tool OK]' : '[needs curl]';
      lines.push(`  ${ep.method.padEnd(7)} ${ep.path.padEnd(25)} ${flag.padEnd(17)} ${ep.description}`);
    }
    lines.push('', ...SSH_ENDPOINTS.non_existent_paths.map(l => '  ' + l));
    return reply.type('text/plain').send(lines.join('\n'));
  }
  return reply.send(SSH_ENDPOINTS);
});

// ===== 404 Catch-All =====
app.setNotFoundHandler((req, reply) => {
  const path = req.url;
  reply.code(404).send({
    error: 'not_found',
    path,
    message: `The endpoint ${path} does not exist. Do NOT guess paths.`,
    hint: 'Call GET /ssh/endpoints to see ALL valid endpoints, or GET /help for full documentation.',
    auth: 'Use ?key=YOUR_MIND_KEY or Authorization: Bearer YOUR_MIND_KEY',
    quick_start: {
      sessions: '/ssh/sessions?key=YOUR_MIND_KEY',
      output: '/ssh/SESSION_ID/output?key=YOUR_MIND_KEY',
      close: '/ssh/SESSION_ID/close?key=YOUR_MIND_KEY',
      endpoints: '/ssh/endpoints',
    },
  });
});

app.listen({ host: HOST, port: PORT }).then(() => {
  app.log.info(`🔧 SSH Proxy listening on ${HOST}:${PORT}`);
}).catch(err => {
  app.log.error({ err }, 'failed to start');
  process.exit(1);
});
