import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getAlert, getAlerts, getMarket } from "../api/client";
import { asApiError, isAbortError, type ApiError } from "../api/client";
import { loadCatalog, marketLabels, refreshLatest, uniqueRelationships, watchedMarketIds, type CatalogEntry } from "../api/catalog";
import { coverageSections, edgeCategory } from "../api/coverage";
import { formatAgo, formatInstant, formatWhen, qualityLabel, relevanceLabel } from "../api/format";
import { headlineFromObservations } from "../api/presentation";
import {
  emptyFilters,
  feedState,
  filterAlerts,
  FILTERED_BODY,
  FILTERED_TITLE,
  MONITORING_TITLE,
  type AlertFilters,
} from "../api/filters";
import { ageSeconds, directionLabel, directionTone, formatChange } from "../api/format";
import { groupAlertsByAnomaly } from "../replay/navigate";
import type { AnomalyDirection, AppHealth, Market, MarketRelationship, OpportunityAlert, Quality, Source } from "../api/types";
import { AlertDetail } from "../components/AlertDetail";
import { Disclosure, EmptyCopy, ErrorCopy, LoadingCopy, Pill, SourceStrip, statusTone } from "../components/ui";

const SOURCES: Source[] = ["phoenix", "jupiter", "polymarket", "binance", "yahoo"];
const DIRECTIONS: AnomalyDirection[] = ["bullish", "bearish", "yes_up", "yes_down"];

export function RadarView({ health, active }: { health: AppHealth; active: boolean }) {
  const [alerts, setAlerts] = useState<OpportunityAlert[]>([]);
  const [markets, setMarkets] = useState<Market[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<OpportunityAlert | null>(null);
  const [filters, setFilters] = useState<AlertFilters>(emptyFilters);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | null>(null);
  const [detailError, setDetailError] = useState<ApiError | null>(null);
  const [pageFull, setPageFull] = useState(false);
  const [detailNonce, setDetailNonce] = useState(0);
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  const catalogRef = useRef(catalog);
  const request = useRef(0);
  catalogRef.current = catalog;

  const applyEntries = useCallback((entries: CatalogEntry[]) => {
    setCatalog(entries);
    setMarkets(entries.map((entry) => entry.market));
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const token = ++request.current;
    try {
      const [page, entries] = await Promise.all([getAlerts(50, 0, signal), loadCatalog(signal, catalogRef.current)]);
      if (token !== request.current) return;
      setAlerts(page);
      setPageFull(page.length === 50);
      applyEntries(entries);
      setError(null);
      setSelectedId((current) => current ?? page[0]?.id ?? null);
    } catch (caught) {
      if (isAbortError(caught)) return;
      setError(asApiError(caught));
    } finally {
      if (!signal?.aborted && token === request.current) setLoading(false);
    }
  }, [applyEntries]);

  const refreshWatched = useCallback(async (signal?: AbortSignal) => {
    const token = ++request.current;
    try {
      const page = await getAlerts(50, 0, signal);
      if (token !== request.current) return;
      setAlerts(page);
      setPageFull(page.length === 50);
      setSelectedId((current) => current ?? page[0]?.id ?? null);
      const current = catalogRef.current;
      const entries = current.length === 0 ? await loadCatalog(signal) : await refreshLatest(current, watchedMarketIds(current, null), signal);
      if (token !== request.current) return;
      applyEntries(entries);
      setError(null);
    } catch (caught) {
      if (isAbortError(caught)) return;
      setError(asApiError(caught));
    } finally {
      if (!signal?.aborted && token === request.current) setLoading(false);
    }
  }, [applyEntries]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void refresh(controller.signal);
    const quick = window.setInterval(() => void refreshWatched(controller.signal), 3000);
    const slow = window.setInterval(() => void refresh(controller.signal), 30000);
    return () => {
      controller.abort();
      window.clearInterval(quick);
      window.clearInterval(slow);
    };
  }, [active, refresh, refreshWatched]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setDetailError(null);
    void getAlert(selectedId)
      .then((alert) => {
        if (!cancelled) setDetail(alert);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setDetailError(asApiError(caught));
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, detailNonce]);

  useEffect(() => {
    if (!detail) return;
    const missing = [detail.anomaly.market_id, detail.linked_market_id].filter(
      (marketId) => !markets.some((market) => market.id === marketId),
    );
    if (missing.length === 0) return;
    let cancelled = false;
    void Promise.all(missing.map((marketId) => getMarket(marketId)))
      .then((extra) => {
        if (!cancelled) setMarkets((current) => mergeMarkets(current, extra));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [detail, markets]);

  const shown = useMemo(() => filterAlerts(alerts, filters), [alerts, filters]);
  const state = feedState(loading, error != null, alerts.length, shown.length);
  const names = useMemo(() => new Map(markets.map((market) => [market.id, market.name])), [markets]);
  const marketById = useMemo(() => new Map(markets.map((market) => [market.id, market])), [markets]);
  const pageGroups = useMemo(() => groupAlertsByAnomaly(alerts, names), [alerts, names]);
  const groups = useMemo(() => groupAlertsByAnomaly(shown, names), [shown, names]);
  const healthy = health.sources.filter((source) => source.status === "healthy").length;
  const linked = catalog.filter((entry) => entry.relationships.length > 0);
  const edges = uniqueRelationships(catalog);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SourceStrip sources={health.sources} />
      <div className="grid shrink-0 grid-cols-2 bg-panel/40 sm:grid-cols-4">
        <Overview label="Registry" value={String(markets.length)} hint="Markets returned" />
        <Overview label="Linked" value={String(linked.length)} hint="With a relationship" />
        <Overview
          label="Anomalies"
          value={String(pageGroups.length)}
          hint={`${alerts.length} relationship ${alerts.length === 1 ? "alert" : "alerts"}${pageFull ? " · newest 50" : ""}`}
        />
        <Overview label="Sources" value={`${healthy}/${health.sources.length}`} hint="Healthy right now" />
      </div>
      {edges.length > 0 ? <CoverageBoard markets={markets} edges={edges} catalog={catalog} /> : null}
      <div className="grid min-h-0 flex-1 grid-cols-[clamp(300px,22vw,400px)_minmax(0,1fr)]">
        <div className="flex min-h-0 flex-col border-r border-line">
          <div className="grid shrink-0 grid-cols-2 gap-2 border-b border-line px-3 py-2">
            <Select
              label="Source"
              value={filters.source}
              onChange={(source) => setFilters((current) => ({ ...current, source: source as AlertFilters["source"] }))}
            >
              <option value="all">All sources</option>
              {SOURCES.map((source) => (
                <option key={source} value={source}>
                  {source}
                </option>
              ))}
            </Select>
            <Select
              label="Market"
              value={filters.marketId}
              onChange={(marketId) => setFilters((current) => ({ ...current, marketId }))}
              className="col-span-2"
            >
              <option value="all">All markets</option>
              {markets.map((market) => (
                <option key={market.id} value={market.id}>
                  {market.name}
                </option>
              ))}
            </Select>
            <Select
              label="Direction"
              value={filters.direction}
              onChange={(direction) => setFilters((current) => ({ ...current, direction: direction as AlertFilters["direction"] }))}
            >
              <option value="all">All directions</option>
              {DIRECTIONS.map((direction) => (
                <option key={direction} value={direction}>
                  {directionLabel(direction)}
                </option>
              ))}
            </Select>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {state === "loading" ? <LoadingCopy label="Reading alerts…" /> : null}
            {state === "error" && error ? <ErrorCopy error={error} onRetry={() => void refresh()} /> : null}
            {state === "monitoring" ? (
              <EmptyCopy title={MONITORING_TITLE} body="No anomaly has been released. Connected markets stay on the watchlist." />
            ) : null}
            {state === "filtered" ? <EmptyCopy title={FILTERED_TITLE} body={FILTERED_BODY} /> : null}
            {state === "ready" ? (
              <>
                <p className="px-4 py-2.5 text-[13px] text-mute">
                  {groups.length} {groups.length === 1 ? "anomaly" : "anomalies"} · {shown.length} relationship {shown.length === 1 ? "alert" : "alerts"}
                </p>
                {groups.map((group) => {
                  const lead = group.alerts[0];
                  if (!lead) return null;
                  const active = group.alerts.some((alert) => alert.id === selectedId);
                  const origin = names.get(lead.anomaly.market_id) ?? lead.anomaly.market_id;
                  const age = formatAgo(ageSeconds(health.as_of, lead.anomaly.detected_at));
                  return (
                    <div key={group.anomalyId} className={`mx-2 mb-2 px-3 py-3 ${active ? "bg-[#182230] shadow-[inset_3px_0_0_#7DFFC3]" : "hover:bg-panel2/70"}`}>
                      <button
                        type="button"
                        className="block w-full text-left"
                        onClick={() => setSelectedId(group.alerts.find((alert) => alert.id === selectedId)?.id ?? lead.id)}
                      >
                        <div className="flex items-baseline justify-between gap-3">
                          <span className={`font-mono text-[26px] leading-none ${directionTone(lead.anomaly.direction) === "bear" ? "text-bear" : "text-bull"}`}>
                            {formatChange(lead.anomaly.change, lead.anomaly.change_unit)}
                          </span>
                          <Pill tone={directionTone(lead.anomaly.direction)}>{directionLabel(lead.anomaly.direction)}</Pill>
                        </div>
                        <div className="mt-2 break-words text-[15px] leading-5 text-paper" title={origin}>
                          {origin}
                        </div>
                        <time className="mt-1 block text-[13px] text-mute" dateTime={lead.anomaly.detected_at} title={lead.anomaly.detected_at}>
                          {formatWhen(lead.anomaly.detected_at)} · {age}
                        </time>
                        <div className="mt-1 text-[13px] text-mute">
                          {group.alerts.length} related {group.alerts.length === 1 ? "market" : "markets"}
                        </div>
                      </button>
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {group.alerts.map((alert) => {
                          const related = names.get(alert.linked_market_id) ?? alert.linked_market_id;
                          const category = edgeCategory(alert.relationship, marketById).label;
                          return (
                            <button
                              key={alert.id}
                              type="button"
                              title={`${category}. ${related}`}
                              className={`max-w-full break-words border px-2 py-1 text-left text-[12px] leading-4 ${alert.id === selectedId ? "border-mint bg-ink text-paper" : "border-line text-mute hover:border-mute hover:text-paper"}`}
                              onClick={() => setSelectedId(alert.id)}
                            >
                              <span className="text-mute">{category}</span>
                              <span className="mt-0.5 block text-paper">{related}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </>
            ) : null}
          </div>
        </div>
        <div className="min-h-0 overflow-y-auto">
          {state === "filtered" ? <EmptyCopy title={FILTERED_TITLE} body={FILTERED_BODY} /> : null}
          {state !== "filtered" && detailError ? (
            <ErrorCopy error={detailError} onRetry={() => setDetailNonce((nonce) => nonce + 1)} />
          ) : null}
          {state === "ready" && !detail && !detailError ? <LoadingCopy label="Select an alert." /> : null}
          {state === "ready" && detail ? <AlertDetail alert={detail} markets={markets} clock={health.as_of} /> : null}
          {state === "monitoring" ? <MonitoringBoard health={health} catalog={catalog} linked={linked} edges={edges} /> : null}
        </div>
      </div>
    </div>
  );
}

function Select({
  label,
  value,
  onChange,
  children,
  className = "",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <label className={`min-w-0 ${className}`}>
      <span className="block text-[12px] text-mute">{label}</span>
      <select
        className="mt-1 w-full border border-line bg-ink px-1.5 py-1 text-[13px]"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {children}
      </select>
    </label>
  );
}

function CoverageBoard({
  markets,
  edges,
  catalog,
}: {
  markets: Market[];
  edges: MarketRelationship[];
  catalog: CatalogEntry[];
}) {
  const sections = coverageSections(markets, edges);
  const linkedIds = new Set(sections.map((section) => section.anchorId));
  const unlinked = markets.filter(
    (market) => market.kind === "perpetual" && market.listings.some((listing) => listing.source === "phoenix") && !linkedIds.has(market.id),
  );
  return (
    <div className="grid shrink-0 border-b border-line md:grid-cols-2 xl:grid-cols-3">
      {sections.map((section) => {
        const entry = catalog.find((item) => item.market.id === section.anchorId);
        const reading = entry ? watchReading(entry) : null;
        return (
          <section key={section.anchorId} className="border-b border-r border-line/70 px-5 py-4">
            <div className="text-[13px] font-medium text-mint">{section.labels.join(" · ")}</div>
            <div className="mt-1.5 flex items-baseline justify-between gap-3">
              <div className="break-words text-[16px] text-paper">{section.anchorName}</div>
              <div className="font-mono text-[22px] text-paper">{reading?.reading.value ?? "—"}</div>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-mute">
              {reading?.quality ? <Pill tone={statusTone(reading.quality)}>{qualityLabel(reading.quality)}</Pill> : <Pill tone="warn">No observation</Pill>}
              <span>{reading?.source ?? "No source"}</span>
            </div>
            <ul className="mt-2 space-y-1">
              {section.edges.map((item) => (
                <li key={item.edge.id} className="text-[13px] leading-5 text-mute">
                  <span className="text-paper">{item.category}</span>
                  {" · "}
                  {relevanceLabel(item.edge.relevance)}
                  {" · "}
                  <span title={item.otherName}>{item.otherName}</span>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {unlinked.map((market) => {
        const entry = catalog.find((item) => item.market.id === market.id);
        const reading = entry ? watchReading(entry) : null;
        return (
          <section key={market.id} className="border-b border-r border-line/70 px-5 py-4">
            <div className="text-[13px] font-medium text-mute">Monitored</div>
            <div className="mt-1.5 flex items-baseline justify-between gap-3">
              <div className="break-words text-[16px] text-paper">{market.name}</div>
              <div className="font-mono text-[22px] text-paper">{reading?.reading.value ?? "—"}</div>
            </div>
            <p className="mt-1 text-[13px] leading-5 text-mute">No active relationship is in effect.</p>
          </section>
        );
      })}
    </div>
  );
}

function Overview({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="px-5 py-4">
      <div className="text-[13px] text-mute">{label}</div>
      <div className="mt-1.5 font-mono text-[30px] leading-none text-paper">{value}</div>
      {hint ? <div className="mt-2 text-[12px] text-mute">{hint}</div> : null}
    </div>
  );
}

function MonitoringBoard({
  health,
  catalog,
  linked,
  edges,
}: {
  health: AppHealth;
  catalog: CatalogEntry[];
  linked: CatalogEntry[];
  edges: MarketRelationship[];
}) {
  const names = new Map(catalog.map((entry) => [entry.market.id, entry.market.name]));
  const discovered = catalog.filter((entry) => marketLabels(entry, health.as_of).includes("Discovered")).length;
  const silent = catalog.filter((entry) => entry.latest?.length === 0).length;
  return (
    <div className="px-5 py-4">
      <h2 className="text-[22px] font-medium text-paper">Watchlist</h2>
      <p className="mt-1 text-[14px] text-mute">
        {linked.length} connected · {edges.length} links · {discovered} discovered · {silent} without a latest observation. As of {formatWhen(health.as_of, true)}.
      </p>
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-2">
        {health.sources.map((source) => (
          <span key={source.source} className="inline-flex items-center gap-2 text-[13px] text-paper">
            <span className="capitalize">{source.source}</span>
            <Pill tone={statusTone(source.status)}>{source.status}</Pill>
            <span className="text-[13px] text-mute" title={source.last_received_at ?? undefined}>
              {source.last_received_at ? formatAgo(ageSeconds(health.as_of, source.last_received_at)) : "No receipt"}
            </span>
          </span>
        ))}
      </div>
      <div className="mt-4 divide-y divide-line border border-line">
        {linked.length === 0 ? <p className="px-3 py-3 text-[14px] text-mute">No market currently has an effective relationship.</p> : null}
        {linked.map((entry) => {
          const row = watchReading(entry);
          return (
            <div key={entry.market.id} className="flex flex-wrap items-baseline justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <div className="break-words text-[14.5px] text-paper">{entry.market.name}</div>
                <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[12px] text-mute">
                  <span>{row.source}</span>
                  <span>{row.reading.basis}</span>
                  {row.quality ? <Pill tone={statusTone(row.quality)}>{qualityLabel(row.quality)}</Pill> : <Pill tone="warn">No observation</Pill>}
                  <span title={row.at ?? undefined}>{row.at ? formatAgo(ageSeconds(health.as_of, row.at)) : "No time"}</span>
                </div>
              </div>
              <div className="font-mono text-[20px] text-paper">{row.reading.value}</div>
            </div>
          );
        })}
      </div>
      <section className="mt-4">
        <h3 className="text-[14px] font-medium text-paper">Connections</h3>
        {edges.length === 0 ? <p className="mt-2 text-[14px] text-mute">No relationship is in effect.</p> : null}
        {edges.map((edge) => (
          <div key={edge.id} className="mt-2 text-[15px] text-paper">
            <span className="text-[12px] text-mint">{relevanceLabel(edge.relevance)}</span>
            <div className="break-words">
              {names.get(edge.market_a) ?? edge.market_a} → {names.get(edge.market_b) ?? edge.market_b}
            </div>
          </div>
        ))}
      </section>
      <Disclosure title="Source diagnostics">
        {health.sources.map((source) => (
          <div key={source.source} className="border-b border-line px-4 py-3 last:border-b-0">
            <div className="text-[13px] uppercase tracking-[0.12em] text-paper">{source.source}</div>
            <p className="mt-1 text-[13px] leading-5 text-mute">{source.detail ?? "No detail returned."}</p>
            <p className="mt-1 font-mono text-[12px] text-mute">
              Source {formatInstant(source.last_source_at)} · Received {formatInstant(source.last_received_at)}
            </p>
          </div>
        ))}
      </Disclosure>
    </div>
  );
}

function watchReading(entry: CatalogEntry): { reading: ReturnType<typeof headlineFromObservations>; source: string; quality: Quality | null; at: string | null } {
  const observation = entry.latest?.find((row) => row.payload) ?? entry.latest?.[0] ?? null;
  return {
    reading: headlineFromObservations(entry.latest ?? []),
    source: observation?.source ?? entry.market.listings[0]?.source ?? "—",
    quality: observation?.quality ?? null,
    at: observation?.source_at ?? observation?.available_at ?? null,
  };
}

function mergeMarkets(current: Market[], extra: Market[]): Market[] {
  const map = new Map(current.map((market) => [market.id, market]));
  for (const market of extra) map.set(market.id, market);
  return [...map.values()];
}
