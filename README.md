# MarketGhost

**Cross-Market Opportunity Intelligence**

*Find the next market that might react.*

Markets don't move in isolation. Your intelligence shouldn't either.

A surprise move in one market can matter to several others. Perpetual futures and prediction markets expose different parts of that picture, and switching between venue dashboards makes it hard to tell what moved, what is connected, and what evidence was available at the time. MarketGhost watches a bounded set of markets, detects unusual moves in either direction, and surfaces related instruments with the evidence needed to investigate.

## What you can do

- **Live Radar** groups findings by originating anomaly. Open a linked alert to inspect the trigger, comparison observation, related-market evidence, settlement context, and data gaps as of the alert time.
- **Markets** shows the market catalog, venue listings, relationship rationale, settlement rules, and the latest available observations. Phoenix trade-candle history is available for intervals the local service has collected.
- **Replay** steps through what was available at each point on a separate clock. Play, pause, step forward, or rewind to see when observations and alerts appear. The public release includes a fictional two-frame SOL walkthrough.

The same deterministic engine supports both directions. Unusual upward or downward perpetual returns can surface linked prediction markets. A qualifying rise or fall in a prediction market’s YES midpoint can surface a linked perpetual. The observed direction belongs to the trigger market. Any subsequent move in a linked market is a separate observation.

### How markets are connected

| Relationship | What it means |
| --- | --- |
| Settlement reference | A contract explicitly names a venue or instrument as its resolution reference. |
| Underlying exposure | The markets share exposure to an asset. A Phoenix SOL perpetual can give context for a SOL bracket whose rule references a Binance spot close. |
| Partial rule | An instrument relates to one criterion in a multi-condition resolution rule. |
| Thematic | Markets share an event or theme. This gives context without establishing a directional or causal link. |

Relationships are configured or derived from verified settlement metadata. Each link carries a rationale and version. The engine uses relationships and rules eligible at the assessment clock.

## Why Solana

Phoenix supplies the Solana-side perpetual feed. Jupiter Prediction supplies the event discovery, listing identities, and settlement metadata that connect those markets to prediction outcomes. Together they let a trader start from a move in the SOL perpetual or a change in a SOL outcome and inspect the other side in one workflow. Polymarket supplies the timestamped YES order book for linked outcomes. Binance SOL/USDT spot anchors SOL bracket selection and provides separate reference context.

| Provider | Role and quality checks |
| --- | --- |
| Phoenix | Finalized trade candles, order book, and optional marks. The detector checks for a contiguous warm-up window, verified quote volume, and finalized bars. Feed health tracks book freshness and gaps. |
| Jupiter Prediction | Event discovery, listing identity, and settlement-rule validation. The app checks the supported settlement rule and maps the listing to the canonical YES outcome. Jupiter may supply additional book context in supported live profiles. |
| Polymarket | Timestamped live YES books. The app checks sequencing and baseline continuity, then applies freshness, spread, and depth gates to both midpoint observations. |
| Binance | SOL/USDT spot context and bracket reference. The app tracks the spot book’s units and receipt time separately from Phoenix perpetual observations. |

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

You need CPython 3.13 with `venv`, GNU Make, and Node.js 20 with npm. The initial installs download pinned packages. The demo and tests run offline after installation.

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

This public snapshot passes **115 backend tests** and **69 frontend tests**.

## Data provenance and current limitations

- The shipped observations, prices, rules, and alerts in the demo are fictional. The fixture and test data illustrate API behavior and replay timing. The repository includes adapter source and operational identifiers for live queries, and ships zero provider-derived market observation datasets.
- Historical replay support can load optional normalized local bundles after validating their integrity. Historical probability samples have a separate basis and unknown execution quality. Simulated watchlists are labelled hypothetical. The public snapshot does not establish permission to display or redistribute provider data.
- Live availability depends on provider continuity, market state, data freshness, and a sufficient baseline. A fresh book can still fail detector quality gates. An empty Radar can be expected during warm-up or quiet markets.
- Live history is currently limited to collected Phoenix final candles. Quote and mark history is held in memory only as needed for the live view and detection. The service is read-only at the venues. Alerts are investigative leads, with no order execution or inference of causation or profitability.

## Roadmap

- Persist prediction observations and full rule and relationship revision history.
- Expand monitored contracts with better coverage and data-quality reporting.
- Add separately measured follow-through outcomes and controls for evaluating alerts after the fact.
- Publish additional replay cases if the required distribution permissions are established.

## Screenshots and demonstration video

Add approved screenshots of Radar, Markets, and Replay and the final demonstration video here.

## Third-party credits

Charts use [TradingView Lightweight Charts](https://www.tradingview.com/) by TradingView. Dependencies retain their own licenses. Preserve the applicable license and attribution files when distributing built assets.
