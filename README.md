# Voice intake agent

Our team shipped a first version of a phone intake agent for personal injury law firms. Each firm configures the case types it takes and the questions to ask. The agent walks a caller through those questions on a voice call and returns the answers when the call ends.

It works end to end, but it isn't good yet. **Make it better, and show that it's better.** You choose what to work on. Live calls and simulated calls are how you'll find out what's wrong and check your changes.

## Run it

1. Install Node 20 or newer. For live calls, also install `cloudflared`, Cloudflare's free tunnel program (no account needed):
   - macOS: `brew install cloudflared`
   - Windows and Linux: https://developers.cloudflare.com/tunnel/downloads/
2. `npm install`
3. Copy `.env.example` to `.env` and paste in the keys your interviewer sends you.
4. `npm run check`, then `npm start`.

`npm start` also runs the agent, and restarts it whenever you save a file in `agent/`. A call in progress stays up while it restarts.

- **Live call:** http://localhost:8787. Pick a firm, click **Call**, and allow the microphone. Use headphones.
- **Simulated calls:** http://localhost:8787/sim. A model plays a caller from `personas/` and talks to the agent through the same path as a live call. Pick a firm and personas, then click **Run**. Each persona file lists the caller's true facts and how they behave on the phone.

Every call is saved to `runs/` with the transcript, each reply's latency, and the answers.

## How it's built

- `config/firms/`: one file per firm. Each lists the case types the firm takes, the questions it asks every caller, its greeting and closing, and notes.
- `config/case-types/`: the questions for each case type. `general` is used when the caller's case isn't one the firm takes.
- `config/voice.json`: Retell's voice and turn-taking settings, sent with every live call. [Retell's agent reference](https://docs.retellai.com/api-references/create-agent) explains each one.
- `agent/`: the agent. `intake.mjs` holds the logic, `llm.mjs` the model calls, and `server.mjs` the endpoints below.
- `personas/`: the simulated callers.
- `starter/`: the call plumbing and the simulator. You shouldn't need to change it.

## The agent's endpoints

The starter calls the agent with JSON over HTTP:

| Endpoint | Request body | Response |
|---|---|---|
| `POST /start` | `{ call_id, firm, state }` | `{ say, state }`: the opening line |
| `POST /turn` | `{ call_id, firm, transcript, state, reminder }` | `{ say, end_call, state }` |
| `POST /finish` | `{ call_id, firm, transcript, state }` | `{ answers: [...] }` |

- `transcript` is the whole call so far, as `[{ role, text }]`, where `role` is `agent` or `user` (the caller). It comes from speech to text.
- `state` is whatever the agent returned last time for this call. The starter keeps it, so it survives agent restarts.
- `reminder` is `true` when the caller has gone quiet.
- `end_call: true` hangs up after `say` is spoken.
- The caller hears silence while `/turn` runs.
- `/finish` should return one entry per question, with `question`, `answer` and `quote` (the caller's own words). The agent doesn't extract answers yet.

The keys are for this interview only and are revoked afterwards. `OPENAI_API_KEY` has a spending cap. Please don't share or commit them.
