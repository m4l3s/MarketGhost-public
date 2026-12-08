![MarketGhost banner with a ghost-shaped market pulse between perpetual futures and prediction markets](assets/branding/banner.png)

# MarketGhost

**Cross-Market Opportunity Intelligence**

*Find the next market that might react.*

**Detect. Connect. Investigate.**

![Python 3.13](https://img.shields.io/badge/Python-3.13-3776AB?style=flat-square)
![React 19](https://img.shields.io/badge/React-19-087EA4?style=flat-square)
![TypeScript 5.8](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square)
![Solana integration](https://img.shields.io/badge/Solana-integration-6E48C7?style=flat-square)
![184 public tests](https://img.shields.io/badge/Public%20tests-184-16805E?style=flat-square)

Solana Perps and Prediction Markets Hackathon

[Product demo](#product-demo) · [Solana integration](#solana-integration) · [Quick start](#install-and-run-the-offline-demo) · [Architecture](#architecture) · [Roadmap](#roadmap)

## Why MarketGhost?

Perpetual futures show how an asset is trading. Prediction markets price specific outcomes under their own settlement rules. When a move starts on one venue, a trader may have to switch dashboards to find the related instrument, check how the markets are connected, and see whether the available quotes are fresh and liquid enough to investigate.

MarketGhost brings that workflow into a read-only cross-market intelligence terminal. It monitors a bounded set of markets and turns unusual moves into leads for trader-led investigation.

- **Detect in both directions.** An unusual perpetual return can surface linked prediction markets. A qualifying change in a prediction market’s YES midpoint can surface a linked perpetual. Either trigger can move up or down.
- **Explain the link.** Each alert includes the relationship rationale and any eligible settlement rules. The direction describes the originating market. Any later move in the related market is a separate observation.
- **Inspect the evidence and liquidity.** Review the trigger, comparison observation, trade volume, book spread and depth, quote freshness, and any gaps recorded at the alert time.
- **Replay point in time.** Step through when observations and alerts became available on a separate replay clock.

## Product demo

Explore MarketGhost locally using the included offline demo. See the [Quick Start](#install-and-run-the-offline-demo) instructions below.

### Product screenshots

These manual application captures show live provider data and historical replay. The included offline demo uses synthetic fixtures, including a fictional two-frame SOL walkthrough that you can play, pause, step through, or rewind. Its replay clock controls when observations and alerts appear.

**Publication issue.** Provider public-display permission for these captures remains unverified, and the provider-derived images are already present in Git history.

#### Radar

Radar groups findings by originating anomaly. This live overview shows a drop in a SOL prediction market’s YES midpoint, the linked Phoenix SOL perpetual, and source health.

![Live Radar overview with a selected SOL prediction-market anomaly, its linked Phoenix SOL perpetual, and provider health indicators](assets/screenshots/radar.png)

#### Markets

Browse venue listings, settlement rules, relationship rationale, and the latest available observations. In live mode, Phoenix trade-candle history covers the intervals the local service has collected.

This live capture shows the Phoenix BTC perpetual profile with a trade-candle price chart, bid and ask, spread and depth, and thematically related prediction contracts.

![Phoenix BTC perpetual profile with a price history chart, order-book metrics, and related Satoshi and Fed prediction contracts](assets/screenshots/markets.png)

#### Replay

This historical BTC/Satoshi case uses a hypothetical watchlist configured for replay. It shows BTC perpetual prices, historical samples of the Satoshi contract’s YES probability, and anomaly evidence available at the selected replay time.

![Historical BTC/Satoshi replay with a hypothetical watchlist, side-by-side price and probability charts, and evidence for a selected BTC anomaly](assets/screenshots/replay.png)

## Solana integration

**Phoenix perpetuals** provide the Solana-side market data. **Jupiter Prediction Markets** supplies event discovery, listing identities, and verified settlement metadata. MarketGhost maps Jupiter listings to canonical YES outcomes and uses **Polymarket** for the timestamped live YES order books that drive prediction-market detection. **Binance SOL/USDT spot** provides separate price context for bracket selection and is the settlement reference specified by the supported SOL bracket rules.

| Provider | Live role and quality checks |
| --- | --- |
| Phoenix | Finalized trade candles, order book, and optional marks. The detector checks for a contiguous warm-up window, verified quote volume, and finalized bars. Feed health tracks book freshness and gaps. |
| Jupiter Prediction Markets | Event discovery, listing identity, and settlement-rule validation. The app checks the supported settlement rule and maps the listing to the canonical YES outcome. Jupiter may supply additional book context in supported live profiles. |
| Polymarket | Timestamped YES books. The app checks sequencing and baseline continuity, then applies freshness, spread, and depth gates to both midpoint observations. |
| Binance | SOL/USDT spot context and bracket reference. The app tracks the spot book’s units and receipt time separately from Phoenix perpetual observations. |

### How markets are connected

The data model supports four relationship classifications.

| Relationship | What it means |
| --- | --- |
| Settlement reference | A contract explicitly names a venue or instrument as its resolution reference. |
| Underlying exposure | The markets share exposure to an asset. A Phoenix SOL perpetual can give context for a SOL bracket whose rule references a Binance spot close. |
| Partial rule | An instrument relates to one criterion in a multi-condition resolution rule. |
| Thematic | Markets share an event or theme. This gives context without establishing a directional or causal link. |

The shipped live profiles use three of these classifications. The default profile links Phoenix SOL perpetual to eligible SOL prediction brackets through **underlying exposure**. The optional multi-asset pilot adds a reviewed **thematic** link. The expanded profile adds further reviewed **thematic** and **partial rule** links. The Binance reference in a SOL bracket is part of its settlement rule, and the Phoenix-to-bracket link is classified as underlying exposure.

Relationships are configured or derived from verified settlement metadata. Each link carries a rationale and version. Active relationships depend on the enabled profile, runtime verification, and contract expiry. The engine uses relationships and rules eligible at the assessment clock.

## Architecture

```mermaid
flowchart LR
    Venues["Phoenix · Jupiter · Polymarket · Binance"] --> Adapters["Live ingestion and normalization"]
    Adapters --> Live["Live detection and evidence"]
    Rules["Versioned rules and market relationships"] --> Live
    Live --> Store["Local SQLite registry, candle history and alerts"]
    Adapters --> Latest["Current books and source health"]
    Store --> API["FastAPI · /api/v1"]
    Latest --> API
    Demo["Synthetic fixture"] --> API
    Bundles["Optional validated replay bundles"] --> Clock["Virtual clock"]
    Clock --> Replay["Replay detection and frame projection"]
    Rules --> Replay
    Replay --> API
    API --> UI["React · Radar, Markets and Replay"]
```

The live path writes to SQLite. The replay path keeps materialized frames separate from live state. The synthetic walkthrough serves fixed snapshots and frames.

```mermaid
flowchart TD
    Obs["Release an observation at its availability time"] --> Type{"Observation basis"}
    Type -->|"Final trade candle"| Perp["Compare return and matched volume with prior bars"]
    Type -->|"Live YES quote"| Yes["Compare valid midpoint with its five-minute anchor"]
    Type -->|"Replay probability sample"| Sample["Compare released samples with the replay-only rule"]
    Perp --> Gate{"Quality and movement gates pass?"}
    Yes --> Gate
    Sample --> Gate
    Gate -->|"No"| Wait["Wait for more observations"]
    Gate -->|"Yes"| Links["Look up eligible links in either direction"]
    Links --> Evidence["Attach evidence, settlement rules and uncertainty as of the trigger"]
    Evidence --> Alert["Show one immutable alert per eligible related market"]
```

The default perpetual rule requires an absolute return Z-score of at least 4 and quote volume of at least 5 times its rolling median. The live prediction rule requires a move of at least 5 percentage points over five minutes, both endpoint quotes to meet freshness, spread, and depth thresholds, and the cooldown to have elapsed. Evidence records the venue, units, observation basis, and freshness. Source time, actual receipt, and historical availability have separate meanings. See the [architecture guide](docs/ARCHITECTURE.md) and [frozen v1 API contract](docs/API_CONTRACT.md).

## Install and run the offline demo

You need CPython 3.13 with `venv`, GNU Make, and Node.js 20 with npm. The initial installs download pinned packages. The demo uses shipped synthetic fixtures without provider connections. The demo and tests run offline after installation.

From the repository root, install the backend, run its tests, and start the synthetic API.

```sh
make install
make test
make fixture-api
```

From the repository root in a second terminal, install and start the frontend.

```sh
cd frontend
npm ci
npm run dev
```

Open <http://127.0.0.1:5173>. The Vite proxy forwards `/api` to the local FastAPI service at `127.0.0.1:8000`. API documentation is available at <http://127.0.0.1:8000/docs>.

1. In **Radar**, confirm the **Synthetic fixture** banner and open the example alert. Follow its evidence from the originating SOL perpetual to the related prediction bracket.
2. In **Markets**, inspect the example listings, observations, and the bracket’s illustrative settlement rule.
3. In **Replay**, select **Synthetic SOL contract walkthrough** (`synthetic-sol`). Step 0 shows the market snapshots and a fictional probability sample. Choose **Step forward** to reach step 1 and reveal a book, a final trade candle, and the linked alert. Use **Step back** to return to the earlier evidence.
4. The three named historical cases appear as **planned** because their bundles are absent. Stop each local server with Ctrl-C.

### Local live mode

Stop the fixture API before running `make api` on the default port. The default live profile monitors Phoenix SOL and a limited set of SOL prediction outcomes. Optional profile flags in [.env.example](.env.example) enable the multi-asset and expanded configurations. Those watchlists rely on the upstream listings remaining open and verifiable. The Make targets read shell environment variables. To load a local template for live mode, run these commands from the root.

```sh
cp .env.example .env
set -a
. ./.env
set +a
make api
```

Live mode needs network access to enabled providers. To start it locally with feeds disabled and no historical bundles installed, run the following from the root instead.

```sh
MARKETGHOST_MODE=live MARKETGHOST_PHOENIX_ENABLED=false MARKETGHOST_PREDICTION_ENABLED=false make api
```

## Test, check the contract, and build

Run the following from the repository root after installation.

```sh
make test
.venv/bin/python -m pip check
make contract
cd frontend
npm test
npm run typecheck
npm run build
```

The backend contract tests compare FastAPI output with the committed OpenAPI and synthetic response examples. `make contract` regenerates both files. The production frontend build writes to `frontend/dist/`. With the fixture API running, run `npm run preview` from `frontend/` and open <http://127.0.0.1:4173> to check the built app locally.

This public snapshot passes **184 tests** across the backend (**115**) and frontend (**69**).

## Data provenance and current limitations

- The shipped observations, prices, rules, and alerts in the demo are fictional. The fixture and test data illustrate API behavior and replay timing. The repository includes adapter source and operational identifiers for live queries, and ships zero provider-derived market observation datasets.
- Historical replay support can load optional normalized local bundles after validating their integrity. The public release omits those bundles. Replay uses declared historical availability, and historical probability samples have a separate basis and unknown execution quality. Simulated watchlists are hypothetical and lack prospective validation. Permission to display or redistribute provider data must be established separately.
- Live availability depends on provider continuity, market state, data freshness, and a sufficient baseline. A fresh book can still fail detector quality gates. An empty Radar can be expected during warm-up or quiet markets.
- Live history is currently limited to collected Phoenix final candles. Quote and mark history is held in memory only as needed for the live view and detection. The service is read-only at the venues. Alerts are investigative leads, with no order execution or inference of causation or profitability.

## Roadmap

The long-term vision is a unified intelligence workspace where traders can monitor markets, research opportunities, and review their decisions. These are future plans.

- Integrate Hyperliquid and expand perpetual and prediction market coverage with better data-quality reporting.
- Add real-time news and narrative intelligence, plus smart money and on-chain wallet monitoring.
- Build a local AI-powered market research assistant, personalized alerts and watchlists, and trading journal integration.
- Add cross-market backtesting and signal evaluation with separately measured follow-through outcomes and controls.
- Improve liquidity and execution feasibility analysis.
- Persist prediction observations and full rule and relationship revision history.
- Publish additional replay cases once distribution permissions are established.

## Third-party credits

Charts use [TradingView Lightweight Charts](https://www.tradingview.com/) by TradingView. Dependencies retain their own licenses. Preserve the applicable license and attribution files when distributing built assets.
