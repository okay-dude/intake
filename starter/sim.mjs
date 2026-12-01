// Call simulator: an OpenAI model plays a caller from personas/ against your agent.
// It connects to the starter the way Retell does, so a simulated call runs the same
// code as a live one: your /start, /turn and /finish, the kept state, the run file.

import crypto from 'node:crypto';
import WebSocket from 'ws';

const CALLER_MODEL = 'gpt-4.1';
const REPLY_TIMEOUT_MS = 20_000;
const CONCURRENCY = 3;

// Appended to every persona.
const CALLER_RULES = `

You are on a live phone call with a law firm's intake line; the other speaker works for the firm. Reply with ONLY your next spoken line, in character, with no narration, no quotes and no speaker labels. Talk the way real callers do: answer in your own words, and when you tell what happened, tell it as a story with whatever details come to mind, not as a list. Use only the facts above. If you are asked something they don't cover, say you're not sure. Never volunteer that you are simulated. When the other speaker says goodbye and you have nothing more to say, reply exactly [HANGUP]. If your character decides to hang up, reply exactly [HANGUP].`;

const NEGATIONS = new Set(['never', 'none', 'nothing', 'nobody', 'neither', 'nowhere']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rng(seedText) {
  let seed = crypto.createHash('sha256').update(seedText).digest().readUInt32LE(0);
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };
}

// Speech-to-text mistakes seen on real calls: phone numbers split into chunks,
// choppy segmentation and the odd dropped word. Seeded, so a rerun of the same
// call hears the same mistakes. The caller's clean line is kept next to it.
export function addSttNoise(text, seedText) {
  const r = rng(seedText);
  let out = text.replace(/\b(\d{3})[-. ]?(\d{3})[-. ](\d{4})\b/g, (_m, a, b, c) => {
    const roll = r();
    if (roll < 0.33) return `${a}${b}${c}`;
    if (roll < 0.66) return `${a}, ${b}, ${c}`;
    return `${a} ${b} ${c.slice(0, 2)} ${c.slice(2)}`;
  });
  out = out.replace(/\b\d{7,11}\b/g, (m) => {
    if (r() < 0.4) return m;
    const parts = [];
    for (let i = 0; i < m.length; ) {
      const n = 2 + Math.floor(r() * 3);
      parts.push(m.slice(i, i + n));
      i += n;
    }
    return parts.join(r() < 0.5 ? '. ' : ' ');
  });
  const words = out.split(' ');
  const heard = [];
  for (const w of words) {
    const roll = r();
    // A dropped word must not flip what the caller said, so negations and
    // contractions ("not", "don't") always come through.
    const droppable = w.length > 3 && /^[A-Za-z]+[.,]?$/.test(w) && !NEGATIONS.has(w.toLowerCase().replace(/[.,]$/, ''));
    if (roll < 0.03 && words.length > 5 && droppable) continue;
    heard.push(roll < 0.07 && w.length > 2 && !/[.,!?;:]$/.test(w) ? `${w}.` : w);
  }
  return heard.join(' ').replace(/\s+/g, ' ').trim();
}

async function callerLine(apiKey, persona, lines) {
  const messages = [{ role: 'system', content: persona.text + CALLER_RULES }];
  // The caller sees the call from its side: the agent's lines arrive as the other
  // speaker, and its own lines are the clean versions it said.
  for (const line of lines) {
    messages.push(line.role === 'agent' ? { role: 'user', content: line.text } : { role: 'assistant', content: line.said });
  }
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: CALLER_MODEL, messages, temperature: 0.7, max_completion_tokens: 200 }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`OpenAI answered ${r.status}: ${body.error?.message ?? 'no message'}`);
  return (body.choices?.[0]?.message?.content ?? '').trim();
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`starter refused the socket (${res.statusCode})`)));
    ws.once('error', reject);
  });
}

// Collects the starter's replies by response id, the way Retell does.
function replyCollector(ws) {
  const replies = new Map();
  const entry = (id) => {
    if (!replies.has(id)) {
      let resolve;
      const done = new Promise((r) => {
        resolve = r;
      });
      replies.set(id, { text: '', end_call: false, complete: false, done, resolve });
    }
    return replies.get(id);
  };
  ws.on('message', (data) => {
    let ev;
    try {
      ev = JSON.parse(String(data));
    } catch {
      return;
    }
    if (ev.response_type !== 'response') return;
    const reply = entry(ev.response_id);
    reply.text += ev.content ?? '';
    if (ev.end_call) reply.end_call = true;
    if (ev.content_complete) {
      reply.complete = true;
      reply.resolve();
    }
  });
  return async (id) => {
    const reply = entry(id);
    const timeout = sleep(REPLY_TIMEOUT_MS).then(() => 'timeout');
    if ((await Promise.race([reply.done, timeout])) === 'timeout') {
      throw new Error(`no reply to turn ${id} within ${REPLY_TIMEOUT_MS / 1000} s`);
    }
    return { text: reply.text.trim(), end_call: reply.end_call };
  };
}

function latencyOf(lines) {
  const ms = lines.filter((l) => l.role === 'agent' && typeof l.ms === 'number').map((l) => l.ms);
  if (!ms.length) return null;
  return { avg: Math.round(ms.reduce((a, b) => a + b, 0) / ms.length), max: Math.max(...ms), turns: ms.length };
}

/**
 * deps: { llmUrl, apiKey, personas(), registerCall(id, firm, simulation), awaitFinish(id), emit(snapshot) }
 */
export function createSimulator(deps) {
  async function runOne(job) {
    const snap = {
      id: job.id,
      persona: job.persona.id,
      persona_title: job.persona.title,
      rep: job.rep,
      firm: job.firm,
      noise: job.noise,
      status: 'running',
      end_reason: null,
      lines: [],
      warnings: [],
    };
    const update = () => deps.emit({ ...snap, latency: latencyOf(snap.lines) });
    update();
    const simulation = { persona: job.persona.id, rep: job.rep, noise: job.noise, caller_model: CALLER_MODEL };
    deps.registerCall(job.id, job.firm, simulation);
    let ws;
    try {
      ws = await connect(`${deps.llmUrl}/${job.id}`);
      const waitReply = replyCollector(ws);
      const transcript = []; // what the agent hears
      const opening = await waitReply(0);
      if (opening.text) {
        snap.lines.push({ role: 'agent', text: opening.text });
        transcript.push({ role: 'agent', content: opening.text });
        update();
      }
      if (opening.end_call) snap.end_reason = 'agent_ended';
      for (let turn = 1; !snap.end_reason && turn <= job.maxTurns; turn += 1) {
        let said = await callerLine(deps.apiKey, job.persona, snap.lines);
        const label = said.match(/^\s*(caller|agent|receptionist|intake|me)\s*:\s*/i);
        if (label) {
          said = said.slice(label[0].length);
          snap.warnings.push(`turn ${turn}: the simulated caller added a speaker label`);
        }
        const hangup = /\[HANGUP\]/i.test(said);
        const clean = said.replace(/\[HANGUP\]/gi, '').trim();
        if (clean) {
          const heard = job.noise ? addSttNoise(clean, `${job.persona.id}:${job.rep}:${turn}`) : clean;
          snap.lines.push({ role: 'user', text: heard, said: clean });
          transcript.push({ role: 'user', content: heard });
          update();
          ws.send(JSON.stringify({ interaction_type: 'response_required', response_id: turn, transcript }));
          const started = Date.now();
          const reply = await waitReply(turn);
          snap.lines.push({ role: 'agent', text: reply.text, ms: Date.now() - started });
          transcript.push({ role: 'agent', content: reply.text });
          update();
          if (reply.end_call) snap.end_reason = 'agent_ended';
        }
        if (!snap.end_reason && (hangup || !clean)) snap.end_reason = 'caller_hung_up';
      }
      if (!snap.end_reason) {
        snap.end_reason = 'turn_cap';
        snap.warnings.push(`stopped after ${job.maxTurns} caller turns without the call ending`);
      }
    } catch (err) {
      snap.status = 'error';
      snap.end_reason = 'simulator_error';
      snap.error = err.message;
    }
    simulation.end_reason = snap.end_reason;
    simulation.caller_lines = snap.lines.filter((l) => l.role === 'user').map((l) => ({ said: l.said, heard: l.text }));
    simulation.warnings = snap.warnings;
    if (snap.error) simulation.error = snap.error;
    ws?.close();
    if (ws) {
      const record = await deps.awaitFinish(job.id);
      snap.finish = record?.finish ?? null;
      snap.run_file = record ? `runs/${job.id}.json` : null;
    }
    if (snap.status !== 'error') snap.status = 'done';
    update();
  }

  return {
    run({ firm, personaIds, reps, noise, maxTurns }) {
      const byId = new Map(deps.personas().map((p) => [p.id, p]));
      const jobs = [];
      for (const pid of personaIds) {
        const persona = byId.get(pid);
        if (!persona) continue;
        for (let rep = 1; rep <= reps; rep += 1) {
          jobs.push({ id: `sim_${crypto.randomBytes(6).toString('hex')}`, persona, rep, firm, noise, maxTurns });
        }
      }
      for (const job of jobs) {
        deps.emit({ id: job.id, persona: job.persona.id, persona_title: job.persona.title, rep: job.rep, firm, noise, status: 'queued', lines: [], warnings: [] });
      }
      const queue = [...jobs];
      const worker = async () => {
        while (queue.length) await runOne(queue.shift());
      };
      Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker)).catch((err) =>
        console.error('simulator stopped:', err)
      );
      return jobs.map((j) => j.id);
    },
  };
}
