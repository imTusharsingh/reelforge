import type { JSX, ReactNode } from "react";

export function PageHeading({
  label,
  title,
  children,
  actions,
  tourAnchor,
}: {
  label?: string;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
  tourAnchor?: string;
}): JSX.Element {
  return (
    <header className="rf-page-heading">
      <div className="rf-heading-copy">
        {label && <p className="rf-eyebrow">{label}</p>}
        <h1 data-tour-anchor={tourAnchor}>{title}</h1>
        {children && <p>{children}</p>}
      </div>
      {actions && <div className="rf-heading-actions">{actions}</div>}
      <div className="rf-hero-art" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
    </header>
  );
}
