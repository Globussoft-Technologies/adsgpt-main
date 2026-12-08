const { TextDecoder } = require('node:util');

function decodeUsername(encoded) {
  if (typeof encoded !== 'string' || !encoded || encoded.length > 1024 ||
      !/^[A-Za-z0-9+/_-]+={0,2}$/.test(encoded)) throw new Error('Invalid username');
  const bytes = Buffer.from(encoded, 'base64');
  const canonical = encoded.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (bytes.toString('base64').replace(/=+$/, '') !== canonical) throw new Error('Invalid username');
  const username = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!username || username !== username.trim() || /[\x00-\x1f\x7f]/.test(username)) throw new Error('Invalid username');
  return username;
}

function createUsernameLogin(authenticate) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    let username;
    try { username = decodeUsername(req.params.encodedUsername); }
    catch { return res.status(400).json({ ok: false, message: 'Invalid encoded username' }); }
    try {
      const session = await authenticate(username);
      if (!session?.ok || !session.token || session.expired) {
        return res.status(403).json({ ok: false, message: 'Account unavailable or subscription expired' });
      }
      return res.json(session);
    } catch {
      return res.status(503).json({ ok: false, message: 'Login unavailable. Please try again.' });
    }
  };
}

module.exports = { decodeUsername, createUsernameLogin };
