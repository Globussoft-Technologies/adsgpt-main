import React, { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import { useWindowSize } from '@react-hook/window-size';
import Masonry from 'react-masonry-css';
import {
  Loader,
  RefreshCcw,
  AlertCircle,
  Filter,
  ChevronDown,
  Calendar,
  X,
  ArrowLeft,
  Check,
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { DateRange } from 'react-date-range';
import 'react-date-range/dist/styles.css';
import 'react-date-range/dist/theme/default.css';
import {
  getCompetitorAds,
  refreshCompetitorAds,
  searchCompetitorAds,
} from '@/apis/brandIQ/competitorAdsApi';
import CompetitorAdCard from './CompetitorAdCard';
import CompetitorAdCardLoader from './CompetitorAdCardLoader';
import CategoryFilter from './CategoryFilter';
import { getAllCategories } from './categoryHelpers';
import { toast } from 'react-hot-toast';

const allCategories = getAllCategories();
import { setActiveBrandIQTab } from '@/store/reducers/brandIQ/brandIQTabsSlice';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

const PAGE_SIZE = 10;
// Start loading the next page before the user reaches the bottom.
const PREFETCH_MARGIN = '800px 0px';
// Stop auto-loading after this many consecutive pages without a usable ad.
const MAX_EMPTY_PAGES = 5;

// Same advertiser + headline + description = the same ad as far as the user can tell.
const adSignature = (ad) => {
  const title = String(ad.adTitle || '').trim().toLowerCase();
  const description = String(ad.adDescription || '').trim().toLowerCase();
  if (!title && !description) return '';
  return [ad.platform, String(ad.advertiserName || '').trim().toLowerCase(), title, description].join('|');
};

// Append a page without repeating ads already on screen (Ad Library only).
const appendUniqueAds = (current, incoming) => {
  const seenIds = new Set(current.map((ad) => `${ad.platform}:${ad.adId}`));
  const seenSignatures = new Set(current.map(adSignature).filter(Boolean));
  const fresh = [];
  for (const ad of incoming) {
    const id = `${ad.platform}:${ad.adId}`;
    const signature = adSignature(ad);
    if (seenIds.has(id) || (signature && seenSignatures.has(signature))) continue;
    seenIds.add(id);
    if (signature) seenSignatures.add(signature);
    fresh.push(ad);
  }
  return [...current, ...fresh];
};

const sortOptions = [
  { value: 'newest', label: 'Newest' },
  { value: 'oldest', label: 'Oldest' },
];

const datePresets = [
  { key: 'last7', label: 'Last 7 days' },
  { key: 'last30', label: 'Last 30 days' },
  { key: 'last90', label: 'Last 90 days' },
  { key: 'all', label: 'All time' },
];

const platformPills = [
  { key: 'all', label: 'All', platforms: [] },
  { key: 'facebook', label: 'Facebook', platforms: ['facebook'] },
  { key: 'instagram', label: 'Instagram', platforms: ['instagram'] },
  // { key: 'google', label: 'Google', platforms: ['google'] },
  { key: 'youtube', label: 'YouTube', platforms: ['youtube'] },
  { key: 'linkedin', label: 'LinkedIn', platforms: ['linkedin'] },
  { key: 'gdn', label: 'GDN', platforms: ['gdn'] },
];

// AdsGPT brand gradient classes
const ADSGPT_GRADIENT = 'bg-gradient-to-r from-[#02C8C4] to-[#5867EB]';
const ADSGPT_GRADIENT_HOVER = 'hover:from-[#02B8B4] hover:to-[#4A57D8]';
const ADSGPT_TEXT = 'text-[#02C8C4]';
const ADSGPT_BORDER = 'border-[#02C8C4]/50';
const ADSGPT_BG_SOFT = 'bg-[#02C8C4]/10';

// Helper: YYYY-MM-DD → DD/MM/YYYY for input display
const toDisplayDate = (iso) => {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
};

const parseLocalISODate = (iso) => {
  if (!iso) return null;
  const [year, month, day] = iso.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return Number.isNaN(date.getTime()) ? null : date;
};

const formatLocalISODate = (date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const CompetitorsHome = ({ surface = 'brandIq' }) => {
  const dispatch = useDispatch();
  const isAdStudioLibrary = surface === 'adStudioLibrary';
  const [width] = useWindowSize();
  const userData = useSelector((state) => state.socket.userData);
  const selectedBrand = useSelector((state) => state.brandIQTabs.selectedCompetitorBrand);
  const adLibraryFilters = useSelector((state) => state.brandIQTabs.adLibraryFilters);
  const independentSearchQuery = isAdStudioLibrary
    ? String(adLibraryFilters?.searchQuery || '').trim()
    : '';
  const hasIndependentSearch = independentSearchQuery.length > 0;
  const brandFeedId = hasIndependentSearch ? '' : selectedBrand?.id || '';
  const requestScopeKey = hasIndependentSearch
    ? `search:${adLibraryFilters?.searchType || 'competitor'}:${independentSearchQuery}`
    : `brand:${brandFeedId}`;

  const [ads, setAds] = useState([]);
  const [status, setStatus] = useState(null); // null | PENDING | READY | EMPTY | FAILED
  const [totalCount, setTotalCount] = useState(0);
  const [filtersAvailable, setFiltersAvailable] = useState({ platforms: [], categories: [] });

  // Filters
  const [activePlatform, setActivePlatform] = useState('all');
  const [activeCategoryIds, setActiveCategoryIds] = useState([]);
  const [activeSubCategoryIds, setActiveSubCategoryIds] = useState([]);
  const [activeSort, setActiveSort] = useState('newest');

  // Effective filters (uses Redux adLibraryFilters when on Ad Studio Library surface)
  const effectivePlatforms = useMemo(() => {
    if (!isAdStudioLibrary) {
      const selectedPill = platformPills.find((p) => p.key === activePlatform);
      return selectedPill?.platforms || [];
    }
    const plats = adLibraryFilters?.platforms || [];
    if (plats.includes('all') || plats.length === 7) return [];
    return plats;
  }, [isAdStudioLibrary, activePlatform, adLibraryFilters?.platforms]);

  const effectiveCategoryIds = isAdStudioLibrary
    ? adLibraryFilters?.categoryIds || []
    : activeCategoryIds;

  const effectiveSubCategoryIds = isAdStudioLibrary
    ? adLibraryFilters?.subCategoryIds || []
    : activeSubCategoryIds;

  const effectiveSort = isAdStudioLibrary
    ? adLibraryFilters?.sort || 'newest'
    : activeSort;

  const effectiveDateFrom = isAdStudioLibrary
    ? adLibraryFilters?.dateFrom || ''
    : null;

  const effectiveDateTo = isAdStudioLibrary
    ? adLibraryFilters?.dateTo || ''
    : null;

  // Date range picker states — initialize synchronously to prevent race condition
  const getInitialDateRange = useCallback(() => {
    // Default: All time (no date constraints)
    return {
      dateFrom: '',
      dateTo: '',
      datePreset: 'all',
    };
  }, []);

  const initialDates = useMemo(() => getInitialDateRange(), [getInitialDateRange]);

  const [dateFrom, setDateFrom] = useState(initialDates.dateFrom);
  const [dateTo, setDateTo] = useState(initialDates.dateTo);
  const [datePreset, setDatePreset] = useState(initialDates.datePreset);
  // Draft state for the custom From/To inputs. We only commit to dateFrom/dateTo
  // (which trigger a fetch) once BOTH ends are picked and valid — so selecting
  // just one date never fires an API call.
  const [draftFrom, setDraftFrom] = useState('');
  const [draftTo, setDraftTo] = useState('');
  const [showDatePicker, setShowDatePicker] = useState(false);
  const datePickerRef = useRef(null);

  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [emptyPageStreak, setEmptyPageStreak] = useState(0);
  const autoLoadPaused = loadMoreFailed || emptyPageStreak >= MAX_EMPTY_PAGES;
  const [refreshing, setRefreshing] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [selectedAd, setSelectedAd] = useState(null);

  const pollIntervalRef = useRef(null);
  const pollCountRef = useRef(0);
  const MAX_POLL_COUNT = 24; // 2 minutes @ 5s intervals

  // Infinite scroll refs
  const gridContainerRef = useRef(null);
  const sentinelRef = useRef(null);
  // Set synchronously so the observer can never start a page during a fetch.
  const fetchInFlightRef = useRef(false);

  // Request deduplication: ignore stale responses
  const latestRequestRef = useRef(0);

  // Apply preset and set date inputs
  const applyDatePreset = useCallback((preset) => {
    const now = new Date();
    if (preset === 'all') {
      setDateFrom('');
      setDateTo('');
      setDraftFrom('');
      setDraftTo('');
      setDatePreset('all');
      return;
    }
    let days = 30;
    if (preset === 'last7') days = 7;
    if (preset === 'last90') days = 90;
    const from = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
    const fromISO = from.toISOString().split('T')[0];
    const toISO = now.toISOString().split('T')[0];
    setDateFrom(fromISO);
    setDateTo(toISO);
    setDraftFrom(fromISO);
    setDraftTo(toISO);
    setDatePreset(preset);
  }, []);

  // Close date picker on click outside
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (datePickerRef.current && !datePickerRef.current.contains(e.target)) {
        setShowDatePicker(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Fetch ads function — kept as ref to avoid effect re-runs on recreation
  const fetchAdsRef = useRef();
  const fetchAds = useCallback(
    async (isPolling = false, isAppend = false, overridePage = null) => {
      if (!userData?.user_id || (!hasIndependentSearch && !selectedBrand?.id)) return;

      if (isAppend) {
        setLoadMoreFailed(false);
        setLoadingMore(true);
      } else if (!isPolling) {
        setLoadMoreFailed(false);
        setEmptyPageStreak(0);
        setLoadingMore(false);
        setLoading(true);
      }
      if (!isPolling) fetchInFlightRef.current = true;

      // Increment request ID for deduplication
      const requestId = ++latestRequestRef.current;

      try {
        const platformFilter = effectivePlatforms;

        const targetPage = overridePage !== null ? overridePage : isAppend ? page + 1 : page;

        const dateFromParam = effectiveDateFrom !== null ? effectiveDateFrom : dateFrom;
        const dateToParam = effectiveDateTo !== null ? effectiveDateTo : dateTo;

        const params = {
          page: targetPage,
          pageSize: PAGE_SIZE,
          sort: effectiveSort,
          ...(platformFilter &&
            platformFilter.length > 0 && { platform: platformFilter.join(',') }),
          ...(effectiveCategoryIds.length > 0 && { categoryId: effectiveCategoryIds.join(',') }),
          ...(effectiveSubCategoryIds.length > 0 && { subCategoryId: effectiveSubCategoryIds.join(',') }),
          ...(dateFromParam && {
            dateFrom: new Date(dateFromParam).toISOString(),
            dateTo: dateToParam
              ? new Date(dateToParam + 'T23:59:59').toISOString()
              : new Date().toISOString(),
          }),
          ...(isAdStudioLibrary && { imageOnly: true }),
          ...(isAdStudioLibrary && adLibraryFilters?.searchQuery?.trim() && {
            search: adLibraryFilters.searchQuery.trim(),
            searchType: adLibraryFilters.searchType || 'competitor',
          }),
        };

        const data = hasIndependentSearch
          ? await searchCompetitorAds(params)
          : await getCompetitorAds(selectedBrand.id, params);

        // Ignore stale responses — a newer request was made
        if (requestId !== latestRequestRef.current) return;

        setStatus(data.status);
        setEmptyPageStreak((streak) =>
          data.status === 'PENDING' || data.ads?.length > 0 ? 0 : streak + 1
        );
        setAds((prev) => {
          const incoming = data.ads || [];
          const newAds = isAppend
            ? isAdStudioLibrary
              ? appendUniqueAds(prev, incoming)
              : [...prev, ...incoming]
            : [...incoming];
          // Backend now drives pagination — prefer its explicit hasMore flag.
          setHasMore(
            typeof data.hasMore === 'boolean'
              ? data.hasMore
              : newAds.length < (data.totalCount || 0)
          );
          return newAds;
        });
        if (isAppend || overridePage !== null) {
          setPage(targetPage);
        }
        setTotalCount(data.totalCount || 0);
        setFiltersAvailable(data.filtersAvailable || { platforms: [], categories: [] });
      } catch {
        // console.error('fetchAds error');
        // Ignore stale responses for errors too
        if (requestId !== latestRequestRef.current) return;
        if (isAppend) {
          // Keep the ads already on screen and offer a retry.
          setLoadMoreFailed(true);
          toast.error('Failed to load more ads');
        } else if (!isPolling) {
          setStatus('FAILED');
          toast.error('Failed to fetch competitor ads');
        }
      } finally {
        // Only the latest request may clear the loading flags — prevents a
        // stale/superseded response from uncovering the empty state mid-fetch.
        if (requestId === latestRequestRef.current) {
          fetchInFlightRef.current = false;
          if (isAppend) setLoadingMore(false);
          else if (!isPolling) setLoading(false);
        }
      }
    },
    [
      selectedBrand,
      userData,
      hasIndependentSearch,
      effectivePlatforms,
      effectiveCategoryIds,
      effectiveSubCategoryIds,
      effectiveSort,
      effectiveDateFrom,
      effectiveDateTo,
      isAdStudioLibrary,
      adLibraryFilters?.searchQuery,
      adLibraryFilters?.searchType,
      dateFrom,
      dateTo,
      page,
    ]
  );

  // Keep ref always pointing to latest fetchAds
  fetchAdsRef.current = fetchAds;

  // Single trigger: reset + fetch whenever the selected brand OR any filter
  // changes. Replaces the previous two-effect setup whose independent fetches
  // could race and briefly flash a stale EMPTY state during a fast switch.
  useEffect(() => {
    if (!userData?.user_id || (!hasIndependentSearch && !brandFeedId)) return;
    setStatus(null);
    setPage(1);
    setAds([]);
    setTotalCount(0);
    setFiltersAvailable({ platforms: [], categories: [] });
    setHasMore(true);
    setLoading(true);
    fetchAdsRef.current(false, false, 1);
  }, [
    requestScopeKey,
    userData?.user_id,
    hasIndependentSearch,
    brandFeedId,
    effectivePlatforms,
    effectiveCategoryIds,
    effectiveSubCategoryIds,
    effectiveSort,
    effectiveDateFrom,
    effectiveDateTo,
    dateFrom,
    dateTo,
  ]);

  // Polling while PENDING
  useEffect(() => {
    if (status !== 'PENDING') {
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
        pollIntervalRef.current = null;
      }
      return;
    }

    pollCountRef.current = 0;
    pollIntervalRef.current = setInterval(() => {
      pollCountRef.current += 1;
      if (pollCountRef.current >= MAX_POLL_COUNT) {
        clearInterval(pollIntervalRef.current);
        pollIntervalRef.current = null;
        return;
      }
      fetchAdsRef.current(true);
    }, 5000);

    return () => {
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
      }
    };
  }, [status, fetchAds]);

  // Infinite scroll. IntersectionObserver only fires when visibility CHANGES, so
  // one long-lived observer stalls while the sentinel stays on screen (too few
  // ads to scroll). Re-observing after every page re-checks visibility, so pages
  // keep loading until the grid overflows or there are none left.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const canLoadMore =
      (status === 'READY' || status === 'EMPTY') &&
      hasMore &&
      !loading &&
      !loadingMore &&
      !autoLoadPaused;
    if (!sentinel || !canLoadMore) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting || fetchInFlightRef.current) return;
        observer.disconnect();
        fetchAdsRef.current(false, true);
      },
      // The grid is the scroll container; rootMargin has no effect on the
      // viewport root because the grid clips the sentinel.
      { root: gridContainerRef.current, rootMargin: PREFETCH_MARGIN, threshold: 0 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [status, hasMore, loading, loadingMore, autoLoadPaused, page]);

  const handleLoadMore = () => {
    if (fetchInFlightRef.current) return;
    setEmptyPageStreak(0);
    fetchAdsRef.current(false, true);
  };

  // Handle refresh.
  // Backend decides: if discovery already succeeded it returns READY (no Gemini
  // re-run) and we just re-fetch ads from ES; if discovery failed / never ran it
  // returns PENDING and we poll while it re-discovers.
  const handleRefresh = async () => {
    if (!selectedBrand?.id || !userData?.user_id) return;
    setRefreshing(true);
    try {
      const data = await refreshCompetitorAds(selectedBrand.id, userData.user_id);
      if (data?.status === 'PENDING') {
        // Re-discovery started (was FAILED or never discovered)
        setStatus('PENDING');
        setAds([]);
        setTotalCount(0);
        setFiltersAvailable({ platforms: [], categories: [] });
        setHasMore(true);
        setPage(1);
        toast.success('Re-discovering competitors...');
        // Polling starts automatically since status is now PENDING
      } else {
        // Discovery already done → just re-fetch ads (no Gemini call)
        toast.success('Refreshing ads...');
        setPage(1);
        fetchAdsRef.current(false, false, 1);
      }
    } catch {
      toast.error('Failed to refresh');
    } finally {
      setRefreshing(false);
    }
  };

  // Handle ad click (lightbox)
  const handleAdClick = (ad) => {
    setSelectedAd(ad);
    setLightboxOpen(true);
  };

  // Date picker label — DD/MM/YYYY format
  const dateLabel = useMemo(() => {
    const preset = datePresets.find((p) => p.key === datePreset);
    if (preset && datePreset !== 'custom') return preset.label;
    if (!dateFrom && !dateTo) return 'All time';
    if (dateFrom && dateTo) return `${toDisplayDate(dateFrom)} - ${toDisplayDate(dateTo)}`;
    return 'Custom';
  }, [dateFrom, dateTo, datePreset]);

  // Masonry breakpoints - smoothly responsive across all device sizes
  const columnCount = useMemo(() => {
    if (width <= 540) return 1;
    if (width <= 840) return 2;
    if (width <= 1200) return 3;
    if (width <= 1536) return 4;
    return 5;
  }, [width]);

  const masonryBreakpoints = {
    default: 5,
    1536: 4,
    1200: 3,
    840: 2,
    540: 1,
  };

  // ─── PENDING STATE (discovery running) ─────────────────────────────────
  if (status === 'PENDING' && ads.length === 0) {
    return (
      <div className="flex h-[60vh] flex-col items-center justify-center">
        <div className="relative mb-6">
          <div
            className="h-12 w-12 animate-spin rounded-full p-[2px]"
            style={{ background: 'conic-gradient(from 0deg, #02C8C4, #5867EB, transparent 75%)' }}
          >
            <div className="h-full w-full rounded-full bg-background"></div>
          </div>
          <div className="absolute inset-0 h-12 w-12 animate-pulse rounded-full bg-gradient-to-r from-[#02C8C4]/10 to-[#5867EB]/10"></div>
        </div>
        <h3 className="mb-2 text-lg font-medium text-gray-900 dark:text-white">Analyzing competitors...</h3>
        <p className="max-w-md text-center text-sm text-gray-500 dark:text-white/50">
          We're discovering your competitors and fetching their ads from across platforms. This may
          take a minute.
        </p>
        {/* <div className="mt-6 flex items-center gap-2 text-xs text-white/30">
          <Loader className="h-3 w-3 animate-spin text-[#02C8C4]" />
          <span>Gemini AI + ElasticSearch working...</span>
        </div> */}
      </div>
    );
  }

  // ─── MAIN VIEW ─────────────────────────────────────────────────────────
  // Note: FAILED & EMPTY are rendered inline inside the content area (below the
  // filter bar) so the user can always switch platform / adjust filters.
  return (
    <div className="flex h-full min-h-0 flex-col pt-2.5">
      {/* Header Stats */}
      {status === 'PENDING' && (
        <div className="mb-2 flex items-center justify-between px-1">
          <div className="flex items-center gap-3">
            <span
              className={`flex items-center gap-1.5 rounded-full ${ADSGPT_BG_SOFT} px-3 py-1 text-xs ${ADSGPT_TEXT}`}
            >
              <Loader className="h-3 w-3 animate-spin" />
              Updating...
            </span>
          </div>
        </div>
      )}

      {/* Filters Bar */}
      {!isAdStudioLibrary && (
        <div className="mb-6 flex flex-wrap items-center gap-3 pr-2 sm:pr-4 md:pr-[50px]">
        {/* Platform Pills */}
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-medium tracking-wide text-gray-500 uppercase dark:text-white/40">
            Platform
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {platformPills.map((pill) => {
              const isActive = activePlatform === pill.key;
              return (
                <button
                  key={pill.key}
                  onClick={() => setActivePlatform(pill.key)}
                  className={`rounded-full px-3 py-1.5 text-xs font-medium transition-all ${
                    isActive
                      ? `${ADSGPT_GRADIENT} text-white`
                      : 'border border-black/10 bg-gray-50 text-gray-700 hover:bg-gray-100 dark:border-white/10 dark:bg-white/5 dark:text-white/70 dark:hover:bg-white/10 dark:hover:text-white'
                  }`}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Category Filter */}
        <CategoryFilter
          categories={allCategories}
          activeCategoryIds={activeCategoryIds}
          activeSubCategoryIds={activeSubCategoryIds}
          onChange={({ categoryIds, subCategoryIds }) => {
            setActiveCategoryIds(categoryIds);
            setActiveSubCategoryIds(subCategoryIds);
          }}
        />

        {/* Date Range Picker */}
        <div className="relative flex items-center gap-2" ref={datePickerRef}>
          <span className="text-[10px] font-medium tracking-wide text-gray-500 dark:text-white/40 uppercase">
            Date
          </span>
          <button
            onClick={() => {
              setShowDatePicker((prev) => {
                const next = !prev;
                // On open, seed drafts from the applied range so a previously
                // abandoned half-selection doesn't linger.
                if (next) {
                  setDraftFrom(dateFrom);
                  setDraftTo(dateTo);
                }
                return next;
              });
            }}
            className="flex items-center gap-2 rounded-full border border-black/10 bg-gray-50 px-3 py-1.5 text-xs font-medium text-gray-700 transition-all hover:bg-gray-100 dark:border-white/10 dark:bg-white/5 dark:text-white/80 dark:hover:bg-white/10"
          >
            <Calendar className="h-3.5 w-3.5 text-gray-500 dark:text-white/50" />
            <span className="text-gray-800 dark:text-white">{dateLabel}</span>
            <ChevronDown
              className={`h-3 w-3 text-gray-400 transition-transform dark:text-white/40 ${showDatePicker ? 'rotate-180' : ''}`}
            />
          </button>

          {showDatePicker && (
            <motion.div
              initial={{ opacity: 0, y: -5 }}
              animate={{ opacity: 1, y: 0 }}
              className="brandiq-date-filter absolute top-full left-0 z-30 mt-2 w-[360px] max-w-[calc(100vw-2rem)] rounded-2xl border border-[#DDD7CD] bg-[var(--ws-surface-control)] p-3 shadow-2xl dark:border-white/10 dark:bg-[#1a1a1a]"
            >
              {/* Presets */}
              <div className="mb-3 grid grid-cols-2 gap-2">
                {datePresets.map((preset) => (
                  <button
                    key={preset.key}
                    data-active={datePreset === preset.key}
                    onClick={() => {
                      applyDatePreset(preset.key);
                      setShowDatePicker(false);
                    }}
                    className={`rounded-lg px-3 py-2 text-xs font-medium transition-all ${
                      datePreset === preset.key
                        ? `${ADSGPT_GRADIENT} text-white`
                        : 'bg-gray-50 text-gray-800 hover:bg-gray-100 dark:bg-white/5 dark:text-white/70 dark:hover:bg-white/10'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              {/* Divider */}
              <div className="mb-3 border-t border-black/10 dark:border-white/10"></div>

              {/* Branded custom date range calendar */}
              <div className="adsgpt-cal-pop overflow-hidden rounded-xl">
                <DateRange
                  editableDateInputs
                  onChange={({ selection }) => {
                    setDraftFrom(formatLocalISODate(selection.startDate));
                    setDraftTo(formatLocalISODate(selection.endDate));
                    setDatePreset('custom');
                  }}
                  moveRangeOnFirstSelection={false}
                  ranges={[
                    {
                      startDate: parseLocalISODate(draftFrom) || new Date(),
                      endDate:
                        parseLocalISODate(draftTo) || parseLocalISODate(draftFrom) || new Date(),
                      key: 'selection',
                    },
                  ]}
                  months={1}
                  direction="horizontal"
                  rangeColors={['#5867EB']}
                  color="#5867EB"
                  maxDate={new Date()}
                  showDateDisplay={false}
                  className="w-full bg-transparent text-gray-900 [&_.rdrCalendarWrapper]:w-full [&_.rdrMonth]:w-full dark:text-white"
                />
              </div>

              <div className="mt-2 flex items-center justify-between gap-3">
                <span className="text-[11px] text-gray-500 dark:text-white/45">
                  {draftFrom && draftTo
                    ? `${toDisplayDate(draftFrom)} - ${toDisplayDate(draftTo)}`
                    : 'Select a start and end date'}
                </span>
                <button
                  type="button"
                  disabled={!draftFrom || !draftTo || draftFrom > draftTo}
                  onClick={() => {
                    setDateFrom(draftFrom);
                    setDateTo(draftTo);
                    setDatePreset('custom');
                    setShowDatePicker(false);
                  }}
                  className="shrink-0 rounded-lg bg-gradient-to-r from-[#02C8C4] to-[#5867EB] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Apply
                </button>
              </div>
            </motion.div>
          )}
        </div>

        {/* Sort */}
        <div className="ml-auto">
          <Select value={activeSort} onValueChange={(val) => setActiveSort(val)}>
            <SelectTrigger className="h-8 rounded-full border border-black/10 bg-gray-50 px-4 py-2 text-xs text-gray-700 transition-all hover:bg-gray-100 focus:ring-0 focus:ring-offset-0 dark:border-white/10 dark:bg-[#1a1a1a] dark:text-white [&>svg]:text-gray-400 dark:[&>svg]:text-white/40">
              <SelectValue placeholder="Sort">
                Sort: {sortOptions.find((o) => o.value === activeSort)?.label || 'Newest'}
              </SelectValue>
            </SelectTrigger>
            <SelectContent className="min-w-36 overflow-hidden rounded-[18px] border border-black/10 bg-white p-1.5 text-gray-900 shadow-2xl backdrop-blur-xl dark:border-white/10 dark:bg-[#18181b] dark:text-white">
              {sortOptions.map((opt) => {
                const isSelected = activeSort === opt.value;
                return (
                  <SelectItem
                    key={opt.value}
                    value={opt.value}
                    className={`cursor-pointer rounded-[10px] px-3 py-2 text-xs font-medium transition-all outline-none ${
                      isSelected
                        ? 'bg-gradient-to-r! from-[#02C8C4]! to-[#5867EB]! text-white! font-semibold shadow-xs focus:bg-gradient-to-r! focus:from-[#02C8C4]! focus:to-[#5867EB]! focus:text-white!'
                        : 'text-gray-700! hover:bg-gray-100! hover:text-gray-900! dark:text-white/80! dark:hover:bg-white/10! dark:hover:text-white! focus:bg-gray-100! dark:focus:bg-white/10! focus:text-gray-900! dark:focus:text-white!'
                    }`}
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span>{opt.label}</span>
                      {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-white" />}
                    </div>
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        </div>
      </div>
      )}

      {/* Ads Grid */}
      <div
        ref={gridContainerRef}
        className={`min-h-0 flex-1 overflow-y-auto ${isAdStudioLibrary ? 'ad-library-grid-scroll pt-[4px] sm:pt-[6px]' : 'brandiq-competitors-grid-scroll'} pb-6`}
      >
        {(loading || status === null) && ads.length === 0 ? (
          <Masonry
            breakpointCols={masonryBreakpoints}
            className="my-masonry-grid outline-none"
            columnClassName="my-masonry-grid_column"
          >
            {Array.from({ length: 15 }).map((_, index) => (
              <div key={index} className="mb-2">
                <CompetitorAdCardLoader index={index} />
              </div>
            ))}
          </Masonry>
        ) : (
          <>
            <Masonry
              breakpointCols={masonryBreakpoints}
              className="my-masonry-grid outline-none"
              columnClassName="my-masonry-grid_column"
            >
              {ads.map((ad, index) => (
                <div key={ad.adId || index} className="mb-2">
                  <CompetitorAdCard ad={ad} onClick={() => handleAdClick(ad)} />
                </div>
              ))}
            </Masonry>

            {/* Infinite scroll loader */}
            {loadingMore && (
              <div className="flex items-center justify-center py-6">
                <Loader className="h-8 w-8 animate-spin text-[#5867EB]" />
              </div>
            )}

            {/* FAILED state (inline — filter bar stays visible) */}
            {status === 'FAILED' && !loading && ads.length === 0 && (
              <div className="flex h-[50vh] flex-col items-center justify-center">
                <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-red-500/10">
                  <AlertCircle className="h-8 w-8 text-red-400" />
                </div>
                <h3 className="mb-2 text-lg font-medium text-gray-900 dark:text-white">Discovery failed</h3>
                <p className="mb-6 max-w-md text-center text-sm text-gray-500 dark:text-white/50">
                  We couldn't fetch competitor ads for this brand. This might be a temporary issue.
                </p>
                <button
                  onClick={handleRefresh}
                  disabled={refreshing}
                  className={`flex items-center gap-2 rounded-full ${ADSGPT_GRADIENT} px-6 py-2.5 text-sm font-medium text-white transition-all ${ADSGPT_GRADIENT_HOVER} disabled:opacity-50`}
                >
                  <RefreshCcw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
                  Try Again
                </button>
              </div>
            )}

            {/* Empty state (inline, platform-aware — filter bar stays visible) */}
            {!loading &&
              !loadingMore &&
              !loadMoreFailed &&
              ads.length === 0 &&
              (!hasMore || autoLoadPaused) &&
              status !== 'FAILED' &&
              (status === 'EMPTY' || (status === 'READY' && ads.length === 0)) && (
                <div className="flex h-[50vh] flex-col items-center justify-center">
                  <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-black/5 dark:bg-white/5">
                    <Filter className="h-8 w-8 text-gray-400 dark:text-white/30" />
                  </div>
                  <h3 className="mb-2 text-lg font-medium text-gray-900 dark:text-white">No competitor ads found</h3>
                  <p className="mb-6 max-w-md text-center text-sm text-gray-500 dark:text-white/50">
                    {(isAdStudioLibrary ? effectivePlatforms.length === 0 : activePlatform === 'all')
                      ? "We couldn't find any ads matching your brand's competitors. Try adjusting your filters or refreshing."
                      : isAdStudioLibrary
                        ? `No ads were found for the selected platforms. Try another platform or adjust your filters.`
                        : `No ${platformPills.find((p) => p.key === activePlatform)?.label || ''} ads found for this brand's competitors. Try another platform or adjust your filters.`}
                  </p>
                  <div className="flex items-center gap-3">
                    <button
                      onClick={() => dispatch(setActiveBrandIQTab('myBrands'))}
                      className="flex items-center gap-2 rounded-full border border-black/10 bg-gray-100/50 px-6 py-2.5 text-sm font-medium text-gray-700 transition-all hover:bg-gray-100 hover:text-gray-950 dark:border-white/10 dark:bg-white/5 dark:text-white/80 dark:hover:bg-white/10 dark:hover:text-white"
                    >
                      <ArrowLeft className="h-4 w-4" />
                      Back to My Brands
                    </button>
                    <button
                      onClick={handleRefresh}
                      disabled={refreshing}
                      className={`flex items-center gap-2 rounded-full ${ADSGPT_GRADIENT} px-6 py-2.5 text-sm font-medium text-white transition-all ${ADSGPT_GRADIENT_HOVER} disabled:opacity-50`}
                    >
                      <RefreshCcw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
                      Refresh
                    </button>
                  </div>
                </div>
              )}

            {/* Auto-loading stopped — let the user continue */}
            {autoLoadPaused &&
              hasMore &&
              !loading &&
              !loadingMore &&
              (status === 'READY' || status === 'EMPTY') && (
                <div className="flex flex-col items-center gap-3 py-6">
                  {loadMoreFailed && (
                    <p role="alert" className="text-sm text-gray-500 dark:text-white/50">
                      We couldn't load more ads.
                    </p>
                  )}
                  <button
                    type="button"
                    onClick={handleLoadMore}
                    className={`flex items-center gap-2 rounded-full ${ADSGPT_GRADIENT} px-6 py-2.5 text-sm font-medium text-white transition-all ${ADSGPT_GRADIENT_HOVER}`}
                  >
                    <RefreshCcw className="h-4 w-4" />
                    {loadMoreFailed ? 'Retry' : 'Load more'}
                  </button>
                </div>
              )}

            {/* End of results message */}
            {!hasMore && ads.length > 0 && (
              <div className="py-6 text-center text-sm text-gray-400 dark:text-white/30">You've reached the end</div>
            )}

            {/* Infinite scroll sentinel */}
            <div ref={sentinelRef} className="h-2.5 shrink-0" />
          </>
        )}
      </div>

      {/* Lightbox */}
      <AnimatePresence>
        {lightboxOpen && selectedAd && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 backdrop-blur-sm"
            onClick={() => setLightboxOpen(false)}
          >
            <motion.div
              initial={{ scale: 0.9 }}
              animate={{ scale: 1 }}
              exit={{ scale: 0.9 }}
              className="relative max-h-[90vh] max-w-[90vw] overflow-hidden rounded-xl"
              onClick={(e) => e.stopPropagation()}
            >
              {selectedAd.adType === 'VIDEO' && selectedAd.videoUrl ? (
                <video
                  src={selectedAd.videoUrl}
                  poster={selectedAd.thumbnailUrl}
                  controls
                  autoPlay
                  className="max-h-[80vh] max-w-full object-contain"
                />
              ) : (
                <img
                  src={selectedAd.thumbnailUrl || selectedAd.creativeUrl || ''}
                  alt={selectedAd.adTitle || 'Ad'}
                  className="max-h-[80vh] max-w-full object-contain"
                />
              )}
              {/* Bottom text overlay removed — clean image view */}
              <button
                onClick={() => setLightboxOpen(false)}
                className="absolute top-4 right-4 flex h-8 w-8 items-center justify-center rounded-full bg-black/50 text-white backdrop-blur-sm"
              >
                <X className="h-4 w-4" />
              </button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default CompetitorsHome;
