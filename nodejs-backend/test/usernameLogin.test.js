const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeUsername, createUsernameLogin } = require('../services/usernameLogin');

test('decodes standard Base64 and Base64url usernames strictly', () => {
  assert.equal(decodeUsername('cGFsbGFkaXVtbW9udGhseQ=='), 'palladiummonthly');
  for (const name of ['demo@example.com', 'demo-user', 'उपयोगकर्ता']) {
    assert.equal(decodeUsername(Buffer.from(name).toString('base64url')), name);
  }
  for (const invalid of ['', '!!!', 'a', 'ZGVtbw===', 'ZGVtbx==', 'IGRlbW8=', '/w==', 'ZGVtbwA=']) {
    assert.throws(() => decodeUsername(invalid));
  }
});

async function request(authenticate, encodedUsername = 'ZGVtbw==') {
  const res = { code: 200, headers: {}, set(k, v) { this.headers[k] = v; },
    status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await createUsernameLogin(authenticate)({ params: { encodedUsername } }, res);
  return res;
}

test('returns normal login session after username account checks', async () => {
  const session = { ok: true, token: 'existing-jwt', user: { user_id: 123 } };
  const res = await request(async username => { assert.equal(username, 'demo'); return session; });
  assert.equal(res.code, 200);
  assert.deepEqual(res.body, session);
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('rejects malformed names, inactive accounts and upstream failures safely', async () => {
  assert.equal((await request(() => { throw new Error('must not be called'); }, '!!!')).code, 400);
  for (const result of [{ ok: false }, { ok: true, token: 'jwt', expired: true }, { ok: true }]) {
    assert.equal((await request(async () => result)).code, 403);
  }
  const res = await request(async () => { throw new Error('private upstream detail'); });
  assert.equal(res.code, 503);
  assert.equal(JSON.stringify(res.body).includes('private'), false);
});
