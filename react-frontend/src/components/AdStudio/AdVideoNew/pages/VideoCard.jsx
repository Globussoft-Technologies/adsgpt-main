import { useEffect, useRef, useState } from 'react';
import {
  Download,
  Info,
  Heart,
  Pause,
  Play,
  Maximize,
  Volume2,
  VolumeX,
  RefreshCw,
  Edit,
  Crown,
  ChevronLeft,
  ChevronRight,
  Megaphone,
} from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import CreativeGeneratingLoader from '../../AdCreatives/CreativeChat/Loader/CreativeGeneratingLoader';
import CustomVideoPlayer from '../../AdVideo/AdVideoChats/CustomVideoPlayer';
import {
  copyAvatarVideo,
  downloadMediaFromUrl,
  selectAiAdsVersionAction,
} from '@/store/actions/adVideoNew/Advideoactions';
import { useDispatch, useSelector } from 'react-redux';
import emitter from '@/utils/eventEmitter';
import {
  setActivePage,
  setRecreateInputs,
  setImageAndScript,
  setAvatarStep,
  setCloneStep,
  setAIAdsStep,
  setAiAdsSceneData,
  setAiAdsSceneLoading,
  setAiAdsPrefillInputs,
  setAiAdsPreviewVersion,
  setAiAdsVersion,
} from '@/store/reducers/adStudio/adVideoNewSlice';
import { setActiveAdStudioTab } from '@/store/reducers/adStudio/adStudioTabsSlice';
import RegenerateVoiceModal from './RegenerateVoiceModal';
import VideoVersionControls from './VideoVersionControls';

const S3_BASE_URL = import.meta.env.VITE_S3_BASE_URL;
const SIGNUP_URL = import.meta.env.VITE_SIGNUP_URL;

// The backend sets this when a job starts; anything above it is a real report.
const INITIAL_PROGRESS = 10;
// How far the bar may creep ahead of the last real percentage between reports.
const PROGRESS_CREEP_LIMIT = 3;

// "9:16" / "16:9" / "1:1" -> CSS aspect-ratio value, so a card keeps its final shape
// while the video loads instead of jumping when its size arrives.
const toCssAspectRatio = (value) => {
  const match = String(value || '').match(/^(\d+(?:\.\d+)?)\s*[:/x]\s*(\d+(?:\.\d+)?)$/i);
  return match && Number(match[1]) > 0 && Number(match[2]) > 0 ? `${match[1]} / ${match[2]}` : undefined;
};

const resolveVideoUrl = (url) => {
  if (!url || typeof url !== 'string') return '';
  if (/^(https?:)?\/\//i.test(url) || url.startsWith('blob:') || url.startsWith('data:')) {
    return url;
  }
  const baseUrl = String(S3_BASE_URL || '').replace(/\/$/, '');
  return baseUrl ? `${baseUrl}/${url.replace(/^\/+/, '')}` : url;
};

// Post Ad nav (Megaphone) visibility. Flip to false to hide the
// "Post as ad" trigger on MySpace cards.
const SHOW_POST_AD_NAV = true;

export default function VideoCard({
  item,
  isSelected,
  onSelect,
  videoIndex,
  fullscreenIndex,
  onFullscreenChange,
  totalVideos,
  getVideoAt,
  hasMore,
  onFetchMore,
  isMuted,
  volume,
  onAudioSettingsChange,
  isPlaybackActive,
  onPlaybackStart,
  onOpenPostAdModal,
}) {
  const videoRef = useRef();
  const pendingPlayRef = useRef(false);
  const [videoLoaded, setVideoLoaded] = useState(false);
  const [manuallyPaused, setManuallyPaused] = useState(false);
  const [showOverlay, setShowOverlay] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const videoStatus = item?.results?.[0]?.videoStatus;
  const model = item?.inputs?.model || item?.model || '';
  // console.log("model",model)
  const isSeedanceModel =
    typeof model === 'string' &&
    (model.toLowerCase().includes('seedance') ||
      ['seedance_v1', 'seedance_v2', 'seedance_fast', 'seedance-2.5', 'seedance_2.5'].includes(
        model.toLowerCase()
      ));

  /* ── Onboarding output has no Recreate ────────────────────────────────────
     Both kinds of onboarding clip: `storyboard` (rendered from a concept this
     app never wrote) and `template_recreate` (rebuilt from a template the user
     picked there). Recreate re-opens the editor that MADE a generation,
     pre-filled — and nothing here can do that for either: the concept, the
     template and the product image all live on the onboarding session, not on
     this row. The button would open an empty editor.
     Hidden in ONE place per card and that covers fullscreen too, because
     fullscreen is the native API on the same container — the same hover bar. */
  const isOnboardingOutput =
    item?.inputs?.type === 'storyboard' || item?.inputs?.type === 'template_recreate';

  const isCloneModel = item?.inputs?.type === 'clone';
  const isAiAds = item?.inputs?.type === 'ai_ads';
  const rawError = item?.sceneError || item?.results?.[0]?.error || item?.error || '';

  const isFaceOrPersonError =
    typeof rawError === 'string' &&
    /(?:human face was detected|InputImageSensitiveContentDetected|contain real person|no people, hands, or faces)/i.test(
      rawError
    );

  const errorMessage = isFaceOrPersonError
    ? 'Your product image may contain a person or face. Please upload a product-only image and try again.'
    : isAiAds && item?.sceneError
      ? item.sceneError
      : (isAiAds || isCloneModel || isSeedanceModel) && item?.results?.[0]?.error
        ? item.results[0].error
        : videoStatus === 529
          ? 'This model is currently experiencing high demand ⏳. These spikes are usually temporary. Please try again in a little while. Note: Your credits were not deducted.'
          : videoStatus === 500
            ? 'The model was unable to generate the video. Please try again. Note: Your credits were not deducted.'
            : videoStatus === 400
              ? 'This video request was restricted for safety compliance. Please revise your input and try again. Note: Your credits were not deducted.'
              : 'An error occurred during video generation.';
  // const errorMessage = 'Model was unable to generate video.';
  const overlayTimeout = useRef(null);
  const [showInfo, setShowInfo] = useState(false);
  const infoTimeout = useRef(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const containerRef = useRef(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [activeNavIndex, setActiveNavIndex] = useState(videoIndex);
  const primaryVideoUrl = item?.results?.[0]?.url || item?.cleanVideoUrl || '';
  const [activeVideoUrl, setActiveVideoUrl] = useState(primaryVideoUrl);
  const activeVideoSrc = resolveVideoUrl(activeVideoUrl || primaryVideoUrl);
  // preload="metadata" alone does not fetch the first frame, so `loadeddata` may not
  // fire until the user scrolls and the card stays blank. The #t fragment makes the
  // browser load the first frame up front. It is a client-side hint: never sent to the server.
  const playerSrc =
    activeVideoSrc && !activeVideoSrc.startsWith('blob:') && !activeVideoSrc.startsWith('data:') && !activeVideoSrc.includes('#')
      ? `${activeVideoSrc}#t=0.001`
      : activeVideoSrc;
  const [showControls, setShowControls] = useState(false);
  // Progress shown on a generating card.
  // 1. When the generation service has reported a real percentage (item.promptPercentage
  //    above the starting value) that value is shown exactly, creeping at most
  //    PROGRESS_CREEP_LIMIT ahead of it between reports.
  // 2. Until then the backend only holds the starting value, so the card shows its own
  //    estimate. The estimate is saved per video and restored after a refresh, and it
  //    never moves backwards.
  const serverProgress =
    typeof item?.promptPercentage === 'number' && item.promptPercentage > INITIAL_PROGRESS
      ? item.promptPercentage
      : 0;
  const serverProgressRef = useRef(serverProgress);
  serverProgressRef.current = serverProgress;
  const progressKey = item?._id ? `video_progress_${item._id}` : '';
  const [smoothProgress, setSmoothProgress] = useState(() => {
    if (item?.status === 'completed') return 100;
    if (serverProgress > 0) return serverProgress;
    let stored = 0;
    if (progressKey && item?.status === 'processing') {
      try {
        stored = Number(localStorage.getItem(progressKey));
      } catch (err) {
        void err;
      }
    }
    return Number.isFinite(stored) && stored > INITIAL_PROGRESS && stored < 95
      ? stored
      : INITIAL_PROGRESS;
  });

  useEffect(() => {
    if (item?.status === 'completed') {
      setSmoothProgress(100);
      return;
    }
    if (serverProgress > 0) setSmoothProgress(serverProgress);
  }, [serverProgress, item?._id, item?.status]);

  useEffect(() => {
    if (item?.status !== 'processing') {
      if (progressKey) {
        try {
          localStorage.removeItem(progressKey);
        } catch (err) {
          void err;
        }
      }
      return;
    }

    const interval = setInterval(() => {
      setSmoothProgress((prev) => {
        const real = serverProgressRef.current;
        let next = prev;
        if (real > 0) {
          const ceiling = Math.min(95, real + PROGRESS_CREEP_LIMIT);
          if (prev < ceiling) next = Math.min(ceiling, Math.round((prev + 0.3) * 10) / 10);
        } else if (prev < 95) {
          const increment = prev < 30 ? 2 : prev < 60 ? 1.5 : prev < 85 ? 0.8 : 0.3;
          next = Math.min(95, Math.round((prev + increment) * 10) / 10);
        }
        if (next !== prev && progressKey) {
          try {
            localStorage.setItem(progressKey, String(next));
          } catch (err) {
            void err;
          }
        }
        return next;
      });
    }, 1200);

    return () => clearInterval(interval);
  }, [item?.status, progressKey]);

  useEffect(() => {
    const url = item?.results?.[0]?.url || item?.cleanVideoUrl || '';
    if (url && !activeVideoUrl) {
      setActiveVideoUrl(url);
    }
  }, [item?.results?.[0]?.url, item?.cleanVideoUrl, activeVideoUrl]);

  useEffect(() => {
    setVideoLoaded(false);
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
  }, [activeVideoSrc]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = isMuted;
    video.volume = volume;
  }, [activeVideoSrc, isMuted, volume]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || isPlaybackActive || video.paused) return;

    video.pause();
    setIsPlaying(false);
  }, [isPlaybackActive]);

  useEffect(() => {
    if (isAiAds || !primaryVideoUrl) return;
    setActiveVideoUrl((current) => (current === primaryVideoUrl ? current : primaryVideoUrl));
  }, [isAiAds, primaryVideoUrl]);

  const dispatch = useDispatch();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { userData } = useSelector((state) => state.socket);
  const hasPlan8 = Object.keys(userData?.userSubscriptionType || {}).includes('8');

  // ── AI Ads version switching (voice regenerate) ──────────────────────────
  const committedVersion = typeof item?.version === 'number' ? item.version : 0;
  const shownVersion = item?.previewVersion ?? committedVersion;
  const shownResult = item?.results?.[shownVersion] || item?.results?.[0];
  const isVoiceSupported = item?.supported_voice !== false;
  const canEditAiAdsVoice = isAiAds && item?.status === 'completed' && isVoiceSupported;
  const isVoiceMissing = canEditAiAdsVoice && (shownResult?.videoStatus === 429 || item?.videoStatus === 429);
  // Idempotent for server results (which keep waterMarkUrl); correct for the
  // socket-appended version (raw url).
  const pickUrl = (r) => (hasPlan8 ? r?.waterMarkUrl || r?.url || item?.cleanVideoUrl : r?.url || item?.cleanVideoUrl);
  const [regenOpen, setRegenOpen] = useState(false);

  // Point the player at the shown version's URL when it changes.
  useEffect(() => {
    if (!canEditAiAdsVoice) return;
    const u = pickUrl(item?.results?.[shownVersion]);
    if (u) setActiveVideoUrl(u);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canEditAiAdsVoice, shownVersion, item?.results, hasPlan8]);

  const handlePreviewVersion = (idx) =>
    dispatch(setAiAdsPreviewVersion({ sessionId: item._id, previewVersion: idx }));
  const handleRevertVersion = () =>
    dispatch(setAiAdsPreviewVersion({ sessionId: item._id, previewVersion: null }));

  // Previewing a freshly regenerated version is a look, not a commit — the
  // pointer only moves on "Keep this one". previewVersion lives in Redux, so
  // without this it outlives the card: regenerate, navigate to My Space, and
  // the grid keeps playing a version the user never applied. Drop the preview
  // when the card goes away so anywhere else in the app shows the committed
  // version; the regen is still there under the Version dropdown.
  const pendingPreviewRef = useRef(null);
  useEffect(() => {
    pendingPreviewRef.current =
      item?.previewVersion != null ? { sessionId: item?._id, previewVersion: item.previewVersion } : null;
  }, [item?._id, item?.previewVersion]);
  useEffect(
    () => () => {
      const pending = pendingPreviewRef.current;
      if (pending?.sessionId) {
        dispatch(setAiAdsPreviewVersion({ sessionId: pending.sessionId, previewVersion: null }));
      }
    },
    [dispatch],
  );
  const handleKeepVersion = async (idx) => {
    try {
      await dispatch(selectAiAdsVersionAction(item._id, idx));
      dispatch(setAiAdsVersion({ sessionId: item._id, version: idx }));
    } catch {
      /* error already toasted by the thunk */
    }
  };
  // Prefer the shown version's stamped voice; fall back to the frozen original
  // inputs so legacy videos (generated before per-version aiAds existed) still
  // carry a valid voice for translate/rewrite.
  const currentVoiceForModal = {
    provider: shownResult?.aiAds?.voiceProvider || item?.inputs?.voiceProvider,
    voiceId: shownResult?.aiAds?.voiceId || item?.inputs?.voiceId,
    voiceName: shownResult?.aiAds?.voiceName || item?.inputs?.voiceName,
    language: shownResult?.aiAds?.language || item?.inputs?.voiceFilters?.language,
  };
  const currentScenesForModal =
    shownResult?.aiAds?.scenes?.length > 0
      ? shownResult.aiAds.scenes
      : item?.scenes || [];
  const currentScriptLanguageForModal =
    shownResult?.aiAds?.language ||
    shownResult?.aiAds?.translateLang ||
    item?.inputs?.voiceFilters?.language ||
    '';

  const isThisFullscreen = isFullscreen && (fullscreenIndex === videoIndex || fullscreenIndex === activeNavIndex);

  useEffect(() => {
    const handleFullscreenChange = () => {
      const active = !!(
        document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.mozFullScreenElement ||
        document.msFullscreenElement
      );
      setIsFullscreen(active);
      if (!active) {
        onFullscreenChange?.(null);
        setActiveNavIndex(videoIndex);
      }
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    document.addEventListener('mozfullscreenchange', handleFullscreenChange);
    document.addEventListener('MSFullscreenChange', handleFullscreenChange);

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
      document.removeEventListener('mozfullscreenchange', handleFullscreenChange);
      document.removeEventListener('MSFullscreenChange', handleFullscreenChange);
    };
  }, [videoIndex, onFullscreenChange]);

  // Show controls on activity in fullscreen; auto-hide after idle.
  useEffect(() => {
    if (!isThisFullscreen) {
      setShowControls(false);
      return;
    }
    let hideTimeout;
    const handleActivity = () => {
      setShowControls(true);
      clearTimeout(hideTimeout);
      hideTimeout = setTimeout(() => setShowControls(false), 2500);
    };
    window.addEventListener('mousemove', handleActivity);
    window.addEventListener('click', handleActivity);
    window.addEventListener('touchstart', handleActivity);
    handleActivity();
    return () => {
      window.removeEventListener('mousemove', handleActivity);
      window.removeEventListener('click', handleActivity);
      window.removeEventListener('touchstart', handleActivity);
      clearTimeout(hideTimeout);
    };
  }, [isThisFullscreen]);

  const showOverlayTemporarily = () => {
    setShowOverlay(true);

    clearTimeout(overlayTimeout.current);

    overlayTimeout.current = setTimeout(() => {
      setShowOverlay(false);
    }, 1500);
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;

    if (video.paused) {
      video.play();
      setIsPlaying(true);
      setManuallyPaused(false);
    } else {
      video.pause();
      setIsPlaying(false);
      setManuallyPaused(true);
    }

    showOverlayTemporarily();
  };

  const handleHoverPlay = () => {
    const video = videoRef.current;
    if (!video || manuallyPaused) return;

    video.play();
    setIsPlaying(true);
  };

  const handleHoverPause = () => {
    const video = videoRef.current;
    if (!video || manuallyPaused || isFullscreen) return;

    video.pause();
    setIsPlaying(false);
  };

  const toggleMute = (e) => {
    e.stopPropagation();
    const nextMuted = !isMuted;
    onAudioSettingsChange({
      isMuted: nextMuted,
      volume: !nextMuted && volume === 0 ? 0.5 : volume,
    });
  };

  const handleVolumeChange = (e) => {
    e.stopPropagation();
    const newVolume = parseFloat(e.target.value);
    onAudioSettingsChange({
      isMuted: newVolume === 0,
      volume: newVolume,
    });
  };

  const handleFullscreen = (e) => {
    e.stopPropagation();
    const container = containerRef.current;
    if (!container) return;

    if (!document.fullscreenElement) {
      onFullscreenChange?.(videoIndex);
      setActiveNavIndex(videoIndex);
      if (container.requestFullscreen) {
        container.requestFullscreen();
      } else if (container.webkitRequestFullscreen) {
        container.webkitRequestFullscreen();
      } else if (container.msRequestFullscreen) {
        container.msRequestFullscreen();
      }
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen();
      }
    }
  };

  const findCompletedIndex = (from, direction) => {
    let i = from + direction;
    while (i >= 0 && i < totalVideos) {
      const v = getVideoAt?.(i);
      if (v?.status === 'completed' && v?.results?.[0]?.url) return i;
      i += direction;
    }
    return -1;
  };

  const navigateTo = (targetIndex, videoOverride) => {
    const targetVideo = videoOverride ?? getVideoAt?.(targetIndex);
    if (!targetVideo) return;
    const newUrl = targetVideo.results[0].url;
    setActiveNavIndex(targetIndex);
    setActiveVideoUrl(newUrl);
    onFullscreenChange?.(targetIndex);
    const video = videoRef.current;
    if (video) {
      pendingPlayRef.current = true;
      setCurrentTime(0);
      setDuration(0);
    }
  };

  const handleNavPrev = (e) => {
    e.stopPropagation();
    const target = findCompletedIndex(activeNavIndex, -1);
    if (target === -1) return;
    navigateTo(target);
  };

  const handleNavNext = async (e) => {
    e.stopPropagation();
    let target = findCompletedIndex(activeNavIndex, 1);
    let videoOverride = null;
    if (target === -1 && hasMore) {
      const fetched = await onFetchMore?.();
      if (fetched?.length) {
        for (let i = 0; i < fetched.length; i++) {
          const v = fetched[i];
          if (v?.status === 'completed' && v?.results?.[0]?.url) {
            target = totalVideos + i;
            videoOverride = v;
            break;
          }
        }
      }
    }
    if (target === -1) return;
    navigateTo(target, videoOverride);
  };

  const hasPrev = isThisFullscreen && findCompletedIndex(activeNavIndex, -1) !== -1;
  const hasNext = isThisFullscreen && (findCompletedIndex(activeNavIndex, 1) !== -1 || hasMore);

  const handleTimeUpdate = () => {
    if (videoRef.current) {
      setCurrentTime(videoRef.current.currentTime);
    }
  };

  const handleLoadedMetadata = () => {
    if (videoRef.current) {
      setDuration(videoRef.current.duration);
    }
  };

  const handleSeek = (e) => {
    const time = parseFloat(e.target.value);
    if (videoRef.current) {
      videoRef.current.currentTime = time;
      setCurrentTime(time);
    }
  };

  const formatTime = (time) => {
    if (isNaN(time)) return '0:00';
    const minutes = Math.floor(time / 60);
    const seconds = Math.floor(time % 60);
    return `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
  };

  const handleInfoEnter = () => {
    clearTimeout(infoTimeout.current);
    setShowInfo(true);
  };

  const handleInfoLeave = () => {
    infoTimeout.current = setTimeout(() => {
      setShowInfo(false);
    }, 150);
  };

  const formatInfoValue = (value, label = '') => {
    if (value === true) return 'On';
    if (value === false) return 'Off';
    if (value === null || value === undefined || String(value).trim() === '' || String(value).trim() === '-') return null;
    const str = String(value).trim();
    if (String(label).toLowerCase() === 'type') {
      const lower = str.toLowerCase();
      if (
        lower === 'clone_your_ad' ||
        lower === 'clone-ad' ||
        lower === 'clone_ad' ||
        lower === 'clone_video' ||
        lower === 'clone your ad'
      ) {
        return 'Recreate Ad';
      }
      if (lower === 'ai_ads' || lower === 'ai-ads') return 'AI Ads';
      if (lower === 'broll' || lower === 'b-roll') return 'Product B-rolls';
      if (lower === 'ugc') return 'UGC Ads';
      if (lower === 'avatar') return 'AI Avatar Ads';
      if (lower === 'clone') return 'Clone Yourself';
    }
    return str
      .replace(/_/g, ' ')
      .replace(/\b\w/g, (char) => char.toUpperCase());
  };

  const InfoRow = ({ label, value, className = '' }) => {
    const formatted = formatInfoValue(value, label);
    if (!formatted) return null;
    return (
      <p className={className}>
        <span className="text-gray-400">{label}:</span> {formatted}
      </p>
    );
  };

  const aiAdsInfo = (() => {
    const inputs = item?.inputs || {};
    const voice = inputs.voice || {};
    const filters = inputs.voiceFilters || {};
    const versionAiAds = shownResult?.aiAds || {};
    return {
      voiceModel: versionAiAds.voiceProvider || voice.provider || inputs.voiceProvider,
      language:
        versionAiAds.language ||
        voice.languageLabel ||
        filters.languageLabel ||
        voice.language ||
        filters.language ||
        inputs.language,
      gender: voice.gender || filters.gender,
      accent: voice.accent || filters.accent,
      age: voice.age || filters.age,
      voice: versionAiAds.voiceName || voice.voiceName || inputs.voiceName || voice.voiceId || inputs.voiceId,
      captionsEnabled: inputs.captionsEnabled ?? inputs.captions ?? inputs.captionEnabled,
      name: inputs.name || inputs.brandName || inputs.productName,
    };
  })();

  const InfoTooltip = () => (
    <div className="absolute top-3 right-3 z-50 flex items-center gap-2 opacity-0 transition-opacity duration-300 group-hover:opacity-100">
      {item?.status === 'completed' && hasPlan8 && (
        <button
          className="flex items-center gap-2 rounded-full border border-white/40 px-4 py-1.5 text-[10px] font-medium text-white shadow-lg backdrop-blur-md transition-all hover:scale-105 active:scale-95 sm:text-xs"
          style={{
            background:
              'linear-gradient(90deg, rgba(235,225,190,0.35) 0%, rgba(215,190,245,0.35) 100%)',
            backdropFilter: 'blur(14px)',
            boxShadow: '0 1px 4px rgba(0,0,0,0.06)',
            border: '1px solid rgba(255,255,255,0.35)',
          }}
          onClick={(e) => {
            e.stopPropagation();
            window.open(SIGNUP_URL, '_blank');
          }}
          title="Upgrade to Unlock HD & Remove Watermark"
        >
          <Crown size={12} className="text-[#f8efc8]" fill="currentColor" />
          <span className="tracking-wide whitespace-nowrap">Unlock HD & Remove Watermark</span>
        </button>
      )}

      <div className="relative" onMouseEnter={handleInfoEnter} onMouseLeave={handleInfoLeave}>
        <button
          type="button"
          className={`rounded-full p-2 text-gray-500 backdrop-blur hover:bg-black/10 dark:text-white dark:hover:bg-black/60 ${showInfo ? 'bg-black/10 dark:bg-black/60' : ''}`}
        >
          <Info size={18} />
        </button>

        {showInfo && (
          <>
            <div className="absolute top-full right-0 h-2 w-full" />
            <div className="absolute top-[calc(100%+0.25rem)] right-0 z-50 w-56 rounded-xl border border-black/10 bg-white/95 p-3 text-xs text-gray-900 shadow-xl backdrop-blur-md dark:border-white/10 dark:bg-black/90 dark:text-white">
              <InfoRow label="Type" value={isAiAds ? 'AI Ads' : item?.inputs?.type} />
              <InfoRow label="Model" value={item?.inputs?.model} />
              <InfoRow
                label={isAiAds ? 'Name' : 'Product'}
                value={isAiAds ? aiAdsInfo.name : (item?.inputs?.productBrandName || item?.inputs?.brandName || item?.inputs?.productName)}
              />
              <InfoRow label="Duration" value={item?.inputs?.duration || (item?.inputs?.targetDurationSeconds ? `${item.inputs.targetDurationSeconds}s` : null)} />
              <InfoRow label="Aspect" value={item?.inputs?.aspectRatio} />

              {isAiAds && (
                <>
                  <InfoRow label="Category" value={item?.inputs?.category} />
                  <InfoRow label="CTA" value={item?.inputs?.ctaType} />
                </>
              )}

              {(item?.createdAt || item?.updatedAt) && (
                <div className="mt-2 border-t border-gray-100 pt-1.5 dark:border-white/10">
                  <p className="text-[11px] text-gray-500 dark:text-gray-400">
                    <span className="font-semibold text-gray-400 dark:text-gray-500">Date:</span>{' '}
                    {new Date(item.createdAt || item.updatedAt).toLocaleString('en-IN', {
                      timeZone: 'Asia/Kolkata',
                      hour: '2-digit',
                      minute: '2-digit',
                      hour12: true,
                      day: '2-digit',
                      month: 'short',
                      year: 'numeric',
                    })}
                  </p>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );

  const isCopyingAvatarRef = useRef(false);

  const handleRecreate = async (e) => {
    e.stopPropagation();

    const rawType = item?.inputs?.type || item?.type || '';
    const typeLower = String(rawType).toLowerCase().trim();

    const isRecreateAd =
      typeLower === 'clone_your_ad' ||
      typeLower === 'clone-ad' ||
      typeLower === 'clone_ad' ||
      typeLower === 'clone_video' ||
      typeLower === 'clone your ad' ||
      typeLower === 'recreate_ad' ||
      typeLower === 'recreate ad' ||
      typeLower === 'recreate-ad' ||
      Boolean(item?.inputs?.sourceVideoUrl || item?.inputs?.galleryVideoUrl || item?.identification);

    let targetPage = 'b-roll';
    let type = rawType || 'broll';

    if (isRecreateAd) {
      targetPage = 'clone-ad';
      type = 'clone_your_ad';
    } else if (typeLower === 'ugc') {
      targetPage = 'ugc';
      type = 'ugc';
    } else if (typeLower === 'avatar') {
      targetPage = 'avatar';
      type = 'avatar';
    } else if (typeLower === 'clone') {
      targetPage = 'clone';
      type = 'clone';
    } else if (typeLower === 'ai_ads' || typeLower === 'ai-ads') {
      targetPage = 'ai-ads';
      type = 'ai_ads';
    } else if (typeLower === 'broll' || typeLower === 'b-roll') {
      targetPage = 'b-roll';
      type = 'broll';
    }

    dispatch(setActiveAdStudioTab('adVideoNew'));

    if (type === 'ai_ads') {
      if (item.scenes?.length > 0) {
        dispatch(setAiAdsSceneData({ _id: item._id, scenes: item.scenes, inputs: item.inputs }));
      } else if (item.status === 'failed') {
        dispatch(setAiAdsSceneData({
          _id: item._id,
          scenes: [],
          totalSegments: item.totalSegments || 4,
          totalDuration: item.totalDuration,
          status: item.status,
          sceneError: item.sceneError,
          inputs: item.inputs,
        }));
      }
      dispatch(setAIAdsStep('details'));
      dispatch(setActivePage(targetPage));
      dispatch(setAiAdsPrefillInputs(item.inputs));
      navigate(`/adstudio?page=${targetPage}`);
      return;
    }

    const recreatePayload = {
      ...(item?.inputs || {}),
      _id: item?._id,
      sessionId: item?._id,
      identification: item?.identification,
      type: type,
    };

    // AI Avatar: open the script step on a hidden copy of this video (its image and
    // script already filled in) so editing/generating never overwrites the original.
    // Records without a saved image/script (409) fall back to the config form.
    let avatarStep = 'config';
    if (type === 'avatar') {
      if (isCopyingAvatarRef.current) return;
      isCopyingAvatarRef.current = true;
      try {
        recreatePayload.copyId = await dispatch(copyAvatarVideo(item._id));
        avatarStep = 'script';
      } catch (err) {
        if (err?.response?.status !== 409) {
          isCopyingAvatarRef.current = false;
          return;
        }
      }
      isCopyingAvatarRef.current = false;
    }

    dispatch(setRecreateInputs(recreatePayload));
    dispatch(setActivePage(targetPage));
    if (type === 'avatar') {
      dispatch(setAvatarStep(avatarStep));
    }
    navigate(`/adstudio?page=${targetPage}`);
    setTimeout(() => emitter.emit('recreate-video', recreatePayload), 100);
  };

  // Hide the card entirely while a clone/avatar job is still generating its
  // script/image (status pending, nothing generated yet, nothing failed).
  // Once the script + image finish, the RESUME card shows; failures still show
  // the error state below.
  const isCloneOrAvatar = item?.inputs?.type === 'clone' || item?.inputs?.type === 'avatar';
  const isStillGeneratingScriptOrImage =
    isCloneOrAvatar &&
    item?.status === 'pending' &&
    item?.generatedImage !== 'failed' &&
    item?.generatedScript !== 'failed' &&
    (!item?.generatedImage || !item?.generatedScript);
  if (isStillGeneratingScriptOrImage) return null;

  return (
    <div
      className={`my-space-media-card group relative min-h-[250px] overflow-hidden rounded-2xl bg-gray-200 dark:bg-[#1f1f1f] ${
        canEditAiAdsVoice ? 'flex flex-col' : ''
      }`}
    >
      <InfoTooltip />

      {/* Selection Checkbox */}
      {item?.status === 'completed' && (
        <div
          className={`absolute top-3 left-3 z-40 transition-opacity duration-300 ${
            isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
          onClick={(e) => {
            e.stopPropagation();
            onSelect();
          }}
        >
          <div
            className={`flex h-6 w-6 cursor-pointer items-center justify-center rounded-md border-2 transition-all ${
              isSelected
                ? 'border-blue-600 bg-blue-600'
                : 'border-gray-400 bg-white hover:border-gray-600 dark:border-white/40 dark:bg-black/40 dark:hover:border-white'
            }`}
          >
            {isSelected && (
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="4"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="text-white"
              >
                <polyline points="20 6 9 17 4 12" />
              </svg>
            )}
          </div>
        </div>
      )}

      {item?.status === 'processing' ? (
        <>
          <CreativeGeneratingLoader />

          <div className="absolute bottom-4 left-1/2 flex w-36 -translate-x-1/2 transform flex-col items-center justify-center gap-1.5">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/15 shadow-xs dark:bg-white/25">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[#02C8C4] to-[#5867EB] transition-all duration-300 dark:from-[#15DCFF] dark:to-[#6b72f8]"
                style={{ width: `${Math.round(smoothProgress)}%` }}
              />
            </div>
            <p className="text-xs font-semibold whitespace-nowrap text-gray-900 dark:text-white">
              {Math.round(smoothProgress)}%
            </p>
          </div>
        </>
      ) : item?.inputs?.type === 'avatar' &&
        item?.status === 'pending' &&
        item?.generatedImage !== 'failed' &&
        item?.generatedScript !== 'failed' ? (
        <div className="relative h-full w-full bg-black">
          <img
            src={
              item.generatedImage.startsWith('http')
                ? item.generatedImage
                : `${S3_BASE_URL}${item.generatedImage}`
            }
            alt="Generated Avatar"
            className="h-full w-full object-cover opacity-60"
          />
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-black/20 backdrop-blur-[2px]">
            <div className="flex flex-col items-center gap-2">
              <span className="rounded-full border border-yellow-500/30 bg-yellow-500/20 px-3 py-1 text-[10px] font-semibold tracking-wide text-yellow-500 uppercase backdrop-blur-md">
                Pending
              </span>
              <p className="text-[11px] font-medium text-white/80">Generation Incomplete</p>
            </div>
            <button
              onClick={(e) => {
                // console.log(item._id);
                e.stopPropagation();
                setSearchParams({ id: item._id }, { replace: true });
                dispatch(setActivePage('avatar'));
                dispatch(setAvatarStep('script'));
              }}
              className="group/resume flex items-center gap-2 rounded-full bg-white px-6 py-2.5 text-xs font-bold text-black transition-all hover:bg-blue-600 hover:text-white"
            >
              <RefreshCw
                size={14}
                className="transition-transform duration-500 group-hover/resume:rotate-180"
              />
              RESUME
            </button>
          </div>
        </div>
      ) : item?.inputs?.type === 'clone' &&
        item?.status === 'pending' &&
        item?.generatedImage !== 'failed' &&
        item?.generatedScript !== 'failed' ? (
        <div className="relative h-full w-full bg-black">
          <img
            src={
              item.generatedImage.startsWith('http')
                ? item.generatedImage
                : `${S3_BASE_URL}${item.generatedImage}`
            }
            alt="Generated Clone"
            className="h-full w-full object-cover opacity-60"
          />
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-black/20 backdrop-blur-[2px]">
            <div className="flex flex-col items-center gap-2">
              <span className="rounded-full border border-yellow-500/30 bg-yellow-500/20 px-3 py-1 text-10 font-semibold tracking-wide text-yellow-500 uppercase backdrop-blur-md">
                Pending
              </span>
              <p className="text-[11px] font-medium text-white/80">Generation Incomplete</p>
            </div>
            <button
              onClick={(e) => {
                e.stopPropagation();
                // Clear any stale clone recreate payload first — otherwise the
                // CloneYourselfPage recreate effect bounces the resume from the
                // generated script back to the config form.
                dispatch(setRecreateInputs(null));
                // Seed the store with the card's already-loaded data so the
                // script step renders the image + script immediately instead of
                // showing loading while CloneYourselfPage re-fetches in the bg.
                dispatch(setImageAndScript(item));
                setSearchParams({ id: item._id }, { replace: true });
                dispatch(setActivePage('clone'));
                dispatch(setCloneStep('script'));
              }}
              className="group/resume flex items-center gap-2 rounded-full bg-white px-6 py-2.5 text-xs font-bold text-black transition-all hover:bg-blue-600 hover:text-white"
            >
              <RefreshCw
                size={14}
                className="transition-transform duration-500 group-hover/resume:rotate-180"
              />
              RESUME
            </button>
          </div>
        </div>
      ) : item?.inputs?.type === 'ai_ads' &&
        item?.status === 'pending' ? (
        <div className="relative h-full w-full bg-black">
          {item?.inputs?.images?.[0] ? (
            <img
              src={item.inputs.images[0]}
              alt="AI Ads Scene"
              className="h-full w-full object-cover opacity-60"
            />
          ) : (
            <div className="h-full w-full bg-[#1a1a1a]" />
          )}
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-black/20 backdrop-blur-[2px]">
            <div className="flex flex-col items-center gap-2">
              <span className="rounded-full border border-yellow-500/30 bg-yellow-500/20 px-3 py-1 text-[10px] font-semibold tracking-wide text-yellow-500 uppercase backdrop-blur-md">
                Pending
              </span>
              <p className="text-[11px] font-medium text-white/80">Generation Incomplete</p>
            </div>
            <button
              onClick={(e) => {
                e.stopPropagation();

                dispatch(setAiAdsPrefillInputs(item.inputs));
                if (item.scenes?.length > 0) {
                  dispatch(setAiAdsSceneData({
                    _id: item._id,
                    scenes: item.scenes,
                    totalSegments: item.totalSegments || item.scenes.length,
                    totalDuration: item.totalDuration,
                    inputs: item.inputs,
                  }));
                  dispatch(setAiAdsSceneLoading(false));
                } else {
                  dispatch(setAiAdsSceneData({
                    _id: item._id,
                    scenes: [],
                    totalSegments: item.totalSegments || 4,
                    totalDuration: item.totalDuration,
                    status: item.status,
                    sceneError: item.sceneError,
                    inputs: item.inputs,
                  }));
                  dispatch(setAiAdsSceneLoading(true));
                }
                dispatch(setAIAdsStep('generation'));
                dispatch(setActivePage('ai-ads'));
                dispatch(setActiveAdStudioTab('adVideoNew'));
                navigate(`/adstudio?page=ai-ads&id=${item._id}`);
              }}
              className="group/resume flex items-center gap-2 rounded-full bg-white px-6 py-2.5 text-xs font-bold text-black transition-all hover:bg-blue-600 hover:text-white"
            >
              <RefreshCw
                size={14}
                className="transition-transform duration-500 group-hover/resume:rotate-180"
              />
              RESUME
            </button>
          </div>
        </div>
      ) : item?.inputs?.type === 'ai_ads' &&
        item?.status === 'failed' ? (
        <div className="relative flex h-full min-h-[250px] flex-col items-center justify-center overflow-hidden bg-black p-4 text-center">
          {item?.inputs?.images?.[0] ? (
            <img
              src={item.inputs.images[0]}
              alt="AI Ads failed generation"
              className="absolute inset-0 h-full w-full object-cover opacity-25"
            />
          ) : (
            <div className="absolute inset-0 bg-[#151515]" />
          )}
          <div className="absolute inset-0 bg-black/45 backdrop-blur-[2px]" />
          <div className="relative z-10 flex max-w-[260px] flex-col items-center gap-3">
            <span className="rounded-full border border-red-400/35 bg-red-500/20 px-3 py-1 text-[10px] font-semibold tracking-wide text-red-200 uppercase backdrop-blur-md">
              Failed
            </span>
            <div>
              <h3 className="text-sm font-semibold text-white">Scene Generation Failed</h3>
              <p className="mt-1 text-[11px] leading-5 text-white/70">{errorMessage}</p>
            </div>
            <button
              onClick={handleRecreate}
              className="group/recreate mt-1 flex items-center gap-2 rounded-full bg-white px-5 py-2 text-xs font-bold text-black transition-all hover:bg-blue-600 hover:text-white active:scale-95"
              title="Recreate AI Ad"
            >
              <RefreshCw
                size={14}
                className="transition-transform duration-500 group-hover/recreate:rotate-180"
              />
              Recreate
            </button>
          </div>
        </div>
      ) : item?.status === 'completed' ? (
        <>
        <div
          ref={containerRef}
          className={`relative w-full bg-black ${canEditAiAdsVoice ? 'shrink-0' : 'h-full'}`}
          style={!videoLoaded ? { aspectRatio: toCssAspectRatio(item?.inputs?.aspectRatio) } : undefined}
        >
          <div
            className={`pointer-events-none absolute inset-0 z-10 bg-gray-200 transition-opacity duration-300 dark:bg-[#1a1a1a] ${
              videoLoaded ? 'opacity-0' : 'animate-pulse opacity-100'
            }`}
          />
          <video
            key={activeVideoSrc}
            ref={videoRef}
            src={playerSrc || undefined}
            className={`w-full cursor-pointer transition-opacity duration-300 ${
              isThisFullscreen
                ? 'h-full object-contain'
                : canEditAiAdsVoice
                  ? 'h-auto min-h-[250px] max-h-[800px] object-cover'
                  : 'h-full max-h-[800px] object-cover'
            } ${videoLoaded ? 'opacity-100' : 'opacity-0'} ${
              !isThisFullscreen ? 'rounded-2xl' : ''
            }`}
            preload="metadata"
            muted={isMuted}
            loop={!isThisFullscreen}
            playsInline
            onLoadedData={() => setVideoLoaded(true)}
            onCanPlay={() => {
              setVideoLoaded(true);
              if (pendingPlayRef.current) {
                pendingPlayRef.current = false;
                videoRef.current?.play();
                setIsPlaying(true);
              }
            }}
            onPlay={() => {
              setIsPlaying(true);
              onPlaybackStart?.();
            }}
            onPause={() => setIsPlaying(false)}
            onMouseEnter={handleHoverPlay}
            onMouseLeave={handleHoverPause}
            onClick={togglePlay}
            onTimeUpdate={handleTimeUpdate}
            onLoadedMetadata={handleLoadedMetadata}
            onEnded={() => {
              if (isThisFullscreen) {
                setIsPlaying(false);
                clearTimeout(overlayTimeout.current);
                setShowOverlay(true);
              }
            }}
          />

          {/* Prev / Next navigation arrows — fullscreen only */}
          {isThisFullscreen && (
            <>
              {hasPrev && (
                <button
                  onClick={handleNavPrev}
                  className="absolute top-1/2 left-4 z-30 -translate-y-1/2 rounded-2xl border-2 border-white/30 bg-white/10 p-3 text-white shadow-[0_0_18px_rgba(255,255,255,0.15)] backdrop-blur-md transition-all duration-200 hover:scale-110 hover:border-white/70 hover:bg-white/25 hover:shadow-[0_0_28px_rgba(255,255,255,0.35)] active:scale-95"
                >
                  <ChevronLeft size={28} strokeWidth={2.5} />
                </button>
              )}
              {hasNext && (
                <button
                  onClick={handleNavNext}
                  className="absolute top-1/2 right-4 z-30 -translate-y-1/2 rounded-2xl border-2 border-white/30 bg-white/10 p-3 text-white shadow-[0_0_18px_rgba(255,255,255,0.15)] backdrop-blur-md transition-all duration-200 hover:scale-110 hover:border-white/70 hover:bg-white/25 hover:shadow-[0_0_28px_rgba(255,255,255,0.35)] active:scale-95"
                >
                  <ChevronRight size={28} strokeWidth={2.5} />
                </button>
              )}
            </>
          )}

          {/* AI Ads: voice-regen overlay — the video stays visible underneath */}
          {canEditAiAdsVoice && item?.regenState === 'processing' && (
            <div role="status" aria-live="polite" className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-black/60 backdrop-blur-sm">
              <RefreshCw aria-hidden="true" className="animate-spin text-emerald-300" size={28} />
              <div className="text-center">
                <p className="text-sm font-semibold text-white">Merging video…</p>
                <p className="mt-1 text-xs text-white/55">
                  Combining the approved voice-over and video.
                </p>
              </div>
            </div>
          )}

          {/* AI Ads: version switcher (only when more than one version exists) */}
          {canEditAiAdsVoice && !isThisFullscreen && (item?.results?.length || 0) > 1 && (
            <VideoVersionControls
              results={item.results}
              shownVersion={shownVersion}
              committedVersion={committedVersion}
              onPreview={handlePreviewVersion}
              onRevert={handleRevertVersion}
              onKeep={handleKeepVersion}
            />
          )}

          {/* Controls Bar */}
          <div
            className={`absolute right-0 bottom-0 left-0 z-20 flex flex-col gap-2.5 bg-gradient-to-t from-black/90 via-black/50 to-transparent p-3 pt-8 transition-opacity duration-300 ${isThisFullscreen ? (showControls ? 'opacity-100' : 'opacity-0 pointer-events-none') : 'opacity-0 group-hover:opacity-100'}`}
          >
            {/* Timeline Progress Bar (Fullscreen only) */}
            {isThisFullscreen && (
              <div className="flex items-center gap-2.5 px-2">
                <span className="min-w-[34px] text-[11px] font-semibold text-white/90 tabular-nums">
                  {formatTime(currentTime)}
                </span>
                <div className="group/seek relative flex flex-grow items-center py-2 cursor-pointer">
                  {/* Background Track */}
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/35 transition-all duration-150 group-hover/seek:h-2.5 shadow-inner">
                    {/* Filled Progress Bar */}
                    <div
                      className="h-full rounded-full bg-blue-500 transition-all duration-75"
                      style={{
                        width: `${duration ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0}%`,
                      }}
                    />
                  </div>
                  {/* Interactive Slider Input */}
                  <input
                    type="range"
                    min="0"
                    max={duration || 0}
                    step="0.1"
                    value={currentTime}
                    onChange={handleSeek}
                    onClick={(e) => e.stopPropagation()}
                    aria-label="Video progression"
                    className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                  />
                </div>
                <span className="min-w-[34px] text-right text-[11px] font-semibold text-white/90 tabular-nums">
                  {formatTime(duration)}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-4 px-2">
                <button
                  onClick={togglePlay}
                  className="p-1 text-white/90 transition-colors hover:text-white"
                >
                  {isPlaying ? (
                    <Pause size={20} fill="currentColor" />
                  ) : (
                    <Play size={20} fill="currentColor" />
                  )}
                </button>
              </div>

              <div className="flex items-center gap-1">
                {SHOW_POST_AD_NAV && item?.status === 'completed' && onOpenPostAdModal && (
                  <button
                    title="Post as ad"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenPostAdModal({
                        url: shownResult?.url,
                        isVideo: true,
                        prompt:
                          item?.inputs?.userPrompt ||
                          item?.inputs?.prompt ||
                          item?.inputs?.productDescription ||
                          '',
                        item,
                      });
                    }}
                    className="rounded-full p-2 text-white/90 backdrop-blur transition-colors hover:bg-white/10"
                  >
                    <Megaphone size={18} />
                  </button>
                )}
                {canEditAiAdsVoice && isThisFullscreen && (
                  <button
                    title="Customize Script & Voice-over"
                    onClick={(e) => {
                      e.stopPropagation();
                      setRegenOpen(true);
                    }}
                    className="rounded-full p-2 text-white/90 backdrop-blur transition-colors hover:bg-white/10"
                  >
                    <RefreshCw size={18} />
                  </button>
                )}
                {isVoiceMissing ? (
                  <div className="group/voiceMissing relative flex items-center">
                    <div
                      className="rounded-full p-2 text-white/40 cursor-not-allowed backdrop-blur"
                      aria-label="Voiceover missing"
                    >
                      <VolumeX size={18} />
                    </div>
                    {/* Floating Tooltip styled for Dark and Light mode */}
                    <div className="pointer-events-none invisible absolute bottom-full left-1/2 z-50 mb-2.5 -translate-x-1/2 -translate-y-1 opacity-0 transition-all duration-200 ease-out group-hover/voiceMissing:visible group-hover/voiceMissing:translate-y-0 group-hover/voiceMissing:opacity-100">
                      <div className="relative w-max max-w-[260px] rounded-lg border border-[#e5e7eb] bg-white px-3 py-1.5 text-center text-[11px] sm:text-xs font-medium leading-snug text-[#1f2937] shadow-[0_4px_14px_rgba(0,0,0,0.12)] dark:border-[#374151] dark:bg-[#1e2026] dark:text-[#f3f4f6] dark:shadow-[0_4px_16px_rgba(0,0,0,0.5)]">
                        Voiceover is missing, try to generate it through Customize Script &amp; Voice-over button.
                        {/* Downward triangle arrow */}
                        <div className="absolute -bottom-1 left-1/2 -translate-x-1/2 h-2 w-2 rotate-45 border-b border-r border-[#e5e7eb] bg-white dark:border-[#374151] dark:bg-[#1e2026]" />
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="group/volume relative flex items-center">
                    <button
                      onClick={toggleMute}
                      className="rounded-full p-2 text-white/90 backdrop-blur transition-colors hover:bg-white/10"
                    >
                      {isMuted || volume === 0 ? <VolumeX size={18} /> : <Volume2 size={18} />}
                    </button>
                    {/* Vertical (up/down) volume slider inside a sleek dark glass pill container */}
                    <div className="invisible absolute bottom-full left-1/2 z-30 flex -translate-x-1/2 flex-col items-center pb-2 opacity-0 transition-all duration-200 group-hover/volume:visible group-hover/volume:opacity-100">
                      <div className="flex flex-col items-center rounded-2xl border border-white/20 bg-black/80 px-2 py-3 shadow-[0_8px_30px_rgba(0,0,0,0.6)] backdrop-blur-md">
                        <input
                          type="range"
                          min="0"
                          max="1"
                          step="0.05"
                          value={isMuted ? 0 : volume}
                          onChange={handleVolumeChange}
                          onClick={(e) => e.stopPropagation()}
                          style={{
                            writingMode: 'vertical-lr',
                            direction: 'rtl',
                          }}
                          className="h-24 w-1.5 cursor-pointer rounded-full accent-white"
                          aria-label="Volume"
                        />
                      </div>
                    </div>
                  </div>
                )}

                {!isOnboardingOutput && (
                  <button
                    className="rounded-full p-2 text-white/90 backdrop-blur transition-colors hover:bg-white/10"
                    onClick={handleRecreate}
                    title="Recreate Video"
                  >
                    <Edit size={18} />
                  </button>
                )}

                <button
                  onClick={handleFullscreen}
                  className="rounded-full p-2 text-white/90 backdrop-blur transition-colors hover:bg-white/10"
                >
                  <Maximize size={18} />
                </button>

                <button
                  className="rounded-full p-2 text-white/90 backdrop-blur transition-colors hover:bg-white/10"
                  onClick={() => dispatch(downloadMediaFromUrl(`${shownResult?.url || item?.cleanVideoUrl || ''}`))}
                >
                  <Download size={18} />
                </button>
              </div>
            </div>

            {canEditAiAdsVoice && !isThisFullscreen && (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  setRegenOpen(true);
                }}
                className="group/regen mx-1 flex items-center justify-center gap-2 rounded-full border border-white/30 bg-white/95 px-4 py-2 text-sm font-bold tracking-tight text-black shadow-[0_8px_24px_rgba(0,0,0,0.3)] backdrop-blur-md transition-all duration-200 hover:bg-white active:scale-[0.99]"
              >
                <RefreshCw
                  size={16}
                  className="transition-transform duration-500 group-hover/regen:rotate-180"
                />
                Customize Script & Voice-over
              </button>
            )}
          </div>
        </div>
        </>
      ) : (
        <div className="relative flex h-full min-h-[250px] flex-col items-center justify-center p-4 text-center">
          <p className="mt-2 text-xs text-gray-400">
            {isFaceOrPersonError || videoStatus
              ? errorMessage
              : 'An error occurred during video generation.'}
          </p>
          {!isOnboardingOutput && (
            <button
              className="absolute right-3 bottom-3 rounded-full p-2 text-gray-500 backdrop-blur transition-colors hover:bg-black/5 hover:text-black dark:text-white/70 dark:hover:bg-white/10 dark:hover:text-white"
              onClick={handleRecreate}
              title="Recreate Video"
            >
              <Edit size={18} />
            </button>
          )}
        </div>
      )}

      {canEditAiAdsVoice && (
        <RegenerateVoiceModal
          open={regenOpen}
          onOpenChange={setRegenOpen}
          sessionId={item._id}
          currentVoice={currentVoiceForModal}
          currentScenes={currentScenesForModal}
          currentScriptLanguage={currentScriptLanguageForModal}
        />
      )}
    </div>
  );
}
