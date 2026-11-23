// Diagnostic: why do Gemini replies stop early?
// Run from the project folder:  node server/diag.js            (uses GEMINI_MODEL)
//                               node server/diag.js gemini-flash-lite-latest
// Prints no secrets.
import 'dotenv/config';
import { buildSystem } from './prompt.js';

const KEY = process.env.GEMINI_API_KEY;
const BASE = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, '');
const MODEL = process.argv[2] || process.env.GEMINI_MODEL || 'gemini-flash-latest';
if (!KEY) { console.error('GEMINI_API_KEY is empty in .env'); process.exit(1); }

const messages = [
    { role: 'system', content: buildSystem(null) },
    { role: 'user', content: 'Weekend in Goa for two, ₹25,000, beaches and cafés' },
];

async function call(variant, extra) {
    const body = { model: MODEL, messages, max_tokens: 12000, ...extra };
    const t0 = Date.now();
    const res = await fetch(`${BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
        body: JSON.stringify(body),
    });
    console.log(`\n=== ${variant} | model=${MODEL} | HTTP ${res.status} | ${Object.keys(extra).join(', ')}`);
    if (!res.ok) { console.log((await res.text()).slice(0, 500)); return; }

    if (!extra.stream) {
        const j = await res.json();
        const c = j.choices?.[0];
        const text = c?.message?.content ?? '';
        console.log(`time ${Date.now() - t0} ms | finish_reason=${c?.finish_reason} | ${text.length} chars | has </itinerary>: ${text.includes('</itinerary>')}`);
        console.log('usage:', JSON.stringify(j.usage));
        console.log('ending:', JSON.stringify(text.slice(-120)));
        return;
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '', chars = 0, events = 0, gotDone = false;
    const tail = [], odd = [];
    for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            if (!line.startsWith('data:')) { odd.push(line.slice(0, 200)); continue; }
            const p = line.slice(5).trim();
            if (p === '[DONE]') { gotDone = true; continue; }
            events++;
            tail.push(p.slice(0, 400)); if (tail.length > 3) tail.shift();
            try { chars += JSON.parse(p).choices?.[0]?.delta?.content?.length ?? 0; } catch { odd.push('unparsable: ' + p.slice(0, 200)); }
        }
    }
    console.log(`time ${Date.now() - t0} ms | ${events} events | ${chars} chars | [DONE]: ${gotDone} | leftover buffer: ${JSON.stringify(buf.slice(0, 200))}`);
    if (odd.length) console.log('non-data lines:', odd.slice(0, 5));
    console.log('last events:'); tail.forEach(t => console.log('  ', t));
}

const runs = [
    ['A: streaming, as the app sends it', { stream: true, reasoning_effort: 'low' }],
    ['B: one piece, as the app sends it', { reasoning_effort: 'low' }],
    ['C: one piece, no reasoning_effort', {}],
];
for (const [name, extra] of runs) {
    try { await call(name, extra); } catch (e) { console.log(`\n=== ${name}\nFAILED: ${e.message}`); }
}
