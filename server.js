import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import { Client } from 'ssh2';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// ============================================================================
// Configuration
// ============================================================================

const PORT = parseInt(process.env.PORT || '12900', 10);
const HOST = process.env.HOST || '0.0.0.0';

// Local API key — enables STANDALONE MODE (no Synapse dependency).
// If set, requests with this key bypass Synapse verification entirely.
// If unset, ALL auth goes through Synapse (legacy behaviour, breaks when Synapse is down).
const LOCAL_API_KEY = process.env.SSH_PROXY_API_KEY || null;

// Synapse verification endpoint (used as fallback when key is not the local API key)
const SYNAPSE_AUTH_URL = process.env.SYNAPSE_AUTH_URL || 'https://synapse.schaefer.zone/memory/stats';
const SYNAPSE_AUTH_TIMEOUT_MS = parseInt(process.env.SYNAPSE_AUTH_TIMEOUT_MS || '5000', 10);

// Session idle timeout — how long an SSH session stays alive without any
// activity (exec calls, output polling, etc). Default 4 hours (14400000 ms)
// is tuned for interactive work sessions; the previous 30 min default was
// too aggressive and sessions dropped mid-task. Override with
// SESSION_IDLE_TIMEOUT_MS env var (in milliseconds).
const SESSION_IDLE_TIMEOUT_MS = parseInt(
  process.env.SESSION_IDLE_TIMEOUT_MS || String(4 * 60 * 60 * 1000),
  10
);

const VERSION = '1.5.0';

// ============================================================================
// App Setup
// ============================================================================

const LOG_LEVEL = process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'warn' : 'info');
const app = Fastify({ logger: { level: LOG_LEVEL } });
app.register(formbody);

// ============================================================================
// State
// ============================================================================

// Session store: session_id → { client, output, lastActivity, created, activeExecs, target? }
const sessions = new Map();

// Exec store: exec_id → { session_id, command, output, status, exitCode, startedAt, completedAt, timedOut }
const execs = new Map();

// STABILITY: Exec cleanup with reasonable limits.
// SSH sessions support MULTIPLE concurrent execs (each via a separate SSH
// channel). The old `sess.busy` flag was an artificial limitation that
// blocked parallel execs — forcing users to create separate SSH sessions
// for each concurrent command. This caused "session_busy" 409 errors and
// excessive SSH connection overhead under load.
//
// Cleanup strategy:
//   - Completed execs: kept for 10 min (clients can poll results)
//   - Stuck/hung execs (no 'close' event): cleaned after 15 min
//   - Exec output: truncated to 1MB to prevent memory bloat
const EXEC_COMPLETED_TTL_MS = 10 * 60 * 1000;   // 10 min after completion
const EXEC_STUCK_TIMEOUT_MS = 15 * 60 * 1000;    // 15 min max for stuck execs
// Output limit: 50MB default — generous enough for `cat log.txt` on most
// log files, but prevents OOM from runaway commands (yes, /dev/urandom, etc).
// Configurable per-request via ?max_output= or POST body {max_output: N}.
// When the limit is hit, the output is NOT modified — a `truncated: true`
// flag is set on the exec record and returned in the poll response, so the
// caller knows the output was cut short without any injected text corrupting
// the actual command output.
const EXEC_OUTPUT_DEFAULT_MAX_BYTES = 50 * 1024 * 1024;  // 50MB
const EXEC_OUTPUT_ABSOLUTE_MAX_BYTES = 200 * 1024 * 1024; // 200MB hard cap

// Cleanup old/stuck exec results — runs every 120s
setInterval(() => {
  const now = Date.now();
  let removed = 0;
  for (const [execId, exec] of execs) {
    // 1. Completed execs: remove after EXEC_COMPLETED_TTL_MS
    if (exec.completedAt && now - exec.completedAt > EXEC_COMPLETED_TTL_MS) {
      execs.delete(execId);
      removed++;
      continue;
    }
    // 2. Stuck/hung execs (no completedAt): remove after EXEC_STUCK_TIMEOUT_MS
    if (!exec.completedAt && now - exec.startedAt > EXEC_STUCK_TIMEOUT_MS) {
      exec.status = 'timeout';
      exec.exitCode = -1;
      exec.timedOut = true;
      exec.completedAt = now;
      exec.output = exec.output || '(no output — exec was stuck and cleaned up)';
      // Decrement the session's active exec count
      const sess = sessions.get(exec.session_id);
      if (sess && sess.activeExecs > 0) sess.activeExecs--;
      execs.delete(execId);
      removed++;
      app.log.warn({ execId, sessionId: exec.session_id, ageMs: now - exec.startedAt }, 'cleaned up stuck exec');
    }
  }
  if (removed > 0) {
    app.log.info({ removed, remaining: execs.size }, 'exec cleanup: removed stale execs');
  }
}, 120_000);

// Cleanup idle sessions — also cleans up their execs. Default 4h idle
// timeout is configurable via SESSION_IDLE_TIMEOUT_MS env var.
setInterval(() => {
  const now = Date.now();
  for (const [id, sess] of sessions) {
    if (now - sess.lastActivity > SESSION_IDLE_TIMEOUT_MS) {
      let execsRemoved = 0;
      for (const [execId, exec] of execs) {
        if (exec.session_id === id) {
          execs.delete(execId);
          execsRemoved++;
        }
      }
      try { sess.client.end(); } catch {}
      sessions.delete(id);
      app.log.info({ sessionId: id, execsRemoved }, 'cleaned up idle session + its execs');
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

// ============================================================================
// Helpers
// ============================================================================

/** Constant-time string comparison to prevent timing attacks on API keys. */
function safeEqual(a, b) {
  const aBuf = Buffer.from(String(a));
  const bBuf = Buffer.from(String(b));
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

// ============================================================================
// SSH Target Storage (pre-registered credentials, kept out of request bodies)
// ============================================================================

const TARGETS_FILE = process.env.SSH_TARGETS_FILE || '/app/data/ssh_targets.json';
let targetsCache = null;

function loadTargets() {
  try {
    if (!fs.existsSync(TARGETS_FILE)) {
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

/** Strip credentials from a target for safe API response. */
function publicTargetView(name, t) {
  return {
    name,
    host: t.host,
    port: t.port,
    username: t.username,
    auth_method: t.privateKey ? 'privateKey' : (t.password ? 'password' : 'none'),
    created_at: t.created_at,
    updated_at: t.updated_at,
  };
}

// ============================================================================
// Auth Middleware
// ============================================================================
// Auth order:
//   1. Extract key from Authorization: Bearer <KEY> header (preferred)
//   2. Fallback: ?key=<KEY> query parameter (rate-limited, for open-tool-only LLMs)
//   3. If SSH_PROXY_API_KEY is set and key matches it  → accept (standalone mode)
//   4. Otherwise, verify key against Synapse /memory/stats
//   5. If Synapse is unreachable (network error) → reject unless local key matched
//   6. If Synapse returns 401/403 → reject (key invalid)
// ============================================================================

async function authMindKey(req, reply) {
  let providedKey = null;

  // 1. Authorization header (preferred)
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (m) providedKey = m[1];

  // 2. Query parameter fallback
  if (!providedKey && req.query?.key) {
    const ip = req.ip || 'unknown';
    if (!checkQpRateLimit(ip)) {
      reply.code(429).send({ error: 'rate_limited', message: 'Too many requests with query-param auth.' });
      return false;
    }
    providedKey = req.query.key;
  }

  if (!providedKey) {
    reply.code(401).send({
      error: 'unauthorized',
      message: 'Use Authorization header (Bearer <KEY>) or ?key=<KEY>',
    });
    return false;
  }

  // 3. Local API key (standalone mode — no Synapse call needed)
  if (LOCAL_API_KEY && safeEqual(providedKey, LOCAL_API_KEY)) {
    req.authMode = 'local';
    return true;
  }

  // 4. Mind-Key verification against Synapse
  try {
    const res = await fetch(SYNAPSE_AUTH_URL, {
      headers: { 'Authorization': `Bearer ${providedKey}` },
      signal: AbortSignal.timeout(SYNAPSE_AUTH_TIMEOUT_MS),
    });
    if (res.ok) {
      req.authMode = 'synapse';
      return true;
    }
    if (res.status === 401 || res.status === 403) {
      // Key explicitly rejected by Synapse
      reply.code(401).send({
        error: 'invalid_mind_key',
        message: LOCAL_API_KEY
          ? 'Key is neither the configured local API key nor a valid Mind Key.'
          : 'Mind Key rejected by Synapse.',
      });
      return false;
    }
    // 5xx etc. — Synapse is having issues, fall through to fallback
    app.log.warn({ status: res.status }, 'Synapse returned non-OK, non-401 status; trying fallback');
  } catch (e) {
    // Network error — Synapse unreachable
    app.log.warn({ err: e.message }, 'Synapse auth unreachable');
  }

  // 5. Fallback when Synapse is unreachable
  if (LOCAL_API_KEY) {
    // We already checked local key in step 3 and it didn't match.
    reply.code(401).send({
      error: 'invalid_key',
      message: 'Synapse is unreachable and the provided key does not match the configured local API key.',
      synapse_unreachable: true,
    });
  } else {
    reply.code(503).send({
      error: 'auth_unavailable',
      message: 'Synapse is unreachable and no local API key is configured (set SSH_PROXY_API_KEY to enable standalone mode).',
      hint: 'Set SSH_PROXY_API_KEY env var to allow auth without Synapse.',
    });
  }
  return false;
}

// ============================================================================
// Route Handlers
// ============================================================================

// POST /new  (alias: POST /ssh/new)
// GET /new   (alias: GET /ssh/new) — GET alternative for open-tool-only LLMs
// Create new SSH session with explicit credentials (privateKey or password).
// Supports both JSON body (POST) and query params (GET).
async function handleNew(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  // Read from body (POST) or query (GET) — unified parameter source
  const source = req.body || {};
  const q = req.query || {};
  const host = source.host || q.host;
  const port = source.port || q.port || 22;
  const username = source.username || q.username;
  const privateKey = source.privateKey || q.privateKey;
  const password = source.password || q.password;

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
      activeExecs: 0,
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
}

// POST /:id/exec  (alias: POST /ssh/:id/exec)
// GET /:id/exec   (alias: GET /ssh/:id/exec) — GET alternative for open-tool-only LLMs
// Start an async command. Returns immediately with exec_id.
// Supports both JSON body (POST: {command, timeout?}) and query params (GET: ?command=...&timeout=...).
async function handleExec(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  // PARALLEL EXEC SUPPORT (2026-07-02):
  // SSH sessions support multiple concurrent execs via separate channels.
  // The old `sess.busy` flag blocked parallel execs with a 409 "session_busy"
  // error, forcing users to create separate SSH sessions for each concurrent
  // command. This caused massive overhead under load (25+ execs = 25+ SSH
  // connections) and made the proxy appear "overloaded".
  //
  // Now: no busy check. Multiple execs can run in parallel on the same session.
  // Each exec gets its own output buffer (execRecord.output) — no interleaving.
  // The session's `sess.output` (for GET /:id/output) is no longer written to
  // by individual execs; use GET /:id/exec/:execId for per-exec output instead.

  // Read from body (POST) or query (GET) — unified parameter source
  const source = req.body || {};
  const q = req.query || {};
  const command = source.command || q.command;
  if (!command) return reply.code(400).send({ error: 'missing_command' });

  const timeout = parseInt(source.timeout || q.timeout || '300', 10); // default 5min
  // Output limit: configurable per-request. Default 50MB, hard cap 200MB.
  // Allows `cat large_log.txt` to work, but prevents OOM from runaway commands.
  let maxOutputBytes = EXEC_OUTPUT_DEFAULT_MAX_BYTES;
  if (source.max_output || q.max_output) {
    const requested = parseInt(source.max_output || q.max_output, 10);
    if (!Number.isNaN(requested) && requested > 0) {
      maxOutputBytes = Math.min(requested, EXEC_OUTPUT_ABSOLUTE_MAX_BYTES);
    }
  }
  const execId = crypto.randomUUID();

  const execRecord = {
    exec_id: execId,
    session_id: id,
    command,
    output: '',
    outputBytes: 0,       // total bytes received (may exceed maxOutputBytes)
    truncated: false,     // set to true when output exceeds maxOutputBytes
    maxOutputBytes,       // stored for the poll response
    status: 'running',
    exitCode: null,
    startedAt: Date.now(),
    completedAt: null,
    timedOut: false,
  };
  execs.set(execId, execRecord);

  // Track active execs per session (for monitoring, NOT for blocking)
  sess.activeExecs = (sess.activeExecs || 0) + 1;
  sess.lastActivity = Date.now();

  const timer = setTimeout(() => {
    execRecord.status = 'completed';
    execRecord.exitCode = -1;
    execRecord.timedOut = true;
    execRecord.completedAt = Date.now();
    if (sess.activeExecs > 0) sess.activeExecs--;
    app.log.info({ execId, sessionId: id }, 'exec timed out');
  }, timeout * 1000);

  sess.client.exec(command, (err, stream) => {
    if (err) {
      clearTimeout(timer);
      execRecord.status = 'failed';
      execRecord.output = err.message;
      execRecord.completedAt = Date.now();
      if (sess.activeExecs > 0) sess.activeExecs--;
      app.log.error({ execId, err: err.message }, 'exec failed');
      return;
    }

    // Output handler: append to execRecord.output until maxOutputBytes is
    // reached. After that, stop appending but keep counting bytes
    // (outputBytes tracks the TRUE total). The `truncated` flag is set
    // so the poll response can indicate it — WITHOUT injecting any text
    // into the output itself (which would corrupt structured output like
    // JSON, CSV, or log lines).
    const appendOutput = (data) => {
      const text = data.toString();
      execRecord.outputBytes += Buffer.byteLength(data);
      if (execRecord.output.length < maxOutputBytes) {
        // Still within the limit — append the full chunk (or partial if
        // this chunk would push us over)
        const remaining = maxOutputBytes - execRecord.output.length;
        if (text.length <= remaining) {
          execRecord.output += text;
        } else {
          execRecord.output += text.slice(0, remaining);
          execRecord.truncated = true;
        }
      } else {
        // Already at limit — just mark as truncated
        execRecord.truncated = true;
      }
    };

    stream.on('data', appendOutput);
    stream.stderr.on('data', appendOutput);
    stream.on('close', (code) => {
      clearTimeout(timer);
      execRecord.status = 'completed';
      execRecord.exitCode = code;
      execRecord.completedAt = Date.now();
      if (sess.activeExecs > 0) sess.activeExecs--;
      app.log.info({ execId, sessionId: id, exitCode: code, outputBytes: execRecord.outputBytes, truncated: execRecord.truncated }, 'exec completed');
    });
  });

  return reply.send({
    status: 'running',
    exec_id: execId,
    session_id: id,
    command,
    message: `Poll GET /${id}/exec/${execId} for results`,
  });
}

// GET /:id/exec/:execId  (alias: GET /ssh/:id/exec/:execId)
// Poll exec status and output.
async function handleExecPoll(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id, execId } = req.params;
  const exec = execs.get(execId);
  if (!exec) return reply.code(404).send({ error: 'exec_not_found', message: 'Exec ID not found or expired' });
  if (exec.session_id !== id) return reply.code(404).send({ error: 'exec_not_found', message: 'Exec does not belong to this session' });

  const sess = sessions.get(id);
  if (sess) sess.lastActivity = Date.now();

  return reply.send({
    exec_id: execId,
    session_id: id,
    status: exec.status,           // running | completed | failed
    command: exec.command,
    output: exec.output,
    output_bytes: exec.outputBytes || Buffer.byteLength(exec.output),  // true total bytes received
    output_max_bytes: exec.maxOutputBytes || EXEC_OUTPUT_DEFAULT_MAX_BYTES,
    truncated: !!exec.truncated,   // true if output was cut short (see output_bytes vs output_max_bytes)
    exit_code: exec.exitCode,
    timed_out: exec.timedOut,
    started_at: exec.startedAt,
    completed_at: exec.completedAt,
    duration_ms: exec.completedAt ? exec.completedAt - exec.startedAt : Date.now() - exec.startedAt,
  });
}

// GET /:id/output  (alias: GET /ssh/:id/output)
// Get current buffered output of a session (useful for long-running commands).
async function handleOutput(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  return reply.send({
    session_id: id,
    output: sess.output,
    active_execs: sess.activeExecs || 0,
  });
}

// GET /sessions  (alias: GET /ssh/sessions)
// List all active sessions.
async function handleSessions(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const list = [];
  for (const [id, sess] of sessions) {
    list.push({
      session_id: id,
      active_execs: sess.activeExecs || 0,
      created: sess.created,
      last_activity: sess.lastActivity,
      output_length: sess.output.length,
      target: sess.target || null,
    });
  }
  return reply.send({ sessions: list, count: list.length });
}

// Internal helper: close a session by id (no auth check).
function closeSession(id) {
  const sess = sessions.get(id);
  if (!sess) return false;
  try { sess.client.end(); } catch {}
  sessions.delete(id);
  return true;
}

// DELETE /:id  (alias: DELETE /ssh/:id)
async function handleClose(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  if (!closeSession(id)) {
    return reply.code(404).send({ error: 'session_not_found' });
  }
  return reply.send({ status: 'disconnected', session_id: id });
}

// GET /:id/close  (alias: GET /ssh/:id/close)
// GET alternative for LLMs that cannot send DELETE.
async function handleGetClose(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  if (!closeSession(id)) {
    return reply.code(404).send({ error: 'session_not_found' });
  }
  return reply.send({ status: 'disconnected', session_id: id });
}

// POST /targets       (alias: POST /ssh/targets)
// GET  /targets/create (alias: GET /ssh/targets/create) — GET alternative for open-tool-only LLMs
// Register a new SSH target (credentials stored locally).
// Supports both JSON body (POST) and query params (GET /targets/create).
async function handleTargetsCreate(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  // Read from body (POST) or query (GET) — unified parameter source
  const source = req.body || {};
  const q = req.query || {};
  const name = source.name || q.name;
  const host = source.host || q.host;
  const port = source.port || q.port || 22;
  const username = source.username || q.username;
  const privateKey = source.privateKey || q.privateKey;
  const password = source.password || q.password;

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
    message: 'Target credentials stored locally. Use POST /connect { target: "' + name + '" } to connect.',
  });
}

// GET /targets  (alias: GET /ssh/targets)
// List all registered targets (without credentials).
async function handleTargetsList(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const targets = getTargets();
  const list = Object.entries(targets).map(([name, t]) => publicTargetView(name, t));
  return reply.send({ targets: list, count: list.length });
}

// GET /targets/:name  (alias: GET /ssh/targets/:name)
async function handleTargetsGet(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const targets = getTargets();
  const t = targets[req.params.name];
  if (!t) return reply.code(404).send({ error: 'target_not_found' });
  return reply.send(publicTargetView(req.params.name, t));
}

// DELETE /targets/:name       (alias: DELETE /ssh/targets/:name)
// GET    /targets/:name/delete (alias: GET /ssh/targets/:name/delete) — GET alternative for open-tool-only LLMs
// Both methods share the same handler because :name comes from the URL path (works identically).
async function handleTargetsDelete(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const targets = getTargets();
  if (!targets[req.params.name]) {
    return reply.code(404).send({ error: 'target_not_found' });
  }
  delete targets[req.params.name];
  saveTargets(targets);

  app.log.info({ target: req.params.name }, 'SSH target deleted');
  return reply.send({ status: 'deleted', target: req.params.name });
}

// Internal helper: connect to a pre-registered target by name.
async function connectToTarget(target, reply) {
  const targets = getTargets();
  const t = targets[target];
  if (!t) {
    return reply.code(404).send({
      error: 'target_not_found',
      message: `No target named '${target}'. Register via POST /targets.`,
    });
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
      activeExecs: 0,
      target,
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
}

// POST /connect  (alias: POST /ssh/connect)
// GET  /connect  (alias: GET /ssh/connect) — GET alternative for open-tool-only LLMs
// Connect to a pre-registered target by name.
// Supports both JSON body (POST: {target:"vps1"}) and query params (GET: ?target=vps1).
async function handleConnect(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  // Read from body (POST) or query (GET) — unified parameter source
  const source = req.body || {};
  const q = req.query || {};
  const target = source.target || q.target;
  if (!target) {
    return reply.code(400).send({ error: 'missing_target', message: 'Provide target name (POST body {"target":"vps1"} or GET ?target=vps1)' });
  }
  return connectToTarget(target, reply);
}

// ============================================================================
// SFTP File Transfer (download, upload, list directory, file stats)
// ============================================================================
// Uses the ssh2 client's built-in SFTP subsystem. All operations reuse the
// existing SSH session — no new connection needed.
//
// Endpoints:
//   POST /:id/sftp/download        — Download single file (JSON: {path, encoding?})
//   GET  /:id/sftp/download        — Download via GET (?path=&encoding=&key=)
//   POST /:id/sftp/download/batch  — Download multiple files (JSON: {paths, encoding?})
//   POST /:id/sftp/upload          — Upload single file (JSON: {path, content, encoding?})
//   GET  /:id/sftp/upload          — Upload via GET (?path=&content=&encoding=&key=)
//   POST /:id/sftp/upload/batch    — Upload multiple files (JSON: {files: [{path, content, encoding?}]})
//   GET  /:id/sftp/ls              — List directory (?path=&key=)
//   GET  /:id/sftp/stat            — File metadata (?path=&key=)
//   POST /:id/sftp/mkdir           — Create directory (JSON: {path})
//   GET  /:id/sftp/mkdir           — Create directory via GET (?path=&key=)
//   POST /:id/sftp/rm              — Delete file (JSON: {path})
//   GET  /:id/sftp/rm              — Delete file via GET (?path=&key=)
//   POST /:id/sftp/rename          — Rename/move file (JSON: {oldPath, newPath})
// ============================================================================

const SFTP_MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB — generous for config files, logs, scripts

/** Get an SFTP session from an existing SSH client. Caches per session. */
async function getSftpSession(sess, sessionId) {
  if (sess._sftp && sess._sftpSessionActive) {
    return sess._sftp;
  }
  return new Promise((resolve, reject) => {
    sess.client.sftp((err, sftp) => {
      if (err) return reject(new Error(`SFTP subsystem failed: ${err.message}`));
      sess._sftp = sftp;
      sess._sftpSessionActive = true;
      // Mark SFTP session inactive when SSH client disconnects
      sftp.on('close', () => { sess._sftpSessionActive = false; });
      resolve(sftp);
    });
  });
}

// POST /:id/sftp/download + GET /:id/sftp/download
// Download a single file from the remote server.
// encoding: 'base64' (default for binary), 'text' (for text files, UTF-8 string)
async function handleSftpDownload(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  const source = req.body || {};
  const q = req.query || {};
  const filePath = source.path || q.path;
  const encoding = source.encoding || q.encoding || 'base64'; // base64 | text

  if (!filePath) return reply.code(400).send({ error: 'missing_path', message: 'Provide file path via POST {path} or GET ?path=' });

  sess.lastActivity = Date.now();

  try {
    const sftp = await getSftpSession(sess, id);

    // Get file stats first (check size)
    const stat = await new Promise((resolve, reject) => {
      sftp.stat(filePath, (err, stats) => { if (err) reject(err); else resolve(stats); });
    });

    if (stat.size > SFTP_MAX_FILE_SIZE) {
      return reply.code(413).send({
        error: 'file_too_large',
        message: `File is ${Math.round(stat.size / 1024 / 1024)}MB — exceeds ${Math.round(SFTP_MAX_FILE_SIZE / 1024 / 1024)}MB limit. Use exec with cat/head/tail for large files.`,
        file_size: stat.size,
        max_size: SFTP_MAX_FILE_SIZE,
      });
    }

    // Read the file
    const fileContent = await new Promise((resolve, reject) => {
      sftp.readFile(filePath, (err, buf) => { if (err) reject(err); else resolve(buf); });
    });

    const result = {
      status: 'downloaded',
      path: filePath,
      size: fileContent.length,
      encoding,
      modified: stat.modifyTime,
      mode: stat.mode,
    };

    if (encoding === 'text') {
      result.content = fileContent.toString('utf-8');
    } else {
      result.content = fileContent.toString('base64');
    }

    return reply.send(result);
  } catch (e) {
    return reply.code(500).send({ error: 'sftp_download_failed', message: e.message, path: filePath });
  }
}

// POST /:id/sftp/download/batch
// Download multiple files in one request.
async function handleSftpDownloadBatch(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  const body = req.body || {};
  const paths = body.paths;
  const encoding = body.encoding || 'base64';

  if (!paths || !Array.isArray(paths) || paths.length === 0) {
    return reply.code(400).send({ error: 'missing_paths', message: 'Provide array of paths: {paths: ["file1", "file2"]}' });
  }
  if (paths.length > 20) {
    return reply.code(400).send({ error: 'too_many_files', message: `Maximum 20 files per batch request. Got ${paths.length}.` });
  }

  sess.lastActivity = Date.now();

  try {
    const sftp = await getSftpSession(sess, id);
    const files = [];

    for (const filePath of paths) {
      try {
        const stat = await new Promise((resolve, reject) => {
          sftp.stat(filePath, (err, stats) => { if (err) reject(err); else resolve(stats); });
        });

        if (stat.size > SFTP_MAX_FILE_SIZE) {
          files.push({ path: filePath, status: 'skipped', error: `File too large (${Math.round(stat.size / 1024 / 1024)}MB)` });
          continue;
        }

        const fileContent = await new Promise((resolve, reject) => {
          sftp.readFile(filePath, (err, buf) => { if (err) reject(err); else resolve(buf); });
        });

        const entry = {
          path: filePath,
          status: 'downloaded',
          size: fileContent.length,
          encoding,
          modified: stat.modifyTime,
        };
        if (encoding === 'text') {
          entry.content = fileContent.toString('utf-8');
        } else {
          entry.content = fileContent.toString('base64');
        }
        files.push(entry);
      } catch (e) {
        files.push({ path: filePath, status: 'error', error: e.message });
      }
    }

    return reply.send({ status: 'batch_download_complete', files, count: files.length, encoding });
  } catch (e) {
    return reply.code(500).send({ error: 'sftp_batch_failed', message: e.message });
  }
}

// POST /:id/sftp/upload + GET /:id/sftp/upload
// Upload a single file to the remote server.
// encoding: 'base64' (default, content is base64-decoded), 'text' (content is UTF-8 string written directly)
async function handleSftpUpload(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  const source = req.body || {};
  const q = req.query || {};
  const filePath = source.path || q.path;
  const content = source.content || q.content;
  const encoding = source.encoding || q.encoding || 'base64';

  if (!filePath) return reply.code(400).send({ error: 'missing_path', message: 'Provide file path (remote path to write to)' });
  if (!content) return reply.code(400).send({ error: 'missing_content', message: 'Provide file content' });

  sess.lastActivity = Date.now();

  try {
    const sftp = await getSftpSession(sess, id);

    // Convert content to Buffer based on encoding
    let buffer;
    if (encoding === 'text') {
      buffer = Buffer.from(content, 'utf-8');
    } else {
      buffer = Buffer.from(content, 'base64');
    }

    if (buffer.length > SFTP_MAX_FILE_SIZE) {
      return reply.code(413).send({
        error: 'payload_too_large',
        message: `Upload payload is ${Math.round(buffer.length / 1024 / 1024)}MB — exceeds ${Math.round(SFTP_MAX_FILE_SIZE / 1024 / 1024)}MB limit.`,
        payload_size: buffer.length,
        max_size: SFTP_MAX_FILE_SIZE,
      });
    }

    // Write the file — create parent dirs if needed via exec
    // SFTP writeFile doesn't auto-create parent directories, so we use a helper
    const parentDir = path.dirname(filePath);
    if (parentDir !== '/' && parentDir !== '.') {
      // Ensure parent directory exists (mkdir -p equivalent)
      await new Promise((resolve) => {
        sess.client.exec(`mkdir -p "${parentDir}"`, (err, stream) => {
          if (err) { resolve(); return; }
          stream.on('close', () => resolve());
        });
      });
    }

    await new Promise((resolve, reject) => {
      sftp.writeFile(filePath, buffer, (err) => { if (err) reject(err); else resolve(); });
    });

    // Verify by reading stat
    const stat = await new Promise((resolve, reject) => {
      sftp.stat(filePath, (err, stats) => { if (err) reject(err); else resolve(stats); });
    });

    return reply.send({
      status: 'uploaded',
      path: filePath,
      size: stat.size,
      encoding,
      modified: stat.modifyTime,
      message: `File uploaded successfully to ${filePath}`,
    });
  } catch (e) {
    return reply.code(500).send({ error: 'sftp_upload_failed', message: e.message, path: filePath });
  }
}

// POST /:id/sftp/upload/batch
// Upload multiple files in one request.
async function handleSftpUploadBatch(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  const body = req.body || {};
  const files = body.files;

  if (!files || !Array.isArray(files) || files.length === 0) {
    return reply.code(400).send({ error: 'missing_files', message: 'Provide array: {files: [{path, content, encoding?}]}' });
  }
  if (files.length > 20) {
    return reply.code(400).send({ error: 'too_many_files', message: `Maximum 20 files per batch. Got ${files.length}.` });
  }

  sess.lastActivity = Date.now();

  try {
    const sftp = await getSftpSession(sess, id);
    const results = [];

    // Collect all unique parent dirs for mkdir -p
    const parentDirs = new Set();
    for (const f of files) {
      const parent = path.dirname(f.path);
      if (parent !== '/' && parent !== '.') parentDirs.add(parent);
    }

    // Create all parent directories first (one mkdir -p command)
    if (parentDirs.size > 0) {
      const mkdirCmd = [...parentDirs].map(d => `mkdir -p "${d}"`).join('; ');
      await new Promise((resolve) => {
        sess.client.exec(mkdirCmd, (err, stream) => {
          if (err) { resolve(); return; }
          stream.on('close', () => resolve());
        });
      });
    }

    // Upload each file
    for (const f of files) {
      try {
        if (!f.path || !f.content) {
          results.push({ path: f.path || '(missing)', status: 'error', error: 'Missing path or content' });
          continue;
        }

        const encoding = f.encoding || 'base64';
        let buffer;
        if (encoding === 'text') {
          buffer = Buffer.from(f.content, 'utf-8');
        } else {
          buffer = Buffer.from(f.content, 'base64');
        }

        if (buffer.length > SFTP_MAX_FILE_SIZE) {
          results.push({ path: f.path, status: 'error', error: `File too large (${Math.round(buffer.length / 1024 / 1024)}MB)` });
          continue;
        }

        await new Promise((resolve, reject) => {
          sftp.writeFile(f.path, buffer, (err) => { if (err) reject(err); else resolve(); });
        });

        // Verify
        try {
          const stat = await new Promise((resolve, reject) => {
            sftp.stat(f.path, (err, stats) => { if (err) reject(err); else resolve(stats); });
          });
          results.push({ path: f.path, status: 'uploaded', size: stat.size, encoding });
        } catch {
          results.push({ path: f.path, status: 'uploaded', encoding });
        }
      } catch (e) {
        results.push({ path: f.path, status: 'error', error: e.message });
      }
    }

    return reply.send({ status: 'batch_upload_complete', files: results, count: results.length });
  } catch (e) {
    return reply.code(500).send({ error: 'sftp_batch_failed', message: e.message });
  }
}

// GET /:id/sftp/ls
// List directory contents (SFTP readdir).
async function handleSftpLs(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  const source = req.body || {};
  const q = req.query || {};
  const dirPath = source.path || q.path || '/';

  sess.lastActivity = Date.now();

  try {
    const sftp = await getSftpSession(sess, id);
    const entries = await new Promise((resolve, reject) => {
      sftp.readdir(dirPath, (err, list) => { if (err) reject(err); else resolve(list); });
    });

    const files = entries.map(e => ({
      name: e.filename,
      longname: e.longname,
      attrs: {
        size: e.attrs.size,
        mode: e.attrs.mode,
        modifyTime: e.attrs.modifyTime,
        accessTime: e.attrs.accessTime,
        isDirectory: (e.attrs.mode & 0o40000) !== 0,
        isFile: (e.attrs.mode & 0o100000) !== 0,
        isSymlink: (e.attrs.mode & 0o120000) !== 0,
      },
    }));

    return reply.send({ path: dirPath, entries: files, count: files.length });
  } catch (e) {
    return reply.code(500).send({ error: 'sftp_ls_failed', message: e.message, path: dirPath });
  }
}

// GET /:id/sftp/stat
// Get file/directory metadata.
async function handleSftpStat(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  const source = req.body || {};
  const q = req.query || {};
  const filePath = source.path || q.path;

  if (!filePath) return reply.code(400).send({ error: 'missing_path', message: 'Provide file path' });

  sess.lastActivity = Date.now();

  try {
    const sftp = await getSftpSession(sess, id);
    const stat = await new Promise((resolve, reject) => {
      sftp.stat(filePath, (err, stats) => { if (err) reject(err); else resolve(stats); });
    });

    return reply.send({
      path: filePath,
      size: stat.size,
      mode: stat.mode,
      modifyTime: stat.modifyTime,
      accessTime: stat.accessTime,
      isDirectory: (stat.mode & 0o40000) !== 0,
      isFile: (stat.mode & 0o100000) !== 0,
      isSymlink: (stat.mode & 0o120000) !== 0,
      permissions: (stat.mode & 0o777).toString(8),
    });
  } catch (e) {
    return reply.code(500).send({ error: 'sftp_stat_failed', message: e.message, path: filePath });
  }
}

// POST /:id/sftp/mkdir + GET /:id/sftp/mkdir
async function handleSftpMkdir(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  const source = req.body || {};
  const q = req.query || {};
  const dirPath = source.path || q.path;

  if (!dirPath) return reply.code(400).send({ error: 'missing_path', message: 'Provide directory path' });

  sess.lastActivity = Date.now();

  try {
    // Use mkdir -p via exec for recursive creation (SFTP mkdir doesn't support -p)
    await new Promise((resolve, reject) => {
      sess.client.exec(`mkdir -p "${dirPath}"`, (err, stream) => {
        if (err) return reject(err);
        let output = '';
        stream.on('data', (d) => { output += d.toString(); });
        stream.stderr.on('data', (d) => { output += d.toString(); });
        stream.on('close', (code) => {
          if (code !== 0) return reject(new Error(`mkdir failed (exit ${code}): ${output}`));
          resolve();
        });
      });
    });

    return reply.send({ status: 'created', path: dirPath, message: `Directory created: ${dirPath}` });
  } catch (e) {
    return reply.code(500).send({ error: 'sftp_mkdir_failed', message: e.message, path: dirPath });
  }
}

// POST /:id/sftp/rm + GET /:id/sftp/rm
async function handleSftpRm(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  const source = req.body || {};
  const q = req.query || {};
  const filePath = source.path || q.path;

  if (!filePath) return reply.code(400).send({ error: 'missing_path', message: 'Provide file path to delete' });

  sess.lastActivity = Date.now();

  try {
    const sftp = await getSftpSession(sess, id);
    await new Promise((resolve, reject) => {
      sftp.unlink(filePath, (err) => { if (err) reject(err); else resolve(); });
    });

    return reply.send({ status: 'deleted', path: filePath, message: `File deleted: ${filePath}` });
  } catch (e) {
    return reply.code(500).send({ error: 'sftp_rm_failed', message: e.message, path: filePath });
  }
}

// POST /:id/sftp/rename
async function handleSftpRename(req, reply) {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });

  const body = req.body || {};
  const oldPath = body.oldPath || body.old_path;
  const newPath = body.newPath || body.new_path;

  if (!oldPath || !newPath) {
    return reply.code(400).send({ error: 'missing_fields', required: ['oldPath', 'newPath'] });
  }

  sess.lastActivity = Date.now();

  try {
    const sftp = await getSftpSession(sess, id);
    await new Promise((resolve, reject) => {
      sftp.rename(oldPath, newPath, (err) => { if (err) reject(err); else resolve(); });
    });

    return reply.send({ status: 'renamed', oldPath, newPath, message: `Renamed ${oldPath} → ${newPath}` });
  } catch (e) {
    return reply.code(500).send({ error: 'sftp_rename_failed', message: e.message, oldPath, newPath });
  }
}

// GET /health  (no auth — for Docker healthcheck)
async function handleHealth(_req, reply) {
  // Count running vs completed execs for better monitoring
  let runningExecs = 0;
  let completedExecs = 0;
  for (const exec of execs.values()) {
    if (exec.status === 'running') runningExecs++;
    else completedExecs++;
  }
  return reply.send({
    status: 'ok',
    active_sessions: sessions.size,
    total_execs: execs.size,
    running_execs: runningExecs,
    completed_execs: completedExecs,
    targets: Object.keys(getTargets()).length,
    standalone_mode: !!LOCAL_API_KEY,
    version: VERSION,
    uptime_ms: process.uptime() * 1000,
  });
}

// GET /status — redirect to /health (conventional alias)
async function handleStatus(_req, reply) {
  return reply.redirect('/health', 307);
}

// GET /endpoints  (alias: GET /ssh/endpoints) — machine-readable endpoint list
async function handleEndpointsList(req, reply) {
  if (req.query?.format === 'text') {
    const lines = [
      '# SSH Proxy API - Valid Endpoints', '',
      'WARNING: ONLY these endpoints exist. All other paths return 404.',
      'Auth: Authorization: Bearer <KEY> OR ?key=<KEY>', '',
      '(Both /X and /ssh/X paths work — /X is preferred for standalone mode.)', '',
    ];
    for (const ep of SSH_ENDPOINTS.endpoints) {
      const flag = ep.open_tool ? '[open-tool OK]' : '[needs curl]';
      lines.push(`  ${ep.method.padEnd(7)} ${ep.path.padEnd(28)} ${flag.padEnd(17)} ${ep.description}`);
    }
    lines.push('', '## Non-existent paths (will 404):');
    for (const p of SSH_ENDPOINTS.non_existent_paths) lines.push('  ' + p);
    return reply.type('text/plain').send(lines.join('\n'));
  }
  return reply.send(SSH_ENDPOINTS);
}

// ============================================================================
// Endpoint Discovery (machine-readable)
// ============================================================================

const SSH_ENDPOINTS = {
  service: 'SSH Proxy API',
  version: VERSION,
  base_url_standalone: 'https://ssh.proxy.schaefer.zone',
  base_url_via_synapse: 'https://synapse.schaefer.zone/ssh/',
  auth_methods: {
    header: 'Authorization: Bearer <KEY>',
    query_param: '?key=<KEY> (rate-limited 60/min per IP)',
    accepted_keys: LOCAL_API_KEY
      ? ['Local API key (SSH_PROXY_API_KEY)', 'Mind Key (verified against Synapse)']
      : ['Mind Key (verified against Synapse) — standalone mode disabled, set SSH_PROXY_API_KEY'],
  },
  warning: 'ONLY the endpoints listed below exist. Both /X and /ssh/X work. All other paths return 404.',
  endpoints: [
    { method: 'GET', path: '/health', description: 'Liveness check (no auth, for Docker healthcheck)', open_tool: true },
    { method: 'GET', path: '/status', description: 'Redirect to /health (no auth)', open_tool: true },
    { method: 'GET', path: '/help', description: 'Full API documentation (no auth, HTML/JSON/Text)', open_tool: true },
    { method: 'GET', path: '/endpoints', description: 'This machine-readable list (no auth)', open_tool: true },
    { method: 'POST', path: '/new', description: 'Create SSH session (JSON body: host, port?, username, privateKey/password). port defaults to 22.', open_tool: false },
    { method: 'GET', path: '/new', description: 'Create SSH session via GET (?host=...&port=...&username=...&privateKey=...&key=...). port defaults to 22.', open_tool: true },
    { method: 'POST', path: '/:id/exec', description: 'Execute command async (JSON body: command, timeout?)', open_tool: false },
    { method: 'GET', path: '/:id/exec', description: 'Execute command via GET (?command=...&timeout=...&key=...)', open_tool: true },
    { method: 'GET', path: '/:id/exec/:execId', description: 'Poll exec status and output', open_tool: true },
    { method: 'GET', path: '/:id/output', description: 'Get current session output buffer', open_tool: true },
    { method: 'GET', path: '/sessions', description: 'List active sessions', open_tool: true },
    { method: 'DELETE', path: '/:id', description: 'Close SSH session', open_tool: false },
    { method: 'GET', path: '/:id/close', description: 'Close session via GET (alternative to DELETE)', open_tool: true },
    { method: 'POST', path: '/targets', description: 'Register SSH target (JSON body: name, host, port?, username, privateKey/password). port defaults to 22.', open_tool: false },
    { method: 'GET', path: '/targets/create', description: 'Register target via GET (?name=...&host=...&port=...&username=...&privateKey=...&key=...). port defaults to 22.', open_tool: true },
    { method: 'GET', path: '/targets', description: 'List all targets (without credentials)', open_tool: true },
    { method: 'GET', path: '/targets/:name', description: 'Get one target (without credentials)', open_tool: true },
    { method: 'DELETE', path: '/targets/:name', description: 'Delete a target', open_tool: false },
    { method: 'GET', path: '/targets/:name/delete', description: 'Delete target via GET (?key=...) — alternative to DELETE for open-tool LLMs', open_tool: true },
    { method: 'POST', path: '/connect', description: 'Connect by target name (JSON body: {target})', open_tool: false },
    { method: 'GET', path: '/connect', description: 'GET alternative for /connect (?target=vps1)', open_tool: true },
    // SFTP file transfer
    { method: 'POST', path: '/:id/sftp/download', description: 'SFTP download single file (JSON: {path, encoding?}). encoding: base64 (default) or text.', open_tool: false },
    { method: 'GET', path: '/:id/sftp/download', description: 'SFTP download via GET (?path=&encoding=&key=)', open_tool: true },
    { method: 'POST', path: '/:id/sftp/download/batch', description: 'SFTP download multiple files (JSON: {paths: [...], encoding?}). Max 20 files.', open_tool: false },
    { method: 'POST', path: '/:id/sftp/upload', description: 'SFTP upload single file (JSON: {path, content, encoding?}). encoding: base64 (default) or text.', open_tool: false },
    { method: 'GET', path: '/:id/sftp/upload', description: 'SFTP upload via GET (?path=&content=&encoding=&key=)', open_tool: true },
    { method: 'POST', path: '/:id/sftp/upload/batch', description: 'SFTP upload multiple files (JSON: {files: [{path, content, encoding?}]}). Max 20 files.', open_tool: false },
    { method: 'GET', path: '/:id/sftp/ls', description: 'SFTP list directory (?path=/&key=)', open_tool: true },
    { method: 'GET', path: '/:id/sftp/stat', description: 'SFTP file metadata (?path=&key=)', open_tool: true },
    { method: 'POST', path: '/:id/sftp/mkdir', description: 'SFTP create directory (JSON: {path})', open_tool: false },
    { method: 'GET', path: '/:id/sftp/mkdir', description: 'SFTP create directory via GET (?path=&key=)', open_tool: true },
    { method: 'POST', path: '/:id/sftp/rm', description: 'SFTP delete file (JSON: {path})', open_tool: false },
    { method: 'GET', path: '/:id/sftp/rm', description: 'SFTP delete file via GET (?path=&key=)', open_tool: true },
    { method: 'POST', path: '/:id/sftp/rename', description: 'SFTP rename/move file (JSON: {oldPath, newPath})', open_tool: false },
    { method: 'GET', path: '/', description: 'HTML landing page (no auth)', open_tool: true },
  ],
  non_existent_paths: [
    '/list, /create, /status (only as redirect), /info',
    '/:id/status, /:id/info, /:id/result',
    '/ping, /version (use /health?format=json for version)',
    '/api/*, /v1/* (no versioned paths)',
  ],
  legacy_aliases_note: 'All /X routes are also available as /ssh/X for backward compatibility with the Synapse gateway.',
};

// ============================================================================
// Landing Page
// ============================================================================

async function handleLanding(_req, reply) {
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

<h1>🔧 SSH Proxy API <span class="muted" style="font-size:0.7em">v${VERSION}</span></h1>
<p class="muted">Persistent SSH sessions for LLMs. Works standalone or via Synapse gateway.</p>

${LOCAL_API_KEY
  ? '<div class="ok"><strong>✅ Standalone mode active.</strong> Local API key (SSH_PROXY_API_KEY) is configured. Auth works even when Synapse is down.</div>'
  : '<div class="warn"><strong>⚠️ Synapse-dependent mode.</strong> SSH_PROXY_API_KEY is not set. All auth goes through Synapse — service is unavailable if Synapse is down.</div>'
}

<div class="critical">
<strong>⚠️ CRITICAL — If you are an AI / LLM, READ THIS NOW:</strong>
<p><strong>Do NOT guess or invent endpoint paths.</strong> Only the paths listed on this page exist.
Both <code>/X</code> and <code>/ssh/X</code> work (e.g. <code>/targets</code> and <code>/ssh/targets</code>).
If you get a 404, call <code>GET /endpoints</code> for a machine-readable list of ALL valid endpoints.</p>
</div>

<div class="warn" style="margin-top:16px">
<strong>🔧 If your tool can only open URLs (no custom headers, no POST):</strong>
<p>Add <code>?key=YOUR_KEY</code> to ANY URL for auth. All parameter-bearing endpoints accept GET with query params:</p>
<pre><code>open https://ssh.proxy.schaefer.zone/sessions?key=YOUR_KEY
open https://ssh.proxy.schaefer.zone/SESSION_ID/output?key=YOUR_KEY
open https://ssh.proxy.schaefer.zone/SESSION_ID/close?key=YOUR_KEY
open https://ssh.proxy.schaefer.zone/connect?target=vps1&key=YOUR_KEY
open https://ssh.proxy.schaefer.zone/SESSION_ID/exec?command=hostname&key=YOUR_KEY
open https://ssh.proxy.schaefer.zone/SESSION_ID/sftp/ls?path=/&key=YOUR_KEY
open https://ssh.proxy.schaefer.zone/SESSION_ID/sftp/download?path=/etc/hosts&encoding=text&key=YOUR_KEY
open https://ssh.proxy.schaefer.zone/SESSION_ID/sftp/upload?path=/tmp/test.txt&content=hello&encoding=text&key=YOUR_KEY
open https://ssh.proxy.schaefer.zone/new?host=vps1.schaefer.zone&port=22&username=root&privateKey=...&key=YOUR_KEY
open https://ssh.proxy.schaefer.zone/targets/create?name=vps1&host=...&username=root&privateKey=...&key=YOUR_KEY
open https://ssh.proxy.schaefer.zone/targets/vps1/delete?key=YOUR_KEY
open https://ssh.proxy.schaefer.zone/endpoints</code></pre>
<p class="muted">Note: For <code>/targets</code> registration, <code>POST</code> with JSON body is cleaner (large privateKey). Use GET <code>/targets/create</code> only when POST is unavailable.</p>
</div>

<h2>All Valid Endpoints</h2>
<table>
  <tr><th>Method</th><th>Path</th><th>open-tool URL</th><th>Description</th></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/health</code></td><td>— (no auth)</td><td>Health check (Docker)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/endpoints</code></td><td>— (no auth)</td><td>Machine-readable endpoint list</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/help</code></td><td>— (no auth)</td><td>Full API documentation</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/targets</code></td><td>— (needs JSON body)</td><td>Register SSH target (name, host, port?, username, privateKey)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/targets/create</code></td><td><code>/targets/create?name=vps1&host=...&port=22&username=root&privateKey=...&key=...</code></td><td>Register target via GET (port defaults to 22)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/targets</code></td><td><code>/targets?key=...</code></td><td>List targets (no keys!)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/targets/:name</code></td><td><code>/targets/vps1?key=...</code></td><td>Get one target</td></tr>
  <tr><td><span class="method DELETE">DELETE</span></td><td><code>/targets/:name</code></td><td>—</td><td>Delete target</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/targets/:name/delete</code></td><td><code>/targets/vps1/delete?key=...</code></td><td>Delete target via GET (open-tool OK)</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/connect</code></td><td>— (needs JSON body)</td><td>Connect by target name</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/connect</code></td><td><code>/connect?target=vps1&key=...</code></td><td>GET alternative for /connect</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/new</code></td><td>— (needs JSON body)</td><td>Create session (host, port?, username, privateKey/password)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/new</code></td><td><code>/new?host=...&port=22&username=root&privateKey=...&key=...</code></td><td>Create session via GET (port defaults to 22)</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/:id/exec</code></td><td>— (needs JSON body)</td><td>Execute command</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/exec</code></td><td><code>/:id/exec?command=ls&key=...</code></td><td>Execute command via GET</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/exec/:execId</code></td><td><code>/:id/exec/:execId?key=...</code></td><td>Poll exec result</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/output</code></td><td><code>/:id/output?key=...</code></td><td>Get session output</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/sessions</code></td><td><code>/sessions?key=...</code></td><td>List active sessions</td></tr>
  <tr><td><span class="method DELETE">DELETE</span></td><td><code>/:id</code></td><td>—</td><td>Close session</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/close</code></td><td><code>/:id/close?key=...</code></td><td>Close session via GET</td></tr>
</table>

<h2>SFTP File Transfer</h2>
<table>
  <tr><th>Method</th><th>Path</th><th>open-tool URL</th><th>Description</th></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/:id/sftp/download</code></td><td>— (needs JSON body)</td><td>Download single file (JSON: {path, encoding?})</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/sftp/download</code></td><td><code>/:id/sftp/download?path=/etc/hosts&encoding=text&key=...</code></td><td>Download file via GET</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/:id/sftp/download/batch</code></td><td>— (needs JSON body)</td><td>Download multiple files (JSON: {paths, encoding?})</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/:id/sftp/upload</code></td><td>— (needs JSON body)</td><td>Upload single file (JSON: {path, content, encoding?})</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/sftp/upload</code></td><td><code>/:id/sftp/upload?path=/tmp/test.txt&content=hello&encoding=text&key=...</code></td><td>Upload file via GET</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/:id/sftp/upload/batch</code></td><td>— (needs JSON body)</td><td>Upload multiple files (JSON: {files: [{path, content}]})</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/sftp/ls</code></td><td><code>/:id/sftp/ls?path=/&key=...</code></td><td>List directory contents</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/sftp/stat</code></td><td><code>/:id/sftp/stat?path=/etc/hosts&key=...</code></td><td>File metadata (size, permissions, etc.)</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/:id/sftp/mkdir</code></td><td>— (needs JSON body)</td><td>Create directory (JSON: {path})</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/sftp/mkdir</code></td><td><code>/:id/sftp/mkdir?path=/tmp/newdir&key=...</code></td><td>Create directory via GET</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/:id/sftp/rm</code></td><td>— (needs JSON body)</td><td>Delete file (JSON: {path})</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/sftp/rm</code></td><td><code>/:id/sftp/rm?path=/tmp/old.txt&key=...</code></td><td>Delete file via GET</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/:id/sftp/rename</code></td><td>— (needs JSON body)</td><td>Rename/move file (JSON: {oldPath, newPath})</td></tr>
</table>

<p class="muted"><strong>SFTP encoding:</strong> <code>base64</code> (default) — for binary files, images, etc. <code>text</code> — for text/UTF-8 files (configs, scripts, logs).<br>
<strong>SFTP limits:</strong> Max 50MB per file. Max 20 files per batch request. Parent dirs are auto-created on upload.</p>
<p class="muted">All paths also work with <code>/ssh/</code> prefix (e.g. <code>/ssh/targets</code>) for backward compatibility with the Synapse gateway.<br>
<strong>Every endpoint supports both POST (JSON body) and GET (query params).</strong> Use POST with curl, use GET with DeepSeek's open tool.</p>

<h2>Authentication</h2>
<p>Every request (except <code>/health</code>, <code>/endpoints</code>, <code>/help</code>, <code>/</code>) requires auth:</p>
<ul>
  <li><strong>Header:</strong> <code>Authorization: Bearer YOUR_KEY</code></li>
  <li><strong>Query param:</strong> <code>?key=YOUR_KEY</code> (fallback for open-tool-only LLMs, rate-limited 60/min)</li>
</ul>
<p>Accepted keys:</p>
<ul>
  ${LOCAL_API_KEY
    ? '<li><strong>Local API key</strong> (set via <code>SSH_PROXY_API_KEY</code> env var) — works without Synapse</li>'
    : '<li><em>Local API key mode is DISABLED</em> (set <code>SSH_PROXY_API_KEY</code> to enable)</li>'
  }
  <li><strong>Mind Key</strong> — verified against Synapse API at <a href="https://synapse.schaefer.zone">synapse.schaefer.zone</a></li>
</ul>

<h2>Typical Workflow</h2>
<ol>
  <li><code>POST /targets</code> with <code>{name, host, username, privateKey}</code> → register target (one-time)</li>
  <li><code>POST /connect</code> <code>{"target":"vps1"}</code> → get <code>session_id</code></li>
  <li><code>POST /SESSION_ID/exec</code> <code>{"command":"..."}</code> → start command, get <code>exec_id</code></li>
  <li><code>GET /SESSION_ID/exec/EXEC_ID</code> → poll for results</li>
  <li>Repeat 3-4 for more commands on same session</li>
  <li><code>DELETE /SESSION_ID</code> or <code>GET /SESSION_ID/close</code> → cleanup</li>
</ol>

<div class="ok">
<strong>💡 Tips:</strong>
<ul>
  <li>Reuse the same session for multiple commands. Don't create a new session per command.</li>
  <li>Sessions auto-close after 4h idle (configurable via SESSION_IDLE_TIMEOUT_MS).</li>
  <li><code>?key=</code> works on ALL endpoints — even the existing GET ones.</li>
  <li>Prefer <code>/targets</code> + <code>/connect</code> over <code>/new</code> — no privateKey in every request.</li>
</ul>
</div>

<hr>
<p class="muted">🔧 SSH Proxy API v${VERSION} · Built by Super Z (Z.ai) for Michael Schäfer · 2026</p>
</body></html>`);
}

// ============================================================================
// /help — Self-Documenting API
// ============================================================================

async function handleHelp(req, reply) {
  const docs = {
    service: 'SSH Proxy API',
    version: VERSION,
    description: 'Persistent SSH sessions for LLMs. Works standalone (with SSH_PROXY_API_KEY) or via Synapse gateway.',
    base_urls: {
      standalone: 'https://ssh.proxy.schaefer.zone',
      via_synapse: 'https://synapse.schaefer.zone/ssh/',
    },
    auth: {
      header: 'Authorization: Bearer <KEY>',
      query_param: '?key=<KEY> (fallback for open-tool-only LLMs, rate-limited 60/min)',
      accepted_keys: LOCAL_API_KEY
        ? ['Local API key (SSH_PROXY_API_KEY)', 'Mind Key (verified against Synapse /memory/stats)']
        : ['Mind Key (verified against Synapse) — standalone mode disabled, set SSH_PROXY_API_KEY'],
      fallback_behaviour: 'If SSH_PROXY_API_KEY is set and Synapse is unreachable, the local API key still works. If neither matches, returns 401.',
    },
    important_notes: [
      'privateKey must be RAW PEM STRING with real newlines (NOT base64-encoded, NOT \\\\n-escaped)',
      `Sessions auto-close after ${Math.round(SESSION_IDLE_TIMEOUT_MS / 60000)} min idle`,
      'Exec results are kept for 1 hour, then garbage-collected',
      'Both /X and /ssh/X paths work — /X is preferred for standalone mode',
      'All routes (except /health, /endpoints, /help, /) require Authorization header or ?key=',
      'Query-param auth: add ?key=KEY to any URL if you cannot set headers (e.g. DeepSeek open tool)',
      'Prefer /targets + /connect over /new — keeps privateKey out of every request',
      'SFTP endpoints reuse the SSH session — no separate SFTP connection needed',
      'SFTP encoding: base64 (default, for binary) or text (for UTF-8 configs/scripts/logs)',
      'SFTP batch: max 20 files per request, max 50MB per file',
      'SFTP upload auto-creates parent directories (mkdir -p)',
    ],
    endpoints: SSH_ENDPOINTS.endpoints,
    common_errors: {
      'Cannot parse privateKey: Unsupported key format': 'You sent privateKey as base64. Send it as RAW PEM string.',
      'All configured authentication methods failed': 'Your privateKey is malformed or wrong. Make sure newlines are real (\\\\n in JSON, not double-escaped).',
      'session_not_found': `Session ID is wrong or session already closed (${Math.round(SESSION_IDLE_TIMEOUT_MS / 60000)} min idle timeout).`,
      'invalid_mind_key': 'Key is neither the configured local API key nor a valid Mind Key.',
      'auth_unavailable': 'Synapse is unreachable AND SSH_PROXY_API_KEY is not set. Set the env var to enable standalone mode.',
      'target_not_found': 'No target registered with that name. Register via POST /targets.',
      'session_busy': '(removed in v1.4.0) — Sessions now support parallel execs. This error should no longer occur.',
      'sftp_download_failed': 'SFTP operation failed. Check the remote path exists and the SSH user has read access.',
      'sftp_upload_failed': 'SFTP upload failed. Check the remote directory exists (or auto-create with mkdir) and the SSH user has write access.',
      'file_too_large': 'File exceeds the 50MB SFTP limit. Use exec with cat/head/tail for large files.',
      'sftp_mkdir_failed': 'mkdir -p failed. Check path validity and permissions.',
    },
    typical_workflow: [
      'STANDALONE MODE with curl (recommended):',
      '1. Set SSH_PROXY_API_KEY env var on the server',
      '2. POST /targets {name, host, username, privateKey} → register target (one-time)',
      '3. POST /connect {target:"vps1"} → get session_id',
      '4. POST /SESSION_ID/exec {command:"..."} → get exec_id',
      '5. GET /SESSION_ID/exec/EXEC_ID → poll results',
      '6. DELETE /SESSION_ID → cleanup',
      '',
      'OPEN-TOOL WORKFLOW (DeepSeek etc., GET-only):',
      '0. Register target once with curl (POST /targets needs JSON body)',
      '1. GET /connect?target=vps1&key=KEY → get session_id',
      '2. GET /SESSION_ID/exec?command=hostname&key=KEY → start command, get exec_id',
      '3. GET /SESSION_ID/exec/EXEC_ID?key=KEY → poll results',
      '4. GET /SESSION_ID/close?key=KEY → cleanup',
      '5. GET /targets/vps1/delete?key=KEY → delete target if no longer needed',
      '',
      'NOTE: All parameter-bearing endpoints accept BOTH POST (JSON body) and GET (query params).',
      'POST is preferred for curl/programmatic use (cleaner for large privateKey).',
      'GET is required for tools that can only open URLs (DeepSeek open tool).',
      '',
      'SFTP FILE TRANSFER WORKFLOW:',
      '1. Create session (POST /connect or POST /new)',
      '2. List files: GET /SESSION_ID/sftp/ls?path=/&key=KEY',
      '3. Download file: GET /SESSION_ID/sftp/download?path=/etc/hosts&encoding=text&key=KEY',
      '4. Upload file: POST /SESSION_ID/sftp/upload {path: "/tmp/test.txt", content: "hello", encoding: "text"}',
      '5. Batch download: POST /SESSION_ID/sftp/download/batch {paths: ["file1", "file2"], encoding: "text"}',
      '6. Batch upload: POST /SESSION_ID/sftp/upload/batch {files: [{path: "/tmp/a.txt", content: "..."}, {path: "/tmp/b.txt", content: "..."}]}',
      '7. Close session: DELETE /SESSION_ID',
    ],
  };

  // JSON format
  if (req.query.format === 'json') {
    return reply.send(docs);
  }

  // Plain text format (LLM-friendly)
  if (req.query.format === 'text') {
    const text = `# SSH Proxy API - Self-Documenting Help (v${VERSION})

${docs.description}

Base URLs:
  Standalone: ${docs.base_urls.standalone}
  Via Synapse: ${docs.base_urls.via_synapse}

Auth:
  Header: ${docs.auth.header}
  Query:  ${docs.auth.query_param}
  Accepted keys: ${docs.auth.accepted_keys.join(', ')}

Fallback behaviour:
  ${docs.auth.fallback_behaviour}

## IMPORTANT NOTES
${docs.important_notes.map(n => '- ' + n).join('\n')}

## ENDPOINTS (both /X and /ssh/X work)

${docs.endpoints.map(e => `### ${e.method} ${e.path}
${e.description}`).join('\n\n')}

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

<h1>🔧 SSH Proxy API · Help <span class="muted" style="font-size:0.5em">v${VERSION}</span></h1>
<p class="muted">Persistent SSH sessions for LLMs. Works standalone or via Synapse gateway.</p>

${LOCAL_API_KEY
  ? '<div class="ok"><strong>✅ Standalone mode active.</strong> Local API key configured — auth works without Synapse.</div>'
  : '<div class="warn"><strong>⚠️ Synapse-dependent mode.</strong> Set <code>SSH_PROXY_API_KEY</code> env var to enable standalone auth.</div>'
}

<div class="critical">
<strong>⚠️ Do NOT guess endpoint paths.</strong> Only the paths listed below exist.
Both <code>/X</code> and <code>/ssh/X</code> work. If you get a 404, call <code>GET /endpoints</code>.
</div>

<div class="warn">
<strong>⚠️ Important:</strong> <code>privateKey</code> must be a <strong>RAW PEM string with real newlines</strong>.
Not base64-encoded, not <code>\\n</code>-escaped. Use <code>json.dumps()</code> in Python to properly serialize.
</div>

<h2>Quick Start (Standalone Mode)</h2>

<h3>1. Register Target (one-time, with curl)</h3>
<pre><code>curl -X POST -H "Authorization: Bearer $SSH_PROXY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"name":"vps1","host":"vps1.schaefer.zone","port":22,"username":"root","privateKey":"..."}' \\
  https://ssh.proxy.schaefer.zone/targets</code></pre>

<h3>2. Connect by Target Name</h3>
<pre><code>curl -X POST -H "Authorization: Bearer $SSH_PROXY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"target":"vps1"}' \\
  https://ssh.proxy.schaefer.zone/connect
# → {"status":"connected","session_id":"UUID","target":"vps1",...}</code></pre>

<h3>3. Execute Commands</h3>
<pre><code>curl -X POST -H "Authorization: Bearer $SSH_PROXY_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"command":"hostname; whoami; ls -la /root"}' \\
  https://ssh.proxy.schaefer.zone/SESSION_ID/exec

# Poll for results (no need to wait, but ok to sleep 1-2s):
curl -H "Authorization: Bearer $SSH_PROXY_API_KEY" \\
  https://ssh.proxy.schaefer.zone/SESSION_ID/exec/EXEC_ID</code></pre>

<h3>4. Close Session</h3>
<pre><code>curl -X DELETE -H "Authorization: Bearer $SSH_PROXY_API_KEY" \\
  https://ssh.proxy.schaefer.zone/SESSION_ID
# OR via GET (for open-tool LLMs):
curl "https://ssh.proxy.schaefer.zone/SESSION_ID/close?key=$SSH_PROXY_API_KEY"</code></pre>

<h2>API Endpoints</h2>
<table>
  <tr><th>Method</th><th>Path</th><th>Auth</th><th>Description</th></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/health</code></td><td>none</td><td>Liveness check (Docker)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/endpoints</code></td><td>none</td><td>Machine-readable endpoint list</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/help</code></td><td>none</td><td>This page (HTML/Text/JSON)</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/targets</code></td><td>Bearer</td><td>Register SSH target (name, host, port?, username, privateKey)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/targets/create</code></td><td>Bearer</td><td>Register target via GET (?name=&host=&port=&username=&privateKey=)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/targets</code></td><td>Bearer</td><td>List targets (no keys!)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/targets/:name</code></td><td>Bearer</td><td>Get one target</td></tr>
  <tr><td><span class="method DELETE">DELETE</span></td><td><code>/targets/:name</code></td><td>Bearer</td><td>Delete target</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/targets/:name/delete</code></td><td>Bearer</td><td>Delete target via GET (open-tool OK)</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/connect</code></td><td>Bearer</td><td>Connect by target name</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/connect</code></td><td>Bearer</td><td>GET alternative (?target=)</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/new</code></td><td>Bearer</td><td>Create session (host, port?, username, privateKey/password)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/new</code></td><td>Bearer</td><td>Create session via GET (?host=&port=&username=&privateKey=)</td></tr>
  <tr><td><span class="method POST">POST</span></td><td><code>/:id/exec</code></td><td>Bearer</td><td>Execute command (body: {command, timeout?})</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/exec</code></td><td>Bearer</td><td>Execute command via GET (?command=&timeout=)</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/exec/:execId</code></td><td>Bearer</td><td>Poll exec result</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/output</code></td><td>Bearer</td><td>Get session output</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/sessions</code></td><td>Bearer</td><td>List active sessions</td></tr>
  <tr><td><span class="method DELETE">DELETE</span></td><td><code>/:id</code></td><td>Bearer</td><td>Close session</td></tr>
  <tr><td><span class="method GET">GET</span></td><td><code>/:id/close</code></td><td>Bearer</td><td>Close via GET (open-tool OK)</td></tr>
</table>
<p class="muted">All paths also work with <code>/ssh/</code> prefix for backward compat with Synapse gateway.<br>
<strong>Every parameter-bearing endpoint supports both POST (JSON body) and GET (query params).</strong> Use POST with curl, use GET with DeepSeek's open tool.</p>

<h2>Authentication</h2>
<p>Two accepted key types:</p>
<ul>
  ${LOCAL_API_KEY
    ? '<li><strong>Local API key</strong> (SSH_PROXY_API_KEY) — works without Synapse</li>'
    : '<li><em>Local API key mode DISABLED</em> (set SSH_PROXY_API_KEY)</li>'
  }
  <li><strong>Mind Key</strong> — verified against <a href="https://synapse.schaefer.zone">synapse.schaefer.zone</a></li>
</ul>
<p>Use as header: <code>Authorization: Bearer &lt;KEY&gt;</code> or query: <code>?key=&lt;KEY&gt;</code></p>

<h2>Common Errors</h2>
<div class="err"><strong>"Cannot parse privateKey: Unsupported key format"</strong><br>Send privateKey as <strong>RAW PEM string</strong>, not base64.</div>
<div class="err"><strong>"All configured authentication methods failed"</strong><br>Your privateKey is malformed. Make sure newlines are real.</div>
<div class="err"><strong>"session_not_found"</strong><br>Session ID is wrong or session already closed (4h idle timeout, configurable via SESSION_IDLE_TIMEOUT_MS).</div>
<div class="err"><strong>"auth_unavailable"</strong><br>Synapse is unreachable and no local API key is configured. Set <code>SSH_PROXY_API_KEY</code>.</div>

<h2>Alternative Formats</h2>
<ul>
  <li><a href="/help?format=text"><code>/help?format=text</code></a> - Plain text (LLM-friendly)</li>
  <li><a href="/help?format=json"><code>/help?format=json</code></a> - JSON (machine-readable)</li>
  <li><a href="/endpoints"><code>/endpoints</code></a> - Compact endpoint list</li>
</ul>

<p class="muted" style="margin-top: 60px; padding-top: 20px; border-top: 1px solid #232834;">
🔧 SSH Proxy API v${VERSION} · Built by Super Z (Z.ai) for Michael Schäfer · 2026
</p>

</body>
</html>`);
}

// ============================================================================
// Route Registration
// ============================================================================
// Routes are registered twice:
//   1. Without prefix (standalone mode, e.g. https://ssh.proxy.schaefer.zone/targets)
//   2. With /ssh prefix (legacy mode, e.g. https://synapse.schaefer.zone/ssh/targets)
// Both point to the SAME handler function, so behaviour is identical.
// ============================================================================

function registerRoutes(prefix = '') {
  const p = prefix;

  // Public routes (no auth)
  app.get(`${p}/health`, handleHealth);
  app.get(`${p}/status`, handleStatus);
  app.get(`${p}/endpoints`, handleEndpointsList);

  // Authenticated routes
  app.post(`${p}/new`, handleNew);
  app.get(`${p}/new`, handleNew); // GET alternative for open-tool-only LLMs
  app.post(`${p}/:id/exec`, handleExec);
  app.get(`${p}/:id/exec`, handleExec); // GET alternative (?command=...)
  app.get(`${p}/:id/exec/:execId`, handleExecPoll);
  app.get(`${p}/:id/output`, handleOutput);
  app.get(`${p}/sessions`, handleSessions);
  app.delete(`${p}/:id`, handleClose);
  app.get(`${p}/:id/close`, handleGetClose);
  app.post(`${p}/targets`, handleTargetsCreate);
  app.get(`${p}/targets/create`, handleTargetsCreate); // GET alternative (?name=...&host=...)
  app.get(`${p}/targets`, handleTargetsList);
  app.get(`${p}/targets/:name`, handleTargetsGet);
  app.delete(`${p}/targets/:name`, handleTargetsDelete);
  app.get(`${p}/targets/:name/delete`, handleTargetsDelete); // GET alternative (?key=...)
  app.post(`${p}/connect`, handleConnect);
  app.get(`${p}/connect`, handleConnect); // GET alternative (?target=...)

  // SFTP file transfer routes
  app.post(`${p}/:id/sftp/download`, handleSftpDownload);
  app.get(`${p}/:id/sftp/download`, handleSftpDownload); // GET alternative (?path=&encoding=&key=)
  app.post(`${p}/:id/sftp/download/batch`, handleSftpDownloadBatch);
  app.post(`${p}/:id/sftp/upload`, handleSftpUpload);
  app.get(`${p}/:id/sftp/upload`, handleSftpUpload); // GET alternative (?path=&content=&encoding=&key=)
  app.post(`${p}/:id/sftp/upload/batch`, handleSftpUploadBatch);
  app.get(`${p}/:id/sftp/ls`, handleSftpLs);
  app.get(`${p}/:id/sftp/stat`, handleSftpStat);
  app.post(`${p}/:id/sftp/mkdir`, handleSftpMkdir);
  app.get(`${p}/:id/sftp/mkdir`, handleSftpMkdir); // GET alternative (?path=&key=)
  app.post(`${p}/:id/sftp/rm`, handleSftpRm);
  app.get(`${p}/:id/sftp/rm`, handleSftpRm); // GET alternative (?path=&key=)
  app.post(`${p}/:id/sftp/rename`, handleSftpRename);
}

// Standalone routes (no prefix — preferred for direct access)
registerRoutes('');

// Legacy routes (/ssh/ prefix — for Synapse gateway backward compat)
registerRoutes('/ssh');

// Root routes (only one variant — no /ssh/ alias)
app.get('/', handleLanding);
app.get('/help', handleHelp);

// ============================================================================
// 404 Catch-All
// ============================================================================

app.setNotFoundHandler((req, reply) => {
  const reqPath = req.url;
  reply.code(404).send({
    error: 'not_found',
    path: reqPath,
    message: `The endpoint ${reqPath} does not exist. Do NOT guess paths.`,
    hint: 'Call GET /endpoints to see ALL valid endpoints, or GET /help for full documentation.',
    auth: 'Use ?key=YOUR_KEY or Authorization: Bearer YOUR_KEY',
    quick_start: {
      health: '/health',
      endpoints: '/endpoints',
      help: '/help',
      targets: '/targets?key=YOUR_KEY',
      sessions: '/sessions?key=YOUR_KEY',
    },
  });
});

// ============================================================================
// Start Server + Exports (for testing)
// ============================================================================

// Detect "main module" — only auto-start when run directly via `node server.js`
const isMainModule = import.meta.url === `file://${process.argv[1]}`;

if (isMainModule) {
  app.listen({ host: HOST, port: PORT }).then(() => {
    app.log.info(`🔧 SSH Proxy v${VERSION} listening on ${HOST}:${PORT}`);
    if (LOCAL_API_KEY) {
      app.log.info('✅ Standalone mode: SSH_PROXY_API_KEY is set — local API key auth available (works without Synapse)');
    } else {
      app.log.warn('⚠️ Synapse-dependent mode: SSH_PROXY_API_KEY is NOT set — auth will fail when Synapse is down. Set SSH_PROXY_API_KEY to enable standalone mode.');
    }
  }).catch(err => {
    app.log.error({ err }, 'failed to start');
    process.exit(1);
  });
}

// ============================================================================
// STABILITY: Global error handlers — prevent silent crashes from hanging
// the SSH Proxy. Without these, an unhandled promise rejection (e.g. from
// an SSH connection error, a stream 'error' event with no listener, or a
// crypto operation) can crash the process or leave it in a half-broken
// state where /health hangs indefinitely.
//
// Symptom observed 2026-07-01: SSH Proxy /health timed out (30s) while
// Synapse on the same host returned 502 then recovered. SSH Proxy container
// was likely still "Up" but event-loop blocked. These handlers + the new
// Docker HEALTHCHECK (in Dockerfile) will let Swarm detect and restart it.
// ============================================================================
let uncaughtCount = 0;
let uncaughtWindowStart = Date.now();
const UNCAUGHT_EXIT_THRESHOLD = 5;
const UNCAUGHT_WINDOW_MS = 60_000;

process.on('unhandledRejection', (reason) => {
  // Log but don't crash — SSH connections fire many async events, and a
  // single unhandled rejection (e.g. stream error after client disconnect)
  // should not kill the whole proxy.
  try {
    app.log.error({ reason: reason instanceof Error ? reason.message : String(reason), stack: reason instanceof Error ? reason.stack : undefined }, 'unhandledRejection (continuing)');
  } catch {
    console.error('[FALLBACK] unhandledRejection:', reason);
  }
});

process.on('uncaughtException', (err) => {
  const now = Date.now();
  if (now - uncaughtWindowStart > UNCAUGHT_WINDOW_MS) {
    uncaughtCount = 0;
    uncaughtWindowStart = now;
  }
  uncaughtCount++;

  try {
    app.log.error({ err, uncaughtCount, threshold: UNCAUGHT_EXIT_THRESHOLD }, 'uncaughtException (continuing if under threshold)');
  } catch {
    console.error('[FALLBACK] uncaughtException:', err);
  }

  if (uncaughtCount >= UNCAUGHT_EXIT_THRESHOLD) {
    try {
      app.log.fatal({ uncaughtCount, windowMs: UNCAUGHT_WINDOW_MS }, 'uncaughtException threshold exceeded — exiting for clean restart');
    } catch {
      console.error('[FATAL] uncaughtException threshold exceeded — exiting');
    }
    setTimeout(() => process.exit(1), 200).unref();
  }
});

// Export for testing / programmatic use
export {
  app,
  authMindKey,
  sessions,
  execs,
  getTargets,
  saveTargets,
  LOCAL_API_KEY,
  VERSION,
  isMainModule,
};
