// Source of the call page script. It ships prebuilt as public/call.js (bundled with
// esbuild from retell-client-js-sdk 3.0.3), so you don't need to build it.
import { RetellWebClient } from 'retell-client-js-sdk';

const $ = (id) => document.getElementById(id);
let client = null;
let feed = null;

function note(text, kind = '') {
  const li = document.createElement('li');
  li.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  if (kind) li.className = kind;
  $('notes').append(li);
}

function showTranscript(lines) {
  const box = $('transcript');
  box.replaceChildren(
    ...lines.map((l) => {
      const p = document.createElement('p');
      p.className = l.role;
      p.textContent = `${l.role === 'agent' ? 'Agent' : 'You'}: ${l.text}`;
      return p;
    })
  );
  box.scrollTop = box.scrollHeight;
}

function reset() {
  $('call').disabled = false;
  $('hangup').disabled = true;
  client = null;
}

async function startCall() {
  $('call').disabled = true;
  $('notes').replaceChildren();
  $('transcript').replaceChildren();
  note('Asking the local server to create a web call…');
  let body;
  try {
    const r = await fetch('/web-call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Starter': '1' },
      body: JSON.stringify({ firm: $('firm').value }),
    });
    body = await r.json();
    if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
  } catch (err) {
    note(`Could not create the call: ${err.message}`, 'error');
    reset();
    return;
  }
  note(`Call ${body.call_id} created. Connecting audio…`);

  // The gateway transport carries audio only; the transcript comes from our server.
  feed?.close();
  feed = new EventSource(`/events/${body.call_id}`);
  feed.onmessage = (m) => {
    const event = JSON.parse(m.data);
    if (event.type === 'transcript') showTranscript(event.lines);
    if (event.type === 'note') note(event.text, event.error ? 'error' : '');
    if (event.type === 'report') note(`Retell's record: ${JSON.stringify(event.report)}`, 'report');
  };

  client = new RetellWebClient();
  client.on('call_started', () => note('Connected. The agent should greet you.'));
  client.on('call_ended', () => {
    note('Call ended. The run file is saved in a few seconds.');
    reset();
  });
  client.on('error', (err) => {
    note(`Call error: ${err}`, 'error');
    client?.stopCall();
    reset();
  });
  client.on('audio_blocked', () => {
    note('The browser blocked the agent\'s audio. Click anywhere on the page.', 'error');
    document.addEventListener('click', () => client?.startAudioPlayback(), { once: true });
  });

  await client.startCall({
    accessToken: body.access_token,
    callId: body.call_id,
    transport: body.transport,
    iceServers: body.ice_servers,
  });
  client?.startAudioPlayback().catch(() => {});
  $('hangup').disabled = false;
}

fetch('/api/firms')
  .then((r) => r.json())
  .then((firms) => {
    $('firm').replaceChildren(
      ...firms.map((f) => {
        const option = document.createElement('option');
        option.value = f.id;
        option.textContent = f.title;
        return option;
      })
    );
  });

$('call').addEventListener('click', () => {
  startCall().catch((err) => {
    note(`Could not start the call: ${err.message}`, 'error');
    reset();
  });
});
$('hangup').addEventListener('click', () => client?.stopCall());
