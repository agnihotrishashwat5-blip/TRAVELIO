// Road routes between a day's stops, via OSRM (open-source routing on OpenStreetMap data, no key).
// POST /api/route { points: [[lat,lng], ...] }  ->  { coords: [[lat,lng], ...], legs: [{ km, min }] }
// The public demo server allows ~1 request/second, so calls are serialised and results cached on disk.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = path.join(__dirname, '.cache', 'routes.json');
const BASE = (process.env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/$/, '');
const USER_AGENT = process.env.GEOCODER_USER_AGENT || 'Travelio/0.1 (student itinerary planner)';
const MIN_GAP_MS = 1100, MAX_POINTS = 25, MAX_CACHE = 500;

const cache = new Map();
const inflight = new Map();
let chain = Promise.resolve(), lastCall = 0, saveTimer = null;

async function loadCache() {
    try { for (const [k, v] of Object.entries(JSON.parse(await fs.readFile(CACHE_FILE, 'utf8')))) cache.set(k, v); } catch { }
}
function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
        try {
            while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
            await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
            await fs.writeFile(CACHE_FILE, JSON.stringify(Object.fromEntries(cache)));
        } catch (e) { console.error('[route] cache write failed:', e.message); }
    }, 2000);
}
function throttled(fn) {
    const run = chain.then(async () => {
        const wait = lastCall + MIN_GAP_MS - Date.now();
        if (wait > 0) await new Promise(r => setTimeout(r, wait));
        try { return await fn(); } finally { lastCall = Date.now(); }
    });
    chain = run.catch(() => {});
    return run;
}

async function queryOsrm(points) {
    const coords = points.map(([lat, lng]) => `${lng},${lat}`).join(';');
    const res = await fetch(`${BASE}/route/v1/driving/${coords}?overview=full&geometries=geojson&steps=false`, {
        headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(10000),
    });
    if (!res.ok && res.status !== 400) throw Object.assign(new Error(`OSRM ${res.status}`), { status: res.status });
    const j = await res.json();
    const r = j.routes?.[0];
    if (j.code !== 'Ok' || !r) return null;   // e.g. a point on an island with no road
    return {
        coords: r.geometry.coordinates.map(([lng, lat]) => [+lat.toFixed(5), +lng.toFixed(5)]),
        legs: r.legs.map(l => ({ km: +(l.distance / 1000).toFixed(2), min: Math.max(1, Math.round(l.duration / 60)) })),
    };
}

export function registerRoute(app) {
    loadCache();
    app.post('/api/route', async (req, res) => {
        const pts = req.body?.points;
        if (!Array.isArray(pts) || pts.length < 2 || pts.length > MAX_POINTS
            || !pts.every(p => Array.isArray(p) && p.length === 2 && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180 && p.every(Number.isFinite))) {
            return res.status(400).json({ error: `points must be 2–${MAX_POINTS} [lat, lng] pairs` });
        }
        const points = pts.map(([a, b]) => [+a.toFixed(5), +b.toFixed(5)]);
        const key = points.map(p => p.join(',')).join(';');
        if (cache.has(key)) {
            const hit = cache.get(key);
            return res.json(hit ?? { none: true });
        }
        if (!inflight.has(key)) {
            inflight.set(key, throttled(() => queryOsrm(points))
                .then(v => { cache.set(key, v); saveSoon(); return v; })
                .finally(() => inflight.delete(key)));
        }
        try {
            const v = await inflight.get(key);
            res.json(v ?? { none: true });
        } catch (e) {
            console.error('[route]', e.message);
            res.status(503).json({ error: 'routing unavailable' });
        }
    });
}
