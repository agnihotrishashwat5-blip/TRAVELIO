# Travel.io — Mavi AI planner

## Run
```bash
npm install
cp .env.example .env      # add GEMINI_API_KEY (leave empty for mock mode)
npm run dev               # http://localhost:3000  → landing, "Build My Itinerary" → planner
```
Copy your `FONTS/` folder into `public/FONTS/` (the CSS points at `/FONTS/carlasansbold.ttf` and `/FONTS/Aldrich-Regular.ttf`; it falls back to Google's Aldrich).

## How it works
- `server/server.js`: Express. Serves `public/`, and `POST /api/chat` streams the AI reply as plain text. The API key never reaches the browser. No key = mock mode with a canned Paris plan, so UI work costs nothing.
- `server/ai.js`: provider switch. Gemini (default), Claude, Groq or local Ollama, chosen with `AI_PROVIDER` in `.env`. Gemini/Groq/Ollama share one OpenAI-compatible streaming adapter.
- `server/prompt.js`: Mavi's system prompt. Claude writes a short chat reply, then an `<itinerary>{json}</itinerary>` block with the full plan (days, items, cost, coordinates). The current itinerary is sent back each turn so edits made in the UI (removed items) stick.
- `public/js/planner.js`: streams the reply, hides the JSON block, validates/normalises it, renders the timeline, budget, Leaflet map (CARTO dark tiles) and Open-Meteo weather. Chat + trip persist in localStorage.

## Known limits
- Coordinates come from the model: usually right for well-known places, can be off for small venues.
- Costs are estimates from the model, not live prices.
- Weather is the current forecast for the destination, not your travel dates.
- No auth or rate limiting on `/api/chat`: add both before deploying publicly, or anyone can spend your API credits.
