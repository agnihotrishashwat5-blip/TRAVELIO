(() => {
'use strict';

// ─── Config ───────────────────────────────────────────────
const API = '/api/chat';
const STORE_KEY = 'travelio.planner.v1';
const MAX_HISTORY = 24;                 // messages sent to the server per request
const ERR_MARK = '\u0000MAVI_ERROR:';   // must match server/server.js
const RESET_MARK = '\u0000MAVI_RESET\u0000';
const TAG_OPEN = '<itinerary>';
const GEO_STATES = new Set(['verified', 'approx']);
const CATEGORIES = new Set(['sight', 'food', 'activity', 'transport', 'stay', 'nightlife', 'shopping']);
const DAY_COLORS = ['#9d3fff', '#38bdf8', '#f472b6', '#facc15', '#34d399', '#fb923c', '#a78bfa', '#f87171', '#22d3ee', '#e879f9'];
const GREETING = "Hey! I'm Mavi, your AI travel buddy. Tell me where you want to go, how many days, your budget and the vibe you're after, and I'll build the itinerary right here.";
const SUGGESTIONS = [
    '4 days in Lisbon, $900, food and nightlife',
    'Tokyo for 5 days on a $2,000 budget, anime and street food',
    'Weekend in Goa for two, ₹25,000, beaches and cafés',
];

// ─── State ────────────────────────────────────────────────
const state = { messages: [], trip: null, busy: false, ctl: null };

const $ = id => document.getElementById(id);
const els = {
    chat: $('chat'), form: $('chatForm'), inp: $('inp'), btn: $('btn'),
    timeline: $('timeline'), budget: $('budgetPill'), weather: $('weather'),
    mapFallback: $('mapFallback'), workspace: $('workspace'), tabs: $('tabs'),
    newTrip: $('newTrip'), modeBadge: $('modeBadge'),
};

// ─── Small helpers ────────────────────────────────────────
function h(tag, attrs = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style') el.style.cssText = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
    return el;
}
const uid = () => Math.random().toString(36).slice(2, 10);
const num = (v, d = null) => {
    const n = typeof v === 'string' ? parseFloat(v.replace(/[^0-9.\-]/g, '')) : Number(v);
    return Number.isFinite(n) ? n : d;
};
const dayColor = i => DAY_COLORS[i % DAY_COLORS.length];

function money(amount, currency) {
    try {
        return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount);
    } catch { return `${currency} ${Math.round(amount)}`; }
}

// Which server mode ('mock' | 'live') the saved chat was made in. A demo chat must not survive into live mode.
let savedMode = null;
let serverMode = null;

function load() {
    try {
        const s = JSON.parse(localStorage.getItem(STORE_KEY));
        savedMode = s && typeof s.mode === 'string' ? s.mode : null;
        if (s && Array.isArray(s.messages)) state.messages = s.messages.filter(m => m && typeof m.content === 'string' && m.content.trim());
        if (s && s.trip) state.trip = normalizeTrip(s.trip);
    } catch { /* storage unavailable or corrupt: start fresh */ }
}
function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ mode: serverMode ?? savedMode, messages: state.messages, trip: state.trip })); } catch { }
}

// ─── Itinerary parsing ────────────────────────────────────
// Text shown while streaming: everything before <itinerary>, minus a half-arrived "<itin" at the end.
function visiblePart(raw) {
    const z = raw.indexOf('\u0000');          // a control marker is arriving; never show it
    if (z !== -1) raw = raw.slice(0, z);
    const i = raw.indexOf(TAG_OPEN);
    if (i !== -1) return raw.slice(0, i);
    const lt = raw.lastIndexOf('<');
    if (lt !== -1 && TAG_OPEN.startsWith(raw.slice(lt))) return raw.slice(0, lt);
    return raw;
}

function extractTrip(raw) {
    const start = raw.indexOf(TAG_OPEN);
    if (start === -1) return null;
    const end = raw.indexOf('</itinerary>', start);
    const block = raw.slice(start + TAG_OPEN.length, end === -1 ? undefined : end);
    const data = parseLooseJSON(block);
    if (!data) console.warn('[mavi] itinerary block could not be parsed:', block);
    return data ? normalizeTrip(data) : null;
}

// Models often wrap JSON in code fences, add a sentence around it, or leave trailing commas / comments.
function parseLooseJSON(text) {
    let s = text.replace(/```(?:json)?/gi, '');
    const a = s.indexOf('{'), b = s.lastIndexOf('}');
    if (a === -1 || b <= a) return null;
    s = s.slice(a, b + 1);
    const repaired = s
        .replace(/^\s*\/\/[^\n]*$/gm, '')          // whole-line // comments
        .replace(/,\s*([}\]])/g, '$1')               // trailing commas
        .replace(/[\u201C\u201D]/g, '"');            // curly double quotes
    for (const t of [s, repaired]) { try { return JSON.parse(t); } catch { } }
    return null;
}

function coord(v, lim) { const n = num(v); return n != null && Math.abs(n) <= lim && n !== 0 ? n : null; }

function normalizeTrip(t) {
    if (!t || typeof t !== 'object' || !Array.isArray(t.days) || !t.days.length) return null;
    const days = t.days.slice(0, 14).map((d, di) => ({
        day: Math.round(num(d?.day, di + 1)),
        title: String(d?.title ?? '').slice(0, 80),
        items: (Array.isArray(d?.items) ? d.items : []).filter(it => it && it.title).slice(0, 12).map(it => {
            const lat = coord(it.lat, 90), lng = coord(it.lng, 180);
            return {
                id: typeof it.id === 'string' ? it.id : uid(),
                time: String(it.time ?? '').slice(0, 10),
                title: String(it.title).slice(0, 120),
                place: typeof it.place === 'string' && it.place.trim() ? it.place.trim().slice(0, 120) : null,
                geo: GEO_STATES.has(it.geo) ? it.geo : null,   // null = not checked yet
                note: String(it.note ?? '').slice(0, 220),
                category: CATEGORIES.has(it.category) ? it.category : 'activity',
                cost: Math.max(0, num(it.cost, 0)),
                lat: lat != null && lng != null ? lat : null,
                lng: lat != null && lng != null ? lng : null,
            };
        }),
    })).sort((a, b) => a.day - b.day);
    const budget = num(t.budget);
    return {
        destination: String(t.destination || 'Your trip').slice(0, 80),
        lat: coord(t.lat, 90), lng: coord(t.lng, 180),
        currency: /^[A-Z]{3}$/.test(t.currency) ? t.currency : 'USD',
        budget: budget > 0 ? budget : null,
        travelers: Math.max(1, Math.round(num(t.travelers, 1))),
        days,
    };
}

const tripTotal = t => t.days.reduce((s, d) => s + d.items.reduce((a, it) => a + it.cost, 0), 0);
function tripCenter(t) {
    if (t.lat != null && t.lng != null) return [t.lat, t.lng];
    const pts = t.days.flatMap(d => d.items).filter(it => it.lat != null);
    if (!pts.length) return null;
    return [pts.reduce((s, p) => s + p.lat, 0) / pts.length, pts.reduce((s, p) => s + p.lng, 0) / pts.length];
}

// ─── Chat UI ──────────────────────────────────────────────
function addBubble(role, text = '') {
    const body = h('div', { class: 'body' }, text);
    const status = h('div', { class: 'status' });
    const el = h('div', { class: `bubble ${role}` }, h('div', { class: 'tag' }, role === 'ai' ? 'Mavi' : 'You'), body, status);
    els.chat.append(el);
    scrollChat();
    return { el, body, status };
}
const scrollChat = () => { els.chat.scrollTop = els.chat.scrollHeight; };
const dots = () => h('span', { class: 'dots' }, h('i'), h('i'), h('i'));

function renderChat() {
    els.chat.replaceChildren();
    addBubble('ai', GREETING);
    if (!state.messages.length) {
        els.chat.append(h('div', { class: 'chips' },
            SUGGESTIONS.map(s => h('button', { class: 'chip', type: 'button', onclick: () => send(s) }, s))));
    }
    for (const m of state.messages) addBubble(m.role === 'user' ? 'user' : 'ai', m.content);
}

function setBusy(on) {
    state.busy = on;
    els.btn.classList.toggle('stop', on);
    els.btn.textContent = on ? '■' : '➤';
    els.btn.setAttribute('aria-label', on ? 'Stop' : 'Send');
    els.inp.disabled = on;
    if (!on) els.inp.focus();
}

function historyForRequest() {
    const msgs = state.messages.slice(-MAX_HISTORY);
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    return msgs;
}

async function send(textArg) {
    const text = (textArg ?? els.inp.value).trim();
    if (!text || state.busy) return;
    els.inp.value = '';
    els.chat.querySelector('.chips')?.remove();

    state.messages.push({ role: 'user', content: text });
    addBubble('user', text);
    const bubble = addBubble('ai');
    bubble.body.replaceChildren(dots());
    setBusy(true);

    let raw = '';
    state.ctl = new AbortController();
    try {
        const res = await fetch(API, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ messages: historyForRequest(), trip: state.trip }),
            signal: state.ctl.signal,
        });
        if (!res.ok || !res.body) {
            const err = await res.json().catch(() => ({}));
            throw new Error(err.error || `Server error (${res.status}).`);
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            raw += dec.decode(value, { stream: true });
            const resetAt = raw.lastIndexOf(RESET_MARK);
            if (resetAt !== -1) {
                raw = raw.slice(resetAt + RESET_MARK.length);
                bubble.body.replaceChildren(dots());
                bubble.status.textContent = 'Connection dropped, retrying…';
            }
            const errAt = raw.indexOf(ERR_MARK);
            if (errAt !== -1) {
                const msg = raw.slice(errAt + ERR_MARK.length);
                raw = raw.slice(0, errAt);
                throw Object.assign(new Error(msg || 'The reply was interrupted.'), { partial: true });
            }
            const vis = visiblePart(raw).trim();
            if (vis) bubble.body.textContent = vis;
            if (raw.includes(TAG_OPEN)) bubble.status.replaceChildren('Building itinerary ', dots());
            else if (vis && resetAt === -1 && bubble.status.textContent.startsWith('Connection')) bubble.status.textContent = '';
            scrollChat();
        }
        finishReply(bubble, raw);
    } catch (e) {
        if (e.name === 'AbortError' || e.partial) {
            const vis = visiblePart(raw).trim();
            if (vis) {
                finishReply(bubble, raw, e.partial ? e.message : 'Stopped.');
            } else {
                state.messages.pop();
                if (e.partial) showError(bubble, e.message); else bubble.el.remove();
            }
        } else {
            state.messages.pop(); // keep history alternating user/assistant
            // fetch() throws a TypeError ("Failed to fetch") when the connection itself drops,
            // e.g. the server restarted or isn't running.
            const msg = e instanceof TypeError
                ? "Couldn't reach the server. It may have restarted or stopped; check the terminal, then send that again."
                : e.message;
            showError(bubble, msg || 'Network error. Is the server running?');
        }
    } finally {
        state.ctl = null;
        setBusy(false);
        save();
    }
}

function showError(bubble, msg) {
    bubble.el.classList.add('error');
    bubble.body.textContent = msg;
    bubble.status.replaceChildren();
}

function finishReply(bubble, raw, statusMsg = '') {
    const vis = visiblePart(raw).trim();
    const hadBlock = raw.includes(TAG_OPEN);
    const trip = extractTrip(raw);
    bubble.body.textContent = vis || (trip ? 'Itinerary updated.' : '…');
    bubble.status.textContent = statusMsg
        || (trip ? '✓ Itinerary updated' : hadBlock ? "Couldn't read the itinerary data. Ask me to try again." : '');
    state.messages.push({ role: 'assistant', content: vis || (trip ? '(Updated the itinerary.)' : '(No reply.)') });
    if (trip) { state.trip = trip; renderTrip(); verifyLocations(); }
}

// ─── Itinerary UI ─────────────────────────────────────────
function renderTrip() {
    const t = state.trip;
    renderBudget();
    renderMap();
    updateWeather();
    if (!t) {
        els.timeline.replaceChildren(h('div', { class: 'empty' }, 'Chat with Mavi to start', h('br'), 'building your itinerary'));
        return;
    }
    const total = tripTotal(t);
    const pct = t.budget ? Math.min(100, (total / t.budget) * 100) : 0;
    const over = t.budget && total > t.budget;

    const summary = h('div', { class: 'trip-summary' },
        h('h2', {}, t.destination),
        h('div', { class: 'meta' }, `${t.days.length} day${t.days.length > 1 ? 's' : ''} · ${t.travelers} traveller${t.travelers > 1 ? 's' : ''}`),
        h('div', { class: 'totals' },
            h('span', {}, 'Estimated ', h('b', {}, money(total, t.currency))),
            t.budget ? h('span', {}, 'Budget ', h('b', {}, money(t.budget, t.currency))) : null),
        t.budget ? h('div', { class: `bar${over ? ' over' : ''}` }, h('span', { style: `width:${pct}%` })) : null,
        h('div', { class: 'geo-status', id: 'geoStatus' }, geoStatusText()),
    );

    const days = t.days.map((d, di) => {
        const c = dayColor(di);
        const sum = d.items.reduce((a, it) => a + it.cost, 0);
        return h('div', { class: 'day', style: `--c:${c}` },
            h('div', { class: 'day-head' },
                h('span', { class: 'dot' }), `Day ${d.day}`,
                h('span', { class: 'title' }, d.title),
                h('span', { class: 'sum' }, money(sum, t.currency))),
            d.items.length ? d.items.map(it => itemNode(it, t.currency, c)) : h('div', { class: 'free-day' }, 'Free day, nothing planned.'));
    });

    els.timeline.replaceChildren(summary, ...days);
}

function itemNode(it, currency, color) {
    return h('div', { class: 'node', 'data-id': it.id, style: `--c:${color}`, tabindex: '0',
            onclick: () => focusItem(it.id),
            onkeydown: e => { if (e.key === 'Enter') focusItem(it.id); } },
        h('div', { class: 'time' }, it.time || '—'),
        h('div', {},
            h('h4', {}, it.title),
            h('div', { class: 'note' }, h('span', { class: 'cat' }, it.category), it.note)),
        h('div', { class: 'right' },
            h('span', { class: `cost${it.cost === 0 ? ' free' : ''}` }, it.cost === 0 ? 'Free' : money(it.cost, currency)),
            h('button', { class: 'rm', type: 'button', title: 'Remove from itinerary', 'aria-label': `Remove ${it.title}`,
                onclick: e => { e.stopPropagation(); removeItem(it.id); } }, '✕')));
}

function removeItem(id) {
    if (!state.trip) return;
    for (const d of state.trip.days) d.items = d.items.filter(it => it.id !== id);
    save();
    renderTrip();
}

function renderBudget() {
    const t = state.trip;
    els.budget.classList.remove('over');
    if (!t) { els.budget.textContent = 'Budget: —'; return; }
    const total = tripTotal(t);
    if (!t.budget) { els.budget.textContent = `Est. total: ${money(total, t.currency)}`; return; }
    const left = t.budget - total;
    els.budget.classList.toggle('over', left < 0);
    els.budget.textContent = left >= 0
        ? `Remaining: ${money(left, t.currency)}`
        : `Over by ${money(-left, t.currency)}`;
}

// ─── Map (Leaflet + OpenStreetMap tiles, no key needed) ──
let map = null, layer = null;
const markers = new Map();

function initMap() {
    if (!window.L) { els.mapFallback.hidden = false; return; }
    map = L.map('map', { zoomControl: true, worldCopyJump: true }).setView([20, 0], 2);
    // Standard OpenStreetMap tiles (no key). The dark look comes from a CSS filter on .dark-tiles.
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        maxZoom: 19, className: 'dark-tiles',
    }).addTo(map);
    layer = L.layerGroup().addTo(map);
}

function renderMap() {
    if (!map) return;
    layer.clearLayers();
    markers.clear();
    const t = state.trip;
    if (!t) { map.setView([20, 0], 2); return; }
    const all = [];
    t.days.forEach((d, di) => {
        const color = dayColor(di);
        const line = [];
        d.items.forEach(it => {
            if (it.lat == null) return;
            const icon = L.divIcon({ className: `pin${it.geo === 'verified' ? '' : ' approx'}`, html: `<span style="--c:${color}">${di + 1}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] });
            const popup = h('div', {}, h('b', {}, it.title),
                h('div', { class: 'muted' }, `Day ${d.day}${it.time ? ' · ' + it.time : ''} · ${it.cost === 0 ? 'Free' : money(it.cost, t.currency)}`),
                it.note ? h('div', {}, it.note) : null,
                h('div', { class: 'geo-line' }, it.geo === 'verified' ? '📍 Location checked on OpenStreetMap' : it.geo === 'approx' ? '≈ Approximate location (not found on OpenStreetMap)' : '… Checking location'));
            const m = L.marker([it.lat, it.lng], { icon, title: it.title }).bindPopup(popup).addTo(layer);
            m.on('click', () => highlightNode(it.id));
            markers.set(it.id, m);
            line.push([it.lat, it.lng]);
            all.push([it.lat, it.lng]);
        });
        if (line.length > 1) L.polyline(line, { color, weight: 2, opacity: 0.7, dashArray: '4 6' }).addTo(layer);
    });
    if (all.length) map.fitBounds(all, { padding: [50, 50], maxZoom: 14 });
    else { const c = tripCenter(t); if (c) map.setView(c, 12); }
}

function focusItem(id) {
    highlightNode(id);
    const m = markers.get(id);
    if (!m) return;
    if (window.matchMedia('(max-width: 1100px)').matches) setTab('map');
    map.flyTo(m.getLatLng(), Math.max(map.getZoom(), 15), { duration: 0.6 });
    m.openPopup();
}

function highlightNode(id) {
    els.timeline.querySelectorAll('.node.active').forEach(n => n.classList.remove('active'));
    const n = els.timeline.querySelector(`.node[data-id="${CSS.escape(id)}"]`);
    if (n) { n.classList.add('active'); n.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
}

// ─── Location check (server proxies OpenStreetMap Nominatim) ──
// Claude's coordinates are guesses. Each item is looked up near the trip centre; matches replace
// the guess, misses keep it and are marked approximate. Runs in the background, one item at a time.
let geoRun = 0;
const geo = { running: false, done: 0, total: 0, failed: false };

const PREFIX_RX = /^(check[- ]?in at|check[- ]?in:|lunch at|dinner at|breakfast at|brunch at|drinks at|coffee at|cocktails at|stay at|visit( to)?|explore|tour of|walk (through|around)|sunset at)\s+/i;
const searchName = it => it.place || it.title.replace(PREFIX_RX, '').replace(/\s+\(.*\)$/, '');

function geoStatusText() {
    const t = state.trip;
    if (!t) return '';
    const items = t.days.flatMap(d => d.items);
    if (geo.running) return `Checking locations ${geo.done}/${geo.total}…`;
    const ok = items.filter(i => i.geo === 'verified').length;
    if (geo.failed) return `Location check paused (geocoder unavailable). ${ok}/${items.length} checked.`;
    if (!items.some(i => i.geo)) return '';
    return `${ok}/${items.length} locations checked on OpenStreetMap`;
}
function updateGeoStatus() { const el = document.getElementById('geoStatus'); if (el) el.textContent = geoStatusText(); }

async function verifyLocations() {
    const run = ++geoRun;
    const trip = state.trip;
    if (!trip) return;
    const center = tripCenter(trip);
    const todo = trip.days.flatMap(d => d.items).filter(it => !it.geo);
    if (!todo.length) return;
    Object.assign(geo, { running: true, done: 0, total: todo.length, failed: false });
    updateGeoStatus();

    for (const it of todo) {
        if (run !== geoRun || state.trip !== trip) return;   // trip replaced or reset meanwhile
        const p = new URLSearchParams({ q: searchName(it) });
        if (center) { p.set('lat', center[0].toFixed(4)); p.set('lng', center[1].toFixed(4)); }
        try {
            const r = await fetch(`/api/geocode?${p}`);
            if (r.status === 429 || r.status === 503 || r.status >= 500) { geo.failed = true; break; }
            const res = await r.json();
            if (run !== geoRun || state.trip !== trip) return;
            if (res.found) { it.lat = res.lat; it.lng = res.lng; it.geo = 'verified'; }
            else it.geo = 'approx';
        } catch { geo.failed = true; break; }   // offline: leave the rest for next time
        geo.done++;
        const m = markers.get(it.id);
        if (m && it.lat != null) {
            m.setLatLng([it.lat, it.lng]);
            m.getElement()?.classList.toggle('approx', it.geo !== 'verified');
        }
        updateGeoStatus();
        save();
    }
    if (run !== geoRun) return;
    geo.running = false;
    renderMap();          // redraw route lines and refit to corrected positions
    updateGeoStatus();
    save();
}

// ─── Weather (Open-Meteo, no key needed) ─────────────────
const WMO = [
    [[0], '☀️', 'Clear'], [[1], '🌤️', 'Mostly clear'], [[2], '⛅', 'Partly cloudy'], [[3], '☁️', 'Overcast'],
    [[45, 48], '🌫️', 'Fog'], [[51, 53, 55, 56, 57], '🌦️', 'Drizzle'], [[61, 63, 65, 66, 67], '🌧️', 'Rain'],
    [[71, 73, 75, 77], '❄️', 'Snow'], [[80, 81, 82], '🌦️', 'Showers'], [[85, 86], '🌨️', 'Snow showers'],
    [[95, 96, 99], '⛈️', 'Thunderstorm'],
];
const wmo = code => WMO.find(([codes]) => codes.includes(code)) ?? [null, '🌡️', ''];
let weatherKey = null;

async function updateWeather() {
    const t = state.trip;
    const c = t && tripCenter(t);
    if (!c) { els.weather.hidden = true; weatherKey = null; return; }
    const key = c.map(v => v.toFixed(2)).join(',');
    if (key === weatherKey) return;
    weatherKey = key;
    const city = t.destination.split(',')[0];
    els.weather.hidden = false;
    els.weather.replaceChildren(h('div', { class: 'where' }, `Now in ${city}`), h('div', { class: 'now' }, '…'));
    try {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${c[0]}&longitude=${c[1]}`
            + '&current=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min&forecast_days=4&timezone=auto';
        const r = await fetch(url);
        if (!r.ok) throw new Error(r.status);
        const w = await r.json();
        if (key !== weatherKey) return; // destination changed while loading
        const [, icon, label] = wmo(w.current.weather_code);
        const days = w.daily.time.slice(1).map((d, i) => {
            const [, ic] = wmo(w.daily.weather_code[i + 1]);
            const name = new Date(d + 'T12:00').toLocaleDateString(undefined, { weekday: 'short' });
            return h('div', {}, name, h('br'), ic, h('br'), `${Math.round(w.daily.temperature_2m_max[i + 1])}°`);
        });
        els.weather.replaceChildren(
            h('div', { class: 'where' }, `Now in ${city}`),
            h('div', { class: 'now' }, `${icon} ${Math.round(w.current.temperature_2m)}°C · ${label}`),
            h('div', { class: 'days' }, days));
    } catch {
        if (key === weatherKey) { els.weather.replaceChildren(h('div', { class: 'where' }, city), h('div', {}, 'Weather unavailable')); weatherKey = null; }
    }
}

// ─── Tabs (narrow screens) ───────────────────────────────
function setTab(name) {
    els.workspace.dataset.active = name;
    els.tabs.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    if (name === 'map' && map) setTimeout(() => map.invalidateSize(), 0);
}

// ─── Wire up ─────────────────────────────────────────────
els.form.addEventListener('submit', e => {
    e.preventDefault();
    if (state.busy) state.ctl?.abort(); else send();
});
els.btn.addEventListener('click', e => {
    if (state.busy) { e.preventDefault(); state.ctl?.abort(); }
});
els.tabs.addEventListener('click', e => { const b = e.target.closest('button'); if (b) setTab(b.dataset.tab); });
els.newTrip.addEventListener('click', () => {
    if ((state.messages.length || state.trip) && !confirm('Clear this conversation and itinerary?')) return;
    resetTrip();
});

function resetTrip() {
    state.ctl?.abort();
    state.messages = []; state.trip = null; geoRun++; geo.running = false; geo.failed = false;
    save(); renderChat(); renderTrip();
}

fetch('/api/health').then(r => r.json()).then(s => {
    serverMode = s.mode;
    els.modeBadge.hidden = s.mode !== 'mock';
    const hasData = state.messages.length || state.trip;
    // Chats saved before this check existed have no mode; they all came from demo mode.
    if (hasData && (savedMode ?? 'mock') !== s.mode) resetTrip();
    else save();
}).catch(() => {});

load();
initMap();
renderChat();
renderTrip();
verifyLocations();
els.inp.focus();
})();
