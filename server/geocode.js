// Verifies itinerary coordinates against OpenStreetMap Nominatim.
// Usage policy (https://operations.osmfoundation.org/policies/nominatim/):
// max 1 request/second, identifying User-Agent, cache results. All three are enforced here.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = path.join(__dirname, '.cache', 'geocode.json');

const BASE_URL = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org/search';
const USER_AGENT = process.env.GEOCODER_USER_AGENT || 'Travelio/0.1 (student itinerary planner)';
const EMAIL = process.env.GEOCODER_EMAIL || '';
const MIN_GAP_MS = 1100;     // a bit over 1 req/s
const MAX_PENDING = 60;      // refuse rather than build an endless queue
const BOX_DEG = 0.4;         // default search box around the given point (~40 km)
const MAX_CACHE = 5000;

const cache = new Map();     // key -> { lat, lng, name } | null (null = looked up, not found)
const inflight = new Map();  // key -> Promise, so duplicate requests share one lookup
let chain = Promise.resolve();
let lastCall = 0;
let pending = 0;
let saveTimer = null;

async function loadCache() {
    try {
        const data = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'));
        for (const [k, v] of Object.entries(data)) cache.set(k, v);
        console.log(`[geocode] ${cache.size} cached lookups loaded`);
    } catch { /* first run */ }
}

function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
        try {
            while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
            await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
            await fs.writeFile(CACHE_FILE, JSON.stringify(Object.fromEntries(cache)));
        } catch (e) { console.error('[geocode] cache write failed:', e.message); }
    }, 2000);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Serialises calls so Nominatim never sees more than one request per MIN_GAP_MS from this server.
function throttled(fn) {
    pending++;
    const run = chain.then(async () => {
        const wait = lastCall + MIN_GAP_MS - Date.now();
        if (wait > 0) await sleep(wait);
        try { return await fn(); } finally { lastCall = Date.now(); pending--; }
    });
    chain = run.catch(() => {});
    return run;
}

async function queryNominatim(q, lat, lng, box = BOX_DEG) {
    const p = new URLSearchParams({ q, format: 'jsonv2', limit: '1' });
    if (lat != null && lng != null) {
        // viewbox = left,top,right,bottom; bounded=1 keeps "Central Park" from matching another city
        p.set('viewbox', [lng - box, lat + box, lng + box, lat - box].map(n => n.toFixed(4)).join(','));
        p.set('bounded', '1');
    }
    if (EMAIL) p.set('email', EMAIL);
    const res = await fetch(`${BASE_URL}?${p}`, {
        headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' },
        signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw Object.assign(new Error(`Nominatim responded ${res.status}`), { status: res.status });
    const arr = await res.json();
    const hit = Array.isArray(arr) ? arr[0] : null;
    if (!hit) return null;
    const out = { lat: Number(hit.lat), lng: Number(hit.lon), name: String(hit.display_name || '').slice(0, 200) };
    return Number.isFinite(out.lat) && Number.isFinite(out.lng) ? out : null;
}

const cacheKey = (q, lat, lng, box) =>
    `${q.toLowerCase().replace(/\s+/g, ' ').trim()}|${lat != null ? lat.toFixed(2) : ''},${lng != null ? lng.toFixed(2) : ''}|${box}`;

const parseCoord = (v, lim) => {
    if (v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && Math.abs(n) <= lim ? n : NaN;
};

export function registerGeocode(app) {
    loadCache();

    // GET /api/geocode?q=Louvre Museum&lat=48.85&lng=2.35
    app.get('/api/geocode', async (req, res) => {
        const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
        const lat = parseCoord(req.query.lat, 90);
        const lng = parseCoord(req.query.lng, 180);
        if (q.length < 2 || q.length > 150) return res.status(400).json({ error: 'q must be 2–150 characters' });
        if (Number.isNaN(lat) || Number.isNaN(lng) || (lat == null) !== (lng == null)) {
            return res.status(400).json({ error: 'lat and lng must both be valid numbers, or both omitted' });
        }

        const boxQ = Number(req.query.box);
        const box = Number.isFinite(boxQ) && boxQ >= 0.02 && boxQ <= 0.5 ? boxQ : BOX_DEG;
        const key = cacheKey(q, lat, lng, box);
        if (cache.has(key)) {
            const hit = cache.get(key);
            return res.json(hit ? { found: true, cached: true, ...hit } : { found: false, cached: true });
        }

        if (!inflight.has(key)) {
            if (pending >= MAX_PENDING) return res.status(503).json({ error: 'Geocoder busy, try again shortly' });
            const p = throttled(() => queryNominatim(q, lat, lng, box))
                .then(hit => { cache.set(key, hit); saveSoon(); return hit; })
                .finally(() => inflight.delete(key));
            inflight.set(key, p);
        }

        try {
            const hit = await inflight.get(key);
            res.json(hit ? { found: true, cached: false, ...hit } : { found: false, cached: false });
        } catch (err) {
            // Errors are not cached, so a later attempt can succeed.
            console.error('[geocode]', err.message);
            res.status(err.status === 429 ? 429 : 503).json({ error: 'Geocoding unavailable right now' });
        }
    });
}
