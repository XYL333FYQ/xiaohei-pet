// Keep the active session usable if WebView storage is unavailable or full.
const fallback = new Map<string, string | null>();

export function readLocal(key: string): string | null {
  if (fallback.has(key)) return fallback.get(key) ?? null;
  try {
    return window.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeLocal(key: string, value: string | null): void {
  try {
    if (window.localStorage) {
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, value);
      fallback.delete(key);
      return;
    }
  } catch {
    /* Retain an in-memory draft for this session. */
  }
  fallback.set(key, value);
}
