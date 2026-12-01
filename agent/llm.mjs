// Minimal OpenAI chat client used by the intake agent.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MODEL = 'gpt-5.6-luna';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function apiKey() {
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;
  const file = path.join(ROOT, '.env');
  const line = fs.existsSync(file) && fs.readFileSync(file, 'utf8').match(/^\s*OPENAI_API_KEY\s*=\s*(.*?)\s*$/m);
  if (line) return line[1].replace(/^(['"])(.*)\1$/, '$2');
  throw new Error('OPENAI_API_KEY is missing from .env');
}

export async function chat(messages) {
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages }),
  });
  const body = await r.json();
  if (!r.ok) throw new Error(`OpenAI answered ${r.status}: ${body.error?.message}`);
  return body.choices[0].message.content.trim();
}
