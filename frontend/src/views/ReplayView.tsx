import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pause, Play, RotateCcw, SkipBack, SkipForward } from "lucide-react";
import { asApiError, getReplayCases, isAbortError, type ApiError } from "../api/client";
import { contractTimeLabel, directionLabel, formatChange, formatProbability, formatWhen } from "../api/format";
import { seriesMode } from "../api/presentation";
import type { Market, OpportunityAlert, ReplayCase } from "../api/types";
import { OpportunityDossier, OpportunitySummary } from "../components/AlertDetail";
import { CandleChart, LineChart, SingleCandleCard, SingleValue, midpointSeriesBySource, probabilitySeriesBySource, seriesTime } from "../components/Charts";
import { MarketIdentity, ObservationBlock } from "../components/MarketFacts";
import { Disclosure, EmptyCopy, ErrorCopy, LoadingCopy, Pill } from "../components/ui";
import { accumulate, REPLAY_STEP_BUTTON_LIMIT, releasedObservationWindow } from "../replay/accumulate";
import {
  alertReleaseStep,
  controlCaseCopy,
  defaultReplayFocus,
  focusedCandleGroup,
  groupAlertsByAnomaly,
  groupTradeCandles,
  hypotheticalWatchlistCopy,
  releasedAlertSteps,
  releasedFrameStamp,
  releasedTimelineMarks,
} from "../replay/navigate";
import { pairTimeWindow } from "../replay/chartWindow";
import { orderReplayCases } from "../replay/cases";
import { ReplayPlayback } from "../replay/playback";

const PRIMARY_CHART_HEIGHT = 380;

export function ReplayView() {
  const [cases, setCases] = useState<ReplayCase[]>([]);
  const [caseId, setCaseId] = useState("synthetic-sol");
  const [playback] = useState(() => new ReplayPlayback());
  const { session, frames, cursor, playing, busy, error: playbackError } = useSyncExternalStore(playback.subscribe, playback.snapshot);
  const [loadingCases, setLoadingCases] = useState(true);
  const [caseError, setCaseError] = useState<ApiError | null>(null);
  const error = caseError ?? playbackError;
  const { seek, advance, setPlaying } = playback;
  const [alertId, setAlertId] = useState<string | null>(null);
  const [priceFocus, setPriceFocus] = useState<string | null>(null);
  const [predictionFocus, setPredictionFocus] = useState<string | null>(null);
  const [originFilter, setOriginFilter] = useState("all");
  const [directionFilter, setDirectionFilter] = useState("all");
  const [includeEarlier, setIncludeEarlier] = useState(false);
  const booted = useRef(false);

  useEffect(() => playback.abort, [playback]);

  useEffect(() => {
    const controller = new AbortController();
    void getReplayCases(controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) setCases(page);
      })
      .catch((caught: unknown) => {
        if (!controller.signal.aborted && !isAbortError(caught)) setCaseError(asApiError(caught));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingCases(false);
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (booted.current || cases.length === 0) return;
    const ordered = orderReplayCases(cases);
    const preferred =
      ordered.find((item) => item.id === "satoshi-2026-12-05" && item.status === "available") ??
      ordered.find((item) => item.id === "synthetic-sol" && item.status === "available") ??
      ordered.find((item) => item.status === "available") ??
      ordered[0];
    booted.current = true;
    if (!preferred) return;
    setCaseId(preferred.id);
    if (preferred.status === "available") void playback.start(preferred.id);
  }, [cases, playback]);

  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => void advance(), 900);
    return () => window.clearInterval(timer);
  }, [playing, advance]);

  useEffect(() => {
    playback.prefetch();
  }, [playback, cursor, session]);

  const selected = cases.find((item) => item.id === caseId) ?? null;
  const releasedStamp = releasedFrameStamp(frames, cursor);
  const visible = useMemo(() => accumulate(frames, cursor), [session, releasedStamp]);
  const markets = useMemo(() => visible?.markets.map((snapshot) => snapshot.market) ?? [], [visible]);
  const candleGroups = useMemo(() => groupTradeCandles(visible?.observations ?? []), [visible]);
  const historySeries = useMemo(
    () => probabilitySeriesBySource(visible?.observations ?? [], "historical_probability_sample"),
    [visible],
  );
  const yesSeries = useMemo(() => midpointSeriesBySource(visible?.observations ?? []), [visible]);
  const alertSteps = useMemo(() => releasedAlertSteps(frames, cursor), [session, releasedStamp]);
  const timelineMarks = useMemo(() => releasedTimelineMarks(frames, cursor), [session, releasedStamp]);
  const observationWindow = useMemo(() => releasedObservationWindow(visible?.observations ?? []), [visible]);
  const releasedAlerts = visible?.alerts ?? [];
  const origins = useMemo(() => [...new Set(releasedAlerts.map((alert) => alert.anomaly.market_id))], [releasedAlerts]);
  const directions = useMemo(() => [...new Set(releasedAlerts.map((alert) => alert.anomaly.direction))], [releasedAlerts]);
  const filteredAlerts = releasedAlerts.filter(
    (alert) =>
      (originFilter === "all" || alert.anomaly.market_id === originFilter) &&
      (directionFilter === "all" || alert.anomaly.direction === directionFilter),
  );
  const selectedAlert =
    (alertId ? filteredAlerts.find((alert) => alert.id === alertId) : null) ??
    filteredAlerts.find((alert) => alert.anomaly.source === "phoenix") ??
    filteredAlerts[0] ??
    null;
  const names = useMemo(() => new Map(markets.map((market) => [market.id, market.name])), [markets]);
  const alertGroups = useMemo(() => groupAlertsByAnomaly(filteredAlerts, names), [filteredAlerts, names]);
  const focus = useMemo(() => defaultReplayFocus(markets, releasedAlerts), [markets, releasedAlerts]);
  const priceId = priceFocus && markets.some((market) => market.id === priceFocus) ? priceFocus : focus.priceId;
  const predictionId = predictionFocus && markets.some((market) => market.id === predictionFocus) ? predictionFocus : focus.predictionId;
  const priceMarket = markets.find((market) => market.id === priceId) ?? null;
  const predictionMarket = markets.find((market) => market.id === predictionId) ?? null;
  const priceGroup = focusedCandleGroup(
    candleGroups,
    priceId,
    selectedAlert?.anomaly.market_id === priceId ? selectedAlert.anomaly.interval_seconds : null,
  );
  const predictionSeries = useMemo(
    () => [...historySeries, ...yesSeries].filter((series) => series.marketId === predictionId),
    [historySeries, yesSeries, predictionId],
  );
  const pairWindow = useMemo(
    () =>
      pairTimeWindow(
        priceGroup?.candles.map((candle) => seriesTime(candle.start)) ?? [],
        predictionSeries.flatMap((series) => series.points.map((point) => point.time)),
        includeEarlier,
        priceGroup?.intervalSeconds ?? 60,
      ),
    [priceGroup, predictionSeries, includeEarlier],
  );
  const pairAlign = pairWindow ? { from: pairWindow.from, to: pairWindow.to, step: pairWindow.step } : null;
  const extraCandles = candleGroups.filter((group) => group.key !== priceGroup?.key);
  const extraSeries = [...historySeries, ...yesSeries].filter((series) => series.marketId !== predictionId);

  useEffect(() => {
    if (!selectedAlert) return;
    if (alertId && filteredAlerts.some((alert) => alert.id === alertId)) return;
    setAlertId(selectedAlert.id);
  }, [selectedAlert, alertId, filteredAlerts]);
  const watchlist = selected ? hypotheticalWatchlistCopy(selected.title) : null;
  const control = controlCaseCopy(caseId);

  function start(nextId: string | null) {
    setCaseError(null);
    setAlertId(null);
    setPriceFocus(null);
    setPredictionFocus(null);
    setIncludeEarlier(false);
    return playback.start(nextId);
  }

  function choose(nextId: string) {
    setCaseId(nextId);
    setOriginFilter("all");
    setDirectionFilter("all");
    const next = cases.find((item) => item.id === nextId);
    void start(next?.status === "available" ? nextId : null);
  }

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[clamp(260px,18vw,320px)_minmax(0,1fr)]">
      <div className="min-h-0 overflow-y-auto border-r border-line">
        <div className="px-4 py-3 text-[14px] font-medium text-mute">Cases</div>
        {loadingCases ? <LoadingCopy label="Reading cases…" /> : null}
        {orderReplayCases(cases).map((item) => (
          <button
            key={item.id}
            type="button"
            className={`mx-2 mb-1 block w-[calc(100%-1rem)] px-3 py-3 text-left ${
              item.id === caseId ? "bg-[#182230] shadow-[inset_3px_0_0_#7DFFC3]" : "hover:bg-panel"
            }`}
            onClick={() => choose(item.id)}
          >
            <div className="text-[14.5px] leading-5 text-paper">{item.title}</div>
            <div className="mt-1.5 flex gap-2">
              <Pill tone={item.status === "available" ? "bull" : "warn"}>{item.status}</Pill>
              {item.synthetic ? <Pill tone="warn">Synthetic</Pill> : <Pill>Historical</Pill>}
            </div>
          </button>
        ))}
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {selected && selected.status !== "available" ? (
          <div className="px-5 py-6">
            <Pill tone="warn">Pending</Pill>
            <h2 className="mt-3 text-[22px] font-medium text-paper">{selected.title}</h2>
            <p className="prose-measure mt-2 text-[14.5px] leading-6 text-mute">
              This case is known and its dataset has not been released. Start stays disabled. No series is invented for it.
            </p>
            <button type="button" disabled className="mt-4 border border-line px-3 py-2 text-[13px] text-mute">
              Start
            </button>
          </div>
        ) : null}
        {selected?.status === "available" ? (
          <div className="px-6 py-5">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-[24px] font-medium leading-tight text-paper">{selected.title}</h2>
                  {session?.synthetic ? <Pill tone="warn">Synthetic replay</Pill> : <Pill>Historical</Pill>}
                </div>
                <time className="mt-2 block font-mono text-[32px] leading-none text-paper" dateTime={visible?.asOf ?? session?.start_at} title={visible?.asOf ?? session?.start_at}>
                  {formatWhen(visible?.asOf ?? session?.start_at, true)}
                </time>
                <div className="mt-2 text-[13px] text-mute">Replay time. The live clock stays in the header.</div>
              </div>
              <div className="flex flex-wrap items-center gap-px border border-line bg-ink p-px">
                <Control disabled={busy} label="Restart" onClick={() => void start(selected.id)}>
                  <RotateCcw className="h-4 w-4" />
                </Control>
                {playing ? (
                  <Control label="Pause" onClick={() => setPlaying(false)}>
                    <Pause className="h-4 w-4" />
                  </Control>
                ) : (
                  <Control label="Play" disabled={!session || cursor >= (session?.last_step ?? 0)} onClick={() => setPlaying(true)}>
                    <Play className="h-4 w-4" />
                  </Control>
                )}
                <Control
                  label="Step back"
                  disabled={!session || cursor === 0}
                  onClick={() => void seek(cursor - 1)}
                >
                  <SkipBack className="h-4 w-4" />
                </Control>
                <Control
                  label="Step forward"
                  disabled={!session || busy || cursor >= (session?.last_step ?? 0)}
                  onClick={() => {
                    setPlaying(false);
                    void advance();
                  }}
                >
                  <SkipForward className="h-4 w-4" />
                </Control>
              </div>
            </div>
            {watchlist ? <p className="prose-measure mt-3 text-[13px] leading-5 text-warn">{watchlist}</p> : null}
            {control ? <p className="prose-measure mt-2 text-[13px] leading-5 text-paper">{control}</p> : null}
            {session && !session.synthetic ? (
              <p className="prose-measure mt-2 text-[13px] leading-5 text-mute">
                Historical samples are not executable quotes. Missing volume means execution quality is unknown.
              </p>
            ) : null}
            {session ? (
              <div className="mt-4">
                <div className="mb-1 flex justify-between font-mono text-[12px] text-mute">
                  <span>
                    Step {visible?.step ?? 0} of {session.last_step}
                  </span>
                  <span title={session.revision}>{session.step_seconds}s steps</span>
                </div>
                {session.last_step <= REPLAY_STEP_BUTTON_LIMIT ? (
                  <div className="flex gap-1">
                    {Array.from({ length: session.last_step + 1 }, (_, step) => (
                      <button
                        key={step}
                        type="button"
                        disabled={busy}
                        aria-label={alertSteps.includes(step) ? `Show step ${step}, alert released` : `Show step ${step}`}
                        title={markTitle(timelineMarks.find((mark) => mark.step === step)) ?? `Step ${step}`}
                        className={`h-7 flex-1 font-mono text-[12px] ${step === cursor ? "bg-mint text-ink" : step < cursor ? "bg-panel2 text-paper" : "bg-line text-mute"} ${alertSteps.includes(step) ? "ring-1 ring-inset ring-warn" : ""} disabled:cursor-not-allowed`}
                        onClick={() => {
                          void seek(step);
                        }}
                      >
                        {step}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div>
                    <input
                      type="range"
                      min={0}
                      max={session.last_step}
                      value={cursor}
                      aria-label="Replay timeline"
                      className="h-7 w-full accent-mint"
                      onChange={(event) => {
                        void seek(Number(event.target.value));
                      }}
                    />
                    <div className="relative mt-1 h-4">
                      <div className="absolute left-0 right-0 top-1/2 h-px bg-line" />
                      {timelineMarks.map((mark) => (
                        <button
                          key={mark.step}
                          type="button"
                          disabled={busy}
                          className="absolute top-0 h-3.5 w-3.5 -translate-x-1/2 rounded-full border-2 border-ink bg-warn shadow-[0_0_0_1px_#D4A054] disabled:cursor-not-allowed"
                          style={{ left: `${session.last_step === 0 ? 0 : (mark.step / session.last_step) * 100}%` }}
                          title={markTitle(mark) ?? undefined}
                          aria-label={markTitle(mark) ?? `Step ${mark.step}`}
                          onClick={() => {
                            void seek(mark.step);
                          }}
                        />
                      ))}
                    </div>
                    <p className="mt-2 text-[13px] text-mute">
                      Step {cursor} of {session.last_step}. Only material released by this time is shown.
                      {timelineMarks.length === 0 ? " No event yet." : ""}
                    </p>
                  </div>
                )}
                {busy ? <div className="mt-2 font-mono text-[12px] text-mute">Loading frame…</div> : null}
              </div>
            ) : (
              <LoadingCopy label="Opening step zero…" />
            )}
          </div>
        ) : null}
        {error ? <ErrorCopy error={error} onRetry={selected ? () => void start(selected.id) : undefined} /> : null}
        {visible ? (
          <div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(0,1.4fr)_minmax(300px,0.72fr)]">
            <div className="min-h-0 overflow-y-auto">
              <div className="flex flex-wrap gap-3 border-b border-line px-4 py-2">
                <FocusSelect label="Price" value={priceId ?? ""} onChange={setPriceFocus}>
                  {markets
                    .filter((market) => market.kind !== "prediction")
                    .map((market) => (
                      <option key={market.id} value={market.id}>
                        {market.name}
                      </option>
                    ))}
                </FocusSelect>
                <FocusSelect label="Prediction" value={predictionId ?? ""} onChange={setPredictionFocus}>
                  {markets
                    .filter((market) => market.kind === "prediction")
                    .map((market) => (
                      <option key={market.id} value={market.id}>
                        {market.name}
                      </option>
                    ))}
                </FocusSelect>
                {pairWindow?.earlierFrom != null ? (
                  <button
                    type="button"
                    className="border border-line px-2 py-1 text-[12px] text-paper"
                    onClick={() => setIncludeEarlier((current) => !current)}
                  >
                    {includeEarlier ? "Event window" : "Earlier context"}
                  </button>
                ) : null}
              </div>
              <div className="grid border-b border-line lg:grid-cols-2">
                <Stage
                  title={priceMarket?.name ?? "Price"}
                  note={
                    priceGroup
                      ? `${priceMarket?.kind === "spot" ? "Spot. " : ""}${priceGroup.source} · ${intervalText(priceGroup.intervalSeconds)} trade. Not a mark or a probability.`
                      : "No released trade candle for this instrument."
                  }
                >
                  {priceGroup && seriesMode(priceGroup.candles.length) === "series" ? (
                    <CandleChart candles={priceGroup.candles} align={pairAlign} height={PRIMARY_CHART_HEIGHT} />
                  ) : null}
                  {priceGroup && seriesMode(priceGroup.candles.length) === "single" ? <SingleCandleCard candle={priceGroup.candles[0]} /> : null}
                  {!priceGroup ? <Wait>Waiting for a released trade candle.</Wait> : null}
                </Stage>
                <Stage
                  title={predictionMarket?.name ?? "Prediction"}
                  note={[contractTimeLabel(predictionMarket), "This contract only. Samples are not executable quotes."].filter(Boolean).join(" · ")}
                  className="lg:border-l lg:border-line"
                >
                  {predictionSeries.length === 0 ? <Wait>No released reading for this contract.</Wait> : null}
                  {predictionSeries.map((series) =>
                    seriesMode(series.points.length) === "series" ? (
                      <LineChart
                        key={series.key}
                        points={series.points}
                        color={series.kind === "orderbook_quote" ? "#7DFFC3" : "#D4A054"}
                        probability
                        align={pairAlign}
                        breakGaps={series.basis === "historical_probability_sample"}
                        height={PRIMARY_CHART_HEIGHT}
                      />
                    ) : (
                      <SingleValue
                        key={series.key}
                        kicker={`${series.source} · ${series.basis === "midpoint" ? "YES midpoint" : "historical sample"}`}
                        value={formatProbability(series.points[0]?.value ?? 0)}
                        note={series.basis === "midpoint" ? "Average of this source's bid and ask." : "Stored sample. Not an executable touch."}
                      />
                    ),
                  )}
                </Stage>
              </div>
              {priceGroup?.candles.some((candle) => candle.volume_quality !== "verified") ? (
                <p className="border-b border-line px-4 py-2 text-[12px] text-mute">Quote volume is missing or degraded. Execution quality is unknown.</p>
              ) : null}
              <Disclosure lazy title={`Additional markets (${extraCandles.length + extraSeries.length})`}>
                {extraCandles.length + extraSeries.length === 0 ? (
                  <p className="px-4 py-3 text-[13px] text-mute">No other released series at this clock.</p>
                ) : null}
                {extraCandles.map((group) => {
                  const market = markets.find((item) => item.id === group.marketId);
                  return (
                    <Stage
                      key={group.key}
                      title={market?.name ?? group.marketId}
                      note={`${market?.kind === "spot" ? "Spot. " : ""}${group.source} · ${intervalText(group.intervalSeconds)} trade.`}
                    >
                      {seriesMode(group.candles.length) === "series" ? <CandleChart candles={group.candles} height={220} /> : null}
                      {seriesMode(group.candles.length) === "single" ? <SingleCandleCard candle={group.candles[0]} /> : null}
                    </Stage>
                  );
                })}
                {extraSeries.map((series) => (
                  <Stage key={series.key} title={names.get(series.marketId) ?? series.marketId} note={`${series.source} · ${series.basis}. Not mixed with another contract.`}>
                    {seriesMode(series.points.length) === "series" ? (
                      <LineChart
                        points={series.points}
                        color={series.kind === "orderbook_quote" ? "#7DFFC3" : "#D4A054"}
                        probability
                        breakGaps={series.basis === "historical_probability_sample"}
                        height={220}
                      />
                    ) : (
                      <SingleValue
                        kicker={`${series.source} · ${series.basis}`}
                        value={formatProbability(series.points[0]?.value ?? 0)}
                        note="This contract only."
                      />
                    )}
                  </Stage>
                ))}
              </Disclosure>
              <Disclosure lazy title={`Released observations (${visible.observations.length})`}>
                {visible.observations.length === 0 ? (
                  <EmptyCopy title="No observations" body="This frame released no observations." />
                ) : (
                  <>
                    {observationWindow.hidden > 0 ? (
                      <p className="border-b border-line px-3 py-2 text-[12px] text-mute">
                        {visible.observations.length} released. Showing the latest {observationWindow.shown.length}. Earlier rows stay in the charts.
                      </p>
                    ) : null}
                    {observationWindow.shown.map((observation) => (
                      <ObservationBlock key={observation.id} observation={observation} clock={visible.asOf} />
                    ))}
                  </>
                )}
              </Disclosure>
              <Disclosure lazy title="Market snapshots at this clock">
                {markets.map((market) => (
                  <div key={market.id} className="border-b border-line last:border-b-0">
                    <div className="px-4 pt-3 text-[14.5px] text-paper">{market.name}</div>
                    <MarketIdentity market={market} />
                  </div>
                ))}
              </Disclosure>
            </div>
            <div className="min-h-0 overflow-y-auto border-t border-line lg:border-t-0">
              {releasedAlerts.length === 0 ? (
                <p className="border-b border-line px-4 py-3 text-[14px] text-mute">No alert has been released at this virtual clock.</p>
              ) : (
                <AlertNavigator
                  groups={alertGroups}
                  releasedCount={releasedAlerts.length}
                  markets={markets}
                  selectedId={selectedAlert?.id ?? null}
                  origins={origins}
                  directions={directions}
                  originFilter={originFilter}
                  directionFilter={directionFilter}
                  onOrigin={setOriginFilter}
                  onDirection={setDirectionFilter}
                  onSelect={setAlertId}
                  onShowRelease={(id) => {
                    const step = alertReleaseStep(frames, cursor, id);
                    if (step == null) return;
                    void seek(step);
                  }}
                />
              )}
              {selectedAlert ? <OpportunitySummary alert={selectedAlert} markets={markets} /> : null}
              {selectedAlert ? <OpportunityDossier alert={selectedAlert} markets={markets} clock={visible.asOf} /> : null}
            </div>
          </div>
        ) : null}
        {!visible && !loadingCases && selected?.status === "available" && !error ? <LoadingCopy label="Waiting for step zero." /> : null}
      </div>
    </div>
  );
}

function AlertNavigator({
  groups,
  releasedCount,
  markets,
  selectedId,
  origins,
  directions,
  originFilter,
  directionFilter,
  onOrigin,
  onDirection,
  onSelect,
  onShowRelease,
}: {
  groups: { anomalyId: string; alerts: OpportunityAlert[]; relatedNames: string[] }[];
  releasedCount: number;
  markets: Market[];
  selectedId: string | null;
  origins: string[];
  directions: OpportunityAlert["anomaly"]["direction"][];
  originFilter: string;
  directionFilter: string;
  onOrigin: (value: string) => void;
  onDirection: (value: string) => void;
  onSelect: (id: string) => void;
  onShowRelease: (id: string) => void;
}) {
  return (
    <section className="border-b border-line">
      <div className="flex flex-wrap items-end justify-between gap-2 px-4 py-3">
        <div>
          <h3 className="text-[15px] font-medium text-paper">Released alerts</h3>
          <p className="text-[13px] text-mute">
            {releasedCount} released · {groups.length} {groups.length === 1 ? "anomaly" : "anomalies"}. Later steps stay hidden.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <label className="text-[12px] text-mute">
            Origin
            <select className="ml-1 border border-line bg-ink px-1.5 py-1 text-[12px] text-paper" value={originFilter} onChange={(event) => onOrigin(event.target.value)}>
              <option value="all">All</option>
              {origins.map((origin) => (
                <option key={origin} value={origin}>
                  {markets.find((market) => market.id === origin)?.name ?? origin}
                </option>
              ))}
            </select>
          </label>
          <label className="text-[12px] text-mute">
            Direction
            <select className="ml-1 border border-line bg-ink px-1.5 py-1 text-[12px] text-paper" value={directionFilter} onChange={(event) => onDirection(event.target.value)}>
              <option value="all">All</option>
              {directions.map((direction) => (
                <option key={direction} value={direction}>
                  {directionLabel(direction)}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <div className="max-h-64 overflow-y-auto">
        {groups.length === 0 ? <p className="px-4 py-3 text-[13px] text-mute">No released alert matches this filter.</p> : null}
        {groups.map((group) => {
          const lead = group.alerts[0];
          if (!lead) return null;
          const origin = markets.find((market) => market.id === lead.anomaly.market_id);
          const active = group.alerts.some((alert) => alert.id === selectedId);
          return (
            <div key={group.anomalyId} className={`mx-2 mb-1 px-3 py-2 ${active ? "bg-[#182230] shadow-[inset_3px_0_0_#7DFFC3]" : ""}`}>
              <div className="flex items-start gap-2">
                <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onSelect(group.alerts.find((alert) => alert.id === selectedId)?.id ?? lead.id)}>
                  <div className="text-[14px] text-paper" title={lead.as_of}>
                    {formatWhen(lead.as_of)} · {directionLabel(lead.anomaly.direction)} · {formatChange(lead.anomaly.change, lead.anomaly.change_unit)}
                  </div>
                  <div className="break-words text-[13px] text-mute" title={origin?.name ?? lead.anomaly.market_id}>
                    {origin?.name ?? lead.anomaly.market_id}
                    {origin?.kind === "spot" ? " · spot" : ""} · {group.alerts.length} related
                  </div>
                </button>
                <button type="button" className="shrink-0 border border-line px-2 py-1 text-[12px] text-paper" onClick={() => onShowRelease(lead.id)}>
                  Show release
                </button>
              </div>
              <div className="mt-1 flex flex-wrap gap-1">
                {group.alerts.map((alert) => {
                  const related = markets.find((market) => market.id === alert.linked_market_id);
                  return (
                    <button
                      key={alert.id}
                      type="button"
                      title={related?.name ?? alert.linked_market_id}
                      className={`max-w-full break-words border px-1.5 py-0.5 text-left text-[11px] ${alert.id === selectedId ? "border-mint text-mint" : "border-line text-mute"}`}
                      onClick={() => onSelect(alert.id)}
                    >
                      {related?.name ?? alert.linked_market_id}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function FocusSelect({ label, value, onChange, children }: { label: string; value: string; onChange: (value: string) => void; children: ReactNode }) {
  return (
    <label className="text-[12px] text-mute">
      {label}
      <select className="ml-2 border border-line bg-ink px-2 py-1 text-[13px] text-paper" value={value} onChange={(event) => onChange(event.target.value)}>
        {children}
      </select>
    </label>
  );
}

function markTitle(mark: { step: number; asOf: string; anomalyCount: number } | undefined): string | null {
  if (!mark) return null;
  const noun = mark.anomalyCount === 1 ? "anomaly" : "anomalies";
  return `${formatWhen(mark.asOf)} · ${mark.anomalyCount} ${noun}. Step ${mark.step}.`;
}

function intervalText(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

function Stage({ title, note, children, className = "" }: { title: string; note: string; children: ReactNode; className?: string }) {
  return (
    <section className={`border-b border-line last:border-b-0 ${className}`}>
      <header className="px-5 pt-3">
        <h3 className="text-[14px] font-medium text-paper">{title}</h3>
        <p className="text-[12px] text-mute">{note}</p>
      </header>
      {children}
    </section>
  );
}

function Wait({ children }: { children: string }) {
  return <p className="px-5 py-4 text-[14.5px] text-mute">{children}</p>;
}

function Control({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      className="inline-flex h-9 items-center gap-1.5 bg-panel px-3 text-[13px] text-paper hover:bg-panel2 disabled:text-mute disabled:hover:bg-panel"
      onClick={onClick}
    >
      {children}
      {label}
    </button>
  );
}
