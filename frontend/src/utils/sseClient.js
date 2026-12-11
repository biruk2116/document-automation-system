import { getAuthToken } from '../services/api';

const API_BASE = import.meta.env?.VITE_API_URL || '/api';

/**
 * Connects to an authenticated Server-Sent Events (SSE) endpoint using fetch()
 * so the Bearer token stays in the Authorization header (never exposed in URLs).
 * Automatically reconnects on temporary network disconnection with bounded backoff.
 */
export function connectAuthenticatedSse(path, handlers = {}, options = {}) {
  let active = true;
  let controller = null;
  let reconnectTimer = null;
  let attempt = 0;

  const minDelayMs = options.minDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 15000;

  const scheduleReconnect = () => {
    if (!active) return;
    const delay = Math.min(maxDelayMs, minDelayMs * Math.pow(2, attempt));
    attempt += 1;
    if (handlers.onConnectionChange) handlers.onConnectionChange('reconnecting');
    reconnectTimer = setTimeout(() => {
      if (active) start();
    }, delay);
  };

  async function start() {
    if (!active) return;
    const token = getAuthToken();
    if (!token) {
      scheduleReconnect();
      return;
    }

    controller = new AbortController();
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        throw new Error(`SSE HTTP ${res.status}`);
      }

      attempt = 0;
      if (handlers.onConnectionChange) handlers.onConnectionChange('connected');
      if (handlers.onReconnect && attempt === 0) {
        // Trigger initial/re-sync callback if supplied on stream open
        handlers.onOpen?.();
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (active) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // Process complete SSE frames separated by double newline (\n\n or \r\n\r\n)
        const parts = buffer.split(/\r?\n\r?\n/);
        buffer = parts.pop() || '';

        for (const frame of parts) {
          if (!frame || frame.startsWith(':')) continue; // keepalive comment
          let eventName = 'message';
          const dataLines = [];
          for (const line of frame.split(/\r?\n/)) {
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length === 0) continue;
          const rawData = dataLines.join('\n');
          let parsed = rawData;
          try {
            parsed = JSON.parse(rawData);
          } catch {
            // leave raw string
          }
          if (handlers.onEvent) handlers.onEvent(eventName, parsed);
          if (eventName === 'connected' && handlers.onConnected) handlers.onConnected(parsed);
        }
      }

      if (active) scheduleReconnect();
    } catch (err) {
      if (!active || err?.name === 'AbortError') return;
      scheduleReconnect();
    }
  }

  start();

  return () => {
    active = false;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (controller) controller.abort();
  };
}
