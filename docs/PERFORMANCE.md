# Performance report

Written by `scripts/perf-report.mjs` on 2026-12-22 19:34 UTC. Run it again to replace this file; do not edit it by hand.

**Read these as a comparison between views, not as what a visitor will see.** Everything ran on one machine: the server, Postgres and Chrome shared 2 CPU cores. The machine's load average during the run was 3.3 (median, up to 13.0). **That is more work than the cores can do, so every time below is inflated by an unknown amount. Confirm a missed target on a quiet machine before acting on it.** On Vercel, each database query also crosses a network to Neon, and a cold start includes loading the function. Neither is in these numbers. On the other hand, this one server process answers every request of a page in turn, where Vercel can answer them side by side.

## Targets

| Target | State | Within target | p50 (ms) | p95 (ms) | Result |
|---|---|---:|---:|---:|---:|
| 95% of API calls under 500 ms | warm | 98.8% | 18 | 170 | Met |
| 95% of API calls under 500 ms | cold | 36.7% | 579 | 1,428 | **Not met** |
| Dashboards under 2,000 ms | warm, page loaded from its address | 70.0% | 1,613 | 3,330 | **Not met** |
| Dashboards under 2,000 ms | warm, opened from inside the app | 100.0% | 336 | 1,260 | Met |
| Dashboards under 2,000 ms | cold | 15.0% | 3,568 | 8,704 | **Not met** |

Every call counts once per sample, so the mix is one of each view, not real traffic. A dashboard target is met when the p95 is under it.

## API calls

20 warm and 2 cold samples per call, one after another, signed in as the demo compliance officer. With so few cold samples only the median and the slowest are shown.

Warm p95 of 500 ms or more: view overview (crfcu, 667 ms).

| Call | Institution | Size | Warm p50 | Warm p95 | Cold median | Cold slowest |
|---|---|---:|---:|---:|---:|---:|
| view overview | crfcu | 24 KB | 525 | 667 | 1,333 | 1,530 |
| view loans | crfcu | 1,841 KB | 39 | 47 | 784 | 1,005 |
| view loansCsv | crfcu | 687 KB | 76 | 105 | 942 | 1,130 |
| view ledgerEvents | crfcu | 22 KB | 68 | 87 | 791 | 1,116 |
| view ledgerExport | crfcu | 2,803 KB | 150 | 168 | 989 | 1,053 |
| view coverage | crfcu | 20 KB | 46 | 56 | 851 | 889 |
| view verify | crfcu | 397 B | 8 | 17 | 2,147 | 2,763 |
| view oversight | crfcu | 476 KB | 245 | 324 | 1,150 | 1,288 |
| view fairness | crfcu | 8 KB | 75 | 124 | 1,030 | 1,428 |
| view adverse | crfcu | 345 KB | 77 | 111 | 836 | 1,431 |
| view modelRisk | crfcu | 9 KB | 153 | 219 | 1,122 | 1,378 |
| view sandbox | crfcu | 537 B | 27 | 46 | 941 | 1,277 |
| view loan | crfcu | 13 KB | 31 | 45 | 894 | 1,455 |
| view loanCompare | crfcu | 36 KB | 27 | 38 | 952 | 1,384 |
| view ledgerEvent | crfcu | 2 KB | 39 | 50 | 1,113 | 1,216 |
| view report (CSV) | crfcu | 2 KB | 62 | 93 | 993 | 1,486 |
| snapshot core | crfcu | 88 KB | 12 | 20 | 419 | 463 |
| snapshot records | crfcu | 1,027 KB | 35 | 42 | 493 | 544 |
| snapshot monitoring | crfcu | 242 KB | 15 | 18 | 1,053 | 1,281 |
| snapshot loans (one page) | crfcu | 2,754 KB | 124 | 149 | 577 | 623 |
| snapshot events (one page) | crfcu | 3,086 KB | 79 | 96 | 469 | 579 |
| documents list | crfcu | 96 B | 8 | 14 | 244 | 462 |
| auth me | crfcu | 398 B | 3 | 5 | 217 | 308 |
| auth sessions | crfcu | 449 B | 5 | 8 | 232 | 404 |
| auth audit | crfcu | 66 B | 4 | 6 | 232 | 418 |
| auth sign-in activity | crfcu | 521 B | 5 | 9 | 244 | 427 |
| auth access reviews | crfcu | 3 KB | 7 | 13 | 268 | 350 |
| operations overview | crfcu | 21 KB | 11 | 17 | 324 | 497 |
| public status | crfcu | 340 B | 2 | 3 | 304 | 311 |
| connector status | crfcu | 30 KB | 12 | 14 | 402 | 404 |
| view overview | hcb | 8 KB | 158 | 205 | 693 | 767 |
| view loans | hcb | 332 KB | 15 | 34 | 545 | 835 |
| view loansCsv | hcb | 124 KB | 21 | 40 | 528 | 841 |
| view ledgerEvents | hcb | 23 KB | 23 | 33 | 666 | 715 |
| view ledgerExport | hcb | 2,766 KB | 155 | 213 | 922 | 972 |
| view coverage | hcb | 5 KB | 15 | 28 | 544 | 720 |
| view verify | hcb | 229 B | 9 | 16 | 781 | 1,054 |
| view oversight | hcb | 93 KB | 56 | 102 | 516 | 696 |
| view fairness | hcb | 4 KB | 24 | 45 | 523 | 624 |
| view adverse | hcb | 57 KB | 16 | 32 | 586 | 606 |
| view modelRisk | hcb | 7 KB | 35 | 58 | 587 | 588 |
| view sandbox | hcb | 516 B | 11 | 14 | 508 | 586 |
| view loan | hcb | 12 KB | 14 | 22 | 558 | 701 |
| view loanCompare | hcb | 2 KB | 12 | 21 | 572 | 702 |
| view ledgerEvent | hcb | 1 KB | 14 | 29 | 544 | 608 |
| view report (CSV) | hcb | 2 KB | 14 | 30 | 582 | 702 |
| snapshot core | hcb | 31 KB | 12 | 29 | 282 | 525 |
| snapshot records | hcb | 181 KB | 13 | 24 | 301 | 421 |
| snapshot monitoring | hcb | 44 KB | 8 | 18 | 516 | 581 |
| snapshot loans (one page) | hcb | 1,241 KB | 62 | 105 | 408 | 527 |
| snapshot events (one page) | hcb | 3,066 KB | 96 | 180 | 488 | 536 |
| documents list | hcb | 94 B | 9 | 19 | 296 | 319 |
| auth me | hcb | 396 B | 3 | 10 | 251 | 288 |
| auth sessions | hcb | 449 B | 5 | 16 | 312 | 318 |
| auth audit | hcb | 66 B | 4 | 9 | 232 | 338 |
| auth sign-in activity | hcb | 521 B | 5 | 10 | 269 | 327 |
| auth access reviews | hcb | 3 KB | 7 | 14 | 320 | 398 |
| operations overview | hcb | 17 KB | 12 | 26 | 337 | 360 |
| public status | hcb | 340 B | 1 | 6 | 206 | 475 |
| connector status | hcb | 2 KB | 10 | 27 | 453 | 718 |

## Documents prepared in the background

One sample each. The request is answered at once; the file is built afterwards.

| Document | Institution | Request answered (ms) | Ready after (ms) | Size | Result |
|---|---|---:|---:|---:|---:|
| report board | crfcu | 21 | 905 | 11 KB | ready |
| report fair_lending | crfcu | 13 | 730 | 13 KB | ready |
| evidence package CMP-2026-0001 | crfcu | 10 | 118 | 18 KB | ready |
| report board | hcb | 25 | 321 | 7 KB | ready |
| report fair_lending | hcb | 11 | 270 | 13 KB | ready |

## Pages

Time until the page shows its heading and nothing on it is still loading, in Chrome/158.0.8127.88. Web fonts are blocked. "Loaded" starts from an empty browser; "in the app" is a click on a page not opened before in that visit, after all records have loaded. The inventory page is the one opened to load them, so it has no such time.

| Page | Institution | Dashboard | Loaded p50 | Loaded p95 | In the app p50 | In the app p95 | Cold median | Cold slowest |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| /app | crfcu | yes | 2,078 | 2,284 | 1,120 | 1,260 | 2,511 | 4,018 |
| /app/oversight | crfcu | yes | 1,920 | 3,330 | 450 | 589 | 1,677 | 2,682 |
| /app/fairness | crfcu | yes | 2,421 | 2,723 | 249 | 347 | 2,518 | 4,264 |
| /app/adverse-action | crfcu | yes | 1,695 | 1,800 | 334 | 336 | 1,509 | 2,020 |
| /app/model-risk | crfcu | yes | 1,470 | 1,550 | 459 | 576 | 1,587 | 2,146 |
| /app/loans | crfcu |  | – | – | 287 | 412 | 1,906 | 1,978 |
| /app/ledger | crfcu |  | – | – | 347 | 401 | 2,334 | 3,272 |
| /app/incidents | crfcu |  | – | – | 76 | 128 | 3,609 | 4,121 |
| /app/complaints | crfcu |  | – | – | 90 | 101 | 3,412 | 4,492 |
| /app/inventory | crfcu |  | – | – | – | – | 3,781 | 3,816 |
| /app/policies | crfcu |  | – | – | 60 | 82 | 2,728 | 3,162 |
| /app/vendors | crfcu |  | – | – | 52 | 100 | 3,089 | 3,506 |
| /app/reports | crfcu |  | – | – | 66 | 66 | 3,387 | 3,794 |
| /app/integrations | crfcu |  | – | – | 71 | 76 | 4,646 | 4,782 |
| /app/admin | crfcu |  | – | – | 71 | 91 | 4,087 | 5,083 |
| /app | hcb | yes | 1,624 | 2,190 | 903 | 1,316 | 5,046 | 7,562 |
| /app/oversight | hcb | yes | 1,279 | 3,048 | 274 | 760 | 5,547 | 8,978 |
| /app/fairness | hcb | yes | 1,613 | 1,681 | 266 | 694 | 5,307 | 8,704 |
| /app/adverse-action | hcb | yes | 1,014 | 3,754 | 320 | 396 | 3,568 | 5,848 |
| /app/model-risk | hcb | yes | 948 | 2,855 | 208 | 679 | 3,558 | 6,460 |
| /app/loans | hcb |  | – | – | 227 | 540 | 5,333 | 5,625 |
| /app/ledger | hcb |  | – | – | 250 | 475 | 5,459 | 7,213 |
| /app/incidents | hcb |  | – | – | 93 | 156 | 3,098 | 7,304 |
| /app/complaints | hcb |  | – | – | 54 | 133 | 4,153 | 5,413 |
| /app/inventory | hcb |  | – | – | – | – | 4,275 | 4,915 |
| /app/policies | hcb |  | – | – | 103 | 247 | 2,861 | 4,728 |
| /app/vendors | hcb |  | – | – | 73 | 221 | 2,129 | 5,048 |
| /app/reports | hcb |  | – | – | 68 | 92 | 1,852 | 5,668 |
| /app/integrations | hcb |  | – | – | 67 | 141 | 1,719 | 7,047 |
| /app/admin | hcb |  | – | – | 118 | 165 | 2,731 | 7,314 |

All records in the browser (needed by the governance, case and report pages), warm median: crfcu 4,857 ms, hcb 3,494 ms.

## Setup

- Intel(R) Xeon(R) Processor @ 2.80GHz, 2 cores, 8 GB; Node v22.23.5; took 17 minutes
- `--warm 20 --cold 2 --pages 3`
- Percentiles use the nearest-rank method.
