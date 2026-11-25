import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildSystem } from './prompt.js';
import { streamMock } from './mock.js';
import { registerGeocode } from './geocode.js';
import { registerFx } from './fx.js';
import { registerRoute } from './route.js';
import { PROVIDER, MODEL, streamReply, friendlyError } from './ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const PORT = Number(process.env.PORT) || 3000;

// Sentinel the client watches for if the stream fails after it has started.
const ERR_MARK = '\u0000MAVI_ERROR:';
// Tells the client to discard what it has so far: the connection dropped and we're asking again.
const RESET_MARK = '\u0000MAVI_RESET\u0000';
const MAX_ROUNDS = 3;   // first attempt + 2 re-asks after a dropped stream

const MAX_MESSAGES = 40;
const MAX_CHARS = 8000;
const MAX_TRIP_CHARS = 40000;

const app = express();
app.use(express.json({ limit: '256kb' }));
app.use(express.static(PUBLIC_DIR));
app.use('/vendor/leaflet', express.static(path.join(__dirname, '..', 'node_modules', 'leaflet', 'dist')));

registerGeocode(app);
registerFx(app);
registerRoute(app);

app.get('/api/health', (_req, res) => {
  res.json({ mode: PROVIDER === 'mock' ? 'mock' : 'live', provider: PROVIDER, model: MODEL });
});

function validate(body) {
  const { messages, trip } = body ?? {};
  if (!Array.isArray(messages) || messages.length === 0) return 'messages must be a non-empty array';
  if (messages.length > MAX_MESSAGES) return `at most ${MAX_MESSAGES} messages`;
  for (const m of messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) return 'invalid role';
    if (typeof m.content !== 'string' || !m.content.trim()) return 'content must be a non-empty string';
    if (m.content.length > MAX_CHARS) return `message longer than ${MAX_CHARS} characters`;
  }
  if (messages[0].role !== 'user') return 'first message must be from the user';
  if (messages.at(-1).role !== 'user') return 'last message must be from the user';
  if (trip != null && (typeof trip !== 'object' || JSON.stringify(trip).length > MAX_TRIP_CHARS)) return 'invalid trip';
  return null;
}

app.post('/api/chat', async (req, res) => {
  const problem = validate(req.body);
  if (problem) return res.status(400).json({ error: problem });

  const ctl = new AbortController();
  let closed = false;
  res.on('close', () => { closed = true; if (!res.writableEnded) ctl.abort(); });

  res.status(200);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');

  if (PROVIDER === 'mock') return streamMock(res, () => closed);

  const { messages, trip } = req.body;
  let wrote = false;
  let raw = '';
  // Keep the last raw reply on disk so a bad itinerary can be inspected (server/.cache/last-reply.txt).
  const dump = () => fs.mkdir(path.join(__dirname, '.cache'), { recursive: true })
    .then(() => fs.writeFile(path.join(__dirname, '.cache', 'last-reply.txt'), raw))
    .catch(() => {});
  try {
    let stopReason, detail;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (round > 0) {
        console.warn(`[mavi:${PROVIDER}] stream dropped (${detail}); asking again in 2s (${round}/${MAX_ROUNDS - 1})`);
        res.write(RESET_MARK);
        raw = '';
        await new Promise(r => setTimeout(r, 2000));
        if (closed) break;
      }
      ({ stopReason, detail } = await streamReply({
        system: buildSystem(trip),
        messages: messages.map(m => ({ role: m.role, content: m.content })),
        signal: ctl.signal,
        onText: t => { wrote = true; raw += t; res.write(t); },
      }));
      if (stopReason !== 'cut' || closed) break;
    }
    dump();
    if (stopReason === 'max_tokens') {
      res.write(`${ERR_MARK}The plan was too long and got cut off. Ask for fewer days or fewer items per day.`);
    } else if (stopReason === 'cut') {
      res.write(`${ERR_MARK}The AI stopped mid-reply (${detail}). Send that message again.`);
    }
    res.end();
  } catch (err) {
    if (closed) return; // client hung up (Stop button); nothing to report
    console.error(`[mavi:${PROVIDER}]`, err?.status ?? '', err?.message ?? err);
    const msg = friendlyError(err);
    if (!wrote && !res.headersSent) return res.status(err?.status === 429 ? 429 : 502).json({ error: msg });
    res.end(`${ERR_MARK}${msg}`);
  }
});

app.listen(PORT, () => {
  const mode = PROVIDER === 'mock' ? 'MOCK mode: add GEMINI_API_KEY to .env' : `${PROVIDER}, ${MODEL}`;
  console.log(`Travel.io running at http://localhost:${PORT}  (${mode})`);
});
