// Starter server for the voice intake exercise. You should not need to change this file.
//
// It starts the agent in agent/ and connects calls to it:
//   live call:  call page (http://localhost:8787)
//                 -> Retell: speech to text, text to speech, turn-taking, with the
//                    settings in config/voice.json
//                 -> a Cloudflare quick tunnel this server starts (no account needed)
//                 -> this server, speaking Retell's custom LLM protocol on 127.0.0.1:8788
//                 -> the agent at AGENT_URL, as JSON over HTTP (see README.md)
//   simulated:  simulator page (http://localhost:8787/sim)
//                 -> an OpenAI model playing a caller from personas/
//                 -> the same 127.0.0.1:8788 socket Retell uses -> the agent
//
// The agent runs as its own process and restarts when its files change, without
// dropping a call. Each call is written to runs/<call_id>.json: the transcript,
// every reply with its latency, and what the agent returned from /finish.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { createSimulator } from './sim.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'starter', 'public');
const RUNS = path.join(ROOT, 'runs');
const PAGE_PORT = 8787;
const LLM_PORT = 8788;
const RETELL_API = 'https://api.retellai.com';
const AGENT_TIMEOUT_MS = 10_000;
const HOLD_LINE = 'One moment, please.';
// New on every start. It rides inside each call's URL, so only calls started here reach this server.
const SECRET = crypto.randomBytes(24).toString('hex');

const log = (...args) => console.log(new Date().toISOString().slice(11, 23), ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(get, ms) {
  const until = Date.now() + ms;
  for (;;) {
    const value = get();
    if (value !== undefined || Date.now() > until) return value;
    await sleep(50);
  }
}

function loadEnv(file) {
  const values = {};
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      values[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  return { ...values, ...process.env };
}

const env = loadEnv(path.join(ROOT, '.env'));
const LIVE_CALLS = Boolean(env.RETELL_API_KEY && env.RETELL_AGENT_ID);
const AGENT_URL = (env.AGENT_URL || 'http://localhost:8790').replace(/\/+$/, '');

const readConfig = (...parts) => JSON.parse(fs.readFileSync(path.join(ROOT, 'config', ...parts), 'utf8'));

// Read fresh on every request, so config edits show up without a restart.
function listFirms() {
  return fs
    .readdirSync(path.join(ROOT, 'config', 'firms'))
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => ({ id: name.slice(0, -5), title: readConfig('firms', name).name ?? name }));
}

function listMarkdown(dir) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return [];
  return fs
    .readdirSync(full)
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => {
      const text = fs.readFileSync(path.join(full, name), 'utf8');
      return { id: name.slice(0, -3), title: text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? name, text };
    });
}

// ---- Live transcript feed to the call page (server-sent events) ----

const watchers = new Map(); // call id -> Set of open responses
const history = new Map(); // call id -> events so far, replayed to a late subscriber

function publish(callId, event) {
  const events = history.get(callId) ?? [];
  if (event.type === 'transcript') {
    const i = events.findIndex((e) => e.type === 'transcript');
    if (i >= 0) events.splice(i, 1);
  }
  events.push(event);
  history.set(callId, events);
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of watchers.get(callId) ?? []) res.write(data);
}

function openStream(req, res, set, backlog) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  for (const event of backlog) res.write(`data: ${JSON.stringify(event)}\n\n`);
  set.add(res);
  req.on('close', () => set.delete(res));
}

// ---- Simulator feed (server-sent events): the latest snapshot of every simulated call ----

const simWatchers = new Set();
const simSnapshots = new Map();

function emitSim(snapshot) {
  simSnapshots.set(snapshot.id, snapshot);
  const data = `data: ${JSON.stringify(snapshot)}\n\n`;
  for (const res of simWatchers) res.write(data);
}

// ---- Calls, live and simulated ----

const calls = new Map(); // call id -> record written to runs/
const firmFor = new Map(); // call id -> firm id, set when the call is created
const simulationFor = new Map(); // simulated call id -> details saved with its run

function toLines(transcript) {
  return Array.isArray(transcript) ? transcript.map((u) => ({ role: u.role, text: u.content })) : [];
}

// ---- Your agent ----

async function callAgent(route, body) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const r = await fetch(`${AGENT_URL}/${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
      });
      const text = await r.text();
      if (!r.ok) throw new Error(`/${route} answered ${r.status}: ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : {};
    } catch (err) {
      // Connection refused usually means the agent is restarting after an edit.
      if (err.cause?.code === 'ECONNREFUSED' && attempt < 4) {
        await sleep(500);
        continue;
      }
      throw err.name === 'TimeoutError' ? new Error(`/${route} took longer than ${AGENT_TIMEOUT_MS} ms`) : err;
    }
  }
}

async function retellRecord(callId) {
  try {
    const r = await fetch(`${RETELL_API}/v2/get-call/${callId}`, {
      headers: { Authorization: `Bearer ${env.RETELL_API_KEY}` },
    });
    if (!r.ok) return { unavailable: `get-call answered ${r.status}` };
    const c = await r.json();
    return {
      disconnection_reason: c.disconnection_reason,
      duration_ms: c.duration_ms,
      e2e_latency_ms: c.latency?.e2e,
      cost_cents: c.call_cost?.combined_cost,
    };
  } catch (err) {
    return { unavailable: err.message };
  }
}

async function finishCall(record) {
  record.ended_at = new Date().toISOString();
  try {
    record.finish = await callAgent('finish', {
      call_id: record.call_id,
      firm: record.firm,
      transcript: record.transcript,
      state: record.state,
    });
  } catch (err) {
    record.finish = { error: err.message };
    log(record.call_id, 'your agent failed on /finish:', err.message);
  }
  if (simulationFor.has(record.call_id)) {
    record.simulation = simulationFor.get(record.call_id);
  } else {
    // Retell settles its own record of the call a few seconds after it ends.
    await sleep(4000);
    record.retell = await retellRecord(record.call_id);
  }
  fs.mkdirSync(RUNS, { recursive: true });
  const file = path.join(RUNS, `${record.call_id}.json`);
  const { open, latest, done, ...saved } = record;
  fs.writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`);
  log(record.call_id, `saved ${path.relative(ROOT, file)}`);
  publish(record.call_id, { type: 'note', text: `Saved ${path.relative(ROOT, file)}` });
  return saved;
}

async function reply(record, ev, send) {
  record.latest = ev.response_id;
  record.transcript = toLines(ev.transcript);
  publish(record.call_id, { type: 'transcript', lines: record.transcript });
  const started = performance.now();
  let answer;
  try {
    answer = await callAgent('turn', {
      call_id: record.call_id,
      firm: record.firm,
      transcript: record.transcript,
      state: record.state,
      reminder: ev.interaction_type === 'reminder_required',
    });
  } catch (err) {
    log(record.call_id, 'your agent failed on /turn:', err.message);
    publish(record.call_id, { type: 'note', text: `Your agent failed: ${err.message}`, error: true });
    if (ev.response_id === record.latest) {
      send({ response_type: 'response', response_id: ev.response_id, content: HOLD_LINE, content_complete: true });
    }
    return;
  }
  const ms = Math.round(performance.now() - started);
  // The caller kept talking and Retell asked again; it has already discarded this turn.
  const stale = ev.response_id !== record.latest;
  record.turns.push({ response_id: ev.response_id, ms, say: answer.say ?? '', end_call: Boolean(answer.end_call), stale });
  if (stale) return;
  if (answer.state !== undefined) record.state = answer.state;
  send({
    response_type: 'response',
    response_id: ev.response_id,
    content: String(answer.say ?? ''),
    content_complete: true,
    end_call: Boolean(answer.end_call),
  });
  // Retell's next update replaces this; a call's last line gets no update, so keep it here.
  record.transcript = [...record.transcript, { role: 'agent', text: String(answer.say ?? '') }];
  log(record.call_id, `turn ${ev.response_id}: your agent answered in ${ms} ms${answer.end_call ? ', ending the call' : ''}`);
  publish(record.call_id, { type: 'note', text: `Your agent answered in ${ms} ms.` });
}

async function onCallSocket(ws, callId) {
  // Retell's call ids start with "call_" and the simulator's with "sim_"; anything
  // else is the tunnel's own reachability check.
  const real = callId.startsWith('call_') || callId.startsWith('sim_');
  const send = (msg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };
  send({ response_type: 'config', config: { auto_reconnect: true, call_details: true } });
  if (!real) {
    send({ response_type: 'response', response_id: 0, content: '', content_complete: true });
    return;
  }
  let record = calls.get(callId);
  const reconnect = Boolean(record);
  if (!record) {
    record = {
      call_id: callId,
      firm: null,
      started_at: new Date().toISOString(),
      transcript: [],
      turns: [],
      state: null,
      open: 0,
      latest: 0,
    };
    calls.set(callId, record);
  }
  record.open += 1;

  ws.on('message', (data) => {
    let ev;
    try {
      ev = JSON.parse(String(data));
    } catch {
      return;
    }
    if (ev.interaction_type === 'ping_pong') send({ response_type: 'ping_pong', timestamp: Date.now() });
    else if (ev.interaction_type === 'update_only') {
      record.transcript = toLines(ev.transcript);
      publish(callId, { type: 'transcript', lines: record.transcript });
    } else if (ev.interaction_type === 'response_required' || ev.interaction_type === 'reminder_required') {
      reply(record, ev, send);
    }
  });
  ws.on('close', () => {
    record.open -= 1;
    // Retell may reconnect a dropped socket, so a live call is over once none
    // reopens. The simulator never reconnects.
    const grace = callId.startsWith('sim_') ? 0 : 6000;
    setTimeout(() => {
      if (record.open === 0 && !record.done) record.done = finishCall(record);
    }, grace);
  });

  // Response 0 is the opening line, so the agent speaks first. A reconnect stays quiet.
  if (reconnect) {
    send({ response_type: 'response', response_id: 0, content: '', content_complete: true });
    return;
  }
  // Retell can open the socket before create-web-call has returned the call id here.
  record.firm = (await waitFor(() => firmFor.get(callId), 3000)) ?? null;
  log(callId, `connected, firm ${record.firm ?? '(none)'}`);
  publish(callId, { type: 'note', text: `Connected to the starter (firm: ${record.firm ?? 'none'}).` });
  try {
    const opening = await callAgent('start', { call_id: callId, firm: record.firm, state: null });
    if (opening.state !== undefined) record.state = opening.state;
    record.opening = opening.say ?? '';
    send({ response_type: 'response', response_id: 0, content: String(opening.say ?? ''), content_complete: true });
  } catch (err) {
    log(callId, `your agent at ${AGENT_URL} failed on /start:`, err.message);
    publish(callId, { type: 'note', text: `Your agent failed on /start: ${err.message}`, error: true });
    send({ response_type: 'response', response_id: 0, content: HOLD_LINE, content_complete: true });
  }
}

const simulator = createSimulator({
  llmUrl: `ws://127.0.0.1:${LLM_PORT}/llm/${SECRET}`,
  apiKey: env.OPENAI_API_KEY,
  personas: () => listMarkdown('personas'),
  registerCall: (id, firm, simulation) => {
    firmFor.set(id, firm);
    simulationFor.set(id, simulation);
  },
  awaitFinish: async (id) => {
    const done = await waitFor(() => calls.get(id)?.done, 15_000);
    return done ? await done : null;
  },
  emit: emitSim,
});

// ---- Pages and API (local only) ----

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sendFile(res, name, type) {
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  fs.createReadStream(path.join(PUBLIC, name)).pipe(res);
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}

function retellError(body) {
  return body?.message ?? body?.error_message ?? body?.error ?? 'no message';
}

function checkFirm(firm) {
  if (!listFirms().some((f) => f.id === firm)) throw new Error(`Unknown firm "${firm}"`);
  return firm;
}

async function startWebCall(req, res) {
  const { firm } = await readJson(req);
  checkFirm(firm);
  if (!LIVE_CALLS) {
    return sendJson(res, 400, { error: 'Live calls need RETELL_API_KEY and RETELL_AGENT_ID in .env' });
  }
  if (!tunnelHost) {
    return sendJson(res, 503, { error: 'The tunnel is not up yet. Wait for "tunnel ready" in the terminal.' });
  }
  const r = await fetch(`${RETELL_API}/v3/create-web-call`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RETELL_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      agent_id: env.RETELL_AGENT_ID,
      agent_override: {
        agent: {
          // Retell settings for this call: voice, speed, turn-taking.
          ...readConfig('voice.json'),
          // The tunnel's hostname is new on every start, so each call carries the current one.
          response_engine: { type: 'custom-llm', llm_websocket_url: `wss://${tunnelHost}/llm/${SECRET}` },
        },
      },
    }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    log('Retell refused the call:', r.status, retellError(body));
    return sendJson(res, 502, { error: `Retell answered ${r.status}: ${retellError(body)}` });
  }
  firmFor.set(body.call_id, firm);
  log(body.call_id, 'call created');
  sendJson(res, 200, {
    call_id: body.call_id,
    access_token: body.access_token,
    transport: body.transport,
    ice_servers: body.ice_servers,
  });
}

async function startSimulation(req, res) {
  if (!env.OPENAI_API_KEY) return sendJson(res, 400, { error: 'OPENAI_API_KEY is missing from .env' });
  const { firm, personas, reps, noise, maxTurns } = await readJson(req);
  checkFirm(firm);
  if (!Array.isArray(personas) || personas.length === 0) return sendJson(res, 400, { error: 'Pick at least one persona' });
  const ids = simulator.run({
    firm,
    personaIds: personas,
    reps: Math.min(Math.max(Number(reps) || 1, 1), 10),
    noise: Boolean(noise),
    maxTurns: Math.min(Math.max(Number(maxTurns) || 30, 2), 60),
  });
  sendJson(res, 200, { calls: ids });
}

const routes = {
  'GET /': (req, res) => sendFile(res, 'index.html', 'text/html; charset=utf-8'),
  'GET /call.js': (req, res) => sendFile(res, 'call.js', 'text/javascript'),
  'GET /sim': (req, res) => sendFile(res, 'sim.html', 'text/html; charset=utf-8'),
  'GET /sim.js': (req, res) => sendFile(res, 'sim.js', 'text/javascript'),
  'GET /api/firms': (req, res) => sendJson(res, 200, listFirms()),
  'GET /api/personas': (req, res) => sendJson(res, 200, listMarkdown('personas')),
  'GET /api/sim/events': (req, res) => openStream(req, res, simWatchers, simSnapshots.values()),
  'POST /web-call': startWebCall,
  'POST /api/sim': startSimulation,
};

const pageServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const handler = routes[`${req.method} ${url.pathname}`];
  // A custom header forces a CORS preflight, which this server never answers, so
  // another website open in the browser cannot start calls or simulations.
  if (handler && req.method === 'POST' && req.headers['x-starter'] !== '1') {
    return sendJson(res, 403, { error: 'Missing X-Starter header' });
  }
  if (handler) {
    return Promise.resolve(handler(req, res)).catch((err) => {
      log(`${req.method} ${url.pathname} failed:`, err.message);
      if (!res.headersSent) sendJson(res, 400, { error: err.message });
    });
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (req.method === 'GET' && parts.length === 2 && parts[0] === 'events') {
    const set = watchers.get(parts[1]) ?? new Set();
    watchers.set(parts[1], set);
    return openStream(req, res, set, history.get(parts[1]) ?? []);
  }
  res.writeHead(404).end();
});

// ---- Retell's custom LLM websocket (the tunnel and the simulator connect here) ----

const llmServer = http.createServer((req, res) => res.writeHead(404).end());
const wss = new WebSocketServer({ noServer: true });
llmServer.on('upgrade', (req, socket, head) => {
  const parts = (req.url ?? '').split('?')[0].split('/').filter(Boolean);
  const a = Buffer.from(parts[1] ?? '');
  const b = Buffer.from(SECRET);
  const ok =
    parts.length === 3 &&
    parts[0] === 'llm' &&
    a.length === b.length &&
    crypto.timingSafeEqual(a, b) &&
    /^[A-Za-z0-9_-]+$/.test(parts[2]);
  if (!ok) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => onCallSocket(ws, parts[2]));
});

// ---- Cloudflare quick tunnel ----

let tunnelHost = null;
let tunnelProcess = null;

// A new tunnel hostname takes a few seconds to appear in DNS, and the operating
// system caches a "not found" for a minute, so the check asks public resolvers.
const resolver = new dns.promises.Resolver();
resolver.setServers(['1.1.1.1', '8.8.8.8']);
function freshLookup(hostname, options, callback) {
  resolver.resolve4(hostname).then(
    (addresses) =>
      options?.all
        ? callback(null, addresses.map((address) => ({ address, family: 4 })))
        : callback(null, addresses[0], 4),
    (err) => callback(err)
  );
}

function reachableFromOutside(host) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`wss://${host}/llm/${SECRET}/check_${Date.now()}`, { lookup: freshLookup });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), 5000);
    ws.on('message', (d) => done(String(d).includes('"config"')));
    ws.on('unexpected-response', () => done(false));
    ws.on('error', () => done(false));
  });
}

async function waitUntilReachable(host) {
  const started = Date.now();
  while (Date.now() - started < 180_000) {
    await sleep(3000);
    if (await reachableFromOutside(host)) {
      tunnelHost = host;
      log(`tunnel ready. Live calls: http://localhost:${PAGE_PORT}  Simulator: http://localhost:${PAGE_PORT}/sim`);
      return;
    }
  }
  log('the tunnel never answered from outside. Live calls will not work; the simulator still does.');
}

function startTunnel() {
  tunnelProcess = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://localhost:${LLM_PORT}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  tunnelProcess.on('error', (err) => {
    log(err.code === 'ENOENT' ? 'cloudflared is not installed; see README.md.' : `cloudflared did not start: ${err.message}`);
  });
  tunnelProcess.on('exit', (code) => {
    tunnelHost = null;
    if (code !== null) log(`cloudflared exited (${code}). Restart the starter for live calls.`);
  });
  let found = false;
  const scan = (chunk) => {
    const match = !found && String(chunk).match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/);
    if (!match) return;
    found = true;
    log('tunnel created, checking it from outside...');
    waitUntilReachable(match[1]);
  };
  tunnelProcess.stdout.on('data', scan);
  tunnelProcess.stderr.on('data', scan);
}

// ---- The agent process ----

let agentProcess = null;

function relayLines(stream) {
  let pending = '';
  stream.on('data', (chunk) => {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) console.log(`[agent] ${line}`);
  });
}

// Runs agent/server.mjs, restarting it whenever a file it loads changes. Set
// AGENT_COMMAND in .env to run an agent written in something else, or to "none"
// to start one yourself at AGENT_URL.
function startAgent() {
  const command = env.AGENT_COMMAND;
  if (command === 'none') {
    log(`expecting your agent at ${AGENT_URL}`);
    return;
  }
  const options = { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] };
  agentProcess = command
    ? spawn(command, { ...options, shell: true, detached: process.platform !== 'win32' })
    : spawn(process.execPath, ['--watch', 'agent/server.mjs'], options);
  relayLines(agentProcess.stdout);
  relayLines(agentProcess.stderr);
  agentProcess.on('exit', (code) => log(`agent process exited (${code})`));
}

function stopChildren() {
  tunnelProcess?.kill();
  if (!agentProcess) return;
  try {
    if (env.AGENT_COMMAND && process.platform !== 'win32') process.kill(-agentProcess.pid);
    else agentProcess.kill();
  } catch {
    // Already gone.
  }
}

process.on('exit', stopChildren);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));

pageServer.listen(PAGE_PORT, '127.0.0.1', () => {
  log(`starter running. Simulator: http://localhost:${PAGE_PORT}/sim`);
  startAgent();
  llmServer.listen(LLM_PORT, '127.0.0.1', () => {
    if (LIVE_CALLS) startTunnel();
    else log('RETELL_API_KEY or RETELL_AGENT_ID is missing from .env, so live calls are off; the simulator works.');
  });
});
