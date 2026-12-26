# Web loading benchmark

Run from the repository root after pnpm build, with Google Chrome installed.
This suite uses temporary SQLite databases and is separate from CI E2E.

```sh
PROOD_TEST_DB=sqlite pnpm exec playwright test -c tests/perf/playwright.config.ts > normal.log
PROOD_TEST_DB=sqlite SLOW=1 pnpm exec playwright test -c tests/perf/playwright.config.ts > slow.log
```

WEB_DIST overrides apps/web/dist. SAMPLES defaults to 10 after two warmups.
SLOW sets 80 ms latency and 5/2 Mbps download/upload. Compare like environments.
For each locale, ASSETS logs the first measured sample's resource timings,
entry points and cumulative JS/CSS sizes. The summary columns are median and
nearest-rank p90. Times in ms include Playwright interaction overhead. Cold
starts in a fresh context. Warm list and direct detail navigation reuse that
context after opening the editor, search and board. Transfer includes headers
and can be zero on cache hits. Gzip is a per-file level 9 estimate in bytes.
