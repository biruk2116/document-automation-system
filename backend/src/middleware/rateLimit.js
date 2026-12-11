/**
 * Lightweight in-memory sliding-window IP rate limiter for public verification endpoints.
 * Prevents automated brute-force enumeration of verification codes without requiring
 * external Redis/package dependencies.
 */

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function createRateLimiter({ windowMs = 60_000, maxRequests = 60, message = 'Too many requests. Please try again shortly.' } = {}) {
  const hitsByIp = new Map();

  const cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [ip, timestamps] of hitsByIp.entries()) {
      const fresh = timestamps.filter((t) => t > cutoff);
      if (fresh.length === 0) {
        hitsByIp.delete(ip);
      } else {
        hitsByIp.set(ip, fresh);
      }
    }
  }, Math.max(windowMs, 30_000));
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  return function rateLimitMiddleware(req, res, next) {
    const ip = getClientIp(req);
    const now = Date.now();
    const cutoff = now - windowMs;
    const prev = hitsByIp.get(ip) || [];
    const recent = prev.filter((t) => t > cutoff);

    const remaining = Math.max(0, maxRequests - recent.length - 1);
    const resetSeconds = Math.ceil(windowMs / 1000);

    res.setHeader('RateLimit-Limit', String(maxRequests));
    res.setHeader('RateLimit-Remaining', String(recent.length >= maxRequests ? 0 : remaining));
    res.setHeader('RateLimit-Reset', String(resetSeconds));

    if (recent.length >= maxRequests) {
      return res.status(429).json({
        success: false,
        outcome: 'RATE_LIMITED',
        message,
      });
    }

    recent.push(now);
    hitsByIp.set(ip, recent);
    return next();
  };
}

module.exports = { createRateLimiter };
