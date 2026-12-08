const { generateJson, MODELS } = require('../services/ai/geminiClient');
const brandNameLists = require('../Module/brandNames/brandNamesSchema');
const { buildCompetitorDiscoveryPrompt, KEYWORD_VERSION } = require('../AI/Prompts/competitorDiscoveryPrompt');
const { searchAdsByKeywords } = require('../services/adsSearch/competitorSearch');

// ── Stale PENDING detection ─────────────────────────────────────────────
// If a discovery job has been PENDING for longer than this, we consider it
// stale (e.g. previous process crashed / hung) and re-trigger it.
const STALE_PENDING_MS = 10 * 60 * 1000; // 10 minutes

function isStalePending(job) {
  if (!job || job.status !== 'PENDING') return false;
  if (!job.startedAt) return true; // no startedAt = definitely stale
  const started = new Date(job.startedAt).getTime();
  return Date.now() - started > STALE_PENDING_MS;
}

// Persist only the selected brand. Saving the whole BrandsList validates every
// sibling brand, so an unrelated legacy row can block discovery.
async function updateBrandDiscovery(userId, brandId, fields) {
  const updates = Object.fromEntries(
    Object.entries(fields).map(([field, value]) => [`brands.$.${field}`, value])
  );
  const result = await brandNameLists.updateOne(
    { user_id: userId, 'brands.id': brandId },
    { $set: updates },
    { runValidators: true }
  );
  if (!result.matchedCount) throw new Error('Brand not found');
}

// ── Structured output schema for Gemini ─────────────────────────────────

const responseSchema = {
  type: 'object',
  properties: {
    competitors: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          domain: { type: 'string' },
          relevanceScore: { type: 'number' },
        },
        required: ['name'],
      },
    },
    keywords: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          term: { type: 'string' },
          category: { type: 'string' },
          volume: { type: 'string' },
        },
        required: ['term'],
      },
    },
  },
  required: ['competitors', 'keywords'],
};

// ── Async enrichment (fire-and-forget) ──────────────────────────────────

async function runDiscoveryJob(userId, brandId) {
  let user;
  let brand;

  try {
    user = await brandNameLists.findOne({ user_id: userId });
    if (!user) {
      // console.log(`[runDiscoveryJob] User not found: ${userId}`);
      return;
    }
    brand = user.brands.find(b => b.id === brandId);
    if (!brand) {
      // console.log(`[runDiscoveryJob] Brand not found: ${brandId}`);
      return;
    }

    // Idempotency guard: if already READY, skip
    if (brand.discoveryJob?.status === 'READY') {
      // console.log(`[runDiscoveryJob] Already READY for brand ${brandId}, skipping.`);
      return;
    }

    brand.discoveryJob = {
      status: 'PENDING',
      startedAt: new Date(),
      completedAt: null,
      errorMessage: null,
      keywordVersion: KEYWORD_VERSION,
    };
    await updateBrandDiscovery(userId, brandId, { discoveryJob: brand.discoveryJob });

    // console.log(`[runDiscoveryJob] Started for brand ${brandId}`);

    // ── 1. Gemini keyword generation ───────────────────────────────────
    const prompt = buildCompetitorDiscoveryPrompt({
      brandName: brand.brandName,
      brandDescription: brand.brandDescription,
      websiteUrl: brand.websiteUrl,
      region: brand.region,
    });

    // GeminiJsonError already carries the "Gemini JSON parse failed: … Raw: …"
    // message this used to build by hand, and propagates the same way.
    const { json: parsed } = await generateJson({
      model: MODELS.FAST,
      prompt,
      responseSchema,
      temperature: 0.3,
      timeoutMs: 60000,
    });

    const competitors = (parsed?.competitors || [])
      .filter(c => c.name && typeof c.name === 'string')
      .map(c => ({
        name: c.name.trim(),
        domain: c.domain || null,
        relevanceScore: typeof c.relevanceScore === 'number' ? c.relevanceScore : 0,
        source: 'gemini',
        addedAt: new Date(),
      }));

    let keywords = (parsed?.keywords || [])
      .filter(k => k.term && typeof k.term === 'string')
      .slice(0, 15) // safety cap — prompt asks for 10-15
      .map(k => ({
        term: k.term.trim(),
        category: ['brand', 'product', 'general', 'intent'].includes(k.category) ? k.category : 'general',
        volume: ['high', 'medium', 'low'].includes(k.volume) ? k.volume : null,
        source: 'gemini',
        addedAt: new Date(),
      }));

    // Fallback: if Gemini returns empty keywords, fall back to brand name
    if (keywords.length === 0) {
      keywords.push({
        term: brand.brandName,
        category: 'brand',
        volume: null,
        source: 'fallback',
        addedAt: new Date(),
      });
    }

    brand.competitors = competitors;
    brand.keywords = keywords;

    // console.log(`[runDiscoveryJob] Brand ${brandId}: ${competitors.length} competitors, ${keywords.length} keywords`);

    // ── 2. Test PAS connectivity (optional validation) ─────────────────
    // We no longer cache ads in MongoDB; they are fetched on-demand from ES.
    // Just verify the brand has competitors/keywords for discovery.
    // console.log(`[runDiscoveryJob] Brand ${brandId}: ${competitors.length} competitors, ${keywords.length} keywords generated`);

    brand.lastFetchedAt = new Date();
    brand.discoveryJob = {
      status: 'READY',
      startedAt: brand.discoveryJob.startedAt,
      completedAt: new Date(),
      errorMessage: null,
      keywordVersion: KEYWORD_VERSION,
    };
    await updateBrandDiscovery(userId, brandId, {
      competitors: brand.competitors,
      keywords: brand.keywords,
      lastFetchedAt: brand.lastFetchedAt,
      discoveryJob: brand.discoveryJob,
    });

    // console.log(`[runDiscoveryJob] SUCCESS for brand ${brandId}: discovery data ready`);
  } catch (err) {
    // console.error(`[runDiscoveryJob] FAILED for brand ${brandId}:`, err.message);
    try {
      if (!user) user = await brandNameLists.findOne({ user_id: userId });
      if (user) {
        const b = user.brands.find(x => x.id === brandId);
        if (b) {
          b.discoveryJob = {
            status: 'FAILED',
            startedAt: b.discoveryJob?.startedAt || new Date(),
            completedAt: new Date(),
            errorMessage: err.message,
            keywordVersion: KEYWORD_VERSION,
          };
          await updateBrandDiscovery(userId, brandId, { discoveryJob: b.discoveryJob });
        }
      }
    } catch (e) {
      // console.error(`[runDiscoveryJob] Failed to save error state for brand ${brandId}:`, e.message);
    }
  }
}

// ── PAS / ElasticSearch proxy ───────────────────────────────────────────

async function fetchAdsFromPas(keywords, competitors = [], authHeader = null, opts = {}) {
  const {
    page = 1,
    pageSize = 10,
    platform = 'all',
    categoryIds = [],
    subCategoryIds = [],
    dateFrom,
    dateTo,
    sortOrder = 'desc',
    search = '',
    searchType = 'competitor',
    brandCategory = '',
    brandName = '',
    imageOnly = false,
  } = opts;

  const keywordTerms = keywords.map(k => k.term);
  // Advertiser variants are stored as their OWN competitor entries (e.g. "Sony"
  // and "Sony Electronics" are two competitors), so the names list already covers
  // every advertiser we want to match. De-duped for safety.
  let competitorNames = [...new Set(
    competitors
      .map(c => (typeof c?.name === 'string' ? c.name.trim() : ''))
      .filter(Boolean)
  )];

  const normalizedSearch = String(search || '').trim().toLowerCase();
  if (normalizedSearch && searchType === 'competitor') {
    competitorNames = competitorNames.filter((name) =>
      name.toLowerCase().includes(normalizedSearch)
    );
    if (competitorNames.length === 0) {
      return { ads: [], total: 0, hasMore: false };
    }
  }

  const normalizedBrandCategory = String(brandCategory || '').trim();
  const normalizedBrandName = String(brandName || '').trim();

  // Keep the three selected-brand discovery sources independent. The search
  // service combines them as competitor OR keyword OR category/industry.
  const allSearchTerms = [...new Set([...competitorNames, ...keywordTerms])];

  if (allSearchTerms.length === 0 && !normalizedBrandCategory && !normalizedBrandName) {
    return { ads: [], total: 0, hasMore: false };
  }

  try {
    const result = await searchAdsByKeywords(
      keywordTerms,
      competitorNames,
      platform,
      page,
      pageSize,
      'date',
      sortOrder,
      {
        ...(categoryIds.length > 0 && { categoryIds }),
        ...(subCategoryIds.length > 0 && { subCategoryIds }),
        ...(categoryIds.length === 1 && { categoryId: categoryIds[0] }),
        ...(subCategoryIds.length === 1 && { subCategoryId: subCategoryIds[0] }),
        dateFrom,
        dateTo,
        ...(normalizedSearch && {
          searchQuery: normalizedSearch,
          searchType,
        }),
        ...(normalizedBrandCategory && { brandCategory: normalizedBrandCategory }),
        ...(normalizedBrandName && { brandName: normalizedBrandName }),
        ...(imageOnly && { imageOnly: true }),
      },
    );

    const data = result?.ads || [];

    // Map PAS response shape to our schema
    const ads = data.map(ad => ({
      adId: ad.ad_id || ad.adId,
      platform: ad.platform,
      advertiserName: ad.advertiser_name || ad.advertiserName || null,
      advertiserDomain: ad.advertiser_domain || ad.advertiserDomain || null,
      thumbnailUrl: ad.thumbnail_url || ad.thumbnailUrl || ad.creativeUrl || null,
      imageSource: ad.imageSource || null,
      mediaCandidates: Array.isArray(ad.media_candidates)
        ? ad.media_candidates
        : Array.isArray(ad.mediaCandidates)
          ? ad.mediaCandidates
          : [],
      creativeUrl: ad.creative_url || ad.creativeUrl || null,
      videoUrl: ad.video_url || ad.videoUrl || null,
      videoCandidates: Array.isArray(ad.video_candidates)
        ? ad.video_candidates
        : Array.isArray(ad.videoCandidates)
          ? ad.videoCandidates
          : [],
      adType: ad.ad_type || ad.adType || (ad.video_url || ad.videoUrl ? 'VIDEO' : 'IMAGE'),
      adTitle: ad.ad_title || ad.adTitle || null,
      adDescription: ad.ad_description || ad.adDescription || null,
      category: ad.category || null,
      subCategory: ad.subCategory || ad.sub_category || null,
      categoryId: ad.categoryId ? String(ad.categoryId) : (ad.category_id ? String(ad.category_id) : null),
      subCategoryId: ad.subCategoryId ? String(ad.subCategoryId) : (ad.sub_category_id ? String(ad.sub_category_id) : null),
      firstSeen: ad.first_seen || ad.firstSeen || ad.date_seen || null,
      lastSeen: ad.last_seen || ad.lastSeen || null,
      matchedKeywords: ad.matched_keywords || ad.matchedKeywords || [],
      esScore: ad._score || ad.esScore || null,
      fetchedAt: new Date(),
    }));

    return {
      ads,
      total: result?.total || 0,
      hasMore: !!result?.hasMore,
    };
  } catch (err) {
    console.error(`[fetchAdsFromPas] ERROR: ${err.message}`);
    return { ads: [], total: 0, hasMore: false }; // Return empty on failure so brand doesn't get stuck
  }
}

// ── Read API: GET competitor ads ────────────────────────────────────────

async function getCompetitorAds(req, res) {
  try {
    const { brandId } = req.params;
    const {
      platform,
      category,
      categoryId,
      subCategoryId,
      dateFrom,
      dateTo,
      sort = 'newest',
      search = '',
      searchType = 'competitor',
      imageOnly = false,
    } = req.query;

    // Category filters arrive as a comma-joined list ("12,34") or, defensively,
    // as a repeated query param (array). Normalize either shape into a string[].
    const toIdArray = (v) => {
      if (v == null) return [];
      const parts = Array.isArray(v) ? v : [v];
      return parts
        .flatMap((x) => String(x).split(','))
        .map((s) => s.trim())
        .filter(Boolean);
    };
    const categoryIds = toIdArray(categoryId);
    const subCategoryIds = toIdArray(subCategoryId);

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.max(1, parseInt(req.query.pageSize, 10) || 24);

    const userId = req.user?.user_id;

    if (!userId || !brandId) {
      return res.status(400).json({ message: 'userId and brandId are required' });
    }

    const user = await brandNameLists.findOne({ user_id: userId });
    if (!user) return res.status(404).json({ message: 'User not found' });

    const brand = user.brands.find(b => b.id === brandId);
    if (!brand) return res.status(404).json({ message: 'Brand not found' });

    // ── Fetch ads on-demand from PAS (ElasticSearch) ───────────────────
    const keywords = brand.keywords || [];
    const competitors = brand.competitors || [];
    const brandCategory = brand.category || '';
    const brandName = brand.brandName || '';
    const job = brand.discoveryJob || {};
    const stale = isStalePending(job);

    // If brand has no discovery data, or the previous PENDING is stale,
    // trigger (or re-trigger) discovery.
    const needsDiscovery = keywords.length === 0 && competitors.length === 0;
    if (needsDiscovery || stale) {
      if (job.status !== 'PENDING' || stale) {
        brand.discoveryJob = {
          status: 'PENDING',
          startedAt: new Date(),
          completedAt: null,
          errorMessage: null,
          keywordVersion: KEYWORD_VERSION,
        };
        await updateBrandDiscovery(userId, brandId, { discoveryJob: brand.discoveryJob });
        // Fire-and-forget discovery job
        runDiscoveryJob(userId, brandId);
      }
      return res.status(202).json({
        brandId,
        status: 'PENDING',
        message: stale
          ? 'Restarting stale competitor discovery...'
          : 'Competitor discovery is in progress.',
      });
    }

    // If discovery is legitimately still running, return early
    if (job.status === 'PENDING') {
      return res.status(202).json({
        brandId,
        status: 'PENDING',
        message: 'Competitor discovery is still in progress.',
      });
    }

    // If failed, surface error state
    if (job.status === 'FAILED') {
      return res.status(200).json({
        brandId,
        status: 'FAILED',
        message: job.errorMessage || 'Discovery failed. Please try again.',
        lastFetchedAt: brand.lastFetchedAt,
      });
    }

    // ── Fetch ONE page from ES (pagination + filters happen inside ES now) ──
    // The header filter supports multiple platforms. Omit it for "All".
    let platformParam = 'all';
    if (platform) {
      const values = (Array.isArray(platform) ? platform : String(platform).split(','))
        .map((value) => String(value).trim())
        .filter(Boolean);
      if (values.length > 0) platformParam = [...new Set(values)];
    }
    const sortOrder = sort === 'oldest' ? 'asc' : 'desc';

    const { ads, total, hasMore } = await fetchAdsFromPas(
      keywords,
      competitors,
      req.headers.authorization,
      {
        page,
        pageSize,
        platform: platformParam,
        categoryIds,
        subCategoryIds,
        dateFrom,
        dateTo,
        sortOrder,
        search,
        searchType,
        brandCategory,
        brandName,
        imageOnly,
      }
    );

    const responsePayload = {
      brandId,
      // EMPTY only when the FIRST page has nothing AND no more pages exist (a page
      // can lose all its ads to post-fetch filtering); later empty pages must stay
      // READY so the loaded grid isn't replaced.
      status: (Number(page) === 1 && ads.length === 0 && !hasMore) ? 'EMPTY' : 'READY',
      lastFetchedAt: brand.lastFetchedAt,
      page: Number(page),
      pageSize: Number(pageSize),
      totalCount: total,
      hasMore,
      // filtersAvailable kept for response shape; UI uses static lists.
      filtersAvailable: { platforms: [], categories: [] },
      ads,
    };
    return res.status(200).json(responsePayload);
  } catch (err) {
    // console.error('getCompetitorAds error:', err);
    return res.status(500).json({ message: err.message || 'Failed to fetch competitor ads' });
  }
}

// ── Refresh API: re-run discovery ───────────────────────────────────────

// Brand-independent Ad Library search. The entered term is the sole discovery
// seed, so switching the global Ad Studio brand cannot change search results.
async function searchCompetitorAds(req, res) {
  try {
    const {
      platform,
      categoryId,
      subCategoryId,
      dateFrom,
      dateTo,
      sort = 'newest',
      search,
      searchType = 'competitor',
      imageOnly = false,
    } = req.query;

    if (!req.user?.user_id) {
      return res.status(401).json({ message: 'Authentication required' });
    }

    const toIdArray = (value) => {
      if (value == null) return [];
      const parts = Array.isArray(value) ? value : [value];
      return parts
        .flatMap((item) => String(item).split(','))
        .map((item) => item.trim())
        .filter(Boolean);
    };

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.max(1, parseInt(req.query.pageSize, 10) || 24);
    const categoryIds = toIdArray(categoryId);
    const subCategoryIds = toIdArray(subCategoryId);

    let platformParam = 'all';
    if (platform) {
      const values = (Array.isArray(platform) ? platform : String(platform).split(','))
        .map((value) => String(value).trim())
        .filter(Boolean);
      if (values.length > 0) platformParam = [...new Set(values)];
    }

    const normalizedSearch = String(search).trim();
    const keywords = searchType === 'keyword' ? [{ term: normalizedSearch }] : [];
    const competitors = searchType === 'competitor' ? [{ name: normalizedSearch }] : [];

    const { ads, total, hasMore } = await fetchAdsFromPas(
      keywords,
      competitors,
      req.headers.authorization,
      {
        page,
        pageSize,
        platform: platformParam,
        categoryIds,
        subCategoryIds,
        dateFrom,
        dateTo,
        sortOrder: sort === 'oldest' ? 'asc' : 'desc',
        search: normalizedSearch,
        searchType,
        imageOnly,
      }
    );

    return res.status(200).json({
      brandId: null,
      searchScope: 'global',
      status: page === 1 && ads.length === 0 && !hasMore ? 'EMPTY' : 'READY',
      page,
      pageSize,
      totalCount: total,
      hasMore,
      filtersAvailable: { platforms: [], categories: [] },
      ads,
    });
  } catch (err) {
    return res.status(500).json({ message: err.message || 'Failed to search competitor ads' });
  }
}

async function refreshCompetitorAds(req, res) {
  try {
    const { brandId } = req.params;
    const userId = req.user?.user_id;

    if (!userId || !brandId) {
      return res.status(400).json({ message: 'userId and brandId are required' });
    }

    const user = await brandNameLists.findOne({ user_id: userId });
    if (!user) return res.status(404).json({ message: 'User not found' });

    const brand = user.brands.find(b => b.id === brandId);
    if (!brand) return res.status(404).json({ message: 'Brand not found' });

    // If discovery already succeeded, don't waste a Gemini call. Ads are never
    // cached in Mongo — they're fetched live from ES on every GET — so a
    // "refresh" for an already-discovered brand just means re-fetch the ads.
    const job = brand.discoveryJob || {};
    const hasDiscovery =
      (brand.competitors && brand.competitors.length > 0) ||
      (brand.keywords && brand.keywords.length > 0);

    if (hasDiscovery && job.status === 'READY') {
      return res.status(200).json({
        brandId,
        status: 'READY',
        message: 'Competitors already discovered; re-fetching ads.',
        lastFetchedAt: brand.lastFetchedAt,
      });
    }

    // Otherwise (FAILED, or never discovered) → reset and re-run discovery
    brand.discoveryJob = {
      status: 'PENDING',
      startedAt: new Date(),
      completedAt: null,
      errorMessage: null,
      keywordVersion: KEYWORD_VERSION,
    };
    await updateBrandDiscovery(userId, brandId, { discoveryJob: brand.discoveryJob });

    // Fire-and-forget
    runDiscoveryJob(userId, brandId);

    return res.status(202).json({
      brandId,
      status: 'PENDING',
      message: 'Discovery refresh started.',
    });
  } catch (err) {
    // console.error('refreshCompetitorAds error:', err);
    return res.status(500).json({ message: err.message || 'Failed to refresh' });
  }
}

module.exports = {
  runDiscoveryJob,
  getCompetitorAds,
  searchCompetitorAds,
  refreshCompetitorAds,
  fetchAdsFromPas,
};
