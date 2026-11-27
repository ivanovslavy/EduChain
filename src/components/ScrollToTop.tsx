import { useEffect } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

/**
 * A new page opens at the top (2026-11-19). React Router keeps the window where it was, so moving from the
 * bottom of About to Partnership landed at the bottom of Partnership. Back/Forward (POP) is left alone —
 * the browser restores that position itself — and so is a link to an #anchor on the page.
 */
export default function ScrollToTop() {
  const { pathname, hash } = useLocation();
  const navType = useNavigationType();
  useEffect(() => {
    if (navType === 'POP' || hash) return;
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
  }, [pathname, hash, navType]);
  return null;
}
