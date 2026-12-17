const { verifyToken, verifyDocViewToken } = require('../utils/jwt');

/**
 * Requires a valid Bearer token. Attaches decoded user to req.user.
 */
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ success: false, message: 'Missing or malformed Authorization header.' });
  }

  try {
    const decoded = verifyToken(token);
    req.user = decoded; // { id, email, role, full_name }
    next();
  } catch (err) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
  }
}

/**
 * Allows direct browser navigation (`GET /documents/:id/view` or `/download`) using either
 * the standard `Authorization: Bearer <token>` header OR a short-lived document-scoped
 * `?token=<viewJwt>` issued by the backend.
 */
function requireDocStreamAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, headerToken] = header.split(' ');
  if (scheme === 'Bearer' && headerToken) {
    try {
      req.user = verifyToken(headerToken);
      return next();
    } catch {
      return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
    }
  }

  const queryToken = req.query?.token ? String(req.query.token) : '';
  if (!queryToken) {
    return res.status(401).json({ success: false, message: 'Authentication required to open this document.' });
  }

  try {
    const decoded = verifyDocViewToken(queryToken, req.params.id);
    req.user = { id: decoded.id, role: decoded.role, viaDocViewToken: true };
    return next();
  } catch (err) {
    return res.status(401).json({ success: false, message: err.message || 'Invalid or expired document link.' });
  }
}

/**
 * Requires req.user.role to be one of `allowedRoles`.
 * Usage: requireRole('super_admin', 'system_admin')
 */
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Not authenticated.' });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Access denied. Requires one of: ${allowedRoles.join(', ')}.`,
      });
    }
    next();
  };
}

module.exports = { requireAuth, requireDocStreamAuth, requireRole };
