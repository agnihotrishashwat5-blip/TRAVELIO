// Currency conversion via Frankfurter (free, no key, European Central Bank rates, updated daily).
// GET /api/fx?from=EUR&to=INR  ->  { from, to, rate, date }
const BASES = (process.env.FX_BASE_URL
    ? [process.env.FX_BASE_URL]
    : ['https://api.frankfurter.dev/v1', 'https://api.frankfurter.app']).map(u => u.replace(/\/$/, ''));
const TTL_MS = 6 * 60 * 60 * 1000;   // rates change once a day; 6 h is plenty fresh
const cache = new Map();             // "EUR>INR" -> { value, at } ; value null = unsupported pair

async function fetchRate(from, to) {
    let lastErr;
    for (const base of BASES) {
        try {
            const r = await fetch(`${base}/latest?base=${from}&symbols=${to}`, { signal: AbortSignal.timeout(6000) });
            if (r.status === 404 || r.status === 422) return null;            // currency not supported
            if (!r.ok) throw new Error(`Frankfurter ${r.status}`);
            const j = await r.json();
            const rate = Number(j?.rates?.[to]);
            return Number.isFinite(rate) && rate > 0 ? { from, to, rate, date: j.date } : null;
        } catch (e) { lastErr = e; }
    }
    throw lastErr;
}

export function registerFx(app) {
    app.get('/api/fx', async (req, res) => {
        const from = String(req.query.from || '').toUpperCase();
        const to = String(req.query.to || '').toUpperCase();
        if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) return res.status(400).json({ error: 'from and to must be 3-letter currency codes' });
        if (from === to) return res.json({ from, to, rate: 1, date: null });
        const key = `${from}>${to}`;
        const hit = cache.get(key);
        if (hit && Date.now() - hit.at < TTL_MS) return hit.value ? res.json(hit.value) : res.status(404).json({ error: 'unsupported currency' });
        try {
            const value = await fetchRate(from, to);
            cache.set(key, { value, at: Date.now() });
            if (!value) return res.status(404).json({ error: 'unsupported currency' });
            res.json(value);
        } catch (e) {
            console.error('[fx]', e.message);
            if (hit?.value) return res.json(hit.value);   // stale rate beats no rate
            res.status(503).json({ error: 'exchange rates unavailable' });
        }
    });
}
