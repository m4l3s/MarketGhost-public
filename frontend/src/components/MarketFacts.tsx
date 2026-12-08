import type { ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import {
  ageSeconds,
  basisLabel,
  describePayload,
  describePoint,
  describeQuote,
  formatDuration,
  formatInstant,
  formatPrice,
  formatQty,
  qualityLabel,
  safeHttpUrl,
  unitLabel,
  volumeQualityLabel,
} from "../api/format";
import type { ContractRules, Market, MarketObservation, VenueListing } from "../api/types";
import { Field, Pill, statusTone } from "./ui";

export function VenueLink({ listing }: { listing: VenueListing }) {
  const href = safeHttpUrl(listing.url);
  const label = href ? new URL(href).host : listing.url ? "Link withheld" : "No venue URL";
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line px-3 py-2 last:border-b-0">
      <span className="uppercase text-2xs tracking-[0.08em] text-paper">{listing.source}</span>
      {href ? (
        <a
          className="inline-flex shrink-0 items-center gap-1 text-2xs text-mint"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          {label}
          <ExternalLink className="h-3 w-3" />
        </a>
      ) : (
        <span className="text-2xs text-mute">{label}</span>
      )}
    </div>
  );
}

export function RulesBlock({ rules }: { rules: ContractRules | null }) {
  if (!rules) {
    return <p className="px-3 py-3 text-[13px] text-mute">Contract rules are unavailable for this market.</p>;
  }
  const known = rules.known_at != null && rules.effective_from != null;
  const sourceHref = safeHttpUrl(rules.source_url);
  return (
    <div className="space-y-3 px-3 py-3">
      <p className="prose-measure text-[14.5px] leading-6 text-paper">{rules.text}</p>
      <div className="grid grid-cols-2 gap-x-4 gap-y-2 xl:grid-cols-3">
        <Field label="Version" value={rules.version_id} mono />
        <Field label="Settlement venue" value={rules.settlement_venue ?? "—"} />
        <Field label="Settlement instrument" value={rules.settlement_instrument ?? "—"} mono />
        <Field label="Settlement time" value={formatInstant(rules.settlement_at)} mono />
        <Field
          label="Bounds"
          value={
            rules.lower_inclusive == null && rules.upper_exclusive == null
              ? "No numeric bounds"
              : `[${rules.lower_inclusive ?? "−∞"}, ${rules.upper_exclusive ?? "∞"}) ${
                  rules.boundary_unit ? unitLabel(rules.boundary_unit) : ""
                }`
          }
          mono
        />
        <Field label="Known at" value={formatInstant(rules.known_at)} mono />
        <Field label="Effective from" value={formatInstant(rules.effective_from)} mono />
        <Field label="Effective until" value={rules.effective_until ? formatInstant(rules.effective_until) : "Open-ended"} mono />
      </div>
      {!known ? (
        <p className="text-2xs text-warn">Unknown known time or effective time. This version is not eligible as historical evidence.</p>
      ) : null}
      {sourceHref ? (
        <a className="inline-flex items-center gap-1 text-2xs text-mint" href={sourceHref} target="_blank" rel="noopener noreferrer">
          Rule source
          <ExternalLink className="h-3 w-3" />
        </a>
      ) : (
        <p className="text-2xs text-mute">{rules.source_url ? "Rule source link withheld." : "No rule source URL."}</p>
      )}
    </div>
  );
}

export function ObservationBlock({
  observation,
  clock,
}: {
  observation: MarketObservation;
  clock: string;
}) {
  const sourceAge =
    observation.source_at != null ? `Source age ${formatDuration(ageSeconds(clock, observation.source_at))}` : null;
  const receiptDelta = ageSeconds(clock, observation.ingested_at);
  const receiptAge =
    receiptDelta < 0
      ? `Received ${formatInstant(observation.ingested_at)}, after this clock`
      : `Receipt age ${formatDuration(receiptDelta)}`;
  return (
    <div className="border-b border-line px-3 py-2 last:border-b-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] text-paper">{observation.payload ? describePayload(observation.payload) : "No payload"}</span>
        <Pill tone={statusTone(observation.quality)}>{qualityLabel(observation.quality)}</Pill>
        <Pill>{observation.availability === "actual_receipt" ? "Actual receipt" : "Assumed historical"}</Pill>
        <span className="font-mono text-2xs text-mute">{observation.source}</span>
      </div>
      {observation.quality_reason ? <p className="mt-1 text-2xs text-warn">{observation.quality_reason}</p> : null}
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 font-mono text-2xs text-mute">
        <span>{sourceAge ?? "Source time unknown"}</span>
        <span>{receiptAge}</span>
        <span>Available {formatInstant(observation.available_at)}</span>
        <span>Assessed {formatInstant(observation.assessed_at)}</span>
      </div>
      {observation.payload ? <PayloadDetail payload={observation.payload} /> : null}
    </div>
  );
}

function PayloadDetail({ payload }: { payload: NonNullable<MarketObservation["payload"]> }) {
  if (payload.kind === "final_candle") {
    return (
      <div className="mt-2 grid grid-cols-4 gap-2 font-mono text-2xs">
        <Metric label="Open" value={formatPrice(payload.open, payload.unit)} />
        <Metric label="High" value={formatPrice(payload.high, payload.unit)} />
        <Metric label="Low" value={formatPrice(payload.low, payload.unit)} />
        <Metric label="Trade close" value={formatPrice(payload.close, payload.unit)} />
        <Metric
          label="Quote volume"
          value={payload.quote_volume == null ? "Not reported" : formatQty(payload.quote_volume)}
        />
        <Metric label="Volume quality" value={volumeQualityLabel(payload.volume_quality)} />
        <Metric label="Window" value={`${formatInstant(payload.start)} → ${formatInstant(payload.end)}`} />
        <Metric label="Unit" value={unitLabel(payload.unit)} />
      </div>
    );
  }
  if (payload.kind === "orderbook_quote") {
    const quote = describeQuote(payload);
    return (
      <div className="mt-2 grid grid-cols-4 gap-2 font-mono text-2xs">
        <Metric label="Bid" value={quote.bid ?? "—"} />
        <Metric label="Ask" value={quote.ask ?? "—"} />
        <Metric label="Bid size" value={quote.bidSize ?? "—"} />
        <Metric label="Ask size" value={quote.askSize ?? "—"} />
        <Metric label="Midpoint" value={quote.midpoint ?? "Needs both sides"} />
        <Metric label="Spread" value={quote.spread ?? "Needs both sides"} />
        <Metric label="Reported liquidity" value={quote.liquidity ?? "Not reported"} />
        <Metric label="Unit" value={`${unitLabel(payload.unit)} · ${payload.size_unit}`} />
      </div>
    );
  }
  return (
    <div className="mt-2 grid grid-cols-3 gap-2 font-mono text-2xs">
      <Metric label="Reading" value={describePoint(payload)} />
      <Metric label="Basis" value={basisLabel(payload.basis)} />
      <Metric label="Unit" value={unitLabel(payload.unit)} />
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <div className="uppercase tracking-[0.1em] text-mute">{label}</div>
      <div className="truncate text-paper" title={value}>
        {value}
      </div>
    </div>
  );
}

export function MarketIdentity({ market, clock }: { market: Market; clock?: string }) {
  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-2 px-3 py-3 xl:grid-cols-4">
      <Field label="Name" value={market.name} />
      <Field label="Kind" value={kindWord(market.kind)} />
      <Field label="Asset" value={market.asset} mono />
      <Field label="Status" value={market.status} />
      <Field label="Market ID" value={market.id} mono />
      <Field label="Expires" value={formatInstant(market.expires_at)} mono />
      {clock ? <Field label="Display clock" value={formatInstant(clock)} mono /> : null}
      {market.listings.map((listing) => (
        <Field key={`${listing.source}-instrument`} label={`${listing.source} instrument`} value={listing.instrument_id} mono />
      ))}
      {market.listings.flatMap((listing) =>
        listing.yes_token_id ? [<Field key={`${listing.source}-yes`} label={`${listing.source} YES token`} value={listing.yes_token_id} mono />] : [],
      )}
    </div>
  );
}

function kindWord(kind: Market["kind"]): ReactNode {
  const label = kind === "perpetual" ? "Perpetual" : kind === "prediction" ? "Prediction" : kind === "spot" ? "Spot" : "Equity";
  return <Pill tone={kind === "prediction" ? "mint" : "mute"}>{label}</Pill>;
}
