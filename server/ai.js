// One interface over several AI providers:
//   streamReply({ system, messages, signal, onText }) -> { stopReason: 'end' | 'max_tokens' }
// Pick with AI_PROVIDER in .env (gemini | anthropic | groq | ollama | mock).
// If AI_PROVIDER is unset: Gemini if GEMINI_API_KEY is set, else Claude if ANTHROPIC_API_KEY is set, else mock.
import Anthropic from '@anthropic-ai/sdk';

const env = process.env;

// Gemini, Groq and Ollama all speak the OpenAI chat-completions format.
const OPENAI_COMPAT = {
    gemini: {
        baseUrl: env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai',
        key: env.GEMINI_API_KEY,
        model: env.GEMINI_MODEL || 'gemini-flash-latest',
        // Used when the main model is overloaded (503) or out of quota (429). Separate model = separate capacity and quota.
        // Comma-separated list, tried in order. Empty disables fallback.
        fallbackModels: (env.GEMINI_FALLBACK_MODEL ?? 'gemini-3.5-flash,gemini-flash-latest,gemini-flash-lite-latest,gemini-3.1-flash-lite')
            .split(',').map(m => m.trim()).filter(Boolean),
        // Gemini 3 models always think; "low" keeps replies fast and leaves room for the itinerary.
        extra: { reasoning_effort: 'low' },
        maxTokens: 12000,
    },
    groq: {
        baseUrl: env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
        key: env.GROQ_API_KEY,
        model: env.GROQ_MODEL || 'openai/gpt-oss-120b',
        extra: {},
        maxTokens: 5000,   // Groq's free tier counts tokens per minute tightly
    },
    ollama: {
        baseUrl: env.OLLAMA_BASE_URL || 'http://localhost:11434/v1',
        key: null,
        model: env.OLLAMA_MODEL || 'qwen3:8b',
        extra: {},
        maxTokens: 6000,
    },
};

function pickProvider() {
    const p = (env.AI_PROVIDER || '').toLowerCase().trim();
    if (p) return p;
    if (env.GEMINI_API_KEY) return 'gemini';
    if (env.ANTHROPIC_API_KEY) return 'anthropic';
    return 'mock';
}

export const PROVIDER = pickProvider();

if (!['mock', 'anthropic', ...Object.keys(OPENAI_COMPAT)].includes(PROVIDER)) {
    throw new Error(`Unknown AI_PROVIDER "${PROVIDER}". Use gemini, anthropic, groq, ollama or mock.`);
}
if (OPENAI_COMPAT[PROVIDER] && PROVIDER !== 'ollama' && !OPENAI_COMPAT[PROVIDER].key) {
    throw new Error(`AI_PROVIDER=${PROVIDER} but ${PROVIDER.toUpperCase()}_API_KEY is empty in .env`);
}
if (PROVIDER === 'anthropic' && !env.ANTHROPIC_API_KEY) {
    throw new Error('AI_PROVIDER=anthropic but ANTHROPIC_API_KEY is empty in .env');
}

export const MODEL =
    PROVIDER === 'anthropic' ? (env.MAVI_MODEL || 'claude-sonnet-5-5')
    : OPENAI_COMPAT[PROVIDER]?.model ?? null;

// ── Claude ───────────────────────────────────────────────
let anthropic = null;
async function streamAnthropic({ system, messages, signal, onText }) {
    anthropic ??= new Anthropic();
    const stream = anthropic.messages.stream({ model: MODEL, max_tokens: 8000, system, messages });
    signal.addEventListener('abort', () => stream.abort(), { once: true });
    stream.on('text', onText);
    const final = await stream.finalMessage();
    return { stopReason: final.stop_reason === 'max_tokens' ? 'max_tokens' : 'end' };
}

// ── OpenAI-compatible (Gemini / Groq / Ollama) ───────────
async function requestOpenAICompat(cfg, model, { system, messages, signal, onText }) {
    const res = await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {}),
        },
        body: JSON.stringify({
            model,
            stream: true,
            max_tokens: cfg.maxTokens,
            messages: [{ role: 'system', content: system }, ...messages],
            ...cfg.extra,
        }),
        signal,
    });

    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw Object.assign(new Error(`${PROVIDER} ${model} ${res.status}: ${body.slice(0, 400)}`), { status: res.status });
    }

    // Server-sent events: lines of "data: {json}", ending with "data: [DONE]".
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let finish = null;
    let chars = 0;
    let junk = '';   // non-SSE text in the stream; Gemini sends mid-stream errors this way
    const midStreamError = () => {
        try {
            const j = JSON.parse(junk.trim());
            const e = (Array.isArray(j) ? j[0] : j)?.error;
            return e ? `${e.code ?? '?'} ${e.status ?? ''} mid-stream: ${String(e.message ?? '').slice(0, 120)}`.trim() : null;
        } catch { return junk.trim() ? `unexpected stream content: ${junk.trim().slice(0, 120)}` : null; }
    };
    const result = (gotDone) => {
        // 'stop' is a normal finish; 'length' = token limit; anything else (or no reason / no [DONE]) = cut short.
        const reason = finish ?? midStreamError() ?? (gotDone ? 'none' : 'stream ended without [DONE]');
        console.log(`[mavi:${PROVIDER}] ${model} finished: reason=${reason}, ${chars} chars`);
        if (finish === 'stop') return { stopReason: 'end' };
        if (finish === 'length') return { stopReason: 'max_tokens' };
        return { stopReason: 'cut', detail: reason };
    };
    for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) { if (line) junk += line + '\n'; continue; }
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') return result(true);
            let j;
            try { j = JSON.parse(payload); } catch { continue; }
            if (j.error) throw Object.assign(new Error(`${PROVIDER}: ${j.error.message || 'stream error'}`), { status: j.error.code });
            const choice = j.choices?.[0];
            const text = choice?.delta?.content;
            if (text) { chars += text.length; onText(text); }
            if (choice?.finish_reason) finish = choice.finish_reason;
        }
    }
    junk += buf;   // whatever arrived after the last newline
    return result(false);
}

// Errors worth another attempt: overloaded, temporary server errors, or quota (the fallback has its own quota).
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Plan: every distinct model once (main first, then fallbacks); if all are busy, pause 3 s and go round once more.
// Retries only happen when the request fails before any text was streamed, so replies never get mixed.
async function streamOpenAICompat(cfg, args) {
    const models = [...new Set([cfg.model, ...(cfg.fallbackModels ?? [])])];
    const attempts = [...models, ...models];
    let lastErr;
    for (const [i, model] of attempts.entries()) {
        if (args.signal.aborted) throw lastErr ?? new Error('aborted');
        if (i === models.length) {
            console.warn(`[mavi:${PROVIDER}] all ${models.length} models busy; second round in 3s`);
            await sleep(3000);
        }
        let streamed = false;
        try {
            const out = await requestOpenAICompat(cfg, model, {
                ...args,
                onText: t => { streamed = true; args.onText(t); },
            });
            if (i > 0) console.log(`[mavi:${PROVIDER}] answered by ${model} after ${i} failed attempt(s)`);
            return out;
        } catch (err) {
            lastErr = err;
            if (streamed || args.signal.aborted || !RETRYABLE.has(Number(err.status))) throw err;
            console.warn(`[mavi:${PROVIDER}] ${model} returned ${err.status}; ${i < attempts.length - 1 ? 'retrying' : 'giving up'}`);
        }
    }
    throw lastErr;
}

export function streamReply(args) {
    if (PROVIDER === 'anthropic') return streamAnthropic(args);
    return streamOpenAICompat(OPENAI_COMPAT[PROVIDER], args);
}

export function friendlyError(err) {
    const s = Number(err?.status);
    if (s === 401 || s === 403) return `The ${PROVIDER} API key was rejected. Check it in .env.`;
    if (s === 404) return `Model "${MODEL}" wasn't found. Check the model name in .env.`;
    if (s === 429) return PROVIDER === 'gemini'
        ? 'Gemini quota reached. Wait a minute; if it keeps happening the daily quota is used up (resets 1:30 pm IST).'
        : 'Rate limited. Give it a few seconds and try again.';
    if (s === 529 || s === 503) return PROVIDER === 'gemini'
        ? "Gemini is overloaded right now (all fallback models too). This is on Google's side; try again in a minute."
        : 'The AI service is overloaded right now. Try again shortly.';
    if (s === 400) return 'The request was rejected (400). Try starting a new trip.';
    if (PROVIDER === 'ollama' && /ECONNREFUSED|fetch failed/i.test(String(err?.cause?.code || err?.message))) {
        return 'Ollama is not running. Start it, then try again.';
    }
    return 'Something went wrong talking to the AI. Try again.';
}
