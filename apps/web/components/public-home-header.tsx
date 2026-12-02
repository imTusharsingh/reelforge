import Link from "next/link";
import { useEffect, useRef, type JSX } from "react";
import { BrandLogo } from "./brand-logo";
import { PublicHomeNav } from "./public-home-details";
import styles from "./public-home.module.css";

export function PublicHomeHeader({
  mascotVisible,
  toggleMascot,
}: {
  mascotVisible: boolean;
  toggleMascot: () => void;
}): JSX.Element {
  const ref = useRef<HTMLElement>(null);

  useEffect(() => {
    const header = ref.current;
    const page = header?.parentElement;
    if (!header || !page) return;

    function updateGlass(): void {
      header?.toggleAttribute("data-home-glass", window.scrollY > 24);
    }

    const resize = new ResizeObserver(() => {
      page.style.setProperty("--home-header-height", `${header.offsetHeight}px`);
    });

    resize.observe(header);
    updateGlass();
    window.addEventListener("scroll", updateGlass, { passive: true });

    return (): void => {
      resize.disconnect();
      window.removeEventListener("scroll", updateGlass);
      page.style.removeProperty("--home-header-height");
    };
  }, []);

  return (
    <header ref={ref} className={styles.header} data-public-header="">
      <div className={styles.headerInner}>
        <BrandLogo />
        <PublicHomeNav />
        <div className={styles.headerActions}>
          <MascotToggle visible={mascotVisible} onClick={toggleMascot} />
          <Link className="rf-button rf-button--secondary" href="/sign-in">
            Sign in
          </Link>
        </div>
      </div>
    </header>
  );
}

function MascotToggle({
  visible,
  onClick,
}: {
  visible: boolean;
  onClick: () => void;
}): JSX.Element {
  const label = visible ? "Hide furnace mascot" : "Show furnace mascot";

  return (
    <button
      type="button"
      className={styles.mascotToggle}
      data-mascot-visible={String(visible)}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true">
        <path
          d="M12 2c1 4-1 5 1 8 1-1 2-2 2-4 2 2 4 5 4 8a7 7 0 0 1-14 0c0-3 1-5 3-7 0 2 1 3 2 3 1-3 2-5 2-8Z"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
        />
      </svg>
      <span>Mascot</span>
    </button>
  );
}
