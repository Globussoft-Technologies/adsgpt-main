#!/usr/bin/env node

const assert = require('node:assert/strict');

const stub = (path, exports) => {
  const filename = require.resolve(path);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
};

let searchResult;
stub('../../db/elasticsearchCompetitorAds', {});
stub('../../utils/logger', { info() {}, warn() {}, error() {} });
stub('../../services/ai/geminiClient', { generateJson: async () => ({}), MODELS: {} });
stub('../../Module/brandNames/brandNamesSchema', {
  findOne: async () => ({
    brands: [{
      id: 'brand-1',
      brandName: 'Nike',
      keywords: [{ term: 'shoes' }],
      competitors: [{ name: 'Adidas' }],
      discoveryJob: { status: 'READY' },
    }],
  }),
});

const search = require('../../services/adsSearch/competitorSearch');
const { PLATFORM_CONFIGS, flattenAd } = search.__test;
search.searchAdsByKeywords = async () => searchResult;
const {
  getCompetitorAds,
  searchCompetitorAds,
} = require('../../controllers/competitorDiscoveryController');

let passed = 0;
const test = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  } catch (error) {
    console.error(`  FAIL ${name}
    ${error.message}`);
    process.exitCode = 1;
  }
};

const adWithImage = (config, image) => ({
  [config.adIdField]: 1,
  [config.postOwner]: 'Adidas',
  [config.imageUrl]: image,
  new_nas_image_url: image,
});

const statusFor = async (handler, query) => {
  let body;
  const res = { status: () => res, json: (value) => { body = value; return res; } };
  await handler(
    { params: { brandId: 'brand-1' }, query, headers: {}, user: { user_id: 'user-1' } },
    res,
  );
  return body.status;
};

(async () => {
  console.log('competitor ads media paths');

  for (const base of ['pas-dev', 'pas-prod']) {
    await test(`keeps production images on every platform when MEDIA_URL is ${base}`, () => {
      process.env.MEDIA_URL = `https://media.example.com/${base}/stream/`;
      for (const [platform, config] of Object.entries(PLATFORM_CONFIGS)) {
        const ad = flattenAd(
          adWithImage(config, '/pas-prod/stream/fb/adImage/202610/1.jpeg'), platform, config,
        );
        assert.ok(ad, `${platform} dropped a production image`);
        assert.equal(
          ad.thumbnailUrl,
          'https://media.example.com/pas-prod/stream/fb/adImage/202610/1.jpeg',
        );
      }
    });
  }

  await test('leaves existing development and NAS path mapping unchanged', () => {
    process.env.MEDIA_URL = 'https://media.example.com/pas-dev/stream/';
    const config = PLATFORM_CONFIGS.gdn;
    for (const image of ['/pas-dev/stream/gdn/1.jpeg', '/PowerAdspy/n2/gdn/1.jpeg']) {
      assert.equal(
        flattenAd(adWithImage(config, image), 'gdn', config).thumbnailUrl,
        'https://media.example.com/pas-dev/stream/gdn/1.jpeg',
      );
    }
  });

  await test('still rejects unknown roots and placeholder images', () => {
    const config = PLATFORM_CONFIGS.gdn;
    for (const image of ['/unknown/stream/gdn/1.jpeg', '/pas-prod/stream/DefaultImage.jpg']) {
      assert.equal(flattenAd(adWithImage(config, image), 'gdn', config), null);
    }
  });

  console.log('competitor ads empty status');

  for (const [name, handler, query] of [
    ['brand feed', getCompetitorAds, {}],
    ['search', searchCompetitorAds, { search: 'shoes', searchType: 'keyword' }],
  ]) {
    await test(`${name} is READY while more pages exist and EMPTY when none do`, async () => {
      searchResult = { ads: [], total: 500, hasMore: true };
      assert.equal(await statusFor(handler, { ...query, page: 1 }), 'READY');
      searchResult = { ads: [], total: 0, hasMore: false };
      assert.equal(await statusFor(handler, { ...query, page: 1 }), 'EMPTY');
      assert.equal(await statusFor(handler, { ...query, page: 2 }), 'READY');
    });
  }

  console.log(`
${passed} passed`);
  if (process.exitCode) console.error('FAILED');
})();
