const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const stub = (rel, exports) => {
  const file = require.resolve(path.join(root, rel));
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub('db/elasticsearchCompetitorAds.js', {});
stub('utils/logger.js', { info() {}, warn() {}, error() {} });

const { __test } = require('../../services/adsSearch/competitorSearch');

test('buildAdSignature matches the same advertiser, headline and description', () => {
  const a = { platform: 'facebook', postOwner: 'Google ', adTitle: 'Download the  Google App', adDescription: 'itunes.apple.com' };
  const b = { platform: 'facebook', postOwner: 'google', adTitle: 'download the google app', adDescription: 'ITUNES.apple.com' };
  assert.equal(__test.buildAdSignature(a), __test.buildAdSignature(b));
});

test('buildAdSignature differs across platforms and headlines', () => {
  const base = { platform: 'facebook', postOwner: 'Nike', adTitle: 'Air Max', adDescription: 'x' };
  assert.notEqual(__test.buildAdSignature(base), __test.buildAdSignature({ ...base, platform: 'instagram' }));
  assert.notEqual(__test.buildAdSignature(base), __test.buildAdSignature({ ...base, adTitle: 'Air Force' }));
});

test('buildAdSignature is empty when there is no title or description', () => {
  assert.equal(__test.buildAdSignature({ platform: 'facebook', postOwner: 'Nike' }), '');
});
