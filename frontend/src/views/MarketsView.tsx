import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { asApiError, getObservationHistory, isAbortError, type ApiError } from "../api/client";
import { bracketText, groupCatalog, loadCatalog, marketLabels, marketListLabel, refreshLatest, relationshipAssumption, watchedMarketIds, type CatalogEntry } from "../api/catalog";
import { ageSeconds, contractTimeLabel, describeQuote, endpointSide, formatAgo, formatClockTime, qualityLabel, relevanceLabel, relevanceSummary } from "../api/format";
import { contractRulesVisibility, headlineFromObservations, listingQuoteNote, marketMatches, seriesMode } from "../api/presentation";
import { mergeCandleHistory, mergeLatestSnapshot, supportsPersistedCandles } from "../api/snapshot";
import type { AppHealth, MarketObservation, OrderbookQuote } from "../api/types";
import {
  CandleChart,
  LineChart,
  SingleCandleCard,
  SingleValue,
  midpointSeriesBySource,
  observedProbabilitySpan,
  probabilitySeriesBySource,
  seriesTime,
} from "../components/Charts";
import { formatProbability } from "../api/format";
import { MarketIdentity, ObservationBlock, RulesBlock, VenueLink } from "../components/MarketFacts";
import { Disclosure, EmptyCopy, ErrorCopy, LoadingCopy, Metric, Pill, SourceStrip, statusTone } from "../components/ui";

const REFRESH_MS = 3000;
const CATALOG_MS = 30000;

export function MarketsView({ health }: { health: AppHealth }) {
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [observations, setObservations] = useState<MarketObservation[]>([]);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [historyCount, setHistoryCount] = useState<number | null>(null);
  const [historyPending, setHistoryPending] = useState(false);
  const [historyError, setHistoryError] = useState<ApiError | null>(null);
  const catalogRef = useRef(catalog);
  const selectedRef = useRef(selectedId);
  catalogRef.current = catalog;
  selectedRef.current = selectedId;

  useEffect(() => {
    const controller = new AbortController();
    let request = 0;
    const apply = (entries: CatalogEntry[]) => {
      setCatalog(entries);
      setSelectedId((current) => {
        if (current && entries.some((entry) => entry.market.id === current)) return current;
        return entries.find((entry) => entry.relationships.length > 0)?.market.id ?? entries[0]?.market.id ?? null;
      });
      setError(null);
    };
    const fail = (caught: unknown) => {
      if (isAbortError(caught)) return;
      setError(asApiError(caught));
    };
    const full = () => {
      const token = ++request;
      void loadCatalog(controller.signal, catalogRef.current)
        .then((entries) => {
          if (token !== request || controller.signal.aborted) return;
          apply(entries);
        })
        .catch(fail)
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    };
    const quick = () => {
      const current = catalogRef.current;
      if (current.length === 0) {
        full();
        return;
      }
      const token = ++request;
      void refreshLatest(current, watchedMarketIds(current, selectedRef.current), controller.signal)
        .then((entries) => {
          if (token !== request || controller.signal.aborted) return;
          setCatalog(entries);
          setError(null);
        })
        .catch(fail);
    };
    full();
    const quickTimer = window.setInterval(quick, REFRESH_MS);
    const slowTimer = window.setInterval(full, CATALOG_MS);
    return () => {
      controller.abort();
      window.clearInterval(quickTimer);
      window.clearInterval(slowTimer);
    };
  }, []);

  const selected = catalog.find((entry) => entry.market.id === selectedId) ?? null;
  const latest = selected?.latest;
  const historyKey = selected && supportsPersistedCandles(selected.market) ? selected.market.id : null;

  useEffect(() => {
    if (!historyKey) {
      setHistoryCount(null);
      setHistoryPending(false);
      setHistoryError(null);
      return;
    }
    const controller = new AbortController();
    const marketId = historyKey;
    setHistoryPending(true);
    setHistoryError(null);
    void getObservationHistory(marketId, { kind: "final_candle", source: "phoenix", basis: "trade", limit: 1000 }, controller.signal)
      .then((rows) => {
        if (controller.signal.aborted) return;
        setHistoryCount(rows.length);
        setHistoryError(null);
        setObservations((current) => mergeCandleHistory(rows, current.filter((row) => row.market_id === marketId), null));
      })
      .catch((caught: unknown) => {
        if (isAbortError(caught) || controller.signal.aborted) return;
        setHistoryError(asApiError(caught));
      })
      .finally(() => {
        if (!controller.signal.aborted) setHistoryPending(false);
      });
    return () => controller.abort();
  }, [historyKey]);

  useEffect(() => {
    if (!selectedId) return;
    if (!latest) {
      setObservations((current) => current.filter((row) => row.market_id === selectedId));
      return;
    }
    setObservations((current) => mergeLatestSnapshot(current.filter((row) => row.market_id === selectedId), latest));
  }, [selectedId, latest]);

  const names = new Map(catalog.map((entry) => [entry.market.id, entry.market.name]));
  const groups = useMemo(() => groupCatalog(catalog, query, health.as_of, marketMatches), [catalog, query, health.as_of]);
  const relationships = selected?.relationships ?? [];
  const candles = observations.flatMap((observation) => (observation.payload?.kind === "final_candle" ? [observation.payload] : []));
  const books = observations.flatMap((observation) => (observation.payload?.kind === "orderbook_quote" ? [observation] : []));
  const tradePoints = priceSeries(observations, "trade");
  const markPoints = priceSeries(observations, "mark");
  const midpointSamples = priceSeries(observations, "midpoint");
  const historySeries = probabilitySeriesBySource(observations, "historical_probability_sample");
  const yesSeries = midpointSeriesBySource(observations);
  const headline = headlineFromObservations(observations);
  const market = selected?.market ?? null;
  const chartSeries = [...yesSeries, ...historySeries].some((series) => series.points.length > 1);
  const chartPanels = [candles.length > 0, chartSeries].filter(Boolean).length;
  const candleNote = candleHistoryNote(historyKey != null, historyCount, candles.length, historyPending, historyError);
  const quoteNote = market ? listingQuoteNote(market, books.map((book) => book.source)) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SourceStrip sources={health.sources} />
      <div className="grid min-h-0 flex-1 grid-cols-[clamp(280px,22vw,420px)_minmax(0,1fr)]">
        <div className="flex min-h-0 flex-col border-r border-line">
          <label className="shrink-0 px-3 py-3">
            <span className="text-[13px] text-mute">Search</span>
            <input
              className="mt-1.5 w-full border border-line bg-ink px-2.5 py-2 text-[14px]"
              value={query}
              placeholder="Name, asset, bounds, or id"
              aria-label="Search markets"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading && catalog.length === 0 ? <LoadingCopy label="Reading registry…" /> : null}
            {error && catalog.length === 0 ? <ErrorCopy error={error} /> : null}
            {error && catalog.length > 0 ? (
              <p className="border-b border-line px-3 py-2 text-[12px] text-warn">Registry refresh failed: {error.message}</p>
            ) : null}
            {!loading && catalog.length === 0 && !error ? (
              <EmptyCopy title="Registry empty" body="The market registry returned no instruments." />
            ) : null}
            {!loading && catalog.length > 0 && groups.length === 0 ? (
              <EmptyCopy title="No matching markets" body="Nothing in the registry matches this search." />
            ) : null}
            {groups.map((group) => {
              const rows = group.entries.map((entry) => {
                  const labels = marketLabels(entry, health.as_of);
                  const bounds = bracketText(entry.market.rules);
                  return (
                    <button
                      key={entry.market.id}
                      type="button"
                      className={`mx-2 mb-1 block w-[calc(100%-1rem)] px-3 py-2.5 text-left ${
                        entry.market.id === selectedId ? "bg-[#182230] shadow-[inset_3px_0_0_#7DFFC3]" : "hover:bg-panel"
                      }`}
                      onClick={() => setSelectedId(entry.market.id)}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="break-words text-[14.5px] leading-5 text-paper">{marketListLabel(entry.market)}</span>
                        <Pill tone={entry.market.kind === "prediction" ? "mint" : "mute"}>{entry.market.kind}</Pill>
                      </div>
                      {bounds ? <div className="mt-1 break-words font-mono text-[13px] text-paper">{bounds}</div> : null}
                      <div className="mt-1 flex flex-wrap gap-1">
                        {labels.map((label) => (
                          <Pill key={label} tone={label === "Linked" ? "mint" : label === "Expired" || label === "No observations" ? "warn" : "mute"}>
                            {label}
                          </Pill>
                        ))}
                      </div>
                    </button>
                  );
              });
              const open = group.title === "Linked" || query.trim() !== "";
              if (!open) {
                return (
                  <details key={group.title} className="border-b border-line">
                    <summary className="cursor-pointer px-3 py-2 text-[13px] text-mute">
                      {group.title} · {group.entries.length}
                    </summary>
                    {rows}
                  </details>
                );
              }
              return (
                <section key={group.title}>
                  <h3 className="sticky top-0 bg-ink px-3 py-2 text-[13px] font-medium text-mute">{group.title}</h3>
                  {rows}
                </section>
              );
            })}
          </div>
        </div>
        <div className="min-h-0 overflow-y-auto">
          {market ? (
            <>
              <header className="px-6 py-5">
                <div className="flex flex-wrap items-start justify-between gap-6">
                  <div className="min-w-0 max-w-3xl">
                    <div className="flex flex-wrap items-center gap-2">
                      <Pill tone={market.kind === "prediction" ? "mint" : "mute"}>{market.kind}</Pill>
                      {marketLabels(selected!, health.as_of).map((label) => (
                        <Pill key={label} tone={label === "Linked" ? "mint" : "mute"}>
                          {label}
                        </Pill>
                      ))}
                      {[...new Set(relationships.map((edge) => edge.relevance))].map((relevance) => (
                        <Pill key={relevance} tone="mint">{relevanceLabel(relevance)}</Pill>
                      ))}
                      <span className="text-[13px] text-mute">{market.asset}</span>
                      <span className="text-[13px] capitalize text-mute">{market.status}</span>
                    </div>
                    <h2 className="mt-3 break-words text-[24px] font-medium leading-snug text-paper">{market.name}</h2>
                    {contractTimeLabel(market) ? <div className="mt-1.5 text-[14px] text-mute">{contractTimeLabel(market)}</div> : null}
                    {bracketText(market.rules) ? <div className="mt-1 font-mono text-[14px] text-paper">{bracketText(market.rules)}</div> : null}
                    <div className="mt-1.5 text-[13px] text-mute">Listed on {market.listings.map((listing) => listing.source).join(", ") || "no venue"}</div>
                  </div>
                  <div className="text-right">
                    <div className="text-[13px] text-mute">
                      {market.kind === "prediction" && books[0] ? `${books[0].source} · ` : ""}
                      {headline.basis}
                    </div>
                    <div className="mt-1 font-mono text-[42px] leading-none text-paper">{headline.value}</div>
                    <p className="ml-auto mt-2 max-w-xs text-[13px] leading-5 text-mute">{headline.note}</p>
                  </div>
                </div>
              </header>
              {quoteNote ? <p className="border-b border-line px-5 py-2 text-[13px] leading-5 text-mute">{quoteNote}</p> : null}
              {books.length > 0 ? <BookBoard observations={books} clock={health.as_of} /> : null}
              <div className={`grid border-b border-line ${chartPanels > 1 ? "lg:grid-cols-2" : ""}`}>
                {candles.length > 0 ? (
                  <Reading
                    title="Trade"
                    note="Final trade candles only. Marks and books stay separate."
                    mode={seriesMode(candles.length)}
                    single={<SingleCandleCard candle={candles[0]} note={candleNote} />}
                    series={
                      <>
                        <CandleChart candles={candles} height={320} />
                        <p className="px-5 pb-3 text-[12px] leading-5 text-mute">{candleNote}</p>
                      </>
                    }
                    empty=""
                  />
                ) : null}
                {yesSeries
                  .filter((series) => series.points.length > 1)
                  .map((series) => (
                    <ProbabilityReading
                      key={series.key}
                      title={`${series.marketId} · ${series.source} YES midpoint`}
                      note="This contract and provider only. Not an executable purchase or sale price."
                      points={series.points}
                      color="#7DFFC3"
                      singleKicker={`${series.source} YES midpoint`}
                      singleNote="Average of this source's bid and ask. Not a purchase or sale price."
                    />
                  ))}
                {historySeries
                  .filter((series) => series.points.length > 1)
                  .map((series) => (
                    <ProbabilityReading
                      key={series.key}
                      title={`${series.marketId} · ${series.source} historical sample`}
                      note="This contract only. Stored sample. Not a bid, ask, or trade."
                      points={series.points}
                      color="#D4A054"
                      singleKicker="Historical probability sample"
                      singleNote="Does not establish an executable touch."
                    />
                  ))}
              </div>
              {tradePoints.length + markPoints.length + midpointSamples.length > 0 ? (
                <div className="grid border-b border-line lg:grid-cols-3">
                  <PointBlock title="Trade prints" points={tradePoints} color="#9AA6B6" />
                  <PointBlock title="Mark" points={markPoints} color="#C45C5C" />
                  <PointBlock title="Midpoint samples" points={midpointSamples} color="#2BB673" />
                </div>
              ) : (
                <p className="px-6 py-3 text-[13px] text-mute">
                  No mark, trade print, or midpoint sample is available. Nothing is filled in for them.
                </p>
              )}
              <section className="px-6 py-5">
                <h3 className="text-[16px] font-medium text-paper">Related markets</h3>
                {relationships.length === 0 ? (
                  <p className="prose-measure mt-2 text-[15px] text-mute">
                    No active relationship for this market. A registry record alone is not a link.
                  </p>
                ) : (
                  relationships.map((edge) => {
                    const side = endpointSide(edge.market_a, edge.market_b, market.id);
                    if (!side) return null;
                    const neighbor = side === "A" ? edge.market_b : edge.market_a;
                    const assumption = relationshipAssumption(edge);
                    return (
                      <div key={edge.version_id} className="mt-3">
                        <div className="grid items-stretch gap-3 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
                          <div className="bg-panel px-4 py-3">
                            <div className="text-[12px] text-mute">This market</div>
                            <div className="mt-1 break-words text-[16px] leading-5 text-paper">{market.name}</div>
                          </div>
                          <div className="flex items-center text-[13px] text-mint">{relevanceLabel(edge.relevance)}</div>
                          <button type="button" className="bg-panel px-4 py-3 text-left hover:bg-panel2" onClick={() => setSelectedId(neighbor)}>
                            <div className="text-[12px] text-mute">Open related</div>
                            <div className="mt-1 break-words text-[16px] leading-5 text-paper">{names.get(neighbor) ?? neighbor}</div>
                          </button>
                        </div>
                        <p className="prose-measure mt-2 text-[13px] leading-5 text-mute">{relevanceSummary(edge.relevance)}</p>
                        <p className="prose-measure mt-1 text-[14.5px] leading-6 text-paper">{edge.rationale}</p>
                        {assumption ? <p className="mt-1 text-[13px] text-warn">{assumption}</p> : null}
                      </div>
                    );
                  })
                )}
              </section>
              <div className="flex flex-wrap gap-2 px-5 py-3">
                {market.listings.map((listing) => (
                  <span key={`${listing.source}-${listing.instrument_id}`} className="min-w-[220px] flex-1">
                    <VenueLink listing={listing} />
                  </span>
                ))}
              </div>
              {contractRulesVisibility(market) === "show" ? (
                <Disclosure title="Contract rules">
                  <RulesBlock rules={market.rules} />
                </Disclosure>
              ) : null}
              {contractRulesVisibility(market) === "unavailable" ? (
                <Disclosure title="Contract rules">
                  <p className="px-4 py-3 text-[14.5px] text-mute">Contract rules are unavailable for this prediction market.</p>
                </Disclosure>
              ) : null}
              <Disclosure title="Technical metadata and observations">
                <MarketIdentity market={market} clock={health.as_of} />
                {observations.length === 0 ? (
                  <p className="px-4 py-3 text-[14.5px] text-mute">No latest observation has been released for this market.</p>
                ) : (
                  observations.map((observation) => <ObservationBlock key={observation.id} observation={observation} clock={health.as_of} />)
                )}
              </Disclosure>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function candleHistoryNote(
  persisted: boolean,
  historyCount: number | null,
  shown: number,
  pending: boolean,
  historyError: ApiError | null,
): string {
  if (!persisted) return "This market has no stored candle history. The chart uses the latest snapshot and does not invent earlier bars.";
  if (historyError) return `Candle history could not be loaded (${historyError.code}). Candles already received stay on the chart.`;
  if (pending && historyCount === null) return "Loading stored trade candles.";
  if (historyCount === 0 && shown === 0) return "No stored candles were returned.";
  if (historyCount === 0) return "No stored candles were returned. Any bar shown is from the latest snapshot.";
  return `${shown} finalized trade candles, oldest first. ${historyCount ?? 0} came from stored history. A newer close replaces the same minute and does not add a second bar.`;
}

function BookBoard({ observations, clock }: { observations: MarketObservation[]; clock: string }) {
  return (
    <div className="grid px-4 md:grid-cols-2">
      {observations.map((observation) => {
        const quote = observation.payload as OrderbookQuote;
        const read = describeQuote(quote);
        const stamp = observation.source_at ?? observation.ingested_at;
        const age = formatAgo(ageSeconds(clock, stamp));
        return (
          <section key={observation.id} className="px-2 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[14px] capitalize text-paper">{observation.source}</span>
              <Pill tone={statusTone(observation.quality)}>{qualityLabel(observation.quality)}</Pill>
              <span className="text-[13px] text-mute">{observation.availability === "actual_receipt" ? "Received" : "Assumed historical time"}</span>
              <span className="text-[13px] text-mute" title={stamp}>{age}</span>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
              <Metric label="Bid" value={read.bid ?? "—"} />
              <Metric label="Ask" value={read.ask ?? "—"} />
              <Metric label="Spread" value={read.spread ?? "—"} />
              <Metric label="Depth" value={quote.bid_size != null && quote.ask_size != null ? `${quote.bid_size.toLocaleString("en-US", { maximumFractionDigits: 2 })} / ${quote.ask_size.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : "—"} hint={quote.size_unit === "contracts" ? "Contracts" : "Base"} />
            </div>
            <p className="mt-2 text-[13px] leading-5 text-mute" title={`${stamp} · clock ${clock}`}>
              {read.midpoint ?? "Midpoint unavailable"}. Not an executable price. {formatClockTime(stamp)}.
            </p>
          </section>
        );
      })}
    </div>
  );
}

function ProbabilityReading({
  title,
  note,
  points,
  color,
  singleKicker,
  singleNote,
}: {
  title: string;
  note: string;
  points: { time: number; value: number }[];
  color: string;
  singleKicker: string;
  singleNote: string;
}) {
  const span = observedProbabilitySpan(points);
  return (
    <Reading
      title={title}
      note={note}
      mode={seriesMode(points.length)}
      single={<SingleValue kicker={singleKicker} value={formatProbability(points[0]?.value ?? 0)} note={singleNote} />}
      series={
        <>
          <LineChart points={points} color={color} probability />
          {span != null ? (
            <p className="px-5 pb-3 text-[12px] leading-5 text-mute">
              Observed range {(span * 100).toFixed(2)} percentage points. The scale stays at least 5 points wide so a small move is not drawn as a full-panel slope. This range is not an anomaly.
            </p>
          ) : null}
        </>
      }
      empty=""
    />
  );
}

function Reading({
  title,
  note,
  mode,
  single,
  series,
  empty,
}: {
  title: string;
  note: string;
  mode: ReturnType<typeof seriesMode>;
  single: ReactNode;
  series: ReactNode;
  empty: string;
}) {
  return (
    <section className="min-w-0">
      <header className="flex items-baseline justify-between gap-3 px-5 pt-3">
        <h3 className="text-[14px] font-medium text-paper">{title}</h3>
        <p className="text-[12px] text-mute">{note}</p>
      </header>
      {mode === "series" ? series : null}
      {mode === "single" ? single : null}
      {mode === "empty" ? <p className="px-5 py-3 text-[13px] text-mute">{empty}</p> : null}
    </section>
  );
}

function PointBlock({ title, points, color }: { title: string; points: { time: number; value: number }[]; color: string }) {
  const mode = seriesMode(points.length);
  return (
    <Reading
      title={title}
      note="Separate basis"
      mode={mode}
      single={points[0] ? <SingleValue kicker={title} value={points[0].value.toLocaleString("en-US")} /> : null}
      series={<LineChart points={points} color={color} />}
      empty="None released."
    />
  );
}

function priceSeries(observations: MarketObservation[], basis: "trade" | "midpoint" | "mark") {
  return observations.flatMap((observation) => {
    const payload = observation.payload;
    if (!payload || payload.kind !== "price_point" || payload.basis !== basis) return [];
    if (payload.unit === "probability_0_1") return [];
    const time = seriesTime(observation.source_at ?? observation.available_at);
    if (!Number.isFinite(time)) return [];
    return [{ time, value: payload.value }];
  });
}
