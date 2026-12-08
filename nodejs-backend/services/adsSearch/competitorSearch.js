require('dotenv').config();
const clients = require("../../db/elasticsearchCompetitorAds");
const logger = require("../../utils/logger");

// ── Platform-specific ES configs (senior: use different variables) ──────

const PLATFORM_CONFIGS = {
  facebook: {
    index: process.env.COMPETITOR_INDEX_FB || 'search_mix',
    adIdField: 'facebook_ad.id',
    postOwner: 'facebook_ad_post_owners.post_owner_name',
    postOwnerImage: 'facebook_ad_post_owners.post_owner_image',
    adTitle: 'facebook_ad_variants.title',
    adText: 'facebook_ad_variants.text',
    newsfeedDescription: 'facebook_ad_variants.newsfeed_description',
    keywordFields: [
      'facebook_ad_variants.title',
      'facebook_ad_variants.text',
      'facebook_ad_variants.newsfeed_description',
      'facebook_ad_variants.title_exactly',
      'facebook_ad_variants.text_exactly',
      'facebook_ad_variants.newsfeed_description_exactly',
      'facebook_translation.ad_text',
      'facebook_translation.news_feed_description',
      'facebook_translation.ad_title',
      'facebook_translations.ar.title',
      'facebook_translations.ar.text',
      'facebook_translations.ar.newsfeed_description',
    ],
    categoryFields: ['facebook.category', 'facebook.subCategory'],
    firstSeen: 'facebook_ad.post_date',
    lastSeen: 'facebook_ad.last_seen',
    adType: 'facebook_ad.type',
    adUrl: 'facebook_ad_meta_data.destination_url',
    imageUrl: 'new_nas_image_url',
    fallbackImage: 'facebook_ad_variants.image_url_original',
    imageExistsFields: ['new_nas_image_url', 'facebook_ad_variants.image_url_original'],
    validImageFields: ['new_nas_image_url'],
    additionalImageFields: ['Thumbnail', 'othermedia'],
    usePowerAdspyMediaFilter: true,
    // Facebook serves one picture from many hosts; its file name identifies it.
    imageSourceMatch: 'filename',
    popularity: 'facebook_ad.popularity.current',
    categoryName: 'facebook.category',
    subCategoryName: 'facebook.subCategory',
    categoryId: 'category_id',
    subCategoryId: 'subCategory_id',
  },
  instagram: {
    index: process.env.COMPETITOR_INDEX_IG || 'instagram_search_mix',
    adIdField: 'instagram_ad.id',
    postOwner: 'instagram_ad_post_owners.post_owner_name',
    postOwnerImage: 'instagram_ad_post_owners.post_owner_image',
    adTitle: 'instagram_ad_variants.title',
    adText: 'instagram_ad_variants.text',
    newsfeedDescription: 'instagram_ad_variants.newsfeed_description',
    keywordFields: [
      'instagram_ad_variants.title',
      'instagram_ad_variants.text',
      'instagram_ad_variants.newsfeed_description',
      'instagram_ad_variants.title_exactly',
      'instagram_ad_variants.text_exactly',
      'instagram_ad_variants.newsfeed_description_exactly',
      'instagram_translation.ad_text',
      'instagram_translation.news_feed_description',
      'instagram_translation.ad_title',
      'instagram_translations.ar.title',
      'instagram_translations.ar.text',
      'instagram_translations.ar.newsfeed_description',
    ],
    categoryFields: ['instagram.category', 'instagram.subCategory'],
    firstSeen: 'instagram_ad.post_date',
    lastSeen: 'instagram_ad.last_seen',
    adType: 'instagram_ad.type',
    adUrl: 'instagram_ad_meta_data.destination_url',
    imageUrl: 'thumbnail',
    fallbackImage: 'image_url_original',
    videoUrl: 'image_url_original',
    // Instagram image ads keep their picture in new_nas_image_url; `thumbnail` is only set for videos.
    imageExistsFields: ['thumbnail', 'new_nas_image_url', 'instagram_ad_variants.image_url_original'],
    validImageFields: ['thumbnail', 'new_nas_image_url'],
    popularity: 'instagram_ad.popularity.current',
    categoryName: 'instagram.category',
    subCategoryName: 'instagram.subCategory',
    categoryId: 'category_id',
    subCategoryId: 'subCategory_id',
  },
  youtube: {
    index: process.env.COMPETITOR_INDEX_YT || 'youtube_ads_data',
    adIdField: 'ad_id',
    postOwner: 'post_owner',
    postOwnerImage: 'post_owner_image',
    adTitle: 'ad_title',
    adText: 'ad_text',
    newsfeedDescription: 'newsfeed_description',
    keywordFields: ['ad_title', 'ad_text', 'newsfeed_description'],
    categoryFields: ['category', 'subCategory'],
    firstSeen: 'first_seen',
    lastSeen: 'last_seen',
    adType: 'ad_type',
    adUrl: 'destination_url',
    imageUrl: 'thumbnail_url',
    fallbackImage: 'ad_image_or_video',
    videoUrl: 'nas_video_url',
    imageExistsFields: ['thumbnail_url', 'ad_image_or_video', 'new_nas_image_url'],
    validImageFields: ['thumbnail_url', 'new_nas_image_url'],
    popularity: 'popularity.current',
    categoryName: 'category',
    subCategoryName: 'subCategory',
    categoryId: 'category_id',
    subCategoryId: 'subCategory_id',
  },
  // Google hidden for now (too little renderable Google data). Commenting the whole
  // config keeps it out of BOTH the "all" fan-out (driven by Object.keys below) and
  // any direct platform=google request. Uncomment this block to restore it.
  // google: {
  //   index: process.env.COMPETITOR_INDEX_GG || 'google_ads_data',
  //   adIdField: 'id',
  //   postOwner: 'post_owner_name',
  //   postOwnerIsKeyword: true,
  //   postOwnerImage: 'post_owner_image',
  //   adTitle: 'title',
  //   adText: 'text',
  //   newsfeedDescription: 'newsfeed_description',
  //   firstSeen: 'first_seen',
  //   lastSeen: 'last_seen',
  //   adType: 'type',
  //   adUrl: 'destination_url',
  //   imageUrl: 'image_url',
  //   fallbackImage: 'new_nas_image_url',
  //   imageExistsFields: ['image_url', 'new_nas_image_url'],
  //   validImageFields: ['image_url', 'new_nas_image_url'],
  //   popularity: null,
  //   categoryName: 'category',
  //   subCategoryName: 'subCategory',
  //   categoryId: 'category_id',
  //   subCategoryId: 'subCategory_id',
  // },
  // LinkedIn — flat fields (like youtube/google), index `linkedin_ads_data`.
  // Renderable images live only in `new_nas_image_url` (/PowerAdspy/n2/linkedin/...
  // → served from the NAS). The legacy `ad_image_or_video` (pasimages/linkedin/...)
  // paths 404 on the media server, so — like the old Google pasimages — they are
  // not used. Ad id is in `ad_id`; a few docs only have the ES _id, so flattenAd
  // falls back to the doc _id. first_seen/last_seen are epoch seconds.
  linkedin: {
    index: process.env.COMPETITOR_INDEX_LD || 'linkedin_ads_data',
    adIdField: 'ad_id',
    postOwner: 'post_owner',
    postOwnerImage: 'post_owner_image',
    adTitle: 'ad_title',
    adText: 'ad_text',
    newsfeedDescription: 'newsfeed_description',
    keywordFields: ['ad_title', 'ad_text', 'newsfeed_description'],
    categoryFields: ['category', 'subCategory', 'industry'],
    firstSeen: 'first_seen',
    lastSeen: 'last_seen',
    adType: 'ad_type',
    adUrl: 'destination_url',
    imageUrl: 'new_nas_image_url',
    fallbackImage: null,
    imageExistsFields: ['new_nas_image_url'],
    validImageFields: ['new_nas_image_url'],
    popularity: 'popularity',
    categoryName: null,
    subCategoryName: null,
    categoryId: 'category_id',
    subCategoryId: 'subCategory_id',
    // image_url_original holds the original (now-expired, 403) media.licdn.com
    // CDN URL — never a usable thumbnail, so keep it out of the fallback scan.
    skipSourceFields: ['image_url_original'],
  },
  // GDN (Google Display Network) — nested dot-notation (like facebook/instagram),
  // index `gdn_search_mix`. `image_url`/`new_nas_image_url` are clean
  // /pas-dev/stream/gdn/... paths. `image_url_original` is a base64 blob and is
  // excluded from _source via skipSourceFields. No post-owner image / categories.
  gdn: {
    index: process.env.COMPETITOR_INDEX_GDN || 'gdn_search_mix',
    adIdField: 'gdn_ad.id',
    postOwner: 'gdn_ad_post_owners.post_owner_name',
    postOwnerImage: null,
    adTitle: 'gdn_ad_variants.title',
    adText: 'gdn_ad_variants.text',
    newsfeedDescription: 'gdn_ad_variants.newsfeed_description',
    keywordFields: [
      'gdn_ad_variants.title',
      'gdn_ad_variants.text',
      'gdn_ad_variants.newsfeed_description',
      'gdn_ad_variants.title_exactly',
      'gdn_ad_variants.text_exactly',
      'gdn_ad_variants.newsfeed_description_exactly',
    ],
    categoryFields: ['category', 'subCategory', 'industry'],
    firstSeen: 'gdn_ad.post_date',
    lastSeen: 'gdn_ad.last_seen',
    adType: 'gdn_ad.type',
    adUrl: 'gdn_ad_meta_data.destination_url',
    imageUrl: 'image_url',
    fallbackImage: 'new_nas_image_url',
    imageExistsFields: ['image_url', 'new_nas_image_url'],
    validImageFields: ['image_url', 'new_nas_image_url'],
    popularity: null,
    categoryName: null,
    subCategoryName: null,
    categoryId: 'category_id',
    subCategoryId: 'subCategory_id',
    skipSourceFields: ['image_url_original'], // base64 blob — never fetch
  },
  pinterest: {
    index: process.env.COMPETITOR_INDEX_PINTEREST || 'pinterest_search_mix',
    adIdField: 'pinterest_ad.id',
    postOwner: 'pinterest_ad_post_owners.post_owner_name',
    postOwnerImage: 'post_owner_image',
    adTitle: 'pinterest_ad_variants.title',
    adText: 'pinterest_ad_variants.text',
    newsfeedDescription: 'pinterest_ad_variants.newsfeed_description',
    keywordFields: [
      'pinterest_ad_variants.title',
      'pinterest_ad_variants.text',
      'pinterest_ad_variants.newsfeed_description',
    ],
    categoryFields: ['pinterest.category', 'pinterest.subCategory'],
    firstSeen: 'pinterest_ad.post_date',
    lastSeen: 'pinterest_ad.last_seen',
    adType: 'pinterest_ad.type',
    adUrl: 'pinterest_ad_meta_data.destination_url',
    imageUrl: 'new_nas_image_url',
    fallbackImage: 'thumbnail',
    imageExistsFields: ['new_nas_image_url', 'thumbnail'],
    validImageFields: ['new_nas_image_url', 'thumbnail'],
    popularity: 'pinterest_ad.hits',
    categoryName: 'pinterest.category',
    subCategoryName: 'pinterest.subCategory',
    categoryId: 'category_id',
    subCategoryId: 'subCategory_id',
  },
  reddit: {
    index: process.env.COMPETITOR_INDEX_REDDIT || 'reddit_search_mix',
    adIdField: 'reddit_ad.id',
    postOwner: 'reddit_ad_post_owners.post_owner_name',
    postOwnerImage: 'reddit_ad_post_owners.post_owner_image',
    adTitle: 'reddit_ad_variants.title',
    adText: 'reddit_ad_variants.text',
    newsfeedDescription: 'reddit_ad_variants.newsfeed_description',
    keywordFields: [
      'reddit_ad_variants.title',
      'reddit_ad_variants.text',
      'reddit_ad_variants.newsfeed_description',
    ],
    categoryFields: ['reddit.category', 'reddit.subCategory'],
    firstSeen: 'reddit_ad.post_date',
    lastSeen: 'reddit_ad.last_seen',
    adType: 'reddit_ad.type',
    adUrl: 'reddit_ad_meta_data.destination_url',
    imageUrl: 'new_nas_image_url',
    fallbackImage: 'reddit_ad_variants.image_url',
    imageExistsFields: ['new_nas_image_url', 'reddit_ad_variants.image_url'],
    validImageFields: ['new_nas_image_url', 'reddit_ad_variants.image_url'],
    popularity: 'reddit_ad.hits',
    categoryName: 'reddit.category',
    subCategoryName: 'reddit.subCategory',
    categoryId: 'category_id',
    subCategoryId: 'subCategory_id',
  },
};

// ── Nested getter helper ────────────────────────────────────────────────

function getNested(obj, path, fallback = null) {
  if (!obj || !path) return fallback;
  // Try exact key first (ES uses flat dot-notation field names)
  if (obj[path] !== undefined) return obj[path];
  // Fallback to nested path
  return path.split('.').reduce((acc, key) => (acc && acc[key] !== undefined) ? acc[key] : fallback, obj);
}

// ── Media URL transformer ───────────────────────────────────────────────
// NAS paths like /pas-dev/stream/... need base URL prefix
// FB/IG CDN URLs often get blocked, so prefer NAS paths

function isValidMediaUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (trimmed.length < 10) return false;
  if (trimmed === 'null' || trimmed === 'undefined' || trimmed === 'None' || trimmed === 'NaN') return false;
  if (!trimmed.startsWith('http') && !trimmed.startsWith('/')) return false;
  // Reject URLs that are just a domain with no path (e.g. "https://ytimg.com/")
  if (trimmed.replace(/^https?:\/\//, '').replace(/\/$/, '').indexOf('/') === -1) return false;
  // Reject relative paths that aren't known NAS patterns
  // Only known PAS/NAS roots are valid local paths.
  if (trimmed.startsWith('/') &&
      !trimmed.startsWith('/pas-dev/') &&
      !trimmed.startsWith('/pas-prod/') &&
      !trimmed.startsWith('/stream/') &&
      !trimmed.startsWith('/PowerAdspy/') &&
      !trimmed.startsWith('/PowerAdspy-Dev/')) {
    return false;
  }
  return true;
}

function urlParts(url) {
  try {
    const { hostname, pathname } = new URL(url);
    return { host: hostname.toLowerCase(), path: pathname.toLowerCase() };
  } catch {
    return { host: '', path: '' };
  }
}

function hostIs(host, ...domains) {
  return domains.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function isVideoFileUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const lower = url.toLowerCase();
  const { host, path } = urlParts(url);
  // Direct video file extensions
  if (/\.(mp4|mov|webm|mkv|avi|flv)(\?|$)/.test(lower)) return true;
  // Facebook video CDN domains (video-fra5-2.xx.fbcdn.net/... .mp4)
  if (hostIs(host, 'fbcdn.net') && host.includes('video-')) return true;
  // Instagram video CDN
  if (hostIs(host, 'cdninstagram.com') && /^\/(v|video)\//.test(path)) return true;
  // YouTube direct video URLs (not thumbnails)
  if (hostIs(host, 'youtube.com') && path.includes('/videoplayback')) return true;
  if (hostIs(host, 'googlevideo.com')) return true;
  // YouTube watch/shorts/live page URLs — these are web pages, not images
  if (hostIs(host, 'youtube.com') && /^\/(watch|shorts|live|embed)([\/?#]|$)/.test(path)) return true;
  if (hostIs(host, 'youtu.be')) return true;
  return false;
}

function isBlockedCdnUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const { host } = urlParts(url);
  // Facebook CDN URLs expire or get blocked by browsers
  if (hostIs(host, 'fbcdn.net')) return true;
  // Instagram CDN URLs
  if (hostIs(host, 'instagram.com', 'cdninstagram.com')) return true;
  return false;
}

function isPlaceholderImage(url) {
  if (!url || typeof url !== 'string') return true;
  const lower = url.toLowerCase();
  const basename = lower.split('/').pop().split('?')[0];
  // "404" only counts as a placeholder when it stands alone as a token
  // (404.jpg, error-404.png) — NOT when those digits appear inside a long
  // numeric/hex id. LinkedIn ad images are named with 19-digit ids that often
  // contain "404" (e.g. 7240482456078835712.webp) and GDN uses hex hashes;
  // a bare substring match wrongly nulled those valid images.
  if (/(^|[^a-z0-9])404([^a-z0-9]|$)/.test(basename)) return true;
  // Known placeholder/default image filenames
  const placeholders = [
    'defaultimage', 'default-image', 'default_img', 'default.jpg', 'default.png',
    'placeholder', 'placeholder-image', 'placeholder.jpg', 'placeholder.png',
    'no-image', 'noimage', 'no_image', 'noimg',
    'missing', 'missing-image', 'notfound',
    'blank', 'empty', 'none', 'null',
    'dummy', 'sample', 'test',
    'bydefault', 'by_default', 'defaultads', 'default_ads',
    'generic', 'unknown', 'temp',
  ];
  return placeholders.some(p => basename.includes(p));
}

function transformMediaUrl(url) {
  if (!isValidMediaUrl(url)) return null;
  if (url.startsWith('http')) return url;

  // Local NAS paths - prepend media base URL
  // MEDIA_URL already ends with /pas-dev/stream/, so strip duplicate prefix from path
  const mediaBase = (process.env.MEDIA_URL || 'https://media.globussoft.com/pas-dev/stream/').replace(/\/$/, '');

  // Old Google paths (pasimages/) — images no longer exist on server
  if (url.startsWith('pasimages/')) {
    return null;
  }

  // Production paths keep their own root: MEDIA_URL may point at /pas-dev/stream/,
  // where production files do not exist.
  if (url.startsWith('/pas-prod/')) {
    return new URL(url, mediaBase).href;
  }

  if (url.startsWith('/pas-dev/stream/')) {
    const cleanPath = url.replace(/^\/pas-dev\/stream/, '');
    return `${mediaBase}${cleanPath}`;
  }
  if (url.startsWith('/stream/')) {
    const cleanPath = url.replace(/^\/stream/, '');
    return `${mediaBase}${cleanPath}`;
  }
  if (url.startsWith('/pas-dev/')) {
    const cleanPath = url.replace(/^\/pas-dev/, '');
    return `${mediaBase}${cleanPath}`;
  }

  if (url.startsWith('/PowerAdspy-Dev/') || url.startsWith('PowerAdspy-Dev/')) {
    const cleanPath = url.replace(/^\/?PowerAdspy-Dev/i, '');
    return `${mediaBase}${cleanPath}`;
  }

  // /PowerAdspy/n2/... or /PowerAdspy/insta/... paths
  if (url.startsWith('/PowerAdspy/') || url.startsWith('PowerAdspy/')) {
    // Strip /PowerAdspy with optional /n2, /n3 etc.
    const cleanPath = url.replace(/^\/?PowerAdspy(\/n\d+)?/i, '');
    return `${mediaBase}${cleanPath}`;
  }

  return url;
}

// ── ISO date → ES date string ("yyyy-MM-dd HH:mm:ss") ───────────────────
// ES competitor indices store dates as "2024-01-01 12:30:00" (date type).
// Frontend sends ISO ("2024-01-01T00:00:00.000Z"); convert to that format.
function isoToEsDate(value) {
  if (!value) return null;
  const s = String(value);
  const t = s.indexOf('T');
  if (t === -1) return s.slice(0, 19);
  return `${s.slice(0, 10)} ${s.slice(t + 1, t + 9)}`;
}

// ── Flatten raw ES ad to common format ─────────────────────────────────

function flattenAd(ad, platform, config, docId = null) {
  try {
    // Most platforms store the id in _source; a few LinkedIn docs only have the
    // ES doc _id, so fall back to it when the configured field is absent.
    let rawId = getNested(ad, config.adIdField);
    if ((rawId === null || rawId === undefined) && docId !== null && docId !== undefined) {
      rawId = docId;
    }
    const adId = rawId !== null && rawId !== undefined ? String(rawId) : null;
    if (!adId) return null;

    // Get media URL (try primary, then fallback)
    let mediaUrl = getNested(ad, config.imageUrl) || getNested(ad, config.fallbackImage);
    
    // Reject placeholder images, video files, and invalid URLs for thumbnails
    if (isPlaceholderImage(mediaUrl) || isVideoFileUrl(mediaUrl)) {
      mediaUrl = null;
    }
    
    // FB/IG CDN URLs (scontent.*.fbcdn.net, *.cdninstagram.com) get blocked
    // by browsers or expire. Only keep them if we find a NAS-hosted alternative.
    if (mediaUrl && isBlockedCdnUrl(mediaUrl)) {
      mediaUrl = getNested(ad, 'new_nas_image_url')
        || getNested(ad, 'thumbnail')
        || getNested(ad, 'nas_video_url')
        || getNested(ad, 'thumbnail_url')
        || null; // NO fallback to FB/IG CDN — those URLs are broken
    }
    
    // If primary is invalid or a video file, scan all known image fields for a valid IMAGE
    if (!isValidMediaUrl(mediaUrl) || isVideoFileUrl(mediaUrl)) {
      const candidateFields = [
        'new_nas_image_url',
        'thumbnail',
        'thumbnail_url',
        'image_url',
        'image_url_original',
        'ad_image_or_video',
        ...(config.additionalImageFields || []),
        config.imageUrl,
        config.fallbackImage,
      ].filter(Boolean);
      for (const field of candidateFields) {
        const value = getNested(ad, field);
        const candidates = Array.isArray(value) ? value : [value];
        for (const candidate of candidates) {
          if (
            isValidMediaUrl(candidate) &&
            !isVideoFileUrl(candidate) &&
            !isPlaceholderImage(candidate) &&
            !isBlockedCdnUrl(candidate)
          ) {
            mediaUrl = candidate;
            break;
          }
        }
        if (mediaUrl) break;
      }
    }
    
    const thumbnailUrl = transformMediaUrl(mediaUrl);
    const skippedSourceFields = new Set(config.skipSourceFields || []);
    // Original image address the creative was built from (used to spot repeats).
    const imageSource = ['image_url_original', config.fallbackImage]
      .filter((field) => field && !skippedSourceFields.has(field))
      .map((field) => normalizeImageSource(getNested(ad, field), config.imageSourceMatch))
      .find(Boolean) || '';
    const imageCandidateFields = [
      config.imageUrl,
      config.fallbackImage,
      'new_nas_image_url',
      'thumbnail',
      'thumbnail_url',
      'image_url',
      'image_url_original',
      'ad_image_or_video',
      ...(config.additionalImageFields || []),
    ].filter((field, index, fields) =>
      field && !skippedSourceFields.has(field) && fields.indexOf(field) === index
    );
    const mediaCandidates = [...new Set(
      [
        thumbnailUrl,
        ...imageCandidateFields.flatMap((field) => {
          const value = getNested(ad, field);
          return Array.isArray(value) ? value : [value];
        }),
      ]
        .filter((candidate) =>
          isValidMediaUrl(candidate) &&
          !isVideoFileUrl(candidate) &&
          !isPlaceholderImage(candidate) &&
          !isBlockedCdnUrl(candidate)
        )
        .map(transformMediaUrl)
        .filter(Boolean)
    )];

    // Video URL (for video ads)
    const adType = getNested(ad, config.adType);
    let videoUrlRaw = config.videoUrl ? getNested(ad, config.videoUrl) : null;
    // If configured video field is invalid, scan fallbacks
    if (!isValidMediaUrl(videoUrlRaw)) {
      const videoFallbacks = ['nas_video_url', 'video_url', 'new_nas_video_url'];
      for (const vf of videoFallbacks) {
        const candidate = getNested(ad, vf);
        if (isValidMediaUrl(candidate)) {
          videoUrlRaw = candidate;
          break;
        }
      }
    }
    const videoCandidateFields = [
      config.videoUrl,
      'nas_video_url',
      'video_url',
      'new_nas_video_url',
    ].filter((field, index, fields) => field && fields.indexOf(field) === index);
    const videoCandidates = [...new Set(
      [
        videoUrlRaw,
        ...videoCandidateFields.flatMap((field) => {
          const value = getNested(ad, field);
          return Array.isArray(value) ? value : [value];
        }),
      ]
        .filter((candidate) =>
          isValidMediaUrl(candidate) &&
          !isPlaceholderImage(candidate) &&
          !isBlockedCdnUrl(candidate)
        )
        .map(transformMediaUrl)
        .filter(Boolean)
    )];
    const videoUrl = videoCandidates[0] || null;

    // Require a valid image thumbnail for all ads.
    // Video ads also need a poster frame thumbnail — <img> can't render .mp4 files.
    if (!thumbnailUrl) return null;

    // For video ads, creativeUrl = video; for image ads, creativeUrl = thumbnail
    const creativeUrl = (adType === 'VIDEO' && videoUrl) ? videoUrl : thumbnailUrl;

    // Parse first_seen / last_seen (some are strings, some are epoch numbers)
    let firstSeen = getNested(ad, config.firstSeen);
    if (typeof firstSeen === 'number') {
      firstSeen = firstSeen > 0 ? new Date(firstSeen * 1000).toISOString() : null;
    }

    let lastSeen = getNested(ad, config.lastSeen);
    if (typeof lastSeen === 'number') {
      lastSeen = lastSeen > 0 ? new Date(lastSeen * 1000).toISOString() : null;
    }

    return {
      id: adId,
      adId: adId,
      platform: platform,
      network: platform,
      advertiserName: getNested(ad, config.postOwner),
      postOwner: getNested(ad, config.postOwner),
      postOwnerImage: transformMediaUrl(getNested(ad, config.postOwnerImage)),
      thumbnailUrl: thumbnailUrl,
      imageSource: imageSource,
      mediaCandidates: mediaCandidates,
      mediaUrl: mediaUrl,
      creativeUrl: creativeUrl,
      videoUrl: videoUrl,
      videoCandidates: videoCandidates,
      adTitle: getNested(ad, config.adTitle),
      adDescription: getNested(ad, config.newsfeedDescription) || getNested(ad, config.adText),
      adText: getNested(ad, config.adText),
      newsfeedDescription: getNested(ad, config.newsfeedDescription),
      category: getNested(ad, config.categoryName) || null,
      subCategory: getNested(ad, config.subCategoryName) || null,
      categoryId: getNested(ad, config.categoryId) ? String(getNested(ad, config.categoryId)) : null,
      subCategoryId: getNested(ad, config.subCategoryId) ? String(getNested(ad, config.subCategoryId)) : null,
      adType: adType,
      adUrl: getNested(ad, config.adUrl),
      destinationUrl: getNested(ad, config.adUrl),
      firstSeen: firstSeen,
      lastSeen: lastSeen,
      esScore: null,
      popularity: getNested(ad, config.popularity) || 0,
      impression: getNested(ad, 'facebook_ad.impression') || getNested(ad, 'instagram_ad.impression') || getNested(ad, 'impression') || 0,
      likes: getNested(ad, 'facebook_ad.likes') || getNested(ad, 'instagram_ad.likes') || getNested(ad, 'reactions.likes') || 0,
      comments: getNested(ad, 'facebook_ad.comments') || getNested(ad, 'instagram_ad.comments') || getNested(ad, 'comments') || 0,
      shares: getNested(ad, 'facebook_ad.shares') || getNested(ad, 'instagram_ad.shares') || 0,
      views: getNested(ad, 'instagram_ad.views') || getNested(ad, 'views') || 0,
      fetchedAt: new Date(),
    };
  } catch (err) {
    logger.error(`[flattenAd] Error flattening ${platform} ad: ${err.message}`);
    return null;
  }
}

// ── Strict advertiser → competitor gate ────────────────────────────────
// ES matches the advertiser (post_owner) loosely (prefix / token `match`), so a
// competitor "Sony" also pulls in "Sony LIV". This gate keeps an ad only when its
// advertiser EXACTLY equals a competitor name — or that name followed solely by
// pure legal/corporate suffixes ("Sony India Pvt Ltd" still matches "Sony India").
// ONLY legal forms are tolerated: geography (India/USA) and division words
// (Electronics/LIV) CHANGE the entity, so those arrive from discovery as their
// OWN competitor entries — never auto-allowed here.
const NAME_NOISE_QUALIFIERS = new Set([
  'inc', 'llc', 'ltd', 'limited', 'plc', 'corp', 'corporation',
  'co', 'company', 'pvt', 'private', 'group', 'holdings',
]);

const normalizeName = (s) =>
  String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function advertiserIsCompetitor(advertiser, competitorNormSet, competitorNames) {
  const a = normalizeName(advertiser);
  if (!a) return false;
  if (competitorNormSet.has(a)) return true; // exact competitor name
  // competitor name + only pure legal noise (e.g. "Sony India Pvt Ltd")
  for (const name of competitorNames) {
    const n = normalizeName(name);
    if (n && a.startsWith(n + ' ')) {
      const rest = a.slice(n.length + 1).split(' ').filter(Boolean);
      if (rest.length > 0 && rest.every((w) => NAME_NOISE_QUALIFIERS.has(w))) return true;
    }
  }
  return false;
}

function buildContentDiscoveryClauses(
  keywordTerms,
  brandName,
  brandCategory,
  keywordFields,
  categoryFields,
) {
  const clauses = [];
  const contentContextClauses = [];

  if (brandName) {
    contentContextClauses.push({
      multi_match: {
        query: brandName,
        fields: keywordFields,
        type: 'phrase',
        boost: 8.0,
        _name: 'brand_name_match',
      },
    });
  }

  const normalizedKeywordTerms = [...new Set(
    (Array.isArray(keywordTerms) ? keywordTerms : [])
      .map((term) => String(term || '').trim())
      .filter(Boolean),
  )];
  normalizedKeywordTerms.forEach((term, index) => {
    contentContextClauses.push({
      multi_match: {
        query: term,
        fields: keywordFields,
        type: 'phrase',
        boost: 2.0,
        _name: `keyword_match_${index}`,
      },
    });
  });

  clauses.push(...contentContextClauses);

  if (brandCategory && categoryFields.length > 0 && contentContextClauses.length > 0) {
    clauses.push({
      bool: {
        must: [
          {
            multi_match: {
              query: brandCategory,
              fields: categoryFields,
              type: 'phrase',
              boost: 1.0,
            },
          },
          {
            bool: {
              should: contentContextClauses,
              minimum_should_match: 1,
            },
          },
        ],
        _name: 'category_industry_match',
      },
    });
  }

  return clauses;
}

// Same picture, whatever the headline: ads built from one source image share it.
// Matching on headline was tried and hides different pictures, so it is not used.
function buildImageSignature(ad) {
  return ad.imageSource ? `${ad.platform}|img|${ad.imageSource}` : '';
}

// Source image address without tracking/size query, or '' when unusable
// (missing, inline base64 data, or too long to be a plain address).
// Some CDNs (Facebook) serve one picture from many hosts and folders, but the
// file name is unique to the picture; `matchOn: 'filename'` compares only that.
function normalizeImageSource(value, matchOn = 'url') {
  const raw = String(Array.isArray(value) ? value[0] : value || '').trim();
  if (!/^https?:\/\//i.test(raw) || raw.length > 500) return '';
  const clean = raw.split(/[?#]/)[0].toLowerCase();
  if (matchOn !== 'filename') return clean;
  const name = clean.split('/').pop();
  return name.length >= 20 ? name : '';
}

function resolvePlatformsToSearch(platform) {
  const requestedPlatforms = Array.isArray(platform)
    ? platform
    : typeof platform === 'string' && platform !== 'all'
      ? platform.split(',')
      : [];

  return requestedPlatforms.length > 0
    ? [...new Set(requestedPlatforms.map((value) => String(value).trim()).filter(Boolean))]
    : Object.keys(PLATFORM_CONFIGS);
}

function buildSortClauses(config, sortBy, sortOrder) {
  const sort = sortBy === 'relevance'
    ? [
        { _score: { order: sortOrder } },
        { [config.lastSeen]: { order: 'desc' } },
      ]
    : [{ [config.lastSeen]: { order: sortOrder } }];

  if (config.adIdField) {
    sort.push({ [config.adIdField]: { order: 'desc', unmapped_type: 'keyword' } });
  }

  return sort;
}

// ── Main search function ────────────────────────────────────────────────

exports.searchAdsByKeywords = async (
  keywords = [],
  competitors = [],
  platform = 'all',
  page = 1,
  pageSize = 10,
  sortBy = 'date',
  sortOrder = 'desc',
  filters = {}
) => {
  // A selected-brand feed needs at least one discovery source.
  const hasKeywords = Array.isArray(keywords) && keywords.length > 0;
  const hasCompetitors = Array.isArray(competitors) && competitors.length > 0;
  const hasBrandCategory =
    typeof filters.brandCategory === 'string' && filters.brandCategory.trim().length > 0;
  const hasBrandName = typeof filters.brandName === 'string' && filters.brandName.trim().length > 0;
  if (!hasKeywords && !hasCompetitors && !hasBrandCategory && !hasBrandName) {
    return { ads: [], total: 0, hasMore: false };
  }

  const platformsToSearch = resolvePlatformsToSearch(platform);

  // Search each platform's index in PARALLEL, each paginated independently
  // at the ES level. Works whether platforms share a cluster
  // (dev) or live on separate clusters (prod) — we never cross-query indices.
  const searchPromises = platformsToSearch.map((plat) => {
    const config = PLATFORM_CONFIGS[plat];
    if (!config) return Promise.resolve({ ads: [], total: 0, rawCount: 0 });
    return searchSinglePlatform(
      keywords,
      competitors,
      config,
      plat,
      page,
      pageSize,
      sortBy,
      sortOrder,
      filters
    );
  });

  const resultsPerPlatform = await Promise.all(searchPromises);

  // Merge this page's results from every platform
  const merged = resultsPerPlatform.flatMap(r => r.ads);

  // Keep the combined ("All") batch coherent: sort the merged page by last_seen
  // (most-recently-active) in the user's chosen direction. (Single-platform
  // results are already ordered by ES; this only matters when platforms mix.)
  if (sortBy !== 'relevance') {
    const dir = sortOrder === 'asc' ? 1 : -1;
    merged.sort((a, b) => {
      const da = a.lastSeen ? new Date(a.lastSeen).getTime() : 0;
      const db = b.lastSeen ? new Date(b.lastSeen).getTime() : 0;
      return (da - db) * dir;
    });
  }

  // More pages exist if ANY platform still has docs beyond this page
  const hasMore = resultsPerPlatform.some(r => page * pageSize < (r.total || 0));
  const total = resultsPerPlatform.reduce((s, r) => s + (r.total || 0), 0);

  return { ads: merged, total, hasMore };
};

// ── Search a single platform index ──────────────────────────────────────

async function searchSinglePlatform(keywords = [], competitors = [], config, platform, page, limit, sortBy, sortOrder, filters = {}) {
  try {
    const { index } = config;
    const from = (page - 1) * limit;
    const keywordQuery = keywords.join(' ');
    const competitorNames = competitors.filter(c => c && typeof c === 'string');
    const brandCategory = String(filters.brandCategory || '').trim();
    const brandName = String(filters.brandName || '').trim();
    const isGoogle = config.postOwnerIsKeyword === true;
    const keywordFields = (config.keywordFields || [
      config.adTitle,
      config.adText,
      config.newsfeedDescription,
    ]).filter(Boolean);
    const categoryFields = [...new Set((config.categoryFields || []).filter(Boolean))];

    // ── Build optimized ES query ──────────────────────────────────────────
    // Structure:
    //   must:  [competitor match REQUIRED]  → ads MUST be from a competitor
    //   should:[keyword match]              → boosts score but NOT required
    //   filter:[image exists]               → required, no scoring impact
    //
    // For multi-word competitor names (e.g., "New Balance", "Under Armour"),
    // we use match_phrase for precision to avoid partial word matches.

    const mustClauses = [];
    const discoveryMatchClauses = [];

    // ── 1. Competitor matching (REQUIRED) ──────────────────────────────────
    if (competitorNames.length > 0) {
      const competitorMatchClauses = [];

      if (isGoogle) {
        // Google: post_owner_name is a keyword field with a lowercase_normalizer,
        // so its values are stored lowercased. match_phrase_prefix does NOT apply
        // the normalizer to the query, so a capitalized name (e.g. "Motorola" from
        // discovery) would never match the lowercased index — we must lowercase it
        // ourselves. We still use match_phrase_prefix per competitor so a brand
        // short-name also catches its official sub-accounts (e.g. "lenovo" →
        // "lenovo india", "lenovo.com"). Plain `terms` would miss those.
        competitorNames.forEach(name => {
          competitorMatchClauses.push({
            match_phrase_prefix: { [config.postOwner]: { query: name.toLowerCase(), boost: 5.0 } }
          });
        });
      } else {
        // FB / IG / YT: post_owner is text → analyzed match
        // Keep every name as its own phrase; combining names into one analyzed
        // OR query lets generic tokens such as "Hotel" match unrelated owners.
        const multiWord = competitorNames;

        // Single-word competitors: use match (catches variations like Nike → nike)
        // Phrase matching applies to both single-word and multi-word names.
        multiWord.forEach(name => {
          competitorMatchClauses.push({
            match_phrase: {
              [config.postOwner]: {
                query: name,
                boost: 5.0
              }
            }
          });
        });
      }

      // NOTE: We intentionally do NOT match competitor names in ad CONTENT
      // (title/text). Doing so pulled in marketplace/reseller ads that merely
      // mention a competitor's product (e.g. an Amazon/Croma ad titled
      // "Dell Vostro Laptop"), which appeared for every brand. A competitor ad
      // = an ad whose ADVERTISER (post_owner) is the competitor.

      // Competitors match only on advertiser/post-owner identity.
      discoveryMatchClauses.push({
        bool: {
          should: competitorMatchClauses,
          minimum_should_match: 1,
          _name: 'competitor_match',
        }
      });
    }

    // ── 2. Keyword matching (boosts score, NOT required) ───────────────────
    discoveryMatchClauses.push(
      ...buildContentDiscoveryClauses(
        keywords,
        brandName,
        brandCategory,
        keywordFields,
        categoryFields,
      ),
    );

    if (discoveryMatchClauses.length > 0) {
      mustClauses.push({
        bool: {
          should: discoveryMatchClauses,
          minimum_should_match: 1,
        },
      });
    }

    // A user-entered keyword is a hard constraint. Discovery keywords above
    // remain ranking signals, while this clause controls the visible result set
    // and therefore keeps totals/pagination accurate.
    const userSearchQuery = String(filters.searchQuery || '').trim();
    if (userSearchQuery && filters.searchType === 'keyword') {
      mustClauses.push({
        multi_match: {
          query: userSearchQuery,
          fields: keywordFields,
          type: 'best_fields',
          operator: 'and',
        },
      });
    }

    // ── 3. Fallback: if no competitors, fall back to keyword-only search ──
    if (mustClauses.length === 0) {
      if (keywordQuery) {
        mustClauses.push({
          multi_match: {
            query: keywordQuery,
            fields: [
              config.adTitle,
              config.adText,
              config.newsfeedDescription
            ].filter(Boolean),
            type: 'best_fields',
            operator: 'or'
          }
        });
      } else {
        mustClauses.push({ match_all: {} });
      }
    }

    // ── 4. Filters ────────────────────────────────────────────────────────
    const filterClauses = [];

    // Require a VALID NAS-hosted image at the ES level.
    // Valid images are stored as NAS paths in two formats:
    //   /PowerAdspy/...      → tokenizes to "poweradspy"
    //   /pas-dev/stream/...  → tokenizes to "stream"
    // Matching these excludes CDN URLs (fbcdn/cdninstagram), old "pasimages/"
    // paths, and placeholders — so we stop fetching docs flattenAd would only
    // drop (e.g. FB: ~18k candidates → ~4.7k valid). flattenAd still runs its
    // own validation as a safety net.
    if (config.usePowerAdspyMediaFilter) {
      filterClauses.push({
        bool: {
          should: [
            {
              bool: {
                filter: [
                  { term: { [`${config.adType}.keyword`]: 'IMAGE' } },
                  { exists: { field: 'new_nas_image_url' } },
                ],
                must_not: [
                  { wildcard: { 'new_nas_image_url.keyword': { value: '*DefaultImage*' } } },
                ],
              },
            },
            {
              bool: {
                filter: [
                  { term: { [`${config.adType}.keyword`]: 'VIDEO' } },
                  { exists: { field: 'Thumbnail' } },
                ],
                must_not: [
                  { wildcard: { 'Thumbnail.keyword': { value: '*DefaultImage*' } } },
                ],
              },
            },
            {
              bool: {
                filter: [
                  {
                    bool: {
                      should: [
                        { exists: { field: 'new_nas_image_url' } },
                        { exists: { field: 'othermedia' } },
                      ],
                      minimum_should_match: 1,
                    },
                  },
                ],
                must_not: [
                  { wildcard: { 'new_nas_image_url.keyword': { value: '*DefaultImage*' } } },
                  { wildcard: { 'othermedia.keyword': { value: '*DefaultImage*' } } },
                ],
              },
            },
          ],
          minimum_should_match: 1,
        },
      });
    } else {
      const validImageFields = config.validImageFields || config.imageExistsFields || [];
      const imageShould = [];
      for (const field of validImageFields) {
        imageShould.push({ match: { [field]: 'poweradspy' } });
        imageShould.push({ match: { [field]: 'stream' } });
      }
      if (imageShould.length > 0) {
        filterClauses.push({ bool: { should: imageShould, minimum_should_match: 1 } });
      }
    }

    // Category / subcategory filter — category_id is a `text` field, so use
    // `match` (single-token numeric IDs match exactly). Multi-select: an array
    // of ids becomes a should-OR of match clauses; a single id stays a plain
    // match. Scalar + array inputs are merged & de-duped for back-compat.
    const buildIdFilter = (field, single, multi) => {
      if (!field) return null;
      const ids = [];
      if (Array.isArray(multi)) ids.push(...multi);
      if (single !== undefined && single !== null && single !== '') ids.push(single);
      const unique = [...new Set(ids.map((v) => String(v)).filter(Boolean))];
      if (unique.length === 0) return null;
      if (unique.length === 1) return { match: { [field]: unique[0] } };
      return {
        bool: {
          should: unique.map((id) => ({ match: { [field]: id } })),
          minimum_should_match: 1,
        },
      };
    };

    const catFilter = buildIdFilter(config.categoryId, filters.categoryId, filters.categoryIds);
    if (catFilter) filterClauses.push(catFilter);
    const subFilter = buildIdFilter(config.subCategoryId, filters.subCategoryId, filters.subCategoryIds);
    if (subFilter) filterClauses.push(subFilter);

    // Date range filter on the post/first-seen date field (ES `date` type,
    // stored as "yyyy-MM-dd HH:mm:ss"). Provide `format` so ES parses our value.
    if ((filters.dateFrom || filters.dateTo) && config.firstSeen) {
      const range = { format: 'yyyy-MM-dd HH:mm:ss' };
      if (filters.dateFrom) range.gte = isoToEsDate(filters.dateFrom);
      if (filters.dateTo) range.lte = isoToEsDate(filters.dateTo);
      filterClauses.push({ range: { [config.firstSeen]: range } });
    }

    // Assemble final query
    const query = {
      bool: {
        must: mustClauses,
        filter: filterClauses
      }
    };

    // Image-only feed (Ad Library): keep video ads out at the ES level so
    // pagination and totals only count image ads.
    if (filters.imageOnly && config.adType) {
      query.bool.must_not = [
        { terms: { [`${config.adType}.keyword`]: ['VIDEO', 'Video', 'video'] } },
      ];
    }

    // ── Sort ──────────────────────────────────────────────────────────────
    // When competitors are present, relevance is critical — sort by score first
    // so competitor-matched ads (boost 5) rank above keyword-only ads (boost 2).
    // Date becomes a tiebreaker. Without competitors, stick to pure date sort.
    // Sort by last_seen (most-recently-ACTIVE first) so the user sees ads the
    // competitor is currently running, not just newly-created ones. This drives
    // from/size pagination order. All returned ads already match a competitor
    // (must clause). `relevance` mode (not used by the UI today) keeps score-first.
    const sort = buildSortClauses(config, sortBy, sortOrder);

    // ── _source filter: only fetch fields we actually need ────────────────
    const _source = [
      config.adIdField,
      config.postOwner,
      config.postOwnerImage,
      config.adTitle,
      config.adText,
      config.newsfeedDescription,
      config.firstSeen,
      config.lastSeen,
      config.adType,
      config.adUrl,
      config.imageUrl,
      config.fallbackImage,
      config.videoUrl,
      config.popularity,
      config.categoryName,
      config.subCategoryName,
      config.categoryId,
      config.subCategoryId,
      ...(config.additionalImageFields || []),
      'new_nas_image_url',
      'thumbnail',
      'nas_video_url',
      'thumbnail_url',
      'image_url',
      'image_url_original',
      'impression',
      'comments',
      'shares',
      'views',
      'likes',
      'reactions.likes',
    ].filter(Boolean)
     // Drop fields a platform must never fetch (e.g. GDN's base64 image_url_original).
     .filter((f) => !(config.skipSourceFields || []).includes(f));

    logger.info(`[searchAdsByKeywords] Searching ${platform} (${index}): keywords="${keywordQuery}" competitors=${competitorNames.length}`);

    const client = clients[platform];
    if (!client) {
      logger.error(`[searchAdsByKeywords] No ES client configured for platform: ${platform}`);
      return [];
    }

    let response;
    try {
      response = await client.search({
        index,
        from,                      // ← real pagination offset
        size: limit,               // ← only fetch this page's worth
        body: {
          query,
          sort,
          _source,
        },
        track_total_hits: true,    // Need total to know if more pages exist
        timeout: '15s',            // Kill slow queries
      });
    } catch (esErr) {
      logger.error(`[searchAdsByKeywords] ES search failed for ${platform} (${index}): ${esErr.message}`);
      if (esErr.meta && esErr.meta.body) {
        logger.error(`[searchAdsByKeywords] ES error body: ${JSON.stringify(esErr.meta.body)}`);
      }
      return { ads: [], total: 0, rawCount: 0 };
    }

    const hitsRoot = response?.hits || response?.body?.hits || {};
    const hits = hitsRoot.hits || [];
    const totalRaw = hitsRoot.total;
    const total = typeof totalRaw === 'object' ? (totalRaw?.value || 0) : (totalRaw || 0);

    logger.info(`[searchAdsByKeywords] ${platform}: ${hits.length} hits fetched (total=${total}, from=${from})`);

    // Flatten + dedupe
    const seen = new Set();
    const seenSignatures = new Set();
    const results = [];
    // Pre-normalize competitor names once for an O(1) exact-match gate below.
    const competitorNormSet = new Set(competitorNames.map(normalizeName));
    for (const hit of hits) {
      const flatAd = flattenAd(hit._source, platform, config, hit._id);
      if (flatAd && flatAd.adId && !seen.has(flatAd.adId)) {
        seen.add(flatAd.adId);

        if (filters.imageOnly) {
          // Safety net for records whose type is missing or oddly cased.
          if (String(flatAd.adType || '').toUpperCase() === 'VIDEO') continue;
        }
        flatAd.esScore = hit._score;

        // Strict gate: drop ads whose advertiser isn't EXACTLY a competitor
        // name (loose ES match otherwise leaks "Sony" → "Sony LIV").
        const matchedQueries = new Set(hit.matched_queries || []);
        const matchedByKeywordOrCategory =
          [...matchedQueries].some((name) =>
            name === 'brand_name_match' || name.startsWith('keyword_match_')
          ) ||
          matchedQueries.has('category_industry_match');
        if (
          competitorNames.length > 0 &&
          !matchedByKeywordOrCategory &&
          !advertiserIsCompetitor(flatAd.postOwner, competitorNormSet, competitorNames)
        ) {
          continue;
        }

        const sourceText = [
          getNested(hit._source, config.adTitle),
          getNested(hit._source, config.adText),
          getNested(hit._source, config.newsfeedDescription),
          getNested(hit._source, config.postOwner),
        ].filter(Boolean).join(' ').toLowerCase();

        flatAd.matchedKeywords = keywords.filter(kw =>
          sourceText.includes(kw.toLowerCase())
        );
        flatAd.matchedCompetitors = competitorNames.filter(comp =>
          sourceText.includes(comp.toLowerCase())
        );

        if (filters.imageOnly) {
          // The same creative is often stored as several records; show it once.
          const signature = buildImageSignature(flatAd);
          if (signature) {
            if (seenSignatures.has(signature)) continue;
            seenSignatures.add(signature);
          }
        }

        results.push(flatAd);
      }
    }

    return { ads: results, total, rawCount: hits.length };
  } catch (error) {
    logger.error(`[searchAdsByKeywords] Error on ${platform} (${config.index}): ${error.message}`);
    return { ads: [], total: 0, rawCount: 0 };
  }
}

exports.__test = {
  PLATFORM_CONFIGS,
  buildContentDiscoveryClauses,
  resolvePlatformsToSearch,
  buildSortClauses,
  flattenAd,
  buildImageSignature,
  normalizeImageSource,
};
