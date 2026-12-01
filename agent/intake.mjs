// The intake agent. It asks the firm's common questions in order, works out the
// caller's case type, asks that case type's questions in order, and at the end
// pulls the caller's answers out of the transcript.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chat } from './llm.mjs';

const CONFIG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'config');

const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(CONFIG, ...parts), 'utf8'));
const loadFirm = (id) => readJson('firms', `${id}.json`);
const loadCaseType = (id) => readJson('case-types', `${id}.json`);

function systemPrompt(firm) {
  return `You are an intake assistant answering the phone for ${firm.name}, ${firm.description}. ${firm.notes} Keep your replies short because they will be spoken aloud.`;
}

function asMessages(transcript) {
  return transcript.map((line) => ({ role: line.role === 'agent' ? 'assistant' : 'user', content: line.text }));
}

async function pickCaseType(firm, transcript) {
  const options = firm.case_types.map((id) => `${id} (${loadCaseType(id).label})`).join(', ');
  const reply = await chat([
    {
      role: 'system',
      content: `Classify the caller's legal case. Options: ${options}. Reply with the id only, or "general" if none fit.`,
    },
    { role: 'user', content: transcript.filter((l) => l.role === 'user').map((l) => l.text).join('\n') },
  ]);
  const id = reply.trim().toLowerCase();
  return firm.case_types.includes(id) ? id : 'general';
}

// POST /start { call_id, firm, state }
export async function start({ firm: firmId }) {
  const firm = loadFirm(firmId);
  const [first, ...rest] = firm.common_questions;
  return {
    say: `${firm.greeting} ${first.text}`,
    state: { asked: [first], queue: rest, case_type: null, replies: {} },
  };
}

// POST /turn { call_id, firm, transcript, state, reminder }
export async function turn({ firm: firmId, transcript, state, reminder }) {
  const firm = loadFirm(firmId);
  const current = state.asked.at(-1);
  if (reminder) return { say: `Are you still there? ${current.text}`, state };

  // The caller's last line is the reply to the question just asked.
  const lastCallerLine = transcript.findLast((line) => line.role === 'user');
  state.replies[current.id] = lastCallerLine?.text ?? '';

  if (state.queue.length === 0 && !state.case_type) {
    state.case_type = await pickCaseType(firm, transcript);
    state.queue = loadCaseType(state.case_type).questions;
  }
  const next = state.queue.shift();
  if (!next) return { say: firm.closing, end_call: true, state };
  state.asked.push(next);

  const say = await chat([
    { role: 'system', content: systemPrompt(firm) },
    ...asMessages(transcript),
    { role: 'system', content: `Ask the caller the next question: "${next.text}"` },
  ]);
  return { say, state };
}

// POST /finish { call_id, firm, transcript, state }
// Answer extraction is not built yet.
export async function finish({ state }) {
  return { case_type: state?.case_type ?? null, answers: [] };
}
