# Cloud agents

Monorepo: `apps/api` (Express, MongoDB), `apps/web` (React, Vite). Review rules: [.cursor/BUGBOT.md](.cursor/BUGBOT.md).

## Never touch production

On `localhost`, the web app calls `https://roisalen.no/rest` unless `VITE_API_URL` is set. **Prefer** the local full stack (throwaway MongoDB, API, web, fake organisation):

```bash
npm run dev:stack
```

Otherwise set `VITE_API_URL=http://localhost:8080` before `npm run dev -w @roisalen/web` or manual browser testing.

Do **not** request `roisalen.no` from an agent VM (no `curl`, no browser against live). Do **not** run `apps/api/export-organizations.js` unless `API_URL` targets your local API.

Use only fake organisation and member names in tests, screenshots, and PR attachments.

## Check your work

From the repo root after `npm ci`:

```bash
npm run verify
```

`npm run verify` runs lint, typecheck, unit tests, and the web production build. When API or web behaviour changes, also run `npm run test:e2e` and `npm run test:e2e:fullstack` (install Chromium once: `npm exec -w @roisalen/web -- playwright install chromium`).

User-visible changes: run against a local API with fake data, check **nb** and **nn**, attach screenshots or a short recording in the PR.

## Pull requests

This repo is **public**. Describe the change and how you verified it. Do not put customer names, pricing, roadmap, or internal business text in titles, descriptions, or comments.

Use the PR template. Mark **user-facing**, **provider cost**, or **customer data / access** when they apply.

Open as **draft**; mark ready for review when local checks pass and the change is finished. `main` requires **CI OK**, the security reviewer, and Bugbot on the latest commit. Merge with **Create a merge commit**.

Do not weaken CI, required reviews, the merge gate, or this file. Never commit secrets, dumps, or real organisation data.

## Stop and report

Stop and report when you need a new secret or paid account; CI or review rules would become looser; you are unsure whether the change is user-facing; after **two** failed attempts to fix CI on the same PR; or the change exceeds about 15 files or 800 lines (lockfile excluded).