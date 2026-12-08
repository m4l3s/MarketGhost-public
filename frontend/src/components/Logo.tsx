export function Logo({ className = "h-8 w-8" }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <rect x="1" y="1" width="30" height="30" rx="3" fill="#12171F" stroke="#2A3342" strokeWidth="1" />
      <path d="M7 22.5h18" stroke="#2A3342" strokeWidth="1" />
      <path d="M9 22.5V15" stroke="#A7B1C0" strokeWidth="1.6" />
      <path d="M14 22.5V10" stroke="#E8EDF4" strokeWidth="1.6" />
      <path d="M19 22.5V13" stroke="#7DFFC3" strokeWidth="1.6" />
      <path d="M24 22.5V17" stroke="#A7B1C0" strokeWidth="1.6" />
      <path d="M6.5 18.5c3.2-5.2 7.4-7.4 12.2-6.2" fill="none" stroke="#7DFFC3" strokeWidth="1.15" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <div className="leading-none">
      <div className="flex items-baseline gap-0.5 text-[16px] font-medium tracking-tight">
        <span className="text-paper">Market</span>
        <span className="text-mint">Ghost</span>
      </div>
      <div className="mt-1 text-[11px] uppercase tracking-[0.16em] text-mute">Cross-market intelligence</div>
    </div>
  );
}
