import { useEffect, useState } from 'react';

/**
 * `prefers-reduced-motion: reduce` as state, so motion code can skip its own
 * timers instead of relying only on the CSS override. Shared by the toast
 * stack and the theme switch.
 */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
  );
  useEffect(() => {
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (query == null) {
      return;
    }
    const onChange = () => setReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return reduced;
}