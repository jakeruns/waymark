# Waymark Run Co.

Green running routes in London: loops, park laps, workouts, meet-ups and an Ask Claude helper.

## How it fits together

- `public/` is the website (HTML, `app.js`, service worker, icons, a self-hosted copy of Leaflet).
- `netlify/functions/ors.mjs` passes routing and place-search requests to OpenRouteService using **your** key. It only accepts walking routes in and around London, so the key can't be used for anything else.
- `netlify/functions/claude.mjs` handles Ask Claude. The prompt, the tool and the model list live on the server, so the endpoint only adjusts Waymark routes.
- Both functions have per-visitor rate limits and an optional shared passcode.
- No API keys are in the browser any more. Friends just open the link.

## How loops are planned

Loops start from the paths London runners actually use, not from random points:

- `public/data/green.json` is a library of green "spines" (towpaths, river paths, old railway walks, long park paths) and named parks with a lap circuit traced on their own paths. It's built from OpenStreetMap data (via Overture Maps, ODbL).
- `public/planner.js` builds plans from it: a short street link to a spine, a long stretch along it, then home by another spine, a park lap, the same way back, or the most direct streets. Spine stretches are pinned with waypoints every few hundred metres so the router stays on the path instead of the road beside it. The router only fills in the short links.
- Every route gets a "would someone run this?" check: sharp turns per km, turn-backs, repeated ground and green share, calibrated on real London runs. OpenRouteService's random round trips are kept only as a fallback.
- Routes can be 1 to 2 km off the requested distance when that gives a cleaner route.

To rebuild the green data (about 2 minutes, needs Python with pyarrow, numpy, scipy, shapely):

```
mkdir data && cd data
python3 ../scripts/fetch_overture.py
python3 ../scripts/build_network.py .
python3 ../scripts/build_spines.py . ../public/data/green.json
```

Waymark covers London and Manchester (`public/cities.js`; the server's allowed areas are in `netlify/lib/common.mjs`). For Manchester, run the same three steps in a fresh folder with `CITY=manchester` in front of each, writing `../public/data/green-manchester.json`. A new city needs an entry in `scripts/cities.py`, `public/cities.js` and `AREAS`.

## Training plans

`/plan.html` builds a plan up to race day (6 to 24 weeks) for a 5K, 10K, half or marathon.

- `public/plan-core.js` sets the safe frame: weekly km grows about 8% a week at most, every fourth week is easier, then a taper. It also works out training paces (from a goal time, or from your easy pace), and checks every week Claude writes. A week that is far off its target km or long run is replaced by a standard week.
- `netlify/functions/plan.mjs` (`/api/plan`) asks Claude Sonnet 5.5 to write the sessions, three weeks per request so each answer fits Netlify's time limit. It accepts only numbers, choices and a short note, rebuilds the frame itself, and sends spaces while Claude writes so the request isn't cut off.
- `public/fitness.js` reads Garmin and Strava exports (zip, .fit, .gpx, .tcx) on the device to fill in km a week, longest run and easy pace. Only those totals are sent to Claude. Uploaded runs also tick off sessions.
- Each session's "Find a route" opens the route finder with the run type, distance and workout set (`/?session=...`), and searches straight away if a start is saved.

## Coach chat

`#coach` on the plan page is a chat with Claude about your training (`netlify/functions/coach.mjs`, `/api/coach`, 40 messages a day per account). Claude sees the race, the block's weekly totals, the last two and next three weeks of sessions, logged run totals and the chat so far, and can propose changes to sessions from today onwards. The runner taps Update my plan; the browser refuses any change that makes a week more than 10% bigger or a long run more than 10% longer, and never touches race day. The chat is saved with the plan and syncs to the account.

## Accounts (optional)

Set `SUPABASE_URL` and `SUPABASE_ANON_KEY` (the publishable key) in Netlify to turn on email sign-in.

- `public/account.js` signs people in with an emailed code or link, then keeps their plan, ticked-off runs, uploaded run totals, pace and favourite routes in one row of the `plans` table. Row-level security means each person reads and writes only their own row.
- With accounts on, Ask Claude and plan building need sign-in, and each person gets a daily allowance (60 questions, 40 plan requests, which is about 5 plan builds). Counts are kept in Netlify Blobs.
- `/api/config` tells the browser whether accounts are on.
- Supabase's own email only reaches the project team, so set up custom SMTP (for example Resend) before inviting friends. Add `{{ .Token }}` to the Magic Link and Confirm signup email templates, so people using the installed app can type the code.

## Run feedback (optional)

Set `WAYMARK_FEEDBACK=on` in Netlify to turn it on. After a run is uploaded to a session, "What does Claude think?" sends the planned session, the run's distance, time and laps (from .fit or .tcx), an optional "how did it feel" note and the next 7 days of sessions to `/api/feedback`. Claude replies with a short comment and, only when there's a clear reason, up to three changes to the coming sessions. The runner chooses whether to apply them, and the browser never adds runs on rest days or more than 10% to a session. With accounts on, it needs sign-in (30 a day per person).

## Deploying on Netlify

Netlify Functions need a Git or CLI deploy (drag-and-drop doesn't build them).

1. Put this folder in a GitHub repo and choose **Add new site → Import an existing project** in Netlify. The settings come from `netlify.toml`, so there's nothing to fill in.
2. In **Site configuration → Environment variables**, add:
   - `ORS_API_KEY`: your OpenRouteService key (required)
   - `ANTHROPIC_API_KEY`: your Claude API key (needed for Ask Claude)
   - `WAYMARK_PASSCODE`: optional. When it's set, visitors are asked for it once, which stops strangers using up your keys.
3. Redeploy so the functions pick up the variables.
4. In the Claude Console, set a monthly spend limit on the key. Haiku answers cost a fraction of a penny each.

## Developing

```
npm install
npm test          # function and planner tests, with fake ORS and Claude responses
npx netlify dev   # runs the site and functions locally (needs the env vars in a .env file)
```

## Limits worth knowing

- The free OpenRouteService plan has daily and per-minute caps shared by everyone using your site. One "Find routes" makes 8 to 20 routing calls.
- Map tiles (tile.openstreetmap.org), Nominatim and Overpass are free community services. They're fine for a group of friends, but heavy public traffic needs a paid tile and geocoding provider.
- Share links carry the route inside the link itself; nothing is stored on a server.
