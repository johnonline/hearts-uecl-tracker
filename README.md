# Hearts — Conference League Permutations Tracker

A dependency-free static web page that tracks **Heart of Midlothian's** bid to reach the UEFA Conference League knockout phase.

## What it shows

- **Live league-phase table** (all 36 teams) computed from match results with UEFA tiebreakers: points → goal difference → goals scored → away goals → wins → away wins → opponents' collective points. Zones are colour-coded: top 8 (round of 16), 9–24 (knockout playoff), 25+ (eliminated).
- **Hearts status card** — current/projected position, record, the decisive fixture (Pafos v Hearts, matchday 6) and an IN/OUT verdict badge.
- **Matchday 6 simulator** — every fixture of the final matchday with editable scoreline inputs. Type hypothetical scores and the table, Hearts' projected rank and the verdict update instantly. Edited matches are pinned (highlighted) and won't be overwritten by live data.
- **"What Hearts need" panel** — for a Hearts win/draw/loss at Pafos, a per-match guide to which results help or hurt, plus exactly how many teams Hearts can afford to finish above them.
- **Auto-refresh** — every 30 s while matches are live, 60 s on a matchday, every 15 min on quiet days, and paused while the tab is hidden; last-good data is cached in `localStorage` for offline viewing.

## Run locally

Any static file server works:

```sh
npx serve .
# or
python -m http.server 8000
```

Then open the printed URL (e.g. http://localhost:8000). Opening `index.html` directly from disk also works in most browsers.

## Deploy to GitHub Pages

1. Push this directory to a GitHub repo.
2. Repo **Settings → Pages → Source: Deploy from a branch** → pick `main` / root.
3. The site appears at `https://<user>.github.io/<repo>/` — no build step needed.

## Data source

ESPN's unofficial JSON API (`site.web.api.espn.com` with `site.api.espn.com` fallback): one request fetches every league-phase match; the table is computed locally so what-if scenarios and live scores produce correct standings. Residual dead-level ties are decided by UEFA disciplinary points / club coefficient and are flagged rather than resolved.
