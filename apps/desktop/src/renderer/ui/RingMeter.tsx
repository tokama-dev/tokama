// A ring that fills clockwise from the top to a percentage, drawn around an icon; without a percentage
// it is a dashed ring (no reading). It only draws: whatever it surrounds carries the name and the words
// for the level, so the colour is never the only signal. The ring never animates.
export interface RingMeterProps {
  /** 0 to 100; undefined draws the dashed "no reading" ring. */
  readonly percent: number | undefined;
  /** The arc's colour: grey while normal, amber when high, red near and at the limit. */
  readonly tone: "pass" | "warn" | "fail";
}

/** A fill shorter than this reads as a dot, so a small share stays visible. */
const MIN_ARC = 3;

export function RingMeter({ percent, tone }: RingMeterProps) {
  const shown = percent === undefined || percent <= 0 ? 0 : Math.min(100, Math.max(MIN_ARC, percent));
  return (
    <svg className="ring-meter" viewBox="0 0 32 32" aria-hidden="true" data-tone={tone}>
      {percent === undefined ? (
        <circle className="ring-none" cx="16" cy="16" r="14.5" pathLength="48" strokeDasharray="1.4 2.6" />
      ) : (
        <>
          <circle className="ring-track" cx="16" cy="16" r="14.5" />
          {shown > 0 && <circle className="ring-arc" cx="16" cy="16" r="14.5" pathLength="100" strokeDasharray={`${shown} ${100 - shown}`} transform="rotate(-90 16 16)" />}
        </>
      )}
    </svg>
  );
}
