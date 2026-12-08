import { ExternalLink } from "lucide-react";
import {
  basisLabel,
  directionLabel,
  directionTone,
  formatChange,
  formatInstant,
  formatWhen,
  horizonLabel,
  kindLabel,
  relevanceLabel,
  relevanceSummary,
  safeHttpUrl,
} from "../api/format";
import { relationshipAssumption } from "../api/catalog";
import { alertMetricCells } from "../api/presentation";
import type { Market, OpportunityAlert } from "../api/types";
import { ObservationBlock, RulesBlock } from "./MarketFacts";
import { Disclosure, Metric, Pill } from "./ui";

export function AlertDetail({
  alert,
  markets,
  clock,
}: {
  alert: OpportunityAlert;
  markets: Market[];
  clock: string;
}) {
  return (
    <div>
      <OpportunitySummary alert={alert} markets={markets} />
      <OpportunityDossier alert={alert} markets={markets} clock={clock} />
    </div>
  );
}

export function OpportunitySummary({ alert, markets }: { alert: OpportunityAlert; markets: Market[] }) {
  const origin = markets.find((market) => market.id === alert.anomaly.market_id);
  const linked = markets.find((market) => market.id === alert.linked_market_id);
  const tone = directionTone(alert.anomaly.direction);
  const change = formatChange(alert.anomaly.change, alert.anomaly.change_unit);
  const assumption = relationshipAssumption(alert.relationship);
  const metrics = alertMetricCells(alert, markets);
  return (
    <div className="border-b border-line">
      <div className="flex flex-wrap items-end justify-between gap-4 px-4 py-4">
        <div>
          <div className="flex items-center gap-2">
            <Pill tone={tone}>{directionLabel(alert.anomaly.direction)}</Pill>
            <span className="text-[13px] text-mute">{horizonLabel(alert.anomaly.interval_seconds)}</span>
            <span className="text-[13px] text-mute">{basisLabel(alert.anomaly.basis)}</span>
          </div>
          <div className={`mt-2 font-mono text-[40px] leading-none ${tone === "bear" ? "text-bear" : "text-bull"}`}>{change}</div>
          <p className="prose-measure mt-2 text-[14px] leading-5 text-mute">
            Measured on the origin market, not a profit estimate or a recommended trade.
          </p>
        </div>
        <time className="text-[14px] text-mute" dateTime={alert.as_of} title={alert.as_of}>
          {formatWhen(alert.as_of)}
        </time>
      </div>
      <div className="px-5 pb-5">
        <div className="mb-2 text-[13px] text-mute">{relevanceLabel(alert.relationship.relevance)}</div>
        <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-stretch gap-3">
          <MarketNode kicker="Origin" name={origin?.name ?? alert.anomaly.market_id} meta={origin ? kindLabel(origin.kind) : alert.anomaly.source} />
          <div className="flex items-center font-mono text-[20px] text-mint" aria-hidden="true">
            →
          </div>
          <MarketNode kicker="Related" name={linked?.name ?? alert.linked_market_id} meta={linked ? kindLabel(linked.kind) : "Linked market"} />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-px bg-line xl:grid-cols-4">
        {metrics.map((metric) => (
          <Metric key={metric.label} label={metric.label} value={metric.value} hint={metric.hint} />
        ))}
      </div>
      <div className="grid gap-4 px-5 py-5 lg:grid-cols-[minmax(0,1.4fr)_minmax(260px,0.8fr)]">
        <div className="bg-panel px-4 py-4">
          <div className="text-[14px] font-medium text-paper">Why these markets are connected</div>
          <p className="prose-measure mt-2 text-[13px] leading-5 text-mute">{relevanceSummary(alert.relationship.relevance)}</p>
          <p className="prose-measure mt-2 text-[15px] leading-6 text-paper">{alert.relationship.rationale}</p>
          {assumption ? <p className="prose-measure mt-2 text-[13px] leading-5 text-warn">{assumption}</p> : null}
        </div>
        <div className="bg-[#241C14] px-4 py-4">
          <div className="text-[14px] font-medium text-warn">Uncertainty</div>
          {alert.uncertainty.length === 0 ? (
            <p className="mt-1.5 text-[14.5px] text-mute">No uncertainty lines were attached.</p>
          ) : (
            <ul className="mt-1.5 space-y-1.5">
              {alert.uncertainty.map((line) => (
                <li key={line} className="prose-measure text-[14.5px] leading-6 text-paper">
                  {line}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <VenueRow markets={[origin, linked].filter((market): market is Market => Boolean(market))} />
    </div>
  );
}

export function OpportunityDossier({
  alert,
  markets,
  clock,
}: {
  alert: OpportunityAlert;
  markets: Market[];
  clock: string;
}) {
  return (
    <div>
      <Disclosure title="Evidence">
        {alert.evidence.length === 0 ? <p className="px-4 py-3 text-[14.5px] text-mute">No evidence items were attached.</p> : null}
        {alert.evidence.map((item) => (
          <div key={`${item.label}-${item.available_at}`} className="border-b border-line px-4 py-3 last:border-b-0">
            <div className="text-[14.5px] text-paper">{item.label}</div>
            <p className="prose-measure mt-1 text-[14.5px] leading-6 text-mute">{item.detail}</p>
            <div className="mt-1 text-[13px] text-mute" title={item.available_at}>Available {formatWhen(item.available_at)}</div>
            {item.observation ? (
              <ObservationBlock observation={item.observation} clock={clock} />
            ) : (
              <p className="mt-2 text-[13px] text-mute">No observation attached to this evidence item.</p>
            )}
          </div>
        ))}
      </Disclosure>
      {alert.rules ? (
        <Disclosure title="Contract rules and settlement">
          <RulesBlock rules={alert.rules} />
        </Disclosure>
      ) : (
        <Disclosure title="Contract rules and settlement">
          <p className="px-4 py-3 text-[14.5px] text-mute">Contract rules were not attached to this alert.</p>
        </Disclosure>
      )}
      <Disclosure title="Technical metadata">
        <dl className="grid gap-3 px-4 py-3 sm:grid-cols-2 xl:grid-cols-3">
          <Tech term="Alert" value={alert.id} />
          <Tech term="Anomaly" value={alert.anomaly.id} />
          <Tech term="Rule version" value={alert.anomaly.rule_version} />
          <Tech term="Detected" value={formatInstant(alert.anomaly.detected_at)} />
          <Tech term="Origin id" value={alert.anomaly.market_id} />
          <Tech term="Related id" value={alert.linked_market_id} />
          <Tech term="Relationship" value={alert.relationship.version_id} />
          <Tech term="Source" value={alert.anomaly.source} />
          <Tech
            term="Endpoints"
            value={`${nameOf(markets, alert.relationship.market_a)} → ${nameOf(markets, alert.relationship.market_b)}`}
          />
        </dl>
      </Disclosure>
    </div>
  );
}

function MarketNode({ kicker, name, meta }: { kicker: string; name: string; meta: string }) {
  return (
    <div className="min-w-0 bg-panel2 px-4 py-3">
      <div className="text-[12px] text-mute">{kicker}</div>
      <div className="mt-1 break-words text-[16px] leading-5 text-paper" title={name}>{name}</div>
      <div className="mt-1 text-[13px] text-mute">{meta}</div>
    </div>
  );
}

function VenueRow({ markets }: { markets: Market[] }) {
  if (markets.length === 0) return <p className="px-4 pb-4 text-[13px] text-mute">Venue links have not loaded.</p>;
  const links = markets.flatMap((market) => market.listings.filter((listing) => listing.url).map((listing) => ({ market, listing })));
  if (links.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2 px-4 pb-4">
      {links.map(({ market, listing }) => {
        const href = safeHttpUrl(listing.url);
        if (!href) {
          return (
            <span key={`${market.id}-${listing.source}`} className="inline-flex items-center gap-1.5 border border-line px-2.5 py-1.5 text-[13px] text-mute">
              {market.name}
              <span>·</span>
              link withheld
            </span>
          );
        }
        return (
          <a
            key={`${market.id}-${listing.source}`}
            className="inline-flex items-center gap-1.5 border border-line px-2.5 py-1.5 text-[13px] text-mint"
            href={href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {market.name}
            <span className="text-mute">·</span>
            {listing.source}
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        );
      })}
    </div>
  );
}

function Tech({ term, value }: { term: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] uppercase tracking-[0.12em] text-mute">{term}</dt>
      <dd className="mt-0.5 break-all font-mono text-[12px] text-paper">{value}</dd>
    </div>
  );
}

function nameOf(markets: Market[], id: string): string {
  return markets.find((market) => market.id === id)?.name ?? id;
}
