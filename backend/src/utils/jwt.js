const jwt = require('jsonwebtoken');
require('dotenv').config();

const SECRET = process.env.JWT_SECRET;
const EXPIRES_IN = process.env.JWT_EXPIRES_IN || '8h';

if (!SECRET) {
  console.warn('[jwt] WARNING: JWT_SECRET is not set in .env — using an insecure fallback.');
}

function signToken(payload) {
  return jwt.sign(payload, SECRET || 'insecure_dev_fallback_secret', { expiresIn: EXPIRES_IN });
}

function verifyToken(token) {
  return jwt.verify(token, SECRET || 'insecure_dev_fallback_secret');
}

function signDocViewToken({ id, role, docId }) {
  return jwt.sign(
    { id: Number(id), role, docId: Number(docId), purpose: 'doc_view' },
    SECRET || 'insecure_dev_fallback_secret',
    { expiresIn: '2h' }
  );
}

function verifyDocViewToken(token, expectedDocId) {
  const decoded = jwt.verify(token, SECRET || 'insecure_dev_fallback_secret');
  if (!decoded || decoded.purpose !== 'doc_view') {
    throw new Error('Invalid document view token.');
  }
  if (expectedDocId !== undefined && Number(decoded.docId) !== Number(expectedDocId)) {
    throw new Error('View token does not match requested document.');
  }
  return decoded;
}

module.exports = { signToken, verifyToken, signDocViewToken, verifyDocViewToken };
