export const ETHIOPIA_TIMEZONE = 'Africa/Addis_Ababa';

export function parseUtcAwareDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const raw = String(value).trim();
  if (!raw) return null;
  // Treat SQL timestamp strings without timezone suffix as UTC instants
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(raw)) {
    const iso = `${raw.replace(' ', 'T')}Z`;
    const d = new Date(iso);
    if (!Number.isNaN(d.getTime())) return d;
  }
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatEthiopianDateTime(value, options = {}) {
  if (!value) return '—';
  const d = parseUtcAwareDate(value);
  if (!d) return String(value);
  try {
    return d.toLocaleString('en-US', {
      timeZone: ETHIOPIA_TIMEZONE,
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      ...options,
    });
  } catch {
    return String(value);
  }
}

export function formatEthiopianDate(value, options = {}) {
  if (!value) return '—';
  const d = parseUtcAwareDate(value);
  if (!d) return String(value);
  try {
    return d.toLocaleDateString('en-US', {
      timeZone: ETHIOPIA_TIMEZONE,
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      ...options,
    });
  } catch {
    return String(value);
  }
}

export function ethiopianCurrentMonth() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ETHIOPIA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value || String(new Date().getFullYear());
  const m = parts.find((p) => p.type === 'month')?.value || String(new Date().getMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}
