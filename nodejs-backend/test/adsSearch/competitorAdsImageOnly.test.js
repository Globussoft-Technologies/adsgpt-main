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

test('ads with different headlines are not merged unless they share a source image', () => {
  const a = { platform: 'facebook', postOwner: 'TUSK', adTitle: 'Free AI', imageSource: '' };
  const b = { platform: 'facebook', postOwner: 'TUSK', adTitle: 'Free AI', imageSource: '' };
  assert.equal(__test.buildImageSignature(a), '');
  assert.equal(__test.buildImageSignature(b), '');
});

test('normalizeImageSource drops query strings and rejects unusable values', () => {
  assert.equal(__test.normalizeImageSource('https://cdn.example.com/A/Pic.JPG?w=200#x'), 'https://cdn.example.com/a/pic.jpg');
  assert.equal(__test.normalizeImageSource('data:image/png;base64,AAAA'), '');
  assert.equal(__test.normalizeImageSource(''), '');
  assert.equal(__test.normalizeImageSource(`https://x.com/${'a'.repeat(600)}`), '');
});

test('buildImageSignature matches ads built from one source image, per platform', () => {
  const a = { platform: 'pinterest', imageSource: 'https://i.pinimg.com/x.jpg' };
  assert.equal(__test.buildImageSignature(a), __test.buildImageSignature({ ...a }));
  assert.notEqual(__test.buildImageSignature(a), __test.buildImageSignature({ ...a, platform: 'youtube' }));
  assert.equal(__test.buildImageSignature({ platform: 'gdn', imageSource: '' }), '');
});

test('Facebook matches on the image file name, other platforms on the full address', () => {
  const fb = 'https://scontent-a.xx.fbcdn.net/v/t39/32589115_5270825546049203180_n.jpg?x=1';
  const fbOther = 'https://scontent-b.xx.fbcdn.net/o1/v/t45/32589115_5270825546049203180_n.jpg?y=2';
  assert.equal(__test.normalizeImageSource(fb, 'filename'), __test.normalizeImageSource(fbOther, 'filename'));
  assert.notEqual(__test.normalizeImageSource(fb), __test.normalizeImageSource(fbOther));
  assert.equal(__test.normalizeImageSource('https://x.com/short.jpg', 'filename'), '');
  assert.equal(__test.PLATFORM_CONFIGS.facebook.imageSourceMatch, 'filename');
  assert.equal(__test.PLATFORM_CONFIGS.youtube.imageSourceMatch, undefined);
});

test('Instagram media filter also checks new_nas_image_url, where image ads keep their picture', () => {
  const ig = __test.PLATFORM_CONFIGS.instagram;
  assert.ok(ig.validImageFields.includes('new_nas_image_url'));
  assert.ok(ig.imageExistsFields.includes('new_nas_image_url'));
});
