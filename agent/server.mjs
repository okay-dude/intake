// HTTP server for the intake agent. The starter calls /start, /turn and /finish
// during every call, live or simulated (README.md has the contract). The logic is
// in intake.mjs. `npm start` runs this file and restarts it whenever you save.

import http from 'node:http';
import { finish, start, turn } from './intake.mjs';

const PORT = Number(process.env.AGENT_PORT ?? 8790);
const routes = { start, turn, finish };

http
  .createServer(async (req, res) => {
    const name = (req.url ?? '').slice(1);
    if (req.method !== 'POST' || !Object.hasOwn(routes, name)) {
      res.writeHead(404).end();
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    try {
      const body = await routes[name](JSON.parse(raw || '{}'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    } catch (err) {
      console.error(`/${name} failed:`, err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  })
  .listen(PORT, '127.0.0.1', () => console.log(`agent listening on http://localhost:${PORT}`));
