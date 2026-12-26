// backend/utils/auth.js
//
// JSON Web Token (JWT) Authentication & Role-Based Access Control (RBAC) engine.
// Roles:
//   • 'operator' — control-room monitoring, alert review, and operator action logging.
//   • 'admin'    — full operational control, incident resolution, and config management.

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

let resolvedJwtSecret = process.env.JWT_SECRET && process.env.JWT_SECRET.trim();

if (!resolvedJwtSecret) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('FATAL: JWT_SECRET environment variable must be set in production.');
  }
  resolvedJwtSecret = crypto.randomBytes(32).toString('hex');
  if (process.env.NODE_ENV !== 'test') {
    console.warn('[AUTH] JWT_SECRET not set in .env — generated ephemeral per-process development secret.');
  }
}

const JWT_SECRET = resolvedJwtSecret;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '24h';

/**
 * Signs a JWT token containing user identity and assigned RBAC role.
 */
function generateToken(user) {
  const payload = {
    id:    user.id,
    email: user.email,
    name:  user.name,
    role:  user.role || 'operator'
  };
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

/**
 * Decodes and verifies a JWT token.
 */
function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch {
    return null;
  }
}

/**
 * Express middleware: requires a valid JWT Bearer token.
 */
function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Access token missing or invalid. Please log in.'
    });
  }

  const token = authHeader.split(' ')[1];
  const decoded = verifyToken(token);

  if (!decoded) {
    return res.status(401).json({
      error: 'Unauthorized',
      message: 'Token has expired or is invalid.'
    });
  }

  req.user = decoded;
  next();
}

/**
 * Express middleware: optional authentication.
 * Attaches user if token is present, otherwise leaves req.user as guest viewer.
 */
function optionalAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    const decoded = verifyToken(token);
    if (decoded) {
      req.user = decoded;
      return next();
    }
  }

  req.user = {
    id: 'GUEST',
    email: 'guest@roadsense.local',
    name: 'Guest Viewer',
    role: 'guest'
  };
  next();
}

/**
 * Express middleware factory: restricts route to specific roles (e.g. ['admin']).
 */
function requireRole(allowedRoles = []) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        error: 'Unauthorized',
        message: 'Authentication required for this operation.'
      });
    }

    const roles = Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles];
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        error: 'Forbidden',
        message: `Action requires one of the following roles: [${roles.join(', ')}]. Your role is '${req.user.role}'.`
      });
    }

    next();
  };
}

/**
 * Socket.io middleware for handshakes: validates client authentication token.
 */
function wsAuthMiddleware(socket, next) {
  const token = socket.handshake.auth?.token ||
    (socket.handshake.headers?.authorization?.startsWith('Bearer ')
      ? socket.handshake.headers.authorization.split(' ')[1]
      : null);

  if (token) {
    const decoded = verifyToken(token);
    if (decoded) {
      socket.user = decoded;
      return next();
    }
  }

  socket.user = {
    id: 'WS-GUEST',
    email: 'guest@roadsense.local',
    name: 'Guest Viewer',
    role: 'guest'
  };
  next();
}

module.exports = {
  JWT_SECRET,
  generateToken,
  verifyToken,
  authenticate,
  optionalAuth,
  requireRole,
  wsAuthMiddleware
};
