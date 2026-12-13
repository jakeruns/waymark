# Waymark Run Co.

Green running routes in London: loops, park laps, workouts, meet-ups and an Ask Claude helper.

## How it fits together

- `public/` is the website (HTML, `app.js`, service worker, icons, a self-hosted copy of Leaflet).
- `netlify/functions/ors.mjs` passes routing and place-search requests to OpenRouteService using **your** key. It only accepts walking routes in and around London, so the key can't be used for anything else.
- `netlify/functions/claude.mjs` handles Ask Claude. The prompt, the tool and the model list live on the server, so the endpoint only adjusts Waymark routes.
- Both functions have per-visitor rate limits and an optional shared passcode.
- No API keys are in the browser any more. Friends just open the link.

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
npm test          # function tests, with fake ORS and Claude responses
npx netlify dev   # runs the site and functions locally (needs the env vars in a .env file)
```

## Limits worth knowing

- The free OpenRouteService plan has daily and per-minute caps shared by everyone using your site. One "Find routes" makes 8 to 20 routing calls.
- Map tiles (tile.openstreetmap.org), Nominatim and Overpass are free community services. They're fine for a group of friends, but heavy public traffic needs a paid tile and geocoding provider.
- Share links carry the route inside the link itself; nothing is stored on a server.
