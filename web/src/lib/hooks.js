import { useCallback, useEffect, useState } from 'react';
import { get } from './api.js';

/**
 * A page's data: `load` runs on mount, whenever `deps` change, and on
 * `reload()`. While a reload is in flight the previous data stays on screen;
 * when `deps` change it does not, so one slot's roster never flashes up under
 * another slot's URL. A response that arrives after a newer request was made
 * is dropped, success or failure.
 */
export function usePageData(load, deps = []) {
  const key = JSON.stringify(deps);
  const [counter, setCounter] = useState(0);
  const [state, setState] = useState({ key, data: undefined, error: null });

  useEffect(() => {
    let live = true;
    setState((s) => (s.key === key ? { ...s, error: null } : { key, data: undefined, error: null }));
    load().then(
      (data) => { if (live) setState({ key, data, error: null }); },
      (error) => { if (live) setState((s) => ({ key, data: s.key === key ? s.data : undefined, error })); },
    );
    return () => { live = false; };
    // `load` is a fresh closure every render; `deps` is what decides a refetch.
  }, [key, counter]);

  const reload = useCallback(() => setCounter((n) => n + 1), []);
  const current = state.key === key ? state : { data: undefined, error: null };
  return { data: current.data, error: current.error, reload };
}

/**
 * One GET whose path follows the page's controls (a date range, a filter, a
 * page number). `path` null means "do not ask yet". The last good answer stays
 * on screen when a later request fails, so a bad range shows its error beside
 * the table rather than blanking it.
 */
export function useFetch(path, refreshKey = 0) {
  const [state, setState] = useState({ data: undefined, error: null });

  useEffect(() => {
    if (path == null) return undefined;
    let live = true;
    setState((s) => ({ data: s.data, error: null }));
    get(path).then(
      (data) => { if (live) setState({ data, error: null }); },
      (error) => { if (live) setState((s) => ({ data: s.data, error })); },
    );
    return () => { live = false; };
  }, [path, refreshKey]);

  return state;
}
