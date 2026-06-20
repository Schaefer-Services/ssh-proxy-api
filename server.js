import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import { Client } from 'ssh2';

const app = Fastify({ logger: { level: 'info' } });
app.register(formbody);

const PORT = parseInt(process.env.PORT || '12900', 10);
const HOST = '0.0.0.0';

// Session store: session_id → { client, stream, output buffer, created_at }
const sessions = new Map();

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

// Auth: Mind Key check against Synapse API
async function authMindKey(req, reply) {
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) {
    reply.code(401).send({ error: 'unauthorized' });
    return false;
  }
  // Verify against Synapse API
  try {
    const res = await fetch('https://synapse.schaefer.zone/memory/stats', {
      headers: { 'Authorization': `Bearer ${m[1]}` },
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

// POST /ssh/:id/exec – Execute a command
// Body: { command, timeout? }
app.post('/ssh/:id/exec', async (req, reply) => {
  const ok = await authMindKey(req, reply);
  if (!ok) return;

  const { id } = req.params;
  const sess = sessions.get(id);
  if (!sess) return reply.code(404).send({ error: 'session_not_found' });
  if (sess.busy) return reply.code(409).send({ error: 'session_busy', message: 'A command is already running. Poll /ssh/' + id + '/output for results.' });

  const body = req.body || {};
  const { command } = body;
  if (!command) return reply.code(400).send({ error: 'missing_command' });

  const timeout = parseInt(body.timeout || '30', 10); // seconds
  sess.busy = true;
  sess.output = '';
  sess.lastActivity = Date.now();

  try {
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve({ stdout: sess.output, exitCode: -1, timedOut: true });
      }, timeout * 1000);

      sess.client.exec(command, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          sess.busy = false;
          return reject(err);
        }

        stream.on('data', (data) => {
          sess.output += data.toString();
        });
        stream.stderr.on('data', (data) => {
          sess.output += data.toString();
        });
        stream.on('close', (code) => {
          clearTimeout(timer);
          sess.busy = false;
          resolve({ stdout: sess.output, exitCode: code, timedOut: false });
        });
      });
    });

    return reply.send({
      status: 'completed',
      session_id: id,
      command,
      output: result.stdout,
      exit_code: result.exitCode,
      timed_out: result.timedOut,
    });
  } catch (e) {
    sess.busy = false;
    return reply.code(500).send({ error: 'exec_failed', message: e.message });
  }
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

// Health
app.get('/health', async () => {
  return { status: 'ok', active_sessions: sessions.size };
});

// Landing page
app.get('/', async (_req, reply) => {
  reply.type('text/html').send(`<!doctype html><html><head><title>SSH Proxy</title></head>
<body style="background:#0a0c10;color:#e6e9ef;font:15px/1.6 monospace;padding:40px">
<h1>🔧 SSH Proxy</h1>
<p>Persistent SSH sessions for LLMs. No more paramiko reinstalls.</p>
<h2>Quick Start</h2>
<pre>curl -X POST -H "Authorization: Bearer MIND_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"host":"vps1.schaefer.zone","username":"root","privateKey":"..."}' \\
  https://synapse.schaefer.zone/ssh/new

# Execute commands (same session!)
curl -X POST -H "Authorization: Bearer MIND_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"command":"ls -la /root"}' \\
  https://synapse.schaefer.zone/ssh/SESSION_ID/exec

# Close session
curl -X DELETE -H "Authorization: Bearer MIND_KEY" \\
  https://synapse.schaefer.zone/ssh/SESSION_ID</pre>
</body></html>`);
});

app.listen({ host: HOST, port: PORT }).then(() => {
  app.log.info(`🔧 SSH Proxy listening on ${HOST}:${PORT}`);
}).catch(err => {
  app.log.error({ err }, 'failed to start');
  process.exit(1);
});
