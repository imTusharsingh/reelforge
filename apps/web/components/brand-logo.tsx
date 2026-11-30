import type { JSX } from "react";

/** Shared ReelForge lockup and accessible name. */
export function BrandLogo(): JSX.Element {
  return (
    <span className="rf-brand" role="img" aria-label="ReelForge">
      <img
        className="rf-brand__mark"
        src="/brand/reelforge-mark.svg"
        alt=""
        width={44}
        height={44}
        aria-hidden="true"
      />
      <span className="rf-brand__wordmark" aria-hidden="true">
        ReelForge
      </span>
    </span>
  );
}
