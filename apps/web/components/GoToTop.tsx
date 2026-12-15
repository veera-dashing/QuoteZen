'use client';

import { useEffect, useState } from 'react';

/**
 * Feedback #36 — a floating "Top" button, bottom-right, shown once the page is scrolled down so the
 * user can jump back to the top of a long step (the LED screen form and Review are several screens tall).
 */
export default function GoToTop() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    const onScroll = () => setShow(window.scrollY > 400);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  if (!show) return null;
  return (
    <button
      type="button"
      className="go-to-top"
      onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
      title="Go to top"
      aria-label="Go to top"
    >
      ↑ Top
    </button>
  );
}
