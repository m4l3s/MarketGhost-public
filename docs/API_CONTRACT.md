# MarketGhost API v1

The frozen [OpenAPI 3.1 schema](openapi.v1.json) specifies every property, discriminator, required nullable field and enum. The [synthetic response bundle](../data/fixtures/contract/responses.json) contains actual JSON bodies keyed by full request path. The [synthetic scenario](../data/fixtures/contract/scenario.json) includes examples of all domain types, including an assumed-availability sample and a replay market snapshot. Run `make fixture-api` to serve it. The API uses JSON and read-only GET requests without request bodies or authentication on localhost.

## Endpoints

Paths below are relative to `/api/v1`. IDs are opaque strings, URL-encoded as path segments. All successes return HTTP 200.

| GET | Parameters | Response | Semantics |
| --- | --- | --- | --- |
| `/health` | None | `AppHealth` | Process status, operating mode, clock and per-source health. A healthy process may have offline sources. |
| `/markets` | `limit`, `offset` | `Market[]` | Canonical markets ordered by ID. Listings carry provider identifiers and nullable venue URLs. |
| `/markets/{market_id}` | Market ID | `Market` | Current market detail, listings and known contract rules. |
| `/markets/{market_id}/relationships` | Market ID | `MarketRelationship[]` | Currently effective relationships matching either endpoint. The opposite ID is the neighbor. |
| `/markets/{market_id}/observations/latest` | Market ID | `MarketObservation[]` | Latest assessment per source and series (kind, basis and candle interval as applicable). Empty list when unseen. |
| `/markets/{market_id}/observations/history` | Optional `kind`, `source`, `basis`, `start`, `end`, `limit` | `MarketObservation[]` | Bounded window of stored observations, oldest first. |
| `/alerts` | `limit`, `offset` | `OpportunityAlert[]` | Newest first by `(as_of,id)`. Each alert carries one linked market and its evidence. |
| `/alerts/{alert_id}` | Alert ID | `OpportunityAlert` | Same immutable snapshot with evidence, uncertainty and rules. |
| `/replay/cases` | None | `ReplayCase[]` | Live mode marks installed, validated cases available and missing cases planned. Fixture mode exposes the synthetic walkthrough and lists the other cases as planned. |
| `/replay/cases/{case_id}/session` | Case ID | `ReplaySession` | Initialize a client cursor at step zero. Returns dataset revision, start time, step size and inclusive last step. |
| `/replay/cases/{case_id}/frames/{step}` | Integer step, required string query `revision` | `ReplayFrame` | Idempotent step. Repeated reads do not advance another client. |

For collections with paging, `limit` defaults to 50 (1–200), `offset` to 0 (≥0). A short page marks the end. Use page zero for short Radar polling, deduplicate by ID and use detail for drill-down. The mode header is `X-MarketGhost-Mode: live` or `synthetic_fixture`. The fixture health clock is fixed. Every fixture price, observation, rule example and alert is synthetic. Venue URLs illustrate navigation.

In live mode, Phoenix registers `phoenix:sol-perp` after discovery. Its latest observations include the two-sided book, latest finalized one-minute candle and mark when available. Book and mark updates can have a null `source_at` and a venue slot. Use `ingested_at` to display receipt age in that case. Compute the quote spread as ask minus bid in USD per base asset. Read Phoenix's source status from `/health` for warm-up, stale data and reconnect state. Prediction markets use canonical Polymarket condition IDs with Jupiter and Polymarket listings and the same YES token ID. Discover current targets via the Phoenix SOL relationship route. Latest prediction observations expose quote and touch size separately per source. Jupiter REST books use receipt age. Polymarket books retain provider time and actual receipt time. If provider time is up to one second ahead of receipt, a bounded hold releases the book at or after provider time. In that case `available_at` records the provider timestamp and `assessed_at` records when the held book was applied. Clients can derive YES midpoint and spread when both sides are present. Provider trading volume is ingested internally. The frozen quote model has no volume field, and reported USD liquidity remains null when unavailable. The Binance spot book is a separate market and uses receipt age.

Live alert routes return persisted opportunity snapshots. Their evidence quality is assessed at the alert's `as_of`. Use the market observation and source health routes when current freshness matters. Phoenix health detail includes the engine's per-source input counts, warm-up, persisted anomaly count and YES baseline readiness. The anomaly count covers detections committed in the current process. Polymarket health detail separates heartbeat, book synchronization and detector quality.

When enabled, the multi-asset pilot discovers `phoenix:btc-perp` and returns its thematic Satoshi relationship from either market’s existing relationship route. Discover the Satoshi market ID through the edge and read its verified rules, venue listings and latest observations through the same routes as a SOL bracket. Phoenix health shows per-symbol ready/warming details. Polymarket health distinguishes source freshness from the reviewed YES detector’s readiness. A venue with fresh quotes can still fail detector depth, spread or five-minute comparison gates.

The expanded profile also registers `phoenix:nvda-perp`. Traverse its `partial_rule` relationship to the AI Bubble December 2026 prediction and the BTC `thematic` relationship to the FOMC +25 bp outcome. Use `relevance` and the full market `name` to label event outcomes. Curated outcomes have null bracket bounds. Use the same history filters for every Phoenix perpetual and read the quote's `unit`, `size_unit` and source from the payload. In expanded mode Jupiter listings and rules remain available and Polymarket provides the live YES observations. FOMC `expires_at` is the conservative monitoring cutoff at the scheduled statement.

## Market observation history

`GET /api/v1/markets/phoenix:sol-perp/observations/history?kind=final_candle&source=phoenix&basis=trade&limit=300`

| Parameter | Values and defaults |
| --- | --- |
| `kind` | Optional `final_candle`, `orderbook_quote` or `price_point`. Omit for any persisted kind. |
| `source` | Optional `phoenix`, `jupiter`, `polymarket`, `binance` or `yahoo`. Omit for any persisted source. |
| `basis` | Optional `trade`, `midpoint`, `mark` or `historical_probability_sample`. Matches the payload's basis. Quotes have no basis. |
| `start`, `end` | Optional timezone-aware ISO 8601 date-times. Start is inclusive and end is exclusive. Bounds apply to the candle bucket start, or to source time with receipt-time fallback for other kinds. If both are supplied, start must precede end. |
| `limit` | Default 300, integer from 1 to 1000. |

Filters combine with AND. Select the newest matching rows within the window, then return them in ascending series time with observation ID as the tie-breaker. The current Phoenix store has one row per bucket start. To prepend older candles, set `end` to the earliest returned `payload.start`. There is no offset or total count. A known market with no matching persisted data returns `200 []`. Unknown markets return `404 not_found`. Invalid filters return `422 invalid_request`.

Production persists one-minute final trade candles for Phoenix SOL and any additional enabled Phoenix instrument. The history route reads that store using its bucket-start primary key and returns original timestamps, units and recorded quality. It releases rows only after their finalization and assessment times. Marks, quotes and historical probability samples have no persisted live series. Replay remains on its own routes. Fixture mode exposes matching records from the synthetic latest snapshot, labelled with the same synthetic mode header.

## Wire semantics

- Monetary and probability values are JSON numbers with explicit units. Market/provider IDs and YES token IDs are strings. All timestamps are timezone-aware ISO 8601 and serialize in UTC. Missing prices, sizes and venue timestamps use JSON null. A source timestamp of zero is an actual epoch instant.
- `MarketObservation.payload.kind` selects `final_candle`, `orderbook_quote` or `price_point`. Missing observations have a null payload. Distinguish trade, midpoint, mark and historical probability sample by basis. The v1 prediction book and probability series refer to YES.
- `quality` is fresh, stale, missing or degraded as of `assessed_at`. A degraded sample has a reason, such as a broken sequence. Show source age as display clock minus `source_at` where known. If only receipt time exists, label receipt age accordingly. Actual receipt and assumed historical availability are explicit in `availability`.
- `FinalCandle` represents a final trade OHLC over [start, end). `quote_volume` is in the numerator currency of `unit`. A missing volume remains null. `OrderbookQuote` supplies both prices and sizes where observed. Touch size is depth at that price. `reported_liquidity_usd` is optional provider-reported liquidity. It is distinct from volume.
- For a two-sided YES book, midpoint is (ask + bid) / 2, implied probability change is 100 × change in probability (pp), and spread is 100 × (ask − bid) cents per contract. A perp spread is in quote currency per asset or basis points. Show only metrics whose inputs are present. A last trade or history sample supplies no executable touch.
- A rule or relationship version is eligible for an alert only when known by `as_of` and effective for that instant. Null `effective_until` is open-ended. Unknown `known_at` or `effective_from` precludes historical eligibility. `rules: null` means unavailable. Rule bounds have an explicit unit. Anomaly direction refers to the originating market. Its interval in seconds identifies the return period or probability-change horizon.
- Render a replay from its frames. Step zero includes material available by the session start. Later frames carry deltas in (previous clock, current clock], ordered within each array by release time and ID. Apply market versions by market ID. Accumulate observations and alerts by ID. For a backward seek, restore cached earlier frames or rebuild from zero. Use the latest *released* market snapshot for venue links. Current registry detail and live alerts must never be merged into a replay frame. Clock progression is independent of polling speed.

## Errors

Documented application errors return `{"code":"not_found","message":"Unknown market."}` or the same shape with a different code. Clients dispatch on `code`.

| HTTP | Code | Behavior |
| --- | --- | --- |
| 404 | `not_found` | Unknown market, alert or case ID. Known empty collections return 200 with an empty list. |
| 409 | `case_unavailable` | Known case lacks a released dataset. Disable start. |
| 409 | `revision_mismatch` | Reinitialize the session and clear cached frames. |
| 422 | `invalid_request` | Invalid typed path/query, pagination bounds or missing revision. |
| 422 | `step_out_of_range` | Step is below zero or exceeds the session’s last step. |

## Frontend integration

From the project root run `make install` once, then `make fixture-api`. Proxy `/api` through Vite to `http://127.0.0.1:8000`. Read health first, then poll health and the first alert page roughly every three seconds while Radar is visible. Use on-demand reads for market detail and replay. For offline UI tests, load the matching `responses[path].body` and HTTP `status` from the shared bundle into frontend-owned mocks. Build types against the frozen OpenAPI schema. The contract test compares both published files with actual FastAPI output.

For the walkthrough, read `/api/v1/replay/cases/synthetic-sol/session`, then `/api/v1/replay/cases/synthetic-sol/frames/0?revision=fixture-v1`, then step 1. The first frame supplies the market identities and historical sample. The next supplies the book, final candle and linked alert.
