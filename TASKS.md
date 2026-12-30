# Task split and PR plan

Follows the implementation order in section 16 of [the design](SYNTHETIC-MARKET-DATA-PROVIDER.md). Each PR is stacked on the one before it, has at most 20 changed files, and passes `npm test` on its own.

| PR | Scope | Files | Design sections | Status |
| --- | --- | --- | --- | --- |
| 1 | Engine, catalogue, modes, clock, determinism tests | package.json, .gitignore, src/{index,catalogue,clock,hash,modes,engine}.js, test/{determinism.test.js,script.json} (10) | 5, 6, 7, 13.1–13.6 | Built, tests pass |
| 2 | History HTTP and `/healthz` | package.json, src/{historyHttp,index}.js, test/history.test.js (4) | 5, 10, 13.9–13.11 | Built, tests pass |
| 3 | Massive and CoinAPI WebSockets | package.json, package-lock.json, src/{massiveWs,coinapiWs,index}.js, test/{massive-frames,coinapi-frames}.test.js (7) | 8, 9, 13.7, 13.8, 13.12 | Built, tests pass |
| 4 | Docker, Compose, soak tool, guide | Dockerfile, .dockerignore, compose.yaml, tools/soak.js, README.md, TASKS.md (6) | 12 | Built, container tested end to end |

PR 1 starts from a base commit holding the design and this plan.

## Not part of these PRs

- Platform seams for MDS and market-history (section 4). Separate change in the platform repository, owned by its maintainers.
- Local wiring and the integration checks (section 13) after those seams exist.
- Acceptance 9: 24-hour memory run with `NODE_ENV=test node tools/soak.js 86400`.
