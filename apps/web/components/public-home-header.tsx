import Link from "next/link";
import { useEffect, useRef, type JSX } from "react";
import { BrandLogo } from "./brand-logo";
import { PublicHomeNav } from "./public-home-details";
import styles from "./public-home.module.css";

export function PublicHomeHeader(): JSX.Element {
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
        <Link className="rf-button rf-button--secondary" href="/sign-in">
          Sign in
        </Link>
      </div>
    </header>
  );
}
