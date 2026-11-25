(() => {
'use strict';

// ─── Config ───────────────────────────────────────────────
const API = '/api/chat';
const STORE_KEY = 'travelio.trips.v2';         // all saved trips
const OLD_STORE_KEY = 'travelio.planner.v1';   // single-trip format from earlier versions, migrated once
const MAX_HISTORY = 24;                 // messages sent to the server per request
const ERR_MARK = '\u0000MAVI_ERROR:';   // must match server/server.js
const RESET_MARK = '\u0000MAVI_RESET\u0000';
const TAG_OPEN = '<itinerary>';
const HOME_CURRENCY = 'INR';            // amounts in other currencies also show a ≈ value in this one
const GEO_STATES = new Set(['verified', 'approx']);
const CATEGORIES = new Set(['sight', 'food', 'activity', 'transport', 'stay', 'nightlife', 'shopping']);
const DAY_COLORS = ['#9d3fff', '#38bdf8', '#f472b6', '#facc15', '#34d399', '#fb923c', '#a78bfa', '#f87171', '#22d3ee', '#e879f9'];
const GREETING = "Hey! I'm Mavi, your AI travel buddy. Tell me where you want to go, how many days, your budget and the vibe you're after, and I'll build the itinerary right here.";
const CHIP_COLORS = ['#a855f7', '#f59e0b', '#34d399'];   // same accents as the landing-page prompt chips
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
    timeline: $('timeline'), budget: $('budgetText'), budgetBtn: $('budgetPill'), weather: $('weather'),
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
// ─── Saved trips ──────────────────────────────────────────
// Every trip (its chat + itinerary) is kept in localStorage. Each record remembers whether it was made in
// demo ('mock') or live mode; only trips of the server's current mode are listed, the others are kept hidden.
let serverMode = null;
const store = { activeId: null, trips: [] };   // trips: [{ id, mode, messages, trip, updatedAt }]

const isEmptyRec = r => !r.messages.length && !r.trip;
const activeRec = () => store.trips.find(r => r.id === store.activeId);
function tripTitle(r) {
    if (r.trip?.destination) return r.trip.destination;
    const first = r.messages.find(m => m.role === 'user')?.content;
    return first ? (first.length > 32 ? first.slice(0, 30) + '…' : first) : 'New trip';
}
function cleanMessages(list) {
    return Array.isArray(list) ? list.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim()) : [];
}
function newRec() {
    const r = { id: uid() + uid(), mode: serverMode, messages: [], trip: null, updatedAt: Date.now() };
    store.trips.push(r);
    store.activeId = r.id;
    return r;
}

function load() {
    try {
        const s = JSON.parse(localStorage.getItem(STORE_KEY));
        if (s && Array.isArray(s.trips)) {
            store.trips = s.trips.filter(r => r && typeof r.id === 'string')
                .map(r => ({ id: r.id, mode: r.mode ?? null, messages: cleanMessages(r.messages), trip: r.trip ? normalizeTrip(r.trip) : null, updatedAt: Number(r.updatedAt) || 0 }));
            store.activeId = s.activeId;
        } else {
            const old = JSON.parse(localStorage.getItem(OLD_STORE_KEY));   // one trip saved by an older version
            if (old && (old.trip || old.messages?.length)) {
                store.trips = [{ id: uid() + uid(), mode: old.mode ?? 'mock', messages: cleanMessages(old.messages), trip: old.trip ? normalizeTrip(old.trip) : null, updatedAt: Date.now() }];
                store.activeId = store.trips[0].id;
            }
        }
    } catch { /* storage unavailable or corrupt: start fresh */ }
    const r = activeRec() ?? newRec();
    state.messages = r.messages.slice();
    state.trip = r.trip;
}

function save() {
    const r = activeRec() ?? newRec();
    r.messages = state.messages.slice();
    r.trip = state.trip;
    r.mode = r.mode ?? serverMode;
    if (!isEmptyRec(r)) r.updatedAt = Date.now();
    // Blank trips other than the open one are never worth keeping.
    store.trips = store.trips.filter(x => x === r || !isEmptyRec(x));
    try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch { }
    renderTripsMenu();
}

// Put a saved trip on screen (or a blank one when id is null).
function openTrip(id) {
    if (state.busy) return;
    state.ctl?.abort();
    if (id == null) newRec(); else store.activeId = id;
    const r = activeRec();
    state.messages = r.messages.slice();
    state.trip = r.trip;
    geoRun++; geo.running = false; geo.failed = false;
    mapDay = 0;
    closeBudgetEditor();
    closeTripsMenu();
    save(); renderChat(); renderTrip(); verifyLocations();
    els.inp.focus();
}

function deleteTrip(id) {
    const r = store.trips.find(x => x.id === id);
    if (!r || !confirm(`Delete "${tripTitle(r)}"? This can't be undone.`)) return;
    store.trips = store.trips.filter(x => x !== r);
    if (id === store.activeId) {
        const next = visibleTrips()[0];
        openTrip(next ? next.id : null);
    } else save();
}

const visibleTrips = () => store.trips
    .filter(r => !isEmptyRec(r) && (serverMode == null || (r.mode ?? serverMode) === serverMode))
    .sort((a, b) => b.updatedAt - a.updatedAt);

const tripsMenu = { btn: document.getElementById('tripsBtn'), panel: document.getElementById('tripsMenu'), count: document.getElementById('tripsCount') };
function renderTripsMenu() {
    const list = visibleTrips();
    tripsMenu.count.textContent = list.length ? String(list.length) : '';
    tripsMenu.count.hidden = !list.length;
    if (tripsMenu.panel.hidden) return;
    const when = ts => new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    const row = r => {
        const days = r.trip ? `${r.trip.days.length} day${r.trip.days.length > 1 ? 's' : ''}` : 'planning';
        return h('div', { class: `trip-row${r.id === store.activeId ? ' active' : ''}` },
            h('button', { type: 'button', class: 'trip-open', onclick: () => openTrip(r.id) },
                h('span', { class: 'trip-name' }, tripTitle(r)),
                h('span', { class: 'trip-meta' }, `${days} · ${when(r.updatedAt)}${r.id === store.activeId ? ' · open' : ''}`)),
            h('button', { type: 'button', class: 'rm', title: 'Delete trip', 'aria-label': `Delete ${tripTitle(r)}`,
                onclick: e => { e.stopPropagation(); deleteTrip(r.id); } }, h('span', { class: 'rm-bar' })));
    };
    tripsMenu.panel.replaceChildren(
        h('div', { class: 'trips-head' }, 'Your trips'),
        list.length ? h('div', { class: 'trips-list' }, list.map(row)) : h('div', { class: 'trips-empty' }, 'No saved trips yet.'),
        h('button', { type: 'button', class: 'trips-new', onclick: () => openTrip(null) }, '+ Plan a new trip'));
}
function closeTripsMenu() { tripsMenu.panel.hidden = true; }
tripsMenu.btn.addEventListener('click', () => {
    tripsMenu.panel.hidden = !tripsMenu.panel.hidden;
    renderTripsMenu();
});
document.addEventListener('mousedown', e => {
    if (!tripsMenu.panel.hidden && !tripsMenu.panel.contains(e.target) && !tripsMenu.btn.contains(e.target)) closeTripsMenu();
});
tripsMenu.panel.addEventListener('keydown', e => { if (e.key === 'Escape') { closeTripsMenu(); tripsMenu.btn.focus(); } });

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
        currency: /^[A-Z]{3}$/.test(t.currency) ? t.currency : HOME_CURRENCY,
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
            SUGGESTIONS.map((s, i) => h('button', { class: 'chip', type: 'button', style: `--c:${CHIP_COLORS[i % CHIP_COLORS.length]}`, onclick: () => send(s) }, s, h('span', { class: 'arrow' }, '↗')))));
    }
    for (const m of state.messages) addBubble(m.role === 'user' ? 'user' : 'ai', m.content);
}

function setBusy(on) {
    state.busy = on;
    els.btn.classList.toggle('stop', on);
    els.btn.textContent = on ? '■' : '➤';
    els.btn.setAttribute('aria-label', on ? 'Stop' : 'Send');
    els.inp.disabled = on;
    els.newTrip.disabled = on;
    tripsMenu.btn.disabled = on;
    if (on) closeTripsMenu();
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

    const userMsg = { role: 'user', content: text };
    state.messages.push(userMsg);
    const userBubble = addBubble('user', text);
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
        if (!finishReply(bubble, raw)) addRetry(bubble, userBubble, userMsg);
    } catch (e) {
        if (e.name === 'AbortError' || e.partial) {
            const vis = visiblePart(raw).trim();
            if (vis) {
                finishReply(bubble, raw, e.partial ? e.message : 'Stopped.');
            } else {
                state.messages.pop();
                if (e.partial) showError(bubble, e.message); else bubble.el.remove();
            }
            if (e.partial) addRetry(bubble, userBubble, userMsg);   // not after the user pressed Stop
        } else {
            state.messages.pop(); // keep history alternating user/assistant
            // fetch() throws a TypeError ("Failed to fetch") when the connection itself drops,
            // e.g. the server restarted or isn't running.
            const msg = e instanceof TypeError
                ? "Couldn't reach the server. It may have restarted or stopped; check the terminal, then send that again."
                : e.message;
            showError(bubble, msg || 'Network error. Is the server running?');
            addRetry(bubble, userBubble, userMsg);
        }
    } finally {
        state.ctl = null;
        setBusy(false);
        save();
    }
}

// "Try again" on a failed reply: drop that exchange from history and the chat, then resend the same message.
function addRetry(bubble, userBubble, userMsg) {
    const btn = h('button', { class: 'retry-btn', type: 'button', onclick: () => {
        if (state.busy) return;
        const i = state.messages.indexOf(userMsg);
        if (i !== -1) state.messages.splice(i);
        bubble.el.remove(); userBubble.el.remove();
        send(userMsg.content);
    } }, '↻ Try again');
    bubble.el.append(btn);
    scrollChat();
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
    return !(hadBlock && !trip) && !statusMsg;   // false = broken itinerary or cut off: offer a retry
}

// ─── Itinerary UI ─────────────────────────────────────────
function renderTrip() {
    const t = state.trip;
    renderBudget();
    renderMap();
    updateWeather();
    if (t) ensureFx(t.currency);
    renderTimeline();
}

function renderTimeline() {
    const t = state.trip;
    const keepScroll = els.timeline.scrollTop;
    const hint = document.getElementById('rmHint');
    if (hint) hint.hidden = !t || !t.days.some(d => d.items.length);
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
        h('div', { class: 'fx-line', id: 'fxLine' }, fxLineText()),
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
            d.items.length
                ? d.items.flatMap((it, i) => i === 0 ? [itemNode(it, t.currency, c)] : [legNode(d.items[i - 1], it), itemNode(it, t.currency, c)])
                : h('div', { class: 'free-day' }, 'Free day, nothing planned.'));
    });

    els.timeline.replaceChildren(summary, ...days);
    els.timeline.scrollTop = keepScroll;
}

// ─── Distance between consecutive stops ─────────────────
// Estimated from coordinates: straight-line distance × 1.3 for real roads, with typical speeds.
// No API calls, so it can't fail; shown with ≈ because it is an estimate.
const ROAD_FACTOR = 1.3, WALK_KMH = 4.5, DRIVE_KMH = 25, WALK_MAX_KM = 1.2;

function haversineKm(a, b) {
    const R = 6371, rad = x => x * Math.PI / 180;
    const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
}
// Real road distance from the day's OSRM route, if it has loaded: "lat,lng>lat,lng" -> { km, min }
function routedLeg(a, b) {
    for (const d of state.trip?.days ?? []) {
        const pts = dayPoints(d);
        const i = pts.indexOf(a);
        if (i === -1 || pts[i + 1] !== b) continue;
        const r = routes.get(routeKey(pts));
        return r && r !== 'loading' ? r.legs[i] : null;
    }
    return null;
}
function legInfo(a, b) {
    if (a.lat == null || b.lat == null) return null;
    const real = routedLeg(a, b);
    const km = real ? real.km : haversineKm(a, b) * ROAD_FACTOR;
    if (km < 0.05) return { same: true };
    const walk = km <= WALK_MAX_KM;
    const min = Math.max(1, real && !walk ? real.min : Math.round(km / (walk ? WALK_KMH : DRIVE_KMH) * 60));
    const time = min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
    return { km, walk, time, real: !!real, rough: !real && (a.geo !== 'verified' || b.geo !== 'verified') };
}
function legNode(a, b) {
    const l = legInfo(a, b);
    if (!l) return h('div', { class: 'leg muted' }, h('span', { class: 'leg-line' }), 'distance unknown');
    if (l.same) return h('div', { class: 'leg' }, h('span', { class: 'leg-line' }), 'same place');
    const dist = l.km < 1 ? `${Math.round(l.km * 1000 / 50) * 50} m` : `${l.km < 10 ? l.km.toFixed(1) : Math.round(l.km)} km`;
    return h('div', { class: `leg${l.rough ? ' rough' : ''}`, title: l.real ? 'Road distance from OSRM' : l.rough ? 'Rough estimate: one of these places could not be found on OpenStreetMap' : 'Estimated road distance' },
        h('span', { class: 'leg-line' }),
        `${l.walk ? '🚶' : '🛵'} ${l.real ? '' : '≈ '}${dist} · ${l.real ? '' : '~'}${l.time}${l.walk ? ' walk' : ' by road'}${l.rough ? ' (rough)' : ''}`);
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
                onclick: e => { e.stopPropagation(); removeItem(it.id); } }, h('span', { class: 'rm-bar' }))));
}

function removeItem(id) {
    if (!state.trip) return;
    for (const d of state.trip.days) d.items = d.items.filter(it => it.id !== id);
    save();
    renderTrip();
}

function renderBudget() {
    const t = state.trip;
    els.budgetBtn.classList.remove('over');
    els.budgetBtn.disabled = !t;
    els.budgetBtn.title = t ? 'Click to change your budget' : 'Plan a trip first';
    if (!t) { els.budget.textContent = 'Budget: —'; return; }
    const total = tripTotal(t);
    if (!t.budget) { els.budget.textContent = `Est. total: ${money(total, t.currency)} · Set budget`; return; }
    const left = t.budget - total;
    els.budgetBtn.classList.toggle('over', left < 0);
    els.budget.textContent = (left >= 0
        ? `Remaining: ${money(left, t.currency)}`
        : `Over by ${money(-left, t.currency)}`) + homeEquiv(Math.abs(left), t.currency);
}

// ─── Budget editor (click the pill) ──────────────────────
// The new budget is saved into the trip, which is sent to Mavi with every message, so later replies plan around it.
const be = { form: $('budgetEditor'), input: $('budgetInput'), cur: $('budgetCur'), err: $('budgetErr') };

function parseAmount(str) {
    const s = String(str).toLowerCase().replace(/[,\s₹$€£]/g, '');
    const m = s.match(/^(\d+(?:\.\d+)?)(k|l|lakh|lakhs|m)?$/);
    if (!m) return null;
    const mult = { k: 1e3, l: 1e5, lakh: 1e5, lakhs: 1e5, m: 1e6 }[m[2]] ?? 1;
    const n = Math.round(parseFloat(m[1]) * mult);
    return n > 0 && n < 1e9 ? n : null;
}
function currencySymbol(cur) {
    try {
        return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur })
            .formatToParts(0).find(p => p.type === 'currency')?.value ?? cur;
    } catch { return cur; }
}
function openBudgetEditor() {
    const t = state.trip;
    if (!t) return;
    be.cur.textContent = currencySymbol(t.currency);
    be.input.value = t.budget ? String(t.budget) : '';
    be.err.textContent = '';
    be.form.hidden = false;
    be.input.focus(); be.input.select();
}
const closeBudgetEditor = () => { be.form.hidden = true; };

els.budgetBtn.addEventListener('click', () => (be.form.hidden ? openBudgetEditor() : closeBudgetEditor()));
$('budgetCancel').addEventListener('click', closeBudgetEditor);
be.form.addEventListener('keydown', e => { if (e.key === 'Escape') { closeBudgetEditor(); els.budgetBtn.focus(); } });
document.addEventListener('mousedown', e => {
    if (!be.form.hidden && !be.form.contains(e.target) && !els.budgetBtn.contains(e.target)) closeBudgetEditor();
});
be.form.addEventListener('submit', e => {
    e.preventDefault();
    const n = parseAmount(be.input.value);
    if (n == null) { be.err.textContent = 'Enter an amount like 25000, 25,000 or 25k'; return; }
    if (!state.trip) return closeBudgetEditor();
    state.trip.budget = n;
    save();
    renderTrip();
    closeBudgetEditor();
});

// ─── Currency (server proxies Frankfurter) ───────────────
const fx = new Map();   // currency -> rate to HOME_CURRENCY, or null while loading / unsupported
function homeEquiv(amount, cur) {
    const r = fx.get(cur);
    return cur !== HOME_CURRENCY && r ? ` (≈ ${money(amount * r.rate, HOME_CURRENCY)})` : '';
}
function fxLineText() {
    const t = state.trip;
    const r = t && fx.get(t.currency);
    if (!t || t.currency === HOME_CURRENCY || !r) return '';
    const total = tripTotal(t);
    const parts = [`≈ ${money(total * r.rate, HOME_CURRENCY)} estimated`];
    if (t.budget) parts.push(`${money(t.budget * r.rate, HOME_CURRENCY)} budget`);
    const rate = r.rate >= 10 ? Math.round(r.rate) : r.rate.toFixed(2);
    return `${parts.join(' · ')}  (1 ${t.currency} ≈ ${rate} ${HOME_CURRENCY}${r.date ? ', ' + r.date : ''})`;
}
async function ensureFx(cur) {
    if (!cur || cur === HOME_CURRENCY || fx.has(cur)) return;
    fx.set(cur, null);
    try {
        const r = await fetch(`/api/fx?from=${cur}&to=${HOME_CURRENCY}`);
        if (r.status === 503) { fx.delete(cur); return; }       // try again on the next render
        if (r.ok) fx.set(cur, await r.json());
    } catch { fx.delete(cur); return; }
    if (state.trip?.currency === cur) {
        renderBudget();
        const el = document.getElementById('fxLine');
        if (el) el.textContent = fxLineText();
    }
}

// ─── Map (Leaflet + OpenStreetMap tiles, no key needed) ──
// Shows one day at a time (or all), pins numbered in visiting order, joined by real road routes from OSRM.
let map = null, layer = null;
const markers = new Map();
const routes = new Map();        // "lat,lng;lat,lng;..." -> { coords, legs } | null (no route) | 'loading'
let mapDay = 0;                  // index into trip.days, or 'all'
let warnedNoRoute = false;

function initMap() {
    if (!window.L) { els.mapFallback.hidden = false; return; }
    map = L.map('map', { zoomControl: true, worldCopyJump: true }).setView([20, 0], 2);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · routes &copy; <a href="https://project-osrm.org">OSRM</a>',
        maxZoom: 19, className: 'dark-tiles',
    }).addTo(map);
    layer = L.layerGroup().addTo(map);
}

const dayPoints = d => d.items.filter(it => it.lat != null);
const routeKey = pts => pts.map(it => `${it.lat.toFixed(5)},${it.lng.toFixed(5)}`).join(';');
// Only route once the location check has settled, so we don't route guessed coordinates.
const dayReady = d => d.items.every(it => it.geo) || (!geo.running && geo.failed);

function renderDaySwitch() {
    const el = document.getElementById('daySwitch');
    const t = state.trip;
    if (!t || t.days.length === 0) { el.hidden = true; return; }
    if (mapDay !== 'all' && mapDay >= t.days.length) mapDay = 0;
    const btn = (label, val, color) => h('button', {
        type: 'button', class: mapDay === val ? 'active' : '', style: color ? `--c:${color}` : null,
        onclick: () => { mapDay = val; renderMap(); },
    }, color ? h('span', { class: 'sw-dot' }) : null, label);
    el.replaceChildren(
        ...t.days.map((d, i) => btn(`Day ${d.day}`, i, dayColor(i))),
        t.days.length > 1 ? btn('All', 'all') : null);
    el.hidden = false;
}

function renderMap() {
    if (!map) return;
    layer.clearLayers();
    markers.clear();
    renderDaySwitch();
    const t = state.trip;
    if (!t) { map.setView([20, 0], 2); return; }
    const shown = mapDay === 'all' ? t.days.map((d, i) => [d, i]) : [[t.days[mapDay], mapDay]];
    const bounds = [];
    for (const [d, di] of shown) {
        if (!d) continue;
        const color = dayColor(di);
        const pts = dayPoints(d);
        pts.forEach((it, n) => {
            const icon = L.divIcon({ className: `pin${it.geo === 'verified' ? '' : ' approx'}`,
                html: `<span style="--c:${color}">${n + 1}</span>`, iconSize: [26, 26], iconAnchor: [13, 13] });
            const popup = h('div', {}, h('b', {}, `${n + 1}. ${it.title}`),
                h('div', { class: 'muted' }, `Day ${d.day}${it.time ? ' · ' + it.time : ''} · ${it.cost === 0 ? 'Free' : money(it.cost, t.currency)}`),
                it.note ? h('div', {}, it.note) : null,
                h('div', { class: 'geo-line' }, it.geo === 'verified' ? '📍 Location checked on OpenStreetMap' : it.geo === 'approx' ? '≈ Approximate location (not found on OpenStreetMap)' : '… Checking location'));
            const m = L.marker([it.lat, it.lng], { icon, title: it.title, zIndexOffset: 100 - n }).bindPopup(popup).addTo(layer);
            m.on('click', () => highlightNode(it.id));
            markers.set(it.id, m);
            bounds.push([it.lat, it.lng]);
        });
        drawRoute(pts, color);
    }
    if (bounds.length) {
        map.fitBounds(bounds, { paddingTopLeft: [50, 60], paddingBottomRight: [50, 80], maxZoom: 15 });
    } else { const c = tripCenter(t); if (c) map.setView(c, 12); }
}

function drawRoute(pts, color) {
    if (pts.length < 2) return;
    const key = routeKey(pts);
    const r = routes.get(key);
    if (r && r !== 'loading') {
        L.polyline(r.coords, { color: '#000', weight: 7, opacity: 0.35 }).addTo(layer);   // dark casing for contrast
        L.polyline(r.coords, { color, weight: 4, opacity: 0.9 }).addTo(layer);
        return;
    }
    if (routes.has(key)) return;   // loading, or known to have no route: never ask again
    const d = state.trip?.days.find(x => routeKey(dayPoints(x)) === key);
    if (d && dayReady(d)) fetchRoute(pts, key);
}

async function fetchRoute(pts, key) {
    routes.set(key, 'loading');
    try {
        const res = await fetch('/api/route', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ points: pts.map(it => [it.lat, it.lng]) }),
        });
        if (res.status === 404) {                               // endpoint missing: server not restarted after update
            routes.set(key, null);
            if (!warnedNoRoute) { warnedNoRoute = true; console.warn('[travelio] /api/route not found: restart the server (npm start) to get road routes.'); }
            return;
        }
        if (!res.ok) { routes.set(key, null); setTimeout(() => routes.delete(key), 60000); return; }   // service down: retry in a minute
        const body = await res.json();
        routes.set(key, body.none ? null : body);
        if (body.none) return;                                  // no road between these points: pins only
    } catch { routes.set(key, null); setTimeout(() => routes.delete(key), 60000); return; }
    if (state.trip?.days.some(d => routeKey(dayPoints(d)) === key)) {
        redrawKeepingView();
        renderTimeline();   // legs now show real road distances
    }
}

// Re-add layers without refitting, so a route arriving doesn't yank the map the user is looking at.
function redrawKeepingView() {
    const center = map.getCenter(), zoom = map.getZoom();
    renderMap();
    map.setView(center, zoom, { animate: false });
}

function focusItem(id) {
    highlightNode(id);
    const t = state.trip;
    const di = t?.days.findIndex(d => d.items.some(it => it.id === id));
    if (mapDay !== 'all' && di >= 0 && di !== mapDay) { mapDay = di; renderMap(); }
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
        // Search near the AI's own guess for this place (~13 km box) so a same-named venue elsewhere
        // in the region can't win; fall back to the city centre with a wider box.
        if (it.lat != null) { p.set('lat', it.lat.toFixed(4)); p.set('lng', it.lng.toFixed(4)); p.set('box', '0.12'); }
        else if (center) { p.set('lat', center[0].toFixed(4)); p.set('lng', center[1].toFixed(4)); }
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
    renderTrip();         // redraw route lines, refit the map and recompute distances with corrected positions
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
// "New trip" keeps the current one in the trips list and opens a blank one.
els.newTrip.addEventListener('click', () => {
    const r = activeRec();
    if (r && isEmptyRec(r)) { els.inp.focus(); return; }   // already on a blank trip
    openTrip(null);
});

fetch('/api/health').then(r => r.json()).then(s => {
    serverMode = s.mode;
    els.modeBadge.hidden = s.mode !== 'mock';
    store.trips.forEach(r => { if (isEmptyRec(r)) r.mode = s.mode; });
    const r = activeRec();
    // A trip made in the other mode (demo vs live) stays saved but hidden: open the latest trip of this mode.
    if (r && !isEmptyRec(r) && (r.mode ?? s.mode) !== s.mode) {
        const next = visibleTrips()[0];
        openTrip(next ? next.id : null);
    } else save();
}).catch(() => {});

load();
initMap();
renderChat();
renderTrip();
verifyLocations();

// Arriving from a landing-page chip or card (planner.html?q=...): open a fresh trip, keeping the current one
// saved, and put the prompt in the box ready to send. The query is then removed so a reload doesn't repeat it.
const startPrompt = new URLSearchParams(location.search).get('q');
if (startPrompt) {
    history.replaceState(null, '', location.pathname);
    if (state.messages.length || state.trip) openTrip(null);
    els.inp.value = startPrompt.slice(0, 2000);
}
els.inp.focus();
})();
