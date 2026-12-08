const {
  generateVideoRequestSchema,
  updateResultSchema,
  updatePromptPercentageSchema,
  inputSchemasByType,
  generateSceneSchema,
  regenerateSceneSchema,
  aiAdsBrandSchema,
  aiAdsProductSchema,
  regenerateVoiceSchema,
  selectVersionSchema,
  finalMergeSchema,
  cloneAdAnalyzeSchema,
  cloneAdGenerateSchema,
  resolveMediaSchema,
} = require("../Validations/videoValidator");
const mediaResolverService = require("../services/mediaResolverService");
const VideoGeneration = require("../Module/videoGeneration/videoModel");
const AIModelConfiguration = require("../Module/aiModel/aiModelConfiguration");
const UnifiedCreditController = require("./UnifiedCreditController");
const modelConfigurationService = require("../services/modelConfigurationService");
const { PutObjectCommand } = require("@aws-sdk/client-s3");
const { s3Client } = require("../storage/s3");
const axios = require("axios");
const archiver = require("archiver");
const logger = require("../utils/logger");
const { getReportedMediaLinks, reportedLinkMatchers } = require("./privacy/contentReportController");

const Avatar = require("../Module/videoGeneration/avatarModel");
const modelPricingConfig = require("../config/modelPricingConfig");
const { notifyUser } = require("../services/push/notifyUser");
const GeneratedMediaController = require("./generatedMedia.controller");
const { trackBackendGA4Event } = require("../utils/ga4");
const { apiUrl: adVideoApiUrl } = require("../config/adVideoApi");

const getFileName = (extension) => `${Date.now()}${extension}`;

const AI_ADS_REGEN_IMAGE_CHARGE_TYPE = "ai_ads_scene_regen_image";

async function getAiAdsVoiceSupportByModel(videos) {
  const keys = [...new Set(videos
    .filter((video) => video?.inputs?.type === "ai_ads")
    .map((video) => video.inputs.model || video.model)
    .filter(Boolean))];
  if (!keys.length) return new Map();

  const models = await AIModelConfiguration.find({
    $or: [{ canonicalKey: { $in: keys } }, { aliases: { $in: keys } }],
  }).select("canonicalKey aliases surfaces").lean();
  const supportByModel = new Map();
  for (const model of models) {
    const caps = modelConfigurationService._surfacesObject(model).ai_ads;
    const supported = caps?.supported_voice !== false;
    for (const key of [model.canonicalKey, ...(model.aliases || [])]) {
      supportByModel.set(key, supported);
    }
  }
  return supportByModel;
}

function videoSupportsAiAdsVoice(video, supportByModel) {
  const modelKey = video?.inputs?.model || video?.model || "";
  return supportByModel.get(modelKey) ?? true;
}

async function getAiAdsRegenImageCredits(modelValue) {
  const model = await modelConfigurationService.resolveModelByAlias(modelValue);
  const charge = modelConfigurationService.getRuntimeExtra(
    model,
    AI_ADS_REGEN_IMAGE_CHARGE_TYPE,
  );
  const credits = Number(charge?.credits);
  return Number.isFinite(credits) && credits >= 0 ? credits : null;
}

const normalizeAiAdsCleanVideoUrl = (value) => {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (!normalized || /^(?:data|blob|javascript|file):/i.test(normalized)) return null;
  if (normalized.includes("\\") || normalized.includes("..")) return null;
  if (
    /^https?:\/\//i.test(normalized) ||
    /^\/?[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/.test(normalized)
  ) {
    return normalized;
  }
  return null;
};

const persistAiAdsCleanVideoUrl = async (record, candidate) => {
  const current = normalizeAiAdsCleanVideoUrl(record?.cleanVideoUrl);
  if (current) return current;

  const cleanVideoUrl = normalizeAiAdsCleanVideoUrl(candidate);
  if (!record || record.inputs?.type !== "ai_ads" || !cleanVideoUrl) return null;

  const updated = await VideoGeneration.findOneAndUpdate(
    {
      _id: record._id,
      "inputs.type": "ai_ads",
      $or: [
        { cleanVideoUrl: { $exists: false } },
        { cleanVideoUrl: null },
        { cleanVideoUrl: "" },
      ],
    },
    { $set: { cleanVideoUrl } },
    { new: true },
  );

  let effectiveUrl = normalizeAiAdsCleanVideoUrl(updated?.cleanVideoUrl);
  if (!effectiveUrl) {
    const latest = await VideoGeneration.findById(record._id)
      .select("cleanVideoUrl")
      .lean();
    effectiveUrl =
      normalizeAiAdsCleanVideoUrl(latest?.cleanVideoUrl) || cleanVideoUrl;
  }
  record.cleanVideoUrl = effectiveUrl;
  return effectiveUrl;
};

const resolveAiAdsCaptionLanguage = ({ pending, baseVersion, inputs }) =>
  pending?.language ||
  (pending?.regenType === "translate" ? pending?.translateLang : null) ||
  baseVersion?.aiAds?.language ||
  baseVersion?.aiAds?.translateLang ||
  inputs?.voiceFilters?.language ||
  inputs?.language ||
  "en";

// Regeneration requests start from frozen original inputs, but the selected
// version may have been approved in a different language. Do not let the
// original voiceFilters.language make a later rewrite switch back to English.
const applyAiAdsVersionLanguage = (inputs, baseVersion) => {
  const language = resolveAiAdsCaptionLanguage({ baseVersion, inputs });
  const { languageLabel: _staleLanguageLabel, ...voiceFilters } =
    inputs?.voiceFilters || {};

  return {
    ...inputs,
    voiceFilters: { ...voiceFilters, language },
    captionLanguage: language,
  };
};

const emitCreditStatus = async (userId) => {
  try {
    const creditStatus = await UnifiedCreditController.getCreditStatus(userId);
    const payload = {
      creditsUsed: creditStatus.used_credits,
      totalCredits: creditStatus.total_credits,
      remainingCredits: creditStatus.remaining_credits,
      frozenCredits: creditStatus.frozen_credits,
      settledCredits: creditStatus.settled_credits,
      subscription: creditStatus.subscription,
      rollover: creditStatus.rollover,
      topup: creditStatus.topup,
    };
    if (global.io) {
      global.io.to(userId).emit("credits", payload);
    }
  } catch (error) {
    logger.error("Error emitting credit status:", error);
  }
};

exports.generateVideo = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Submit video generation request'
       #swagger.description = 'Dynamic API handling UGC, B-Roll, Avatar, and Clone types using nested inputs.'
       #swagger.requestBody = {
            required: true,
            content: {
                "application/json": {
                    schema: {
                        type: 'object',
                        required: ['inputs'],
                        properties: {
                            inputs: {
                                oneOf: [
                                    { $ref: "#/components/schemas/ugc_Payload" },
                                    { $ref: "#/components/schemas/broll_Payload" },
                                    { $ref: "#/components/schemas/avatar_Payload" },
                                    { $ref: "#/components/schemas/clone_Payload" }
                                ]
                            }
                        }
                    }
                }
            }
        } 
      */

    // * STEP 1 : Validate the request body using Joi schema
    const { error, value } = generateVideoRequestSchema.validate(req.body);

    if (error) {
      // If the generic alternatives error fires, re-validate against the
      // specific type schema so we can surface the exact failing fields.
      const inputType = req.body?.inputs?.type;
      const specificSchema = inputSchemasByType[inputType];

      if (specificSchema) {
        const { error: specificError } = specificSchema.validate(
          req.body.inputs,
          { abortEarly: false },
        );
        if (specificError) {
          const fieldErrors = specificError.details
            .map((d) => d.message)
            .join("; ");
          return res.status(400).json({ success: false, error: fieldErrors });
        }
      }

      // Fallback: type is missing or not one of the allowed values
      return res
        .status(400)
        .json({ success: false, error: error.details[0].message });
    }

    const { inputs } = value;
    const userId = req.user.user_id; // Extracted from authenticateJWT middleware

    // * STEP 2: Model-based credit logic
    const selectedModel = inputs.model; // e.g., 'veo-3.1-fast'
    const configuredModel = await modelConfigurationService.resolveModelByAlias(selectedModel, {
      includeDisabled: false,
    });
    if (!configuredModel) {
      return res.status(400).json({ success: false, error: "Selected video model is unavailable" });
    }
    const plan = Object.keys(req.user?.userSubscriptionType || {})[0];
    if ((configuredModel.blockedPlanIds || []).includes(String(plan))) {
      return res.status(403).json({ success: false, error: "This model is not available on your current plan" });
    }
    const durationNum = Number(inputs.duration.replace("s", "")) || 0; // Duration in seconds

    // Calculate how many credits 1 video takes: duration * model_multiplier
    const videoMinCount =
      durationNum * UnifiedCreditController.getModelDeduction(selectedModel);

    const numberOfVideos = inputs.numberOfVideos;
    // Calculate total required credits for the entire batch
    const totalRequiredCredits = numberOfVideos * videoMinCount;

    // * STEP 3: Permission logic based on remaining credits
    // Create the record in MongoDB with 'pending' status first
    // This is better because it allows us to:
    // 1. Enforce sessionId uniqueness early
    // 2. Track the request even if the Python API call fails
    // Ensure scenes array exists for ai_ads (Seedance 2.5 uses empty array for direct generation)
    if (inputs.type === "ai_ads" && !Array.isArray(inputs.scenes)) {
      inputs.scenes = [];
    }

    const videoData = {
      userId: userId,
      inputs: { ...inputs, watermark: plan == "8" ? true : false },
      status: "pending",
      promptPercentage: 10,
    };

    const video = await VideoGeneration.create(videoData);
    const videoId = video._id.toString();

    logger.info(
      `[credits] generateVideo ENTER user=${userId} videoId=${videoId} ` +
        `model=${selectedModel} duration=${inputs.duration} numVideos=${numberOfVideos} ` +
        `totalRequired=${totalRequiredCredits}`,
    );

    // Freeze the full requested cost atomically (race-safe). Keyed by videoId
    // so updateVideoResult can settle/release using the same key.
    const freeze = await UnifiedCreditController.freezeCredits({
      userId,
      reservationKey: videoId,
      amount: totalRequiredCredits,
      meta: {
        service_type: "ad_video",
        model: selectedModel,
        duration: inputs.duration,
        numberOfVideos,
      },
    });

    if (!freeze.ok) {
      // Couldn't freeze — clean up the placeholder record and bail.
      await VideoGeneration.deleteOne({ _id: videoId });

      if (freeze.reason === "NO_BASE_PLAN") {
        return res.status(403).json({
          success: false,
          error: "An active subscription plan is required to generate video.",
        });
      }
      if (freeze.reason === "INSUFFICIENT") {
        return res.status(402).json({
          success: false,
          error: "Insufficient credits",
          required: totalRequiredCredits,
          remaining: freeze.remaining,
        });
      }
      return res.status(503).json({
        success: false,
        error: "Could not reserve credits for this request. Please try again.",
      });
    }

    {
      // Freeze succeeded — proceed to Python.
      // * Send to python based on type
      const pythonPayload = {
        sessionId: videoId,
        inputs: inputs,
        subscription: req.user?.userSubscriptionType,
        userId: userId,
        watermark: plan == "8" ? true : false,
      };

      const typeToApiUrl = {
        broll: adVideoApiUrl("broll"),
        ugc: adVideoApiUrl("ugc"),
        avatar: adVideoApiUrl("avatar"),
        clone: process.env.CLONE_PYTHON_API,
        ai_ads: adVideoApiUrl("ai_ads"),
      };

      const targetApi = typeToApiUrl[inputs.type];

      if (targetApi) {
        try {
          const pythonResponse = await axios.post(targetApi, pythonPayload);

          if (pythonResponse.status === 200) {
            await VideoGeneration.updateOne(
              { _id: videoId },
              { $set: { status: "processing", promptPercentage: 10 } },
            );
          }
        } catch (err) {
          const detail =
            err.response?.data?.error ||
            err.response?.data?.message ||
            (Array.isArray(err.response?.data?.detail)
              ? err.response.data.detail.map((d) => d.msg || JSON.stringify(d)).join("; ")
              : err.response?.data?.detail) ||
            err.message;
          logger.error(
            `Error sending ${inputs.type} request to python: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`,
          );

          // Python never accepted the job — refund the freeze and clean up.
          await UnifiedCreditController.releaseCredits(videoId);
          await VideoGeneration.deleteOne({ _id: videoId });

          return res.status(500).json({
            success: false,
            error: typeof detail === "string" ? detail : JSON.stringify(detail),
          });
        }
      } else {
        logger.info(`No Python API configured for type: ${inputs.type}`);
      }

      // * Send success response
      return res.status(200).json({
        success: true,
        message: "Video generation request submitted successfully",
        data: video,
      });
    }
  } catch (err) {
    logger.error("Error in generateVideo:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// Shared: apply an AI Ads voice-regeneration completion.
// Python delivers the re-rendered voice video on the GENERIC /video/update-result
// endpoint (the same call it uses for a normal completion) — and, for translate/
// rewrite, the new script separately via the scene-result callback (which updates
// doc.scenes). We recognize the voice completion by an ai_ads record whose
// regenState is "processing", and append a new switchable version instead of the
// normal first-time-video handling: aiAds voice/lang/regenType come from the
// pendingRegen stash, the script from the (freshest) doc.scenes. doc.version is
// NOT moved — the user commits it via /ai-ads/select-version. Voice regen is FREE
// today, so no credit settle happens here.
// My Space lists newest-touched first (sort: updatedAt desc), so every write to
// a session reorders the user's grid. Regen bookkeeping — raising the in-flight
// guard, stashing the arriving voice preview, clearing it again on discard —
// changes nothing the user can see, and letting it bump updatedAt floats a
// video they never applied (or actively cancelled) to the top of My Space.
// Pass this on those writes. Only an explicit selection reorders the grid:
// /ai-ads/select-version ("Keep this one") and an accepted "Accept & merge".
const NO_TOUCH = { timestamps: false };

async function applyAiAdsVoiceRegen(record, body) {
  const sessionId = record._id.toString();
  const videoStatus = body.videoStatus;
  const vModel = body.model || record.inputs?.model;
  const vDuration = parseInt(String(body.duration || "").replace("s", ""), 10) || 0;

  if (videoStatus !== 200) {
    await VideoGeneration.findByIdAndUpdate(sessionId, {
      regenState: "idle",
      pendingRegen: null,
      voicePreview: null,
    }, NO_TOUCH);
    if (global.io) {
      global.io.to(record.userId).emit("aiAdsVoiceFailed", {
        sessionId,
        event: "voiceRegenFailed",
        videoStatus: videoStatus || 500,
        error: body.error || "Voice regeneration failed",
      });
    }
    return;
  }

  const pending = record.pendingRegen
    ? record.pendingRegen.toObject
      ? record.pendingRegen.toObject()
      : record.pendingRegen
    : {};

  // The stashed scenes are the exact script submitted for re-voicing, including
  // any edits the user made after translate/rewrite preview. Fall back to the
  // session scenes only for older records that do not have a pending stash.
  const currentScenes =
    pending.scenes?.length
      ? pending.scenes
      : (record.scenes || []).map((s) => ({
          segmentNumber: s.segmentNumber,
          durationSeconds: s.durationSeconds,
          script: s.script,
        }));

  const aiAds = {
    regenType: pending.regenType || null,
    voiceProvider: pending.voiceProvider ?? null,
    voiceId: pending.voiceId ?? null,
    voiceName: pending.voiceName ?? null,
    language: pending.language ?? null,
    scenes: currentScenes,
  };

  const watermarkUrl = body.watermarkUrl ?? body.waterMarkUrl ?? "";
  const newResult = {
    url: body.url || null,
    waterMarkUrl: body.watermark ? watermarkUrl : "",
    model: vModel || null,
    duration: String(vDuration || ""),
    videoStatus: 200,
    error: null,
    aiAds,
  };

  // Did this completion come from an accepted "Accept & merge"? finalMerge only
  // runs off a saved voicePreview (it 409s without one) and leaves it in place,
  // while a bare regen clears voicePreview before firing Python. So a preview
  // still sitting on the record means the user explicitly approved this render
  // — that IS the apply, and the committed pointer should move with it.
  // A bare regen only appends; the user commits that from the card's "Keep".
  const wasAcceptedMerge = !!record.voicePreview;

  const updated = await VideoGeneration.findByIdAndUpdate(
    sessionId,
    { $set: { regenState: "idle", pendingRegen: null, voicePreview: null }, $push: { results: newResult } },
    // Only an accepted merge is the user applying something; a bare regen just
    // parks a version for review and must not reorder My Space.
    { new: true, timestamps: wasAcceptedMerge },
  );
  const newIndex = (updated?.results?.length || 1) - 1;

  if (wasAcceptedMerge) {
    await VideoGeneration.findByIdAndUpdate(sessionId, {
      $set: { version: newIndex },
    }).catch(() => {});
  }

  if (global.io) {
    global.io.to(record.userId).emit("aiAdsVoiceReady", {
      sessionId,
      index: newIndex,
      regenType: pending.regenType || null,
      totalDuration: vDuration,
      result: newResult,
      // Tells the client whether this version is committed (accepted merge) or
      // merely appended for review (bare regen).
      committed: wasAcceptedMerge,
    });
  }
}

exports.updateVideoResult = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Update video generation results from Python worker'
       #swagger.description = 'Called by Python worker after video generation completes. Requires secret key. Updates the video record status and deducts credits on success.'
       #swagger.parameters['sessionId'] = {
           in: 'path',
           required: true,
           type: 'string',  
           description: 'Session ID of the video to update'
       }
       #swagger.requestBody = {
           required: true,
           content: {
               "application/json": {
                   schema: { $ref: "#/components/schemas/updateVideoResultPayload" }
               }
           }
       }
    */

    const { sessionId } = req.params;

    // AI Ads voice-regeneration completion lands on THIS generic endpoint
    // (Python posts the re-rendered voice video here). Detect it BEFORE Joi
    // validation — a voice regen is free and its callback need not carry the
    // subscription/userId fields updateResultSchema requires. Recognized by an
    // ai_ads record with a regen in flight (regenState="processing").
    const preRecord = await VideoGeneration.findById(sessionId);
    if (preRecord?.inputs?.type === "ai_ads") {
      await persistAiAdsCleanVideoUrl(preRecord, req.body?.cleanVideoUrl);
    }
    logger.info(
      `[updateVideoResult] session=${sessionId} type=${preRecord?.inputs?.type} ` +
        `regenState=${preRecord?.regenState} videoStatus=${req.body?.videoStatus}`,
    );
    if (preRecord?.inputs?.type === "ai_ads" && preRecord.regenState === "processing") {
      const b = req.body || {};
      logger.info(
        `[AI Ads] voice-regen completion DETECTED session=${sessionId} ` +
          `regenType=${preRecord.pendingRegen?.regenType} videoStatus=${b.videoStatus} — appending version`,
      );
      await applyAiAdsVoiceRegen(preRecord, {
        url: b.url,
        watermarkUrl: b.watermarkUrl ?? b.waterMarkUrl,
        model: b.model,
        duration: b.duration,
        videoStatus: b.videoStatus,
        error: b.error,
        watermark: b.watermark,
      });
      return res.json({ success: true, voiceRegen: true });
    }

    const { error, value } = updateResultSchema.validate(req.body, {
      abortEarly: false,
    });

    if (error) {
      const fieldErrors = error.details.map((d) => d.message).join("; ");
      return res.status(400).json({
        success: false,
        error: fieldErrors,
      });
    }
    logger.info(
      `Received video result update for sessionId ${sessionId}: ${JSON.stringify(
        value,
      )}`,
    );
    const {
      videoStatus,
      userId,
      watermark,
      cleanVideoUrl: _cleanVideoUrl,
      ...resultData
    } = value;

    const isAiAds = preRecord?.inputs?.type === "ai_ads";
    const isAiAds429 = videoStatus === 429 && isAiAds;
    const isSuccess = videoStatus === 200 || isAiAds429;

    // map python status -> video status
    let finalStatus;

    if (isSuccess) finalStatus = "completed";
    if (
      videoStatus === 400 ||
      (!isAiAds && videoStatus === 429) ||
      videoStatus === 500 ||
      videoStatus === 529
    )
      finalStatus = "failed";

    const effectiveUrl =
      (watermark ? resultData?.watermarkUrl : resultData?.url) ||
      (isAiAds429 ? _cleanVideoUrl : "") ||
      "";

    const updateQuery = {
      $push: {
        results: {
          ...resultData,
          url: resultData?.url || (isAiAds429 ? _cleanVideoUrl : "") || "",
          waterMarkUrl: watermark ? resultData?.watermarkUrl : "",
          videoStatus,
          error: resultData?.error || "",
        },
      },
    };

    if (_cleanVideoUrl) {
      updateQuery.$set = { cleanVideoUrl: _cleanVideoUrl };
    }

    if (finalStatus) {
      updateQuery.$set = { ...(updateQuery.$set || {}), status: finalStatus };
    }

    logger.info(
      `[credits] updateVideoResult ENTER session=${sessionId} videoStatus=${videoStatus} isAiAds429=${isAiAds429} model=${resultData?.model} duration=${resultData?.duration}`,
    );

    // Capture PRE-update status so we can detect duplicate callbacks from
    // Python. If we used { new: true }, we couldn't tell whether THIS call
    // flipped the record to terminal — and a second callback would silently
    // double-charge via the NO_RECEIPT fallback to deductCredits.
    const priorDoc = await VideoGeneration.findOneAndUpdate(
      { _id: sessionId },
      updateQuery,
      { new: false, lean: true },
    );

    if (!priorDoc) {
      logger.warn(
        `[credits] updateVideoResult 404 session=${sessionId} — no video record`,
      );
      return res.status(404).json({
        success: false,
        error: "Video record not found",
      });
    }

    const alreadyTerminal =
      priorDoc.status === "completed" || priorDoc.status === "failed";

    // Reconstruct the post-update view for downstream code that emits to the
    // socket. We don't re-query — the update has already happened, and the
    // emit only needs the surface fields.
    const video = {
      ...priorDoc,
      status: finalStatus || priorDoc.status,
      cleanVideoUrl: _cleanVideoUrl || priorDoc.cleanVideoUrl,
      results: [
        ...(priorDoc.results || []),
        {
          ...resultData,
          url: resultData?.url || (isAiAds429 ? _cleanVideoUrl : "") || "",
          waterMarkUrl: watermark ? resultData?.watermarkUrl : "",
          videoStatus,
          error: resultData?.error || "",
        },
      ],
    };

    if (alreadyTerminal) {
      logger.warn(
        `[credits] updateVideoResult DUPLICATE session=${sessionId} ` +
          `prior_status=${priorDoc.status} new_videoStatus=${videoStatus} ` +
          `— skipping credit work to avoid double-charge`,
      );
      if (isSuccess) {
        // Re-emit to the socket only — a prior callback already pushed, so
        // re-pushing would double-buzz the app.
        await notifyUser(video?.userId, {
          event: "videoCreated",
          socketPayload: {
            _id: video._id,
            video: {
              ...video,
              url: effectiveUrl,
            },
            userId: video?.userId,
          },
        });
      }
      return res.json({ success: true, data: video, duplicate: true });
    }

    // Settle the freeze on success; release it on failure.
    // The reservation_key is the videoId (sessionId), set by generateVideo.
    if (isSuccess) {
      const rawDuration = resultData?.duration || "0s";
      const durationInSeconds = parseInt(rawDuration.replace("s", ""), 10) || 0;

      // credits per second (via model deduction)
      const creditPerSecond = UnifiedCreditController.getModelDeduction(
        resultData?.model,
      );

      // Some video types (e.g. Clone Yourself) freeze an extra per-second
      // surcharge on top of the base model rate (see generateCloneVideo).
      // Look it up by the video's own type instead of hardcoding "clone",
      // so this settlement stays correct if other types get a surcharge
      // registered in modelRegistry.js later — no hardcoded type check to
      // maintain here.
      const detectionCredit = Number(
        modelConfigurationService.getRuntimeExtra(
          modelConfigurationService.getRuntimeModel(resultData?.model),
          priorDoc.inputs?.type,
        )?.credits,
      ) || 0;

      const totalCreditsToDeduct = durationInSeconds * (creditPerSecond + detectionCredit);

      // Keep `totalCreditsToDeduct` debited; refund anything the freeze held
      // beyond that (e.g. user requested 30s, Python returned 20s).
      const settleResult = await UnifiedCreditController.releasePartial(
        sessionId,
        totalCreditsToDeduct,
      );
      if (!settleResult.ok && settleResult.reason === "NO_RECEIPT") {
        await UnifiedCreditController.deductCredits(
          userId,
          totalCreditsToDeduct,
          {
            model: resultData?.model,
            service_type: "ad_video",
            item_count: 1,
            duration: durationInSeconds,
            resolution: "standard",
            session_id: sessionId,
            chat_id: video._id.toString(),
          },
        );
      }

      // Store in mongo for admin analytics and user history.
      // Clone flow costs more at the provider level than the base model;
      // add the per-second USD surcharge from the registry so admin
      // dashboards don't under-report clone spend.
      const baseVideoCost = modelPricingConfig.getVideoCost(
        resultData?.model,
        durationInSeconds,
      );
      const extraCostPerSec =
        priorDoc.inputs?.type === "clone"
          ? modelConfigurationService.getRuntimeExtraUsdPerUnit(
              modelConfigurationService.getRuntimeModel(resultData?.model),
              "clone",
            )
          : 0;
      const actualVideoCost = baseVideoCost + extraCostPerSec * durationInSeconds;

      GeneratedMediaController.saveGeneratedMedia({
        userId: userId,
        model: resultData?.model,
        type: "video",
        image: "",
        video: effectiveUrl,
        credit_deduction: totalCreditsToDeduct,
        cost: actualVideoCost,
        duration: durationInSeconds,
      });
    } else {
      // Any non-success videoStatus is terminal — the Joi schema only allows
      // {200, 400, 429, 500, 529}, all of which are final outcomes. Refund
      // the freeze in full. Leaving the receipt dangling would cause the
      // sweep cron to refund a successful generation 60 minutes later.
      await UnifiedCreditController.releaseCredits(sessionId);
    }

    const vType = preRecord?.inputs?.type;
    const vUserId = preRecord?.userId;

    if (vType === "ai_ads") {
      trackBackendGA4Event("ad_studio", {
        user_id: vUserId,
        feature: "ad_video",
        action_name: isSuccess ? "ad_video_ai_ads_generated" : "ad_video_ai_ads_failed",
        source: "ai_ads_studio",
        success: isSuccess,
      });
    } else if (vType === "broll") {
      trackBackendGA4Event("ad_studio", {
        user_id: vUserId,
        feature: "ad_video",
        action_name: videoStatus === 200 ? "ad_video_product_brolls_generated" : "ad_video_product_brolls_failed",
        source: "product_brolls_studio",
        success: videoStatus === 200,
      });
    } else if (vType === "clone") {
      trackBackendGA4Event("ad_studio", {
        user_id: vUserId,
        feature: "ad_video",
        action_name: videoStatus === 200 ? "ad_video_clone_yourself_generated" : "ad_video_clone_yourself_failed",
        source: "clone_yourself_studio",
        success: videoStatus === 200,
      });
    } else if (vType === "avatar") {
      trackBackendGA4Event("ad_studio", {
        user_id: vUserId,
        feature: "ad_video",
        action_name: videoStatus === 200 ? "ad_video_ai_avatars_generated" : "ad_video_ai_avatars_failed",
        source: "ai_avatars_studio",
        success: videoStatus === 200,
      });
    } else if (vType === "ugc" || vType === "ugc_ads" || vType === "ai_ugc_ads") {
      trackBackendGA4Event("ad_studio", {
        user_id: vUserId,
        feature: "ad_video",
        action_name: videoStatus === 200 ? "ad_video_ai_ugc_ads_generated" : "ad_video_ai_ugc_ads_failed",
        source: "ai_ugc_ads_studio",
        success: videoStatus === 200,
      });
    }

    // Notify over websocket (web + foreground app, using the userId room so it
    // works across all tabs/reconnections) and, on success, FCM push for
    // backgrounded/closed native apps. video is lean (plain JS), so spreading
    // is safe — no Mongoose internals leak.
    const videoSucceeded = isSuccess;
    await notifyUser(video?.userId, {
      event: "videoCreated",
      socketPayload: {
        _id: video._id,
        video: {
          ...video,
          url: effectiveUrl,
        },
        userId: video?.userId,
      },
      push: videoSucceeded
        ? {
            title: "Video ready 🎬",
            body: "Your generated video is ready. Tap to view it.",
            data: { type: "video", id: video._id?.toString() || "" },
          }
        : undefined,
    });

    emitCreditStatus(userId);

    return res.json({
      success: true,
      data: video, // already lean
    });
  } catch (err) {
    console.error("Error in updateVideoResult:", err);
    logger.error(
      `Error in updateVideoResult for sessionId ${req?.params?.sessionId}: ${err.message}`,
      { error: err },
    );
    return res.status(500).json({
      success: false,
      error: err.message,
    });
  }
};

exports.updatePromptPercentage = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Update prompt generation percentage'
       #swagger.description = 'Updates the promptPercentage field for a specific video session. Requires secret key.'
       #swagger.requestBody = {
           required: true,
           content: {
               "application/json": {
                   schema: {
                       type: 'object',
                       required: ['sessionId', 'userId', 'promptPercentage'],
                       properties: {
                           sessionId: { type: 'string', example: 'sess_broll_001' },
                           promptPercentage: { type: 'number', example: 50 }
                       }
                   }
               }
           }
       }
    */
    const { error, value } = updatePromptPercentageSchema.validate(req.body);

    if (error) {
      return res.status(400).json({
        success: false,
        error: error.details[0].message,
      });
    }

    const { sessionId, promptPercentage } = value;
    const stage = req.body?.stage || value?.stage || req.body?.message || req.body?.status || "";

    const updateFields = { promptPercentage };
    if (stage) {
      updateFields.stage = stage;
    }

    const video = await VideoGeneration.findOneAndUpdate(
      { _id: sessionId },
      { $set: updateFields },
      { new: true, lean: true },
    );

    if (!video) {
      return res.status(404).json({
        success: false,
        error: "Video record not found",
      });
    }

    const effectiveStage = stage || video?.stage || "";

    // emit to frontend (using userId room so it works across all tabs/reconnections)
    if (global.io) {
      global.io.to(video?.userId).emit("videoProgress", {
        _id: video._id.toString(),
        promptPercentage: video.promptPercentage,
        stage: effectiveStage,
        userId: video?.userId,
      });
    }

    return res.json({
      success: true,
      data: {
        _id: video._id,
        promptPercentage: video.promptPercentage,
        stage: stage || video?.stage || "",
      },
    });
  } catch (err) {
    console.error("Error in updatePromptPercentage:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getAllVideos = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Get all video generation records' 
       #swagger.parameters['type'] = { in: 'query', type: 'string' }
       #swagger.parameters['model'] = { in: 'query', type: 'string' }
       #swagger.parameters['status'] = { in: 'query', type: 'string' }
       #swagger.parameters['skip'] = { in: 'query', type: 'number' }
       #swagger.parameters['limit'] = { in: 'query', type: 'number' }
       #swagger.parameters['startDate'] = { in: 'query', type: 'string' }
       #swagger.parameters['endDate'] = { in: 'query', type: 'string' }
    */

    const { type, model, skip = 0, limit = 10, startDate, endDate } = req.query;

    const filter = {
      userId: req.user.user_id,
      status: { $nin: ["copy", "analyzing", "analyzed"] },
      $nor: [
        {
          "inputs.type": "ai_ads",
          status: "pending",
          $or: [
            { "scenes.0": { $exists: false } },
            {
              $expr: {
                $ne: [
                  { $size: { $ifNull: ["$scenes", []] } },
                  { $ifNull: ["$totalSegments", 0] },
                ],
              },
            },
            {
              scenes: {
                $elemMatch: {
                  $or: [
                    { frameImageUrl: { $exists: false } },
                    { frameImageUrl: null },
                    { frameImageUrl: "" },
                    { imageFailed: true },
                  ],
                },
              },
            },
          ],
        },
      ],
    };

    // Hide videos the user reported. Matchers accept the link as a path or
    // a full URL, however it was stored.
    const reportedLinks = await getReportedMediaLinks(req.user.user_id);
    if (reportedLinks.size) {
      const links = reportedLinkMatchers(reportedLinks);
      filter.$nor.push({ "results.url": { $in: links } });
      filter.$nor.push({ "results.waterMarkUrl": { $in: links } });
    }

    if (type) {
      const typeLower = String(type).toLowerCase();
      if (
        typeLower === "clone_ad" ||
        typeLower === "clone_your_ad" ||
        typeLower === "clone-ad" ||
        typeLower === "clone_video" ||
        typeLower === "recreate_ad"
      ) {
        filter.$or = [
          {
            "inputs.type": {
              $in: ["clone_your_ad", "clone_ad", "clone-ad", "clone_video", "recreate_ad"],
            },
          },
          {
            "inputs.sourceVideoUrl": { $exists: true, $ne: "" },
          },
          {
            "inputs.galleryVideoUrl": { $exists: true, $ne: "" },
          },
        ];
      } else if (typeLower === "broll" || typeLower === "b-roll") {
        filter["inputs.type"] = { $in: ["broll", "b-roll"] };
      } else if (typeLower === "ai_ads" || typeLower === "ai-ads") {
        filter["inputs.type"] = { $in: ["ai_ads", "ai-ads"] };
      } else {
        filter["inputs.type"] = type;
      }
    }
    if (model) filter["inputs.model"] = model;

    // ✅ Date filter on updatedAt
    if (startDate || endDate) {
      filter.updatedAt = {};

      if (startDate) {
        const [day, month, year] = startDate.split("-");
        filter.updatedAt.$gte = new Date(year, month - 1, day); // start of day
      }

      if (endDate) {
        const [day, month, year] = endDate.split("-");
        filter.updatedAt.$lte = new Date(year, month - 1, day, 23, 59, 59, 999); // end of day
      }
    }

    const query = VideoGeneration.find(filter)
      .sort({ updatedAt: -1 }) // 👈 also sorted by updatedAt
      .lean();

    if (skip) query.skip(parseInt(skip));
    if (limit) query.limit(parseInt(limit));

    const totalCount = await VideoGeneration.countDocuments(filter);
    const videos = await query.exec();
    const voiceSupportByModel = await getAiAdsVoiceSupportByModel(videos);
    const plan = Object.keys(req.user?.userSubscriptionType || {})[0];

    // Watermark helper: plan "8" (free) sees the watermarked URL when present.
    const applyWm = plan === "8";
    const pickUrl = (r) => (applyWm ? r?.waterMarkUrl || r?.url : r?.url);

    const formattedVideos = videos.map((v) => {
      const supported_voice =
        v?.inputs?.type === "ai_ads"
          ? videoSupportsAiAdsVoice(v, voiceSupportByModel)
          : true;

      // AI Ads supports multiple switchable "versions" (voice regenerate).
      // Return the FULL results[] array + the version pointer so the frontend
      // can render results[version] as active and offer the rest in the
      // version switcher. All other types keep the legacy results[0] collapse.
      if (v?.inputs?.type === "ai_ads") {
        return {
          ...v,
          supported_voice,
          version: typeof v.version === "number" ? v.version : 0,
          results: (v.results || []).map((r) => ({ ...r, url: pickUrl(r) })),
        };
      }

      return {
        ...v,
        supported_voice,
        results: [
          {
            ...v.results[0],
            url: pickUrl(v?.results?.[0]),
          },
        ],
      };
    });

    res.json({
      success: true,
      totalCount,
      data: formattedVideos,
    });
  } catch (err) {
    console.error("Error in getAllVideos:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getVideoById = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Get video generation by ID '
       #swagger.parameters['id'] = { in: 'path', description: 'Video ID', required: true, schema: { type: 'string' } } */
    const { id } = req.params;

    const video = await VideoGeneration.findOne({
      _id: id,
      userId: req.user.user_id,
    }).lean();

    if (!video) {
      return res
        .status(404)
        .json({ success: false, error: "Video record not found" });
    }

    const voiceSupportByModel = await getAiAdsVoiceSupportByModel([video]);

    res.json({
      success: true,
      data: {
        ...video,
        supported_voice: video.inputs?.type === "ai_ads"
          ? videoSupportsAiAdsVoice(video, voiceSupportByModel)
          : true,
      },
    });
  } catch (err) {
    console.error("Error in getVideoById:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.getProcessingCount = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Get count of all processing videos' 
      */

    const filter = { status: "processing", userId: req.user.user_id };

    const count = await VideoGeneration.countDocuments(filter);

    res.json({
      success: true,
      count,
    });
  } catch (err) {
    console.error("Error in getProcessingCount:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

exports.uploadVideo = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Upload a video file to S3'
       #swagger.description = 'Uploads a video to S3 and returns the relative path. Requires a secret key.'
       #swagger.requestBody = {
           required: true,
           content: {
               "multipart/form-data": {
                   schema: {
                       type: "object",
                       required: ["userId", "video"],
                       properties: {
                           userId: {
                               type: "string",
                               description: "User ID for the upload path",
                               example: "GPT-409"
                           },
                           video: {
                               type: "string",
                               format: "binary",
                               description: "The video file to upload"
                           }
                       }
                   }
               }
           }
       }
       #swagger.responses[200] = {
           description: 'Video uploaded successfully',
           content: {
               "application/json": {
                   schema: {
                       type: "object",
                       properties: {
                           data: { type: "string", example: "/videos/GPT-409/1234567890.mp4" }
                       }
                   }
               }
           }
       }
       #swagger.responses[400] = { description: 'No video file received' }
       #swagger.responses[500] = { description: 'Internal server error' }
    */
    const userId = req?.body?.userId;
    const file = req.file;

    if (!file) {
      console.error("No Video file received");
      return res.status(400).json({ error: "No Video file received" });
    }

    const fileName = getFileName(".mp4");
    const uploadParams = {
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: `videos/${userId}/${fileName}`,
      Body: file.buffer,
      ContentType: "video/mp4",
    };

    await s3Client.send(new PutObjectCommand(uploadParams));
    const s3Url = `/${uploadParams.Key}`;
    return res.status(200).json({ data: s3Url });
  } catch (error) {
    console.error("Error in uploadVideo:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

exports.uploadVoice = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Upload a voice file to S3'
       #swagger.description = 'Uploads a voice audio file to S3 and returns the relative path. Requires JWT authentication.'
       #swagger.security = [{ "BearerAuth": [] }]
       #swagger.requestBody = {
           required: true,
           content: {
               "multipart/form-data": {
                   schema: {
                       type: "object",
                       required: ["userId", "voice"],
                       properties: {
                           userId: {
                               type: "string",
                               description: "User ID for the upload path",
                               example: "GPT-409"
                           },
                           voice: {
                               type: "string",
                               format: "binary",
                               description: "The voice audio file to upload"
                           }
                       }
                   }
               }
           }
       }
       #swagger.responses[200] = {
           description: 'Voice uploaded successfully',
           content: {
               "application/json": {
                   schema: {
                       type: "object",
                       properties: {
                           data: { type: "string", example: "/voices/GPT-409/1234567890.mp3" }
                       }
                   }
               }
           }
       }
       #swagger.responses[400] = { description: 'No voice file received' }
       #swagger.responses[500] = { description: 'Internal server error' }
    */
    const userId =
      req?.body?.userId ||
      req?.user?.user_id ||
      req?.user?._id ||
      "user";
    const file = req.file || req.files?.voice?.[0] || req.files?.audio?.[0];
    if (!file) {
      console.error("No Voice file received");
      return res.status(400).json({ error: "No Voice file received" });
    }

    const fileName = getFileName(".mp3");
    const uploadParams = {
      Bucket: process.env.AWS_S3_BUCKET_NAME,
      Key: `voices/${userId}/${fileName}`,
      Body: file.buffer,
      ContentType: file.mimetype || "audio/mpeg",
    };

    await s3Client.send(new PutObjectCommand(uploadParams));
    const s3Url = `/${uploadParams.Key}`;
    return res.status(200).json({ data: s3Url });
  } catch (error) {
    console.error("Error in uploadVoice:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

exports.uploadAiAdsAudio = async (req, res) => {
  /* #swagger.tags = ['Video Generation']
     #swagger.summary = 'Upload AI Ads regenerated audio to S3'
     #swagger.description = 'Service-to-service endpoint used by the Python AI Ads worker. Uploads an MP3 using the existing voice uploader and returns its relative S3 path. Requires x-secret-key authentication.'
     #swagger.security = []
     #swagger.parameters['x-secret-key'] = {
       in: 'header',
       required: true,
       type: 'string',
       description: 'Shared Python ↔ Node result-update secret.'
     }
     #swagger.requestBody = {
       required: true,
       content: {
         'multipart/form-data': {
           schema: {
             type: 'object',
             required: ['userId', 'audio'],
             properties: {
               userId: {
                 type: 'string',
                 description: 'User ID used in the S3 object path.',
                 example: 'GPT-165'
               },
               audio: {
                 type: 'string',
                 format: 'binary',
                 description: 'Regenerated MP3 audio file.'
               }
             }
           }
         }
       }
     }
     #swagger.responses[200] = {
       description: 'Audio uploaded successfully',
       content: {
         'application/json': {
           schema: {
             type: 'object',
             properties: {
               data: {
                 type: 'string',
                 example: '/voices/GPT-165/1750000000000.mp3'
               }
             }
           }
         }
       }
     }
     #swagger.responses[400] = { description: 'No audio file received' }
     #swagger.responses[401] = { description: 'Invalid or missing secret key' }
     #swagger.responses[500] = { description: 'Internal server error' }
  */
  return exports.uploadVoice(req, res);
};

exports.generateImageAndScript = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Submit request for image and script generation for Avatar type'
       #swagger.description = 'Accepts inputs for Avatar type, generates an image and script by calling Python APIs, and updates the record accordingly. This is a two-step process where the frontend first calls this endpoint to generate the image and script, and then calls the /generate-avatar-video endpoint to create the final video using those assets.'
       #swagger.requestBody = {
            required: true,
            content: {
                "application/json": {
                    schema: {
                        type: 'object',
                        required: ['inputs'],
                        properties: { 
                            inputs:  { $ref: "#/components/schemas/avatar_Payload" }
                        }
                    }
                }
            }
        } 
      */
    // * STEP 1: Validate request body using avatarSchema
    const { error, value } = inputSchemasByType.avatar.validate(
      req.body.inputs,
      {
        abortEarly: false,
      },
    );

    if (error) {
      const fieldErrors = error.details.map((d) => d.message).join("; ");
      return res.status(400).json({ success: false, error: fieldErrors });
    }

    const inputs = value;
    const userId = req.user.user_id; // Extracted from authenticateJWT middleware

    // * STEP 2: Model-based credit logic
    const selectedModel = inputs.model; // e.g., 'veo-3.1-fast'
    const durationNum = Number(inputs.duration.replace("s", "")) || 0; // Duration in seconds

    // Calculate how many credits 1 video takes: duration * model_multiplier
    const videoMinCount =
      durationNum * UnifiedCreditController.getModelDeduction(selectedModel);

    const numberOfVideos = inputs.numberOfVideos;
    // Calculate total required credits for the entire batch
    const totalRequiredCredits = numberOfVideos * videoMinCount;

    // NOTE: no freeze here. generateImageAndScript is only the preview step
    // (generates image + script for user review) — the user hasn't committed
    // to spending video credits yet. The freeze happens at generateAvatarVideo,
    // which is the actual commit. This avoids leaked holds when users preview
    // a script and walk away.
    const unifiedCheck = await UnifiedCreditController.checkCredits(
      userId,
      totalRequiredCredits,
    );

    const userRemainingCredits = unifiedCheck.remainingCredits || 0;

    if (!unifiedCheck.isAllowed) {
      if (userRemainingCredits >= videoMinCount) {
        return res.status(400).json({
          success: false,
          error: `You have only ${userRemainingCredits} credits left, which is not enough for ${numberOfVideos} videos which requires ${totalRequiredCredits} credits. Please reduce the number of videos or upgrade your plan.`,
        });
      }
      return res.status(400).json({ success: false, error: "Not enough credits" });
    }

    const video = await VideoGeneration.create({
      userId,
      inputs: value,
      status: "pending",
    });

    const videoId = video._id.toString();

    let avatarJson = null;
    if (inputs.avatarId && inputs.avatarType === "ai_library") {
      avatarJson = await Avatar.findById(inputs.avatarId).lean();
    }

    const pythonPayload = {
      sessionId: videoId,
      inputs: {
        ...inputs,
        avatarJson,
        images: inputs?.uploadedAvatars || [],
      },
      userId,
      subscription: req.user?.userSubscriptionType,
    };

    // * Call Python API to generate image and script
    await axios.post(
      adVideoApiUrl("avatar_image_script"),
      pythonPayload,
    );

    return res.status(200).json({
      success: true,
      message: "Script generation in progress",
      data: video,
    });
  } catch (err) {
    console.error("Error in generateImageAndScript:", err);

    if (err.response || err.code === "ECONNREFUSED") {
      return res.status(500).json({
        success: false,
        error: `Python API error: ${err.message}`,
      });
    }

    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.regenerateScript = async (req, res) => {
  /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Submit request tp regerate script'
       #swagger.description = 'Accepts video ID and new tone, calls Python API to regenerate the script, updates the video record with the new script, and returns the updated record. This allows users to easily regenerate just the script with a different tone without having to go through the entire video generation process again.'
       #swagger.requestBody = {
            required: true,
            content: {
                "application/json": {
                    schema: {
                        type: 'object',
                        required: ['inputs'],
                        properties: { 
                            id: { type: 'string', description: 'ID of the video record to update', example: '64a1f0e5c9d1b2a3f4e56789' },
                            tone: { type: 'string', description: 'New tone for script regeneration', example: 'friendly' }
                        }
                    }
                }
            }
        } 
      */
  try {
    const { id, tone } = req.body;

    // ✅ Validation
    if (!id || !tone) {
      return res.status(400).json({
        success: false,
        error: "id and tone are required",
      });
    }

    // ✅ Fetch video
    const video = await VideoGeneration.findById(id);
    if (!video) {
      return res.status(404).json({
        success: false,
        error: "Video not found",
      });
    }

    // ✅ Prepare payload for Python
    const payload = {
      sessionId: video._id,
      userId: video.userId,
      inputs: {
        ...video.inputs,
        tone,
      },
      subscription: req.user?.userSubscriptionType,
    };

    // ✅ Call Python service
    const pythonResponse = await axios.post(
      adVideoApiUrl("avatar_script"),
      payload,
    );

    const data = pythonResponse.data;

    if (!data.success) {
      return res.status(500).json({
        success: false,
        error: data.error || "Python service failed",
      });
    }

    // ✅ Update DB (videoPrompt → generatedScript)
    video.generatedScript = data?.creativeBrief;
    video.inputs.tone = tone; // also store tone if needed
    await video.save();

    // ✅ Send response to frontend
    return res.status(200).json({
      success: true,
      message: data.message,
      data: {
        _id: video._id,
        generatedScript: video.generatedScript,
        tone,
      },
    });
  } catch (error) {
    console.error("Error in regenerateScript:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
};

exports.updateImageAndScript = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Update generated image/script from Python worker'
       #swagger.description = 'Updates image, script, or both based on type.'
       #swagger.requestBody = {
           required: true,
           content: {
               "application/json": {
                   schema: {
                       type: 'object',
                       required: ['sessionId', 'type'],
                       properties: {
                           sessionId: { type: 'string', example: '6654abc...' },
                           type: { type: 'string', enum: ['image', 'text', 'both'] },
                           image: { type: 'string', example: 'https://...' },
                           text: { type: 'object', description: 'Generated script object' }
                       }
                   }
               }
           }
       }
    */

    const { sessionId, type, image, text, status, error } = req.body;

    if (status === 400 && error) {
      const updateFields = {
        generatedImage: "failed",
        generatedScript: "failed",
      };
      const video = await VideoGeneration.findByIdAndUpdate(
        sessionId,
        { $set: updateFields },
        { new: true, lean: true },
      );

      if (global.io) {
        global.io.to(video.userId).emit("imageScriptUpdate", {
          _id: video._id,
          userId: video.userId,
          ...updateFields,
        });
      }

      return res.status(200).json({
        success: true,
        message: "Video generation failed, record updated",
      });
    }

    // ✅ Validate
    if (!sessionId || !type) {
      return res.status(400).json({
        success: false,
        error: "sessionId and type are required",
      });
    }

    if (type === "image" && !image) {
      return res.status(400).json({
        success: false,
        error: "image is required when type is 'image'",
      });
    }

    if (type === "text" && !text) {
      return res.status(400).json({
        success: false,
        error: "text is required when type is 'text'",
      });
    }

    if (type === "both" && (!image || !text)) {
      return res.status(400).json({
        success: false,
        error: "image and text are required when type is 'both'",
      });
    }

    // ✅ Build dynamic update object
    const updateFields = {};

    if (type === "image" || type === "both") {
      updateFields.generatedImage = image;
    }

    if (type === "text" || type === "both") {
      updateFields.generatedScript = text;
    }

    // ✅ Update DB
    const video = await VideoGeneration.findByIdAndUpdate(
      sessionId,
      { $set: updateFields },
      { new: true, lean: true },
    );

    if (!video) {
      return res.status(404).json({
        success: false,
        error: "Video record not found",
      });
    }

    // emit to frontend (using userId room so it works across all tabs/reconnections)
    if (global.io) {
      global.io.to(video.userId).emit("imageScriptUpdate", {
        _id: video._id,
        userId: video.userId,
        ...updateFields,
      });
    }

    return res.status(200).json({
      success: true,
      data: video, // already lean
    });
  } catch (err) {
    console.error("Error in updateImageAndScript:", err);
    return res.status(500).json({
      success: false,
      error: err.message,
    });
  }
};

exports.generateAvatarVideo = async (req, res) => {
  /* 
      #swagger.tags = ['Video Generation']
      #swagger.summary = 'Generate avatar video using generated image and script'
      #swagger.description = 'This endpoint is called after the image and script have been generated for an Avatar type video. It takes the video ID, fetches the generated image and script from the database, and sends them to the Python API to generate the final video. Optionally accepts a script in the request body to update before generating.'
      #swagger.parameters['id'] = { in: 'path', description: 'ID of the video record to generate', required: true, schema: { type: 'string' } }
      #swagger.requestBody = {
          required: false,
          content: {
              "application/json": {
                  schema: {
                      type: 'object',
                      properties: {
                          script: { type: 'object', description: 'Script object to store in DB before generating video' }
                      }
                  }
              }
          }
      }
  */
  try {
    const { id } = req.params;
    const { script } = req.body;
    const userId = req.user.user_id;

    // * STEP 1: Fetch the video record
    const video = await VideoGeneration.findOne({ _id: id, userId });

    if (!video) {
      return res.status(404).json({
        success: false,
        error: "Avatar generation record not found",
      });
    }

    // If script is provided in request, update it in DB
    if (script) {
      video.generatedScript = script;
      video.markModified("generatedScript"); // Required for Mixed type fields
      await video.save();
    }

    if (!video.generatedImage || !video.generatedScript) {
      return res.status(400).json({
        success: false,
        error: "Image and script not yet generated for this record",
      });
    }

    const inputs = video.inputs;

    // * STEP 2: Model-based credit logic
    const selectedModel = inputs.model; // e.g., 'veo-3.1-fast'
    const durationNum = Number(inputs.duration.replace("s", "")) || 0; // Duration in seconds

    // Calculate how many credits 1 video takes: duration * model_multiplier
    const videoMinCount =
      durationNum * UnifiedCreditController.getModelDeduction(selectedModel);

    const numberOfVideos = inputs.numberOfVideos;
    // Calculate total required credits for the entire batch
    const totalRequiredCredits = numberOfVideos * videoMinCount;

    const plan = Object.keys(req.user?.userSubscriptionType || {})[0];

    logger.info(
      `[credits] generateAvatarVideo ENTER user=${userId} videoId=${id} ` +
        `model=${selectedModel} duration=${inputs.duration} numVideos=${numberOfVideos} ` +
        `totalRequired=${totalRequiredCredits}`,
    );

    // Atomic freeze — this is the commit step (generateImageAndScript was
    // just preview). Keyed by the videoId so updateVideoResult settles/releases.
    const freeze = await UnifiedCreditController.freezeCredits({
      userId,
      reservationKey: id,
      amount: totalRequiredCredits,
      meta: {
        service_type: "ad_video",
        model: selectedModel,
        duration: inputs.duration,
        numberOfVideos,
        phase: "avatarVideo",
      },
    });

    if (!freeze.ok) {
      if (freeze.reason === "NO_BASE_PLAN") {
        return res.status(403).json({
          success: false,
          error: "An active subscription plan is required.",
        });
      }
      if (freeze.reason === "INSUFFICIENT") {
        return res.status(402).json({
          success: false,
          error: "Insufficient credits",
          required: totalRequiredCredits,
          remaining: freeze.remaining,
        });
      }
      return res.status(503).json({
        success: false,
        error: "Could not reserve credits. Please try again.",
      });
    }

    // * STEP 2: Send to Python for video generation
    const pythonPayload = {
      sessionId: id,
      inputs: {
        ...video.inputs,
        script: video.generatedScript,
        firstFrameUrl: video.generatedImage,
      },
      userId,
      subscription: req.user?.userSubscriptionType,
      watermark: plan == "8" ? true : false,
    };

    try {
      const pythonResponse = await axios.post(
        adVideoApiUrl("avatar"),
        pythonPayload,
      );

      if (pythonResponse.status === 200) {
        await VideoGeneration.updateOne(
          { _id: id },
          { $set: { status: "processing" } },
        );

        return res.status(200).json({
          success: true,
          message: "Avatar video generation request submitted successfully",
          data: video,
        });
      }
    } catch (pythonErr) {
      // Python never accepted the job → refund the freeze.
      await UnifiedCreditController.releaseCredits(id);
      throw pythonErr;
    }
  } catch (err) {
    console.error("Error in generateAvatarVideo:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// Recreate for AI Avatar: clone an existing avatar record (inputs + generated image
// + script) into a new doc with status="copy". "copy" is hidden from My Space
// (getAllVideos excludes it), and generateAvatarVideo flips it to "processing" when
// the user presses Generate, so the original video is never overwritten.
// No credits are charged here; they are frozen later by generateAvatarVideo.
exports.copyAvatarVideo = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Copy an AI Avatar video for Recreate'
       #swagger.parameters['id'] = { in: 'path', required: true, schema: { type: 'string' }, description: 'ID of the avatar video record to copy' } */
    const { id } = req.params;
    const userId = req.user.user_id;

    // A malformed id throws a CastError here; the catch below returns 500 like
    // getVideoById does for the same input.
    const original = await VideoGeneration.findOne({
      _id: id,
      userId,
      "inputs.type": "avatar",
    }).lean();

    if (!original) {
      return res.status(404).json({
        success: false,
        error: "Avatar video not found",
      });
    }

    const hasImage =
      typeof original.generatedImage === "string" &&
      original.generatedImage &&
      original.generatedImage !== "failed";
    const hasScript = original.generatedScript && original.generatedScript !== "failed";
    if (!hasImage || !hasScript) {
      return res.status(409).json({
        success: false,
        error: "This video has no saved avatar image and script to reuse",
      });
    }

    // Strip Mongo internals and everything produced by the original render.
    const {
      _id,
      createdAt,
      updatedAt,
      __v,
      results,
      videoSegments,
      promptPercentage,
      status,
      stage,
      ...rest
    } = original;

    const copy = await VideoGeneration.create({
      ...rest,
      userId,
      status: "copy",
      results: [],
      videoSegments: [],
      promptPercentage: 10,
    });

    return res.status(200).json({
      success: true,
      message: "Avatar video copied. Use the new id with generate-avatar-video.",
      id: copy._id.toString(),
      data: copy,
    });
  } catch (err) {
    console.error("Error in copyAvatarVideo:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.downloadMediaZip = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Download multiple media files as a ZIP'
       #swagger.description = 'Accepts an array of URLs, fetches each file, and streams them back as a single ZIP archive.'
       #swagger.requestBody = {
           required: true,
           content: {
               "application/json": {
                   schema: {
                       type: 'object',
                       required: ['urls'],
                       properties: {
                           urls: { type: 'array', items: { type: 'string' }, example: ['https://...', 'https://...'] },
                           zipName: { type: 'string', example: 'videos.zip' }
                       }
                   }
               }
           }
       }
    */
    const { urls, zipName = "media.zip" } = req.body;

    if (!Array.isArray(urls) || urls.length === 0) {
      return res
        .status(400)
        .json({ success: false, error: "urls must be a non-empty array" });
    }

    res.setHeader("Content-Disposition", `attachment; filename="${zipName}"`);
    res.setHeader("Content-Type", "application/zip");

    const archive = archiver("zip", { zlib: { level: 5 } });

    archive.on("error", (err) => {
      console.error("Archiver error:", err);
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: err.message });
      }
    });

    archive.pipe(res);

    await Promise.all(
      urls.map(async (url, index) => {
        const response = await axios({
          url,
          method: "GET",
          responseType: "stream",
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          },
        });
        const fileName =
          url.split("/").pop().split("?")[0] || `file_${index + 1}`;
        archive.append(response.data, { name: fileName });
      }),
    );

    await archive.finalize();
  } catch (err) {
    console.error("Error in downloadMediaZip:", err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: err.message });
    }
  }
};

exports.downloadMedia = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Download media from URL'
       #swagger.description = 'Proxies a media URL and serves it as a download attachment to the frontend.'
       #swagger.parameters['url'] = { in: 'query', description: 'URL of the media to download', required: true, schema: { type: 'string' } }
    */
    const { url } = req.query;
    if (!url) {
      return res.status(400).json({ success: false, error: "URL is required" });
    }

    const response = await axios({
      url,
      method: "GET",
      responseType: "stream",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
    });

    const contentType =
      response.headers["content-type"] || "application/octet-stream";
    const fileName = url.split("/").pop().split("?")[0] || "download";

    res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
    res.setHeader("Content-Type", contentType);

    response.data.pipe(res);
  } catch (err) {
    console.error("Error in downloadMedia:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

// -------------------------------------------------------------------------------
// AI Ads Controllers  (use VideoGeneration model ï¿½ no separate AiAds model)
// -------------------------------------------------------------------------------

// --- 0. validateAiAdsImages (Seedance 2.5 face detection) ---------------------
exports.validateAiAdsImages = async (req, res) => {
  try {
    const { images } = req.body;
    if (!Array.isArray(images) || images.length === 0) {
      return res.status(400).json({ valid: false, message: "images array is required" });
    }
    const pythonUrl = adVideoApiUrl("ai_ads_validate_images");
    if (!pythonUrl) {
      return res.status(500).json({ valid: false, message: "Image validation service not configured" });
    }
    const pythonRes = await axios.post(pythonUrl, { images });
    return res.status(pythonRes.status).json(pythonRes.data);
  } catch (err) {
    if (err.response) {
      return res.status(err.response.status).json(err.response.data);
    }
    return res.status(500).json({ valid: false, message: err.message });
  }
};

// --- 1. generateScene ---------------------------------------------------------
exports.generateScene = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Step 1 — Generate AI Ads scenes'
       #swagger.description = 'Creates a VideoGeneration session (type=ai_ads), checks credits, and fires scene generation to the Python engine. Returns sessionId immediately. Listen for aiAdsScenesReady on Socket.io.'
       #swagger.security = [{ "BearerAuth": [] }]
       #swagger.requestBody = {
         required: true,
         content: { "application/json": { "schema": { "$ref": "#/components/schemas/aiAdsGenerateSceneProduct_Payload" } } }
       }
    */
    const { error, value } = generateSceneSchema.validate(req.body, {
      abortEarly: false,
    });
    if (error) {
      const msg = error.details.map((d) => d.message).join("; ");
      return res.status(400).json({ success: false, error: msg });
    }

    const { inputs, watermark } = value;
    const userId = req.user.user_id;
    const plan = Object.keys(req.user?.userSubscriptionType || {})[0];
    const applyWatermark = plan === "8" ? true : (watermark ?? false);

    // Credit check (same formula as regular video types)
    const durationSec = Number(String(inputs.duration).replace("s", "")) || 0;
    const totalRequired = durationSec * UnifiedCreditController.getModelDeduction(inputs.model) * (inputs.numberOfVideos || 1);
    const unifiedCheck = await UnifiedCreditController.checkCredits(userId, totalRequired);

    if (!unifiedCheck.isAllowed) {
      const remaining = unifiedCheck.remainingCredits || 0;
      if (remaining > 0) {
        return res.status(400).json({
          success: false,
          error: `Not enough credits. You need ${totalRequired} but only have ${remaining}.`,
        });
      }
      return res.status(403).json({ success: false, error: "Not enough credits" });
    }

    const { brandName, productName, productDescription, ...restInputs } = inputs;
    const pythonInputs = {
      ...restInputs,
      captionsEnabled: inputs.captionsEnabled ?? false,
      // Frontend sends brandName (brand) or productName (product) → Python expects "name"
      ...(brandName || productName ? { name: brandName || productName } : {}),
      ...(productDescription ? { description: productDescription } : {}),
    };

    // Step 1: Validate inputs via Python before creating any record
    let validateRes;
    try {
      validateRes = await axios.post(adVideoApiUrl("ai_ads_validate"), {
        inputs: pythonInputs,
      });
    } catch (err) {
      if (err.response) {
        return res.status(err.response.status).json(err.response.data);
      }
      return res.status(500).json({ error: err.message });
    }

    const { valid} = validateRes.data || {};

    // If validation fails , return Python response directly
    if (!valid) {
      return res.status(400).json(validateRes.data);
    }

    // Step 2: Create VideoGeneration record with type "ai_ads"
    const record = await VideoGeneration.create({
      userId,
      inputs: { ...inputs, type: "ai_ads" },
      watermark: applyWatermark,
      status: "pending",
    });

    const sessionId = record._id.toString();

    // Step 3: Fire-and-forget scene generation to Python
    const pythonPayload = { sessionId, userId, watermark: applyWatermark, inputs: pythonInputs, subscription: req.user?.userSubscriptionType };
    axios
      .post(adVideoApiUrl("ai_ads_generate_scene"), pythonPayload)
      .catch((err) => {
        const pythonError = err.response?.data?.error || err.message;
        console.error("Error sending generate-scene to Python:", pythonError);
        logger.error(`[AI Ads] generate-scene python call failed: ${pythonError}`);
        VideoGeneration.findByIdAndUpdate(sessionId, {
          status: "failed",
          sceneError: pythonError,
        }).catch(() => { });
        if (global.io) {
          // Initial generation failure → whole session is dead → frontend shows full-page error
          global.io.to(userId).emit("aiAdsScenesFailed", {
            sessionId,
            event: "sessionFailed",
            error: pythonError,
          });
        }
      });

    return res.status(200).json({
      success: true,
      message: "Scene generation in progress. Listen on socket 'aiAdsScenesReady'.",
      sessionId,
      data: record,
    });
  } catch (err) {
    console.error("Error in generateScene:", err);
    logger.error(`[AI Ads] generateScene error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// --- 2. regenerateScene -------------------------------------------------------
exports.regenerateScene = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Step 1b — Regenerate specific AI Ads scenes'
       #swagger.description = 'Re-generates one or more scenes of an existing AI Ads session. Use to refresh images, scripts, or both. Results arrive via aiAdsScenesReady socket event.'
       #swagger.security = [{ "BearerAuth": [] }]
       #swagger.requestBody = {
         required: true,
         content: { "application/json": { "schema": { "$ref": "#/components/schemas/aiAdsRegenerateScene_Payload" } } }
       }
    */
    const { error, value } = regenerateSceneSchema.validate(req.body, {
      abortEarly: false,
    });
    if (error) {
      const msg = error.details.map((d) => d.message).join("; ");
      return res.status(400).json({ success: false, error: msg });
    }

    const { sessionId, segments } = value;
    const userId = req.user.user_id;

    // Find existing record
    const record = await VideoGeneration.findOne({
      _id: sessionId,
      userId,
      "inputs.type": "ai_ads",
    });
    if (!record) {
      return res.status(404).json({ success: false, error: "AI Ads session not found" });
    }
    const inputs = record.inputs || {};
    const scenes =
      record.scenes?.length
        ? record.scenes
        : record.inputs?.scenes || [];

    // ── Derive authoritative `deduct` flag per segment from the DB ─────────
    // The frontend sends a `deduct` hint based on what it renders, but the DB
    // is the source of truth. We OVERRIDE the frontend's claim with the DB
    // state to prevent cheating in both directions:
    //   - Frontend claims deduct:false on a scene that DOES have a
    //     frameImageUrl → backend forces deduct:true (would-be cheat blocked).
    //   - Frontend claims deduct:true on a scene that has NO frameImageUrl →
    //     backend forces deduct:false (refunds an honest mistake; frontend
    //     and backend should agree, this just makes the backend defensive).
    const sceneBySegment = new Map(
      (scenes || []).map((s) => {
        const sceneObj = typeof s.toObject === "function" ? s.toObject() : s;
        return [sceneObj.segmentNumber, sceneObj];
      })
    );
    const validatedSegments = segments.map((seg) => {
      const prior = sceneBySegment.get(seg.segmentNumber);
      const hasPriorImage = !!prior?.frameImageUrl;
      // Authoritative: deduct iff the DB shows a prior successful image.
      return { ...seg, deduct: hasPriorImage };
    });

    // Upfront credit check — only segments that are (a) image-related and
    // (b) validated-billable count toward credits required.
    const billableSegments = validatedSegments.filter(
      (seg) =>
        (seg.regenerate === "image" || seg.regenerate === "both") &&
        seg.deduct === true
    );
    const regenImageCredits = await getAiAdsRegenImageCredits(inputs.model);
    if (billableSegments.length > 0 && regenImageCredits == null) {
      return res.status(409).json({
        success: false,
        error: "AI Ads image regeneration is not configured for this model.",
      });
    }
    const creditsNeeded = billableSegments.length * (regenImageCredits || 0);

    // Atomic freeze for this regen request. updateSceneResult finds the
    // receipt via meta.regenSessionId and settles with the actual successful
    // billable count. The key embeds a timestamp+nonce so concurrent regens
    // on the same session each get their own reservation (FIFO settle).
    let regenReservationKey = null;
    if (creditsNeeded > 0) {
      regenReservationKey = `regen:${sessionId}:${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      const freeze = await UnifiedCreditController.freezeCredits({
        userId,
        reservationKey: regenReservationKey,
        amount: creditsNeeded,
        meta: {
          service_type: "ai_ads_scene_regen",
          regenSessionId: sessionId,
          perScene: regenImageCredits,
          expectedBillable: billableSegments.length,
        },
      });
      if (!freeze.ok) {
        if (freeze.reason === "NO_BASE_PLAN") {
          return res.status(403).json({
            success: false,
            error: "An active subscription plan is required.",
          });
        }
        if (freeze.reason === "INSUFFICIENT") {
          return res.status(400).json({
            success: false,
            error: `Not enough credits. You need ${creditsNeeded} but only have ${freeze.remaining}.`,
          });
        }
        return res.status(503).json({
          success: false,
          error: "Could not reserve credits. Please try again.",
        });
      }
    }


    // Match generateScene python payload formatting
    const {
      brandName,
      productName,
      productDescription,
      ...restInputs
    } = inputs;

    const pythonInputs = {
      ...restInputs,
      ...(brandName || productName ? { name: brandName || productName } : {}),
      ...(productDescription ? { description: productDescription } : {}),
    };

    // Build flat scenes array for Python (combined image + text per segment)
    const scenesPayload = (scenes || []).map(s => {
      const scene = typeof s.toObject === "function" ? s.toObject() : { ...s };
      return {
        segmentNumber: scene.segmentNumber,
        goal: scene.goal,
        durationSeconds: scene.durationSeconds,
        frameImageUrl: scene.frameImageUrl,
        sceneDescription: scene.sceneDescription,
        audioDirection: scene.audioDirection,
        tone: scene.tone,
        indianAccent: scene.indianAccent,
        script: scene.script,
      };
    });

    const pythonPayload = {
      sessionId,
      userId,
      // Use validatedSegments so Python receives the corrected deduct flag.
      // Python must echo each segment's `deduct` back in the callback per
      // segment (under image[*].deduct on success, image[*].deduct on
      // partial_error). See updateSceneResult for how it's consumed.
      segments: validatedSegments,
      inputs: pythonInputs,
      scenes: scenesPayload,
    };

    // Fire-and-forget to Python
    axios
      .post(adVideoApiUrl("ai_ads_regenerate_scene"), pythonPayload)
      .catch(async (err) => {
        const pythonError = err.response?.data?.error || err.message;
        console.error("Error sending regenerate-scene to Python:", pythonError);
        logger.error(`[AI Ads] regenerate-scene python call failed: ${pythonError}`);
        await VideoGeneration.findByIdAndUpdate(sessionId, {
          status: "pending",
        }).catch(() => { });

        // Python rejected the job → refund the freeze immediately.
        if (regenReservationKey) {
          await UnifiedCreditController.releaseCredits(regenReservationKey).catch(
            (e) =>
              logger.error(
                `[AI Ads] regen freeze release failed for ${regenReservationKey}: ${e.message}`,
              ),
          );
        }

        // Mark only the segments that were being regenerated as failed.
        // The rest of the session is untouched — frontend keeps showing all
        // other scenes intact, and only the failed segments show Retry.
        // Two outcomes per failed segment:
        //   (a) Scene HAD a prior image (validatedSegments[*].deduct === true)
        //       → preserve old image; emit aiAdsSceneRegenFailed for toast.
        //   (b) Scene had NO prior image → mark imageFailed; emit
        //       aiAdsScenesFailed/sceneImageFailed so failure card renders.
        if (Array.isArray(validatedSegments)) {
          for (const seg of validatedSegments) {
            const segNum = seg?.segmentNumber;
            if (segNum == null) continue;
            const regenType = seg?.regenerate;
            const isImageRelated = regenType === "image" || regenType === "both";

            if (isImageRelated && seg.deduct === true) {
              // (a) Preserve old image. No DB write to imageFailed.
              if (global.io) {
                global.io.to(userId).emit("aiAdsSceneRegenFailed", {
                  sessionId,
                  segmentNumber: segNum,
                  error: pythonError,
                });
              }
              continue;
            }

            if (isImageRelated) {
              // (b) Scene never had a successful image — mark imageFailed.
              await VideoGeneration.updateOne(
                { _id: sessionId, "scenes.segmentNumber": segNum },
                {
                  $set: {
                    "scenes.$.imageFailed": true,
                    "scenes.$.imageError": pythonError,
                  },
                }
              ).catch(() => { });
            }
            if (global.io) {
              global.io.to(userId).emit("aiAdsScenesFailed", {
                sessionId,
                event: "sceneImageFailed",
                segmentNumber: segNum,
                error: pythonError,
              });
            }
          }
        } else if (global.io) {
          // Fallback — segments array missing for some reason. Emit session-level
          // failure so frontend at least surfaces the error somehow.
          global.io.to(userId).emit("aiAdsScenesFailed", {
            sessionId,
            event: "sessionFailed",
            error: pythonError,
          });
        }
      });

    return res.status(200).json({
      success: true,
      message: "Scene regeneration in progress. Listen on socket 'aiAdsScenesReady'.",
      sessionId,
    });
  } catch (err) {
    console.error("Error in regenerateScene:", err);
    logger.error(`[AI Ads] regenerateScene error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
};



// --- 4. Python Callback — Scene Result -----------------------------------------
// Dispatches by (type, imageStatus, success) into one of the 5 Python scenarios:
//   1) type="text"  → save all scenes (frameImageUrl=null), status="processing"
//   2) type="image" + imageStatus="partial"  → patch frameImageUrl on one scene
//   3) type="image" + imageStatus="complete" → patch final frame + status="completed"
//   4) type="error" + imageStatus="partial_error" → mark scene.imageFailed, session continues
//   5) type="error" + status=400/success=false → full pipeline crash, status="failed"
// Regenerate callbacks (isRegenerate=true) take a separate smart-merge path.
exports.updateSceneResult = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = '[Python Callback] Scene result'
       #swagger.description = 'Called by the Python AI engine during scene generation. Fires incrementally: once with type=text (all scenes, no images), then per-image with type=image + imageStatus=partial|complete, plus error variants. Stores scenes in DB and emits aiAdsScenesReady / aiAdsScenesFailed with an "event" discriminator.'
       #swagger.security = []
       #swagger.requestBody = {
         required: true,
         content: { "application/json": { "schema": { "$ref": "#/components/schemas/aiAdsSceneResultCallback_Payload" } } }
       }
    */
    const { sessionId } = req.params;
    const {
      status,         // 200 success, 400 full crash
      image,          // [{ segmentNumber, frameImageUrl }]
      text,           // [{ segmentNumber, goal, ..., script[] }]
      totalSegments,
      totalDuration,
      characterGender, // "female" | "male" — resolved by Python during blueprint
      type,           // "text" | "image" | "error" | "both"
      imageStatus,    // "" | "partial" | "complete" | "partial_error"
      error,
      success,
      isRegenerate,
    } = req.body;

    logger.info(
      `[AI Ads] Scene callback ${sessionId}: type=${type}, imageStatus=${imageStatus}, status=${status}`
    );

    const record = await VideoGeneration.findOne({
      _id: sessionId,
      "inputs.type": "ai_ads",
    });
    if (!record) {
      return res.status(404).json({ success: false, error: "AI Ads session not found" });
    }

    // ───── Script PREVIEW path (Step 1 of translate/rewrite) ────────────────
    // previewRegenerateScript set previewState="processing" before firing
    // Python. Python delivers the new script through THIS shared callback, but
    // for a preview we must NOT touch the completed video — no scenes/status/
    // version writes. Just forward the script to the modal and clear the flag.
    if (record.previewState === "processing") {
      const previewFailed = type === "error" || success === false || status === 400;
      await VideoGeneration.findByIdAndUpdate(sessionId, {
        previewState: "idle",
      }, NO_TOUCH).catch(() => {});

      if (previewFailed) {
        if (global.io) {
          global.io.to(record.userId).emit("aiAdsTranslateScriptFailed", {
            sessionId,
            error: error || "Failed to generate the script. Please try again.",
          });
        }
        return res.json({ success: true, message: "Preview script failure recorded" });
      }

      // `text` carries the per-segment scenes (each with timestamped script
      // lines + validation limits). Forward verbatim; the modal renders it.
      if (global.io) {
        global.io.to(record.userId).emit("aiAdsTranslateScriptReady", {
          sessionId,
          scenes: Array.isArray(text) ? text : [],
          totalSegments,
          totalDuration,
        });
      }
      return res.json({ success: true, message: "Preview script delivered" });
    }

    // ───── Regenerate path (smart merge per-scene, per-type) ────────────────
    if (isRegenerate === true) {
      // Build prior-state lookup BEFORE any merge so we can decide:
      //   - per-segment credit deduction (echoed `deduct` from Python)
      //   - regen-failure UX: preserve old image vs mark as failed
      const existingScenes = record.scenes || [];
      const priorSceneByNum = new Map();
      existingScenes.forEach((s) => {
        const sceneObj = typeof s.toObject === "function" ? s.toObject() : s;
        priorSceneByNum.set(sceneObj.segmentNumber, sceneObj);
      });

      // ── Regen failure guard ──────────────────────────────────────────────
      // Python reports the regen failed for one or more segments. Two
      // outcomes per segment:
      //   (a) Scene HAD a prior frameImageUrl → preserve the old image in
      //       DB, do NOT set imageFailed; emit aiAdsSceneRegenFailed so the
      //       frontend can show a toast without flipping the card to the
      //       error view.
      //   (b) Scene had NO prior image (initial-failure recovery) → mark
      //       imageFailed and emit aiAdsScenesFailed/sceneImageFailed so the
      //       frontend keeps the failure card visible with a Retry button.
      const regenFailed =
        type === "error" || success === false || status === 400;
      if (regenFailed) {
        const failedSegNums = Array.isArray(image)
          ? image.map((img) => img?.segmentNumber).filter((n) => n != null)
          : [];

        if (failedSegNums.length === 0) {
          // No per-segment info — treat as session-level regen failure.
          if (global.io) {
            global.io.to(record.userId).emit("aiAdsSceneRegenFailed", {
              sessionId,
              error: error || "Regeneration failed",
            });
          }
          return res.json({ success: true, message: "Regen failure recorded" });
        }

        for (const segNum of failedSegNums) {
          const prior = priorSceneByNum.get(segNum);
          const hadPriorImage = !!prior?.frameImageUrl;

          if (hadPriorImage) {
            // (a) Preserve old image; no DB write to imageFailed.
            if (global.io) {
              global.io.to(record.userId).emit("aiAdsSceneRegenFailed", {
                sessionId,
                segmentNumber: segNum,
                error: error || "Failed to regenerate this scene",
              });
            }
          } else {
            // (b) Scene never had a working image — mark imageFailed.
            await VideoGeneration.updateOne(
              { _id: sessionId, "scenes.segmentNumber": segNum },
              {
                $set: {
                  "scenes.$.imageFailed": true,
                  "scenes.$.imageError": error || "Image generation failed",
                },
              }
            );
            if (global.io) {
              global.io.to(record.userId).emit("aiAdsScenesFailed", {
                sessionId,
                event: "sceneImageFailed",
                segmentNumber: segNum,
                error: error || "Image generation failed for this scene",
              });
            }
          }
        }
        return res.json({ success: true, message: "Regen failure recorded" });
      }

      const segmentMap = new Map();

      if (Array.isArray(text)) {
      text.forEach((t) => {
        segmentMap.set(t.segmentNumber, { ...t });
      });
      }

      if (Array.isArray(image)) {
        image.forEach((img) => {
          const existing = segmentMap.get(img.segmentNumber) || {};
        segmentMap.set(img.segmentNumber, {
          ...existing,
          ...img,
        });
        });
      }

      const processedScenes = Array.from(segmentMap.values()).sort(
        (a, b) => a.segmentNumber - b.segmentNumber
      );

      const updatedScenes = existingScenes.map((existingScene) => {
        const existing = typeof existingScene.toObject === "function"
          ? existingScene.toObject()
          : { ...existingScene };
        const regen = processedScenes.find(
          (r) => r.segmentNumber === existing.segmentNumber
        );
        if (!regen) return existing;

        const regenType = type || "both";
        if (regenType === "image") {
          return {
            ...existing,
            frameImageUrl: regen.frameImageUrl ?? existing.frameImageUrl,
            sceneDescription: regen.sceneDescription ?? existing.sceneDescription,
            imageFailed: false,
            imageError: null,
          };
        }
        if (regenType === "text") {
          return {
            ...existing,
            script: regen.script ?? existing.script,
            audioDirection: regen.audioDirection ?? existing.audioDirection,
            goal: regen.goal ?? existing.goal,
            durationSeconds: regen.durationSeconds ?? existing.durationSeconds,
            sceneDescription: regen.sceneDescription ?? existing.sceneDescription,
            tone: regen.tone ?? existing.tone,
            indianAccent: regen.indianAccent ?? existing.indianAccent,
          };
        }
        return { ...existing, ...regen, imageFailed: false, imageError: null };
      });

      const updatedRecord = await VideoGeneration.findByIdAndUpdate(
        sessionId,
        { $set: { scenes: updatedScenes, status: "pending" } },
        { new: true }
      );

      // Per-segment credit deduction.
      //   - Skip if Python returned no new frameImageUrl for the segment.
      //   - Trust `deduct` echoed by Python (validated at regenerateScene
      //     against DB). Fallback: if `deduct` is missing from the echo,
      //     derive from the prior DB state (hadPriorImage → deductible).
      let billableCount = 0;
      const billingTrace = [];
      if (Array.isArray(image)) {
        for (const img of image) {
          if (!img || !img.frameImageUrl) {
            billingTrace.push({ seg: img?.segmentNumber, decision: "skip:no-new-url" });
            continue;
          }
          const hadPriorImage = !!priorSceneByNum.get(img.segmentNumber)?.frameImageUrl;
          const shouldDeduct =
            img.deduct === true ||
            (img.deduct === undefined && hadPriorImage);
          if (!shouldDeduct) {
            billingTrace.push({ seg: img.segmentNumber, decision: "skip:free-retry" });
            continue;
          }
          billingTrace.push({ seg: img.segmentNumber, decision: "billable" });
          billableCount += 1;
        }
      }
      logger.info(
        `[AI Ads] Regen ${sessionId} billing: ${JSON.stringify(billingTrace)}, total=${billableCount}`
      );

      // Settle the regen freeze: the oldest reservation for this session
      // gets `billableCount × configured regeneration charge` debited; the rest of
      // its hold is refunded (covers partial-failure refunds for free).
      // If no receipt exists (legacy in-flight regen), fall back to deduct.
      try {
        const regenImageCredits = await getAiAdsRegenImageCredits(
          record.inputs?.model,
        );
        const actualCharge = billableCount * (regenImageCredits || 0);
        const settleResult = await UnifiedCreditController.settleByMeta(
          { "meta.regenSessionId": sessionId },
          actualCharge,
        );
        if (!settleResult.ok && settleResult.reason === "NO_RECEIPT") {
          if (billableCount > 0) {
            await UnifiedCreditController.deductCredits(
              record.userId,
              actualCharge,
              {
                model: record.inputs?.model,
                service_type: "ai_ads_scene_regen_image",
                session_id: sessionId,
              },
            );
          }
        }
        emitCreditStatus(record.userId).catch(() => {});
      } catch (deductErr) {
        logger.error(
          `[AI Ads] regenerate credit settle failed for ${sessionId}: ${deductErr.message}`
        );
      }

      if (global.io) {
        global.io.to(record.userId).emit("aiAdsScenesReady", {
          sessionId,
          event: "regenerated",
          scenes: processedScenes,
          totalSegments: updatedRecord.totalSegments,
          totalDuration: updatedRecord.totalDuration,
        });
      }
      return res.json({ success: true, message: "Scene regenerated" });
    }

    // ───── Scenario 5: full pipeline crash ──────────────────────────────────
    const isFullCrash =
      type === "error" &&
      (!imageStatus || imageStatus === "") &&
      (success === false || status === 400);
    if (isFullCrash) {
      const sceneError = error || "Scene generation failed";
      await VideoGeneration.findByIdAndUpdate(sessionId, {
        status: "failed",
        sceneError,
      });
      // Refund every active regen freeze for this session — no scenes
      // succeeded so all reserved credits are returned in full.
      await UnifiedCreditController.releaseByMeta({
        "meta.regenSessionId": sessionId,
      });
      if (global.io) {
        global.io.to(record.userId).emit("aiAdsScenesFailed", {
          ...req.body,
          sessionId,
          event: "sessionFailed",
          error: sceneError,
        });
      }
      return res.json({ success: true, message: "Session failure recorded" });
    }

    // ───── Scenario 4: per-scene image failure (session continues) ──────────
    if (type === "error" && imageStatus === "partial_error" && Array.isArray(image)) {
      for (const imgData of image) {
        await VideoGeneration.updateOne(
          { _id: sessionId, "scenes.segmentNumber": imgData.segmentNumber },
          {
            $set: {
              "scenes.$.imageFailed": true,
              "scenes.$.imageError": error || "Image generation failed",
            },
          }
        );
        if (global.io) {
          // Spread the full Python payload first so frontend has all context
          // (type, imageStatus, image[], text[], totalSegments, etc.), then
          // overlay our discriminators on top.
          global.io.to(record.userId).emit("aiAdsScenesFailed", {
            ...req.body,
            sessionId,
            event: "sceneImageFailed",
            segmentNumber: imgData.segmentNumber,
            error: error || "Image generation failed for this scene",
          });
        }
      }
      return res.json({ success: true, message: "Scene image failure recorded" });
    }

    // ───── Scenario 1: text callback — create all scenes (no frames yet) ────
    if (type === "text" && Array.isArray(text) && text.length > 0) {
      const scenes = text.map((t) => ({
        ...t,
        frameImageUrl: null,
        imageFailed: false,
        imageError: null,
      }));

      const textUpdate = {
        scenes,
        totalSegments: totalSegments || scenes.length,
        totalDuration: totalDuration || record.totalDuration,
        status: "pending",
        sceneError: null,
      };
      if (characterGender) {
        textUpdate["inputs.characterGender"] = characterGender;
      }

      const updatedRecord = await VideoGeneration.findByIdAndUpdate(
        sessionId,
        { $set: textUpdate },
        { new: true }
      );

      if (global.io) {
        global.io.to(record.userId).emit("aiAdsScenesReady", {
          sessionId,
          event: "text",
          scenes: updatedRecord.scenes,
          totalSegments: updatedRecord.totalSegments,
          totalDuration: updatedRecord.totalDuration,
        });
      }
      return res.json({ success: true, message: "Text scenes saved" });
    }

    // ───── Scenarios 2 & 3: image callback (partial or complete) ────────────
    if (type === "image" && Array.isArray(image) && image.length > 0) {
      const isComplete = imageStatus === "complete";

      for (const imgData of image) {
        await VideoGeneration.updateOne(
          { _id: sessionId, "scenes.segmentNumber": imgData.segmentNumber },
          {
            $set: {
              "scenes.$.frameImageUrl": imgData.frameImageUrl,
              "scenes.$.imageFailed": false,
              "scenes.$.imageError": null,
            },
          }
        );
        if (global.io) {
          global.io.to(record.userId).emit("aiAdsScenesReady", {
            sessionId,
            event: isComplete ? "imageComplete" : "imagePartial",
            segmentNumber: imgData.segmentNumber,
            frameImageUrl: imgData.frameImageUrl,
          });
        }
      }

      return res.json({ success: true, message: `Image ${imageStatus || "patch"} saved` });
    }

    // ───── Fallback — unrecognized callback shape ────────────────────────────
    logger.warn(
      `[AI Ads] Unrecognized scene callback for ${sessionId}: type=${type}, imageStatus=${imageStatus}, status=${status}`
    );
    return res.json({ success: true, message: "Callback received but not actionable" });
  } catch (err) {
    console.error("Error in updateSceneResult:", err);
    logger.error(
      `[AI Ads] updateSceneResult error for ${req.params.sessionId}: ${err.message}`
    );
    return res.status(500).json({ success: false, error: err.message });
  }
};

// --- 5. Python Callback ï¿½ AI Ads Video Result ---------------------------------
exports.updateAiAdsVideoResult = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = '[Python Callback] Video result'
       #swagger.description = 'Called by the Python AI engine when video generation completes. Protected by secret key — NOT called by the frontend. Stores result in results[].url (same field as ugc/broll/avatar/clone) and emits aiAdsVideoReady via Socket.io.'
       #swagger.security = []
       #swagger.requestBody = {
         required: true,
         content: { "application/json": { "schema": { "$ref": "#/components/schemas/aiAdsVideoResultCallback_Payload" } } }
       }
    */
    const { sessionId } = req.params;
    const {
      userId: pythonUserId,
      videoStatus,        // 200 = success, 400/500/529 = error
      url,                // merged video URL (empty string on error)
      duration,           // string e.g. "30" (seconds)
      model: pythonModel, // e.g. "veo-3.1-fast"
      error,              // error message (empty string on success)
      watermark,          // boolean — whether watermark was applied
      watermarkUrl,       // watermarked video URL (empty string if no watermark)

      // ── Voice-regenerate fields (present only when isVoiceRegenerate) ───────
      // The finished voice re-render lands on THIS same callback, distinguished
      // by isVoiceRegenerate. These populate the new per-version results[].aiAds.
      isVoiceRegenerate,  // true = voice re-render callback, not first-time video
      regenType,          // "voice" | "translate" | "rewrite"
      voiceProvider,      // voice used for this version
      voiceId,
      voiceName,
      language,           // this version's language (Python owns the value)
      scenes,             // structured per-version script (mirrors scenes[].script)
    } = req.body;

    logger.info(
      `[AI Ads] Received video callback for sessionId ${sessionId}: videoStatus=${videoStatus}`
    );

    logger.info(
      `[credits] updateAiAdsVideoResult ENTER session=${sessionId} videoStatus=${videoStatus}`,
    );

    const record = await VideoGeneration.findOne({
      _id: sessionId,
      "inputs.type": "ai_ads",
    });
    if (!record) {
      logger.warn(
        `[credits] updateAiAdsVideoResult 404 session=${sessionId} — no AI Ads record`,
      );
      return res.status(404).json({ success: false, error: "AI Ads session not found" });
    }
    // ── Voice-regenerate branch ────────────────────────────────────────────
    // Handled BEFORE the status-based duplicate guard below: doc.status stays
    // "completed" throughout a voice regen, so that guard would otherwise
    // swallow this callback. Dedupe instead on regenState — a stray/duplicate
    // callback finds regenState !== "processing". version is NOT moved here;
    // the user commits it via /ai-ads/select-version ("Keep this one").
    // Voice-regen completion can arrive on EITHER callback endpoint. Detect it
    // robustly by regenState (a regen is in flight) — no dependency on Python
    // sending an isVoiceRegenerate flag. The generic /video/update-result path
    // uses the same detection. Whichever endpoint Python actually calls, the
    // voice regen is handled and never falls into the dup-guard below.
    logger.info(
      `[updateAiAdsVideoResult] session=${sessionId} regenState=${record.regenState} ` +
        `isVoiceRegenerate=${isVoiceRegenerate} videoStatus=${videoStatus}`,
    );
    if (record.regenState === "processing") {
      logger.info(
        `[AI Ads] voice-regen completion DETECTED (ai-ads endpoint) session=${sessionId} ` +
          `regenType=${record.pendingRegen?.regenType} — appending version`,
      );
      await applyAiAdsVoiceRegen(record, {
        url,
        watermarkUrl,
        model: pythonModel,
        duration,
        videoStatus,
        error,
        watermark,
      });
      return res.json({ success: true, message: "AI Ads voice result processed" });
    }

    // Duplicate-callback guard. If the record is already in a terminal state,
    // a prior callback already settled or released the freeze. Running again
    // would NO_RECEIPT-fallthrough into deductCredits and double-charge.
    if (record.status === "completed" || record.status === "failed") {
      logger.warn(
        `[credits] updateAiAdsVideoResult DUPLICATE session=${sessionId} ` +
          `prior_status=${record.status} new_videoStatus=${videoStatus} ` +
          `— skipping credit work`,
      );
      return res.json({ success: true, duplicate: true });
    }

    // Resolve fields — use Python body first, fall back to DB record
    const userId = pythonUserId || record.userId;
    const model = pythonModel || record.inputs?.model;

    // Parse duration from Python string (e.g. "30") to number
    const durationInSeconds = Number(duration) || 0;

    // videoStatus === 200 means success
    const isSuccess = videoStatus === 200;

    if (isSuccess) {
      await VideoGeneration.findByIdAndUpdate(
        sessionId,
        {
          $set: {
            status: "completed",
            totalDuration: durationInSeconds || record.totalDuration,
            // First render is version 0 and the default the pointer shows.
            version: 0,
          },
          // Push into results[] — same field frontend reads for ugc/broll/avatar/clone
          $push: {
            results: {
              url: url || null,
              waterMarkUrl: watermarkUrl || null,
              model: model || null,
              duration: String(durationInSeconds || ""),
              videoStatus: 200,
              error: null,
              // Mirror the original voice + structured script so version 0 is a
              // proper, labeled entry in the switcher (regenType=null = original).
              aiAds: {
                regenType: null,
                voiceProvider: record.inputs?.voiceProvider ?? null,
                voiceId: record.inputs?.voiceId ?? null,
                voiceName: record.inputs?.voiceName ?? null,
                language: record.inputs?.voiceFilters?.language ?? null,
                scenes: (record.scenes || []).map((s) => ({
                  segmentNumber: s.segmentNumber,
                  durationSeconds: s.durationSeconds,
                  script: s.script,
                })),
              },
            },
          },
        },
        { new: true }
      );

      // Settle the freeze: keep the cost of the actual delivered duration,
      // refund the rest (e.g. Python returned a shorter clip than reserved).
      const creditPerSecond = UnifiedCreditController.getModelDeduction(model);
      const totalCreditsToDeduct = durationInSeconds * creditPerSecond;

      const settleResult = await UnifiedCreditController.releasePartial(
        sessionId,
        totalCreditsToDeduct,
      );
      if (!settleResult.ok && settleResult.reason === "NO_RECEIPT") {
        await UnifiedCreditController.deductCredits(userId, totalCreditsToDeduct, {
          model,
          service_type: "ai_ads",
          duration: durationInSeconds,
          resolution: "standard",
          session_id: sessionId,
          chat_id: record._id.toString(),
        });
      }

      // Save to generated media history
      const actualCost = modelPricingConfig.getVideoCost(model, durationInSeconds);
      GeneratedMediaController.saveGeneratedMedia({
        userId,
        model,
        type: "video",
        image: "",
        video: url || "",
        credit_deduction: totalCreditsToDeduct,
        cost: actualCost,
        duration: durationInSeconds,
      });

      if (global.io) {
        global.io.to(record.userId).emit("aiAdsVideoReady", {
          sessionId,
          totalDuration: durationInSeconds,
        });
      }

      emitCreditStatus(userId);
    } else {
      // Failure path → refund the freeze fully. Safe no-op if already released.
      await UnifiedCreditController.releaseCredits(sessionId);
      // Error cases: 400 (safety), 429 (voice gen failed), 500 (general), 529 (overload)
      const isVoiceFailure = videoStatus === 429;
      const failureMessage = isVoiceFailure
        ? (error || "Voice generation failed")
        : (error || "Video generation failed");

      await VideoGeneration.findByIdAndUpdate(sessionId, {
        $set: { status: "failed" },
        $push: {
          results: {
            url: null,
            waterMarkUrl: null,
            model: model || null,
            duration: String(durationInSeconds || ""),
            videoStatus: Number(videoStatus) || 500,
            error: failureMessage,
          },
        },
      });
      if (global.io) {
        global.io.to(record.userId).emit("aiAdsVideoFailed", {
          sessionId,
          event: isVoiceFailure ? "voiceFailed" : "videoFailed",
          videoStatus: videoStatus || 500,
          error: failureMessage,
        });
      }
      emitCreditStatus(userId);
    }

    return res.json({ success: true, message: "AI Ads video result processed" });
  } catch (err) {
    console.error("Error in updateAiAdsVideoResult:", err);
    logger.error(
      `[AI Ads] updateAiAdsVideoResult error for ${req.params.sessionId}: ${err.message}`
    );
    return res.status(500).json({ success: false, error: err.message });
  }
};


// --- 3. generateAiAdsVideo (Step 2 — dedicated, mirrors generateAvatarVideo) ------
exports.updateAiAdsAudioResult = async (req, res) => {
  const { sessionId } = req.params;
  try {
    const {
      sessionId: callbackSessionId,
      userId: callbackUserId,
      url,
      previewVideoUrl,
      duration,
      voiceProvider,
      error,
      audioStatus,
      isVoiceRegenerate,
      regenType,
    } = req.body || {};
    const record = await VideoGeneration.findOne({ _id: sessionId, "inputs.type": "ai_ads" });

    if (!record || (callbackSessionId && callbackSessionId !== sessionId) ||
      (callbackUserId && record.userId !== callbackUserId) || isVoiceRegenerate !== true) {
      logger.warn(`[AI Ads] ignored invalid audio callback for ${sessionId}`);
      return res.json({ status: "success" });
    }

    const resolvedAudioStatus = Number(audioStatus);
    const pending = record.pendingRegen?.toObject ? record.pendingRegen.toObject() : record.pendingRegen;
    const resolvedRegenType = pending?.regenType || regenType || "voice";
    if (resolvedAudioStatus !== 200 || error || !url) {
      await VideoGeneration.findByIdAndUpdate(sessionId, {
        $set: { regenState: "idle", voicePreview: null },
        $unset: { pendingRegen: 1 },
      }, NO_TOUCH);
      global.io?.to(record.userId).emit("audio-result", {
        sessionId,
        error: error || "Voice preview generation failed",
        audioStatus: Number.isFinite(resolvedAudioStatus) ? resolvedAudioStatus : 500,
      });
      return res.json({ status: "success" });
    }

    const preview = {
      audioUrl: url,
      videoUrl: previewVideoUrl,
      duration: String(duration || ""),
      voiceProvider: voiceProvider || pending?.voiceProvider || null,
      regenType: resolvedRegenType,
      audioStatus: resolvedAudioStatus,
    };
    await VideoGeneration.findByIdAndUpdate(sessionId, {
      $set: { regenState: "idle", voicePreview: preview },
    }, NO_TOUCH);
    global.io?.to(record.userId).emit("audio-result", { sessionId, preview });
    return res.json({ status: "success" });
  } catch (err) {
    logger.error(`[AI Ads] audio callback error for ${sessionId}: ${err.message}`);
    return res.json({ status: "success" });
  }
};
// --- 3. generateAiAdsVideo (Step 2 — dedicated, mirrors generateAvatarVideo) ------
exports.generateAiAdsVideo = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Step 2 — Generate AI Ads video from finalized scenes'
       #swagger.description = 'Dedicated step-2 endpoint (mirrors generateAvatarVideo). Finds the existing session created in generate-scene, checks credits, and fires video generation to the Python engine. Results arrive via aiAdsVideoReady Socket.io event.'
       #swagger.security = [{ "BearerAuth": [] }]
       #swagger.parameters['sessionId'] = { in: 'path', required: true, schema: { type: 'string' }, description: 'Session ID returned from generate-scene' }
    */
    const { sessionId } = req.params;
    const userId = req.user.user_id;

    // Find the existing session created during generate-scene
    const record = await VideoGeneration.findOne({
      _id: sessionId,
      userId,
      "inputs.type": "ai_ads",
    });
    if (!record) {
      return res.status(404).json({ success: false, error: "AI Ads session not found" });
    }

    // Atomic freeze — this is the commit (generateScene was just preview).
    // Keyed by sessionId; updateAiAdsVideoResult settles/releases.
    const durationSec = Number(String(record.inputs.duration).replace("s", "")) || 0;
    const totalRequired =
      durationSec *
      UnifiedCreditController.getModelDeduction(record.inputs.model) *
      (record.inputs.numberOfVideos || 1);

    const freeze = await UnifiedCreditController.freezeCredits({
      userId,
      reservationKey: sessionId,
      amount: totalRequired,
      meta: { service_type: "ai_ads", model: record.inputs.model },
    });

    if (!freeze.ok) {
      if (freeze.reason === "NO_BASE_PLAN") {
        return res.status(403).json({
          success: false,
          error: "An active subscription plan is required.",
        });
      }
      if (freeze.reason === "INSUFFICIENT") {
        return res.status(400).json({
          success: false,
          error: `Not enough credits. You need ${totalRequired} but only have ${freeze.remaining}.`,
        });
      }
      return res.status(503).json({
        success: false,
        error: "Could not reserve credits. Please try again.",
      });
    }

    await VideoGeneration.findByIdAndUpdate(sessionId, { status: "processing" });

    const plan = Object.keys(req.user?.userSubscriptionType || {})[0];
    const applyWatermark = plan === "8" ? true : (record.watermark ?? false);
    // Validate env before calling Python
    if (!adVideoApiUrl("ai_ads")) {
      return res.status(500).json({
        success: false,
        error: "AI Ads Python API not configured",
      });
    }

    // Build inputs for Python — rename frontend fields to Python-expected names
    const { brandName, productName, productDescription, scenes: dbScenes, ...restInputs } = record.inputs;
    const inputsForPython = {
      ...restInputs,
      captionsEnabled: record.inputs?.captionsEnabled ?? false,
      ...(brandName || productName ? { name: brandName || productName } : {}),
      ...(productDescription ? { description: productDescription } : {}),
    };

    // Script-override map from the request body. Frontend sends the user's
    // edited scripts (per scene) here. Keyed by segmentNumber.
    const scriptOverrideBySegment = new Map();
    if (Array.isArray(req.body?.scenes)) {
      for (const s of req.body.scenes) {
        if (s?.segmentNumber != null && Array.isArray(s.script)) {
          scriptOverrideBySegment.set(s.segmentNumber, s.script);
        }
      }
    }

    // Persist the edited scripts to DB FIRST so the record matches what gets
    // sent to Python. await so any read after this point sees fresh data.
    if (scriptOverrideBySegment.size > 0) {
      await Promise.all(
        Array.from(scriptOverrideBySegment.entries()).map(([segNum, script]) =>
          VideoGeneration.updateOne(
            { _id: sessionId, "scenes.segmentNumber": segNum },
            { $set: { "scenes.$.script": script } }
          ).catch((err) => {
            logger.error(
              `[AI Ads] failed to persist script override for ${sessionId} seg ${segNum}: ${err.message}`
            );
          })
        )
      );
    }

    // Build flat scenes array — use override script if present, else the
    // (now-already-saved) DB script.
    const scenesForPython = (record.scenes || dbScenes || []).map(s => {
      const scene = typeof s.toObject === "function" ? s.toObject() : { ...s };
      const overrideScript = scriptOverrideBySegment.get(scene.segmentNumber);
      return {
        segmentNumber: scene.segmentNumber,
        goal: scene.goal,
        durationSeconds: scene.durationSeconds,
        frameImageUrl: scene.frameImageUrl,
        sceneDescription: scene.sceneDescription,
        audioDirection: scene.audioDirection,
        tone: scene.tone,
        indianAccent: scene.indianAccent,
        script: overrideScript || scene.script,
      };
    });

    // Fire-and-forget to Python
    axios
      .post(adVideoApiUrl("ai_ads"), {
        sessionId,
        userId,
        watermark: applyWatermark,
        // inputs: inputsForPython,
        // scenes: scenesForPython,
        subscription: req.body.subscription || { plan: "pro", credits: "100" }, // Use provided or defaults
        inputs: {
          ...inputsForPython,
          scenes: scenesForPython,
        },
      })
      .catch((err) => {
        console.error("[AI Ads] generate-video python call failed:", err.message);
        logger.error(`[AI Ads] generate-video python call failed: ${err.message}`);
        VideoGeneration.findByIdAndUpdate(sessionId, {
          status: "failed",
        }).catch(() => { });
        // Python rejected — refund the freeze so credits aren't stuck.
        UnifiedCreditController.releaseCredits(sessionId).catch((e) =>
          logger.error(`[AI Ads] freeze release failed for ${sessionId}: ${e.message}`),
        );
        if (global.io) {
          global.io.to(userId).emit("aiAdsVideoFailed", { sessionId, error: err.message });
        }
      });

    return res.status(200).json({
      success: true,
      message: "Video generation in progress. Listen on socket 'aiAdsVideoReady'.",
      sessionId,
    });
  } catch (err) {
    console.error("Error in generateAiAdsVideo:", err);
    logger.error(`[AI Ads] generateAiAdsVideo error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// --- 3b. copyAiAdsVideo (Recreate — clone an existing AI Ads session) -------------
// Clones an existing AI Ads VideoGeneration record into a brand-new document so
// "Recreate" produces a different _id even when the user does not edit the form.
// The clone carries over `inputs`, `scenes`, `totalSegments`, `totalDuration`,
// and `watermark`, but `results` and `videoSegments` start empty. Status is
// set to "copy" so the clone is hidden from getAllVideos (My Space) until the
// user actually triggers generation via /ai-ads/generate-video/:sessionId,
// which flips the status to "processing".
exports.copyAiAdsVideo = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Step 1c — Copy an existing AI Ads session for Recreate'
       #swagger.description = 'Creates a new VideoGeneration record by cloning an existing AI Ads session (inputs + scenes + scripts). The new record has status="copy" and is hidden from My Space until the user calls /ai-ads/generate-video/:sessionId on it. Use this so the Recreate flow always produces a new _id even when the form is unchanged.'
       #swagger.security = [{ "BearerAuth": [] }]
       #swagger.parameters['sessionId'] = { in: 'path', required: true, schema: { type: 'string' }, description: 'Session ID of the AI Ads record to copy' }
    */
    const { sessionId } = req.params;
    const userId = req.user.user_id;

    const original = await VideoGeneration.findOne({
      _id: sessionId,
      userId,
      "inputs.type": "ai_ads",
    }).lean();

    if (!original) {
      return res.status(404).json({
        success: false,
        error: "AI Ads session not found",
      });
    }

    // Strip Mongo internals so we can re-create cleanly.
    const {
      _id,
      createdAt,
      updatedAt,
      __v,
      results,
      videoSegments,
      generatedImage,
      generatedScript,
      promptPercentage,
      status,
      ...rest
    } = original;

    const copyData = {
      ...rest,
      userId,
      status: "copy",
      results: [],
      videoSegments: [],
      generatedImage: null,
      generatedScript: null,
      promptPercentage: 0,
    };

    const copy = await VideoGeneration.create(copyData);

    return res.status(200).json({
      success: true,
      message: "AI Ads session copied. Use the new sessionId for /ai-ads/generate-video.",
      sessionId: copy._id.toString(),
      data: copy,
    });
  } catch (err) {
    console.error("Error in copyAiAdsVideo:", err);
    logger.error(`[AI Ads] copyAiAdsVideo error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// --- 3c. regenerateAiAdsVoice (voice-only re-render, no Veo) ------------------
// Redoes the voice-over on an already-generated ad. Operates RELATIVE to the
// currently selected version (results[doc.version]): that version's script is
// the base Python re-voices, so chained flows work (translate → then re-voice
// the translated script). `inputs` stays frozen as the original first-gen state.
// Voice regen is FREE today (no credit freeze); a hook is marked for future
// billing keyed on regenType.
//
// Unlike the other generate endpoints this AWAITS Python's accept/reject (it is
// NOT pure fire-and-forget) so the 400 already_in_language guard is forwarded to
// the client VERBATIM instead of surfacing as a generic 500. On accept (2xx),
// completion arrives async on the shared video-result callback (isVoiceRegenerate).
exports.regenerateAiAdsVoice = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Regenerate voice on an existing AI Ads video (voice-only, no Veo)'
       #swagger.description = 'Redoes the voice-over on a completed AI Ads ad. regenType selects the flow: voice (same script, new voice), translate (new language), rewrite (new script, same language). Appends a new results[] version; the pointer is only moved by /ai-ads/select-version. Forwards Python 400 already_in_language verbatim.'
       #swagger.security = [{ "BearerAuth": [] }]
       #swagger.parameters['sessionId'] = { in: 'path', required: true, schema: { type: 'string' } }
    */
    const { sessionId } = req.params;

    const { error, value } = regenerateVoiceSchema.validate(req.body, {
      abortEarly: false,
      stripUnknown: true,
    });
    if (error) {
      return res.status(400).json({
        success: false,
        error: error.details.map((d) => d.message).join(", "),
      });
    }

    const userId = req.user.user_id;

    const record = await VideoGeneration.findOne({
      _id: sessionId,
      userId,
      "inputs.type": "ai_ads",
    });
    if (!record) {
      return res.status(404).json({ success: false, error: "AI Ads session not found" });
    }

    // Only a finished video can have its voice regenerated.
    if (record.status !== "completed") {
      return res.status(400).json({
        success: false,
        error: "Voice can only be regenerated on a completed video.",
      });
    }

    // Concurrency guard — one voice regen at a time per session.
    if (record.regenState === "processing") {
      return res.status(409).json({
        success: false,
        error: "regen_in_progress",
        message: "A voice regeneration is already in progress for this ad.",
      });
    }

    if (record.voicePreview) {
      logger.info(
        `[AI Ads] replacing stale voice preview before regeneration session=${sessionId}`,
      );
      record.voicePreview = null;
      record.pendingRegen = null;
    }

    if (!adVideoApiUrl("ai_ads_regenerate_voice")) {
      return res.status(500).json({
        success: false,
        error: "AI Ads regenerate-voice Python API not configured",
      });
    }

    // Base = the currently selected version. Its script is what Python re-voices.
    // Fall back to the doc's original scenes if the selected entry has no aiAds.
    const versionIdx =
      typeof record.version === "number" && record.results?.[record.version]
        ? record.version
        : 0;
    const baseVersion = record.results?.[versionIdx];
    // Plain-object copy — stashing live subdocs into pendingRegen can trip
    // Mongoose's "already has a parent" guard, so detach them first.
    const toPlainScenes = (arr) =>
      (arr || []).map((s) =>
        s && typeof s.toObject === "function"
          ? s.toObject()
          : {
              segmentNumber: s?.segmentNumber,
              durationSeconds: s?.durationSeconds,
              script: s?.script,
            },
      );
    const baseScenes = baseVersion?.aiAds?.scenes?.length
      ? toPlainScenes(baseVersion.aiAds.scenes)
      : toPlainScenes(record.scenes);

    const voiceDelta = value.inputs; // { voiceProvider, voiceId, voiceName, regenType, translateLang, scenes? }
    const effectiveRegenType =
      voiceDelta.sourceRegenType || voiceDelta.regenType;
    const captionLanguage = resolveAiAdsCaptionLanguage({
      pending: {
        regenType: effectiveRegenType,
        translateLang: voiceDelta.translateLang || null,
        language:
          effectiveRegenType === "translate"
            ? voiceDelta.translateLang || null
            : null,
      },
      baseVersion,
      inputs: record.inputs,
    });
    // For translate/rewrite the user reviews (and may edit) the previewed script
    // before committing. When the frontend sends those edited `scenes`, they are
    // the source of truth — use them over the base version's script.
    const finalScenes = voiceDelta.scenes?.length ? voiceDelta.scenes : baseScenes;

    // Build Python inputs: frozen original inputs (brand/images/frames/model) +
    // the selected version's script as the base + the new voice delta on top.
    const { brandName, productName, productDescription, scenes: _dropScenes, ...restInputs } =
      record.inputs.toObject ? record.inputs.toObject() : record.inputs;
    const inputsForPython = applyAiAdsVersionLanguage({
      ...restInputs,
      ...(brandName || productName ? { name: brandName || productName } : {}),
      ...(productDescription ? { description: productDescription } : {}),
      // voice delta overrides the frozen original voice
      voiceProvider: voiceDelta.voiceProvider,
      voiceId: voiceDelta.voiceId ?? "",
      voiceName: voiceDelta.voiceName ?? "",
      regenType: voiceDelta.regenType,
      translateLang: voiceDelta.translateLang ?? "",
      scenes: finalScenes,
      cleanVideoUrl: normalizeAiAdsCleanVideoUrl(record.cleanVideoUrl) || "",
      captionLanguage,
      // URL of the currently-pointed (last-selected) version — the render
      // Python re-voices from. Same version baseScenes is taken from.
      generatedUrl: baseVersion?.url || "",
    }, baseVersion);

    const plan = Object.keys(req.user?.userSubscriptionType || {})[0];
    const applyWatermark = plan === "8" ? true : (record.watermark ?? false);

    // Mark processing up front so a concurrent request 409s. Reset on reject.
    // Stash the voice delta + base script so the finished-callback can stamp the
    // new version now (before Python echoes metadata back). scenes here is the
    // BASE script — correct for "voice"; a stopgap for translate/rewrite until
    // Python returns the re-rendered script (callback prefers Python's scenes).
    record.regenState = "processing";
    record.pendingRegen = {
      regenType: effectiveRegenType,
      translateLang: voiceDelta.translateLang || null,
      voiceProvider: voiceDelta.voiceProvider ?? null,
      voiceId: voiceDelta.voiceId ?? null,
      voiceName: voiceDelta.voiceName ?? null,
      language: captionLanguage,
      scenes: finalScenes,
    };
    await record.save(NO_TOUCH);

    try {
      await axios.post(adVideoApiUrl("ai_ads_regenerate_voice"), {
        sessionId,
        userId,
        watermark: applyWatermark,
        subscription:
          value.subscription || req.body.subscription || { plan: "pro", credits: "100" },
        inputs: inputsForPython,
      });

      // Python accepted → completion arrives on the video-result callback.
      return res.status(202).json({
        status: "processing",
        sessionId,
        message: "Voice regeneration started. Listen on socket 'aiAdsVoiceReady'.",
        regenType: voiceDelta.regenType,
      });
    } catch (pyErr) {
      // Nothing is running — roll back the guard + clear the stash.
      await VideoGeneration.findByIdAndUpdate(sessionId, {
        regenState: "idle",
        pendingRegen: null,
      }, NO_TOUCH).catch(() => {});

      const status = pyErr.response?.status;
      const body = pyErr.response?.data;

      // Forward the already_in_language guard VERBATIM (do NOT convert to 500).
      if (status === 400) {
        return res.status(400).json(
          body || {
            error: "already_in_language",
            message: "This ad is already in the requested language.",
          },
        );
      }

      console.error("[AI Ads] regenerate-voice python call failed:", pyErr.message);
      logger.error(`[AI Ads] regenerate-voice python call failed: ${pyErr.message}`);
      return res.status(502).json({
        success: false,
        error: "Voice regeneration service failed. Please try again.",
      });
    }
  } catch (err) {
    console.error("Error in regenerateAiAdsVoice:", err);
    logger.error(`[AI Ads] regenerateAiAdsVoice error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.discardAiAdsVoicePreview = async (req, res) => {
  try {
    const { sessionId } = req.params;
    const record = await VideoGeneration.findOne({ _id: sessionId, userId: req.user.user_id, "inputs.type": "ai_ads" });
    if (!record) return res.status(404).json({ success: false, error: "AI Ads session not found" });
    if (record.regenState === "processing") {
      return res.status(409).json({ success: false, error: "regen_in_progress" });
    }
    await VideoGeneration.findByIdAndUpdate(sessionId, { $set: { voicePreview: null }, $unset: { pendingRegen: 1 } }, NO_TOUCH);
    return res.json({ success: true });
  } catch (error) {
    logger.error(`[AI Ads] discard voice preview failed: ${error.message}`);
    return res.status(500).json({ success: false, error: error.message });
  }
};

exports.finalMergeAiAdsVoice = async (req, res) => {
  try {
    const { error, value } = finalMergeSchema.validate(req.body, { abortEarly: false, stripUnknown: true });
    if (error) return res.status(400).json({ success: false, error: error.details.map((detail) => detail.message).join(", ") });
    if (!adVideoApiUrl("ai_ads_final_merge")) {
      return res.status(500).json({ success: false, error: "AI Ads final-merge Python API not configured" });
    }

    const { sessionId } = req.params;
    const userId = req.user.user_id;
    const record = await VideoGeneration.findOne({ _id: sessionId, userId, status: "completed", "inputs.type": "ai_ads" });
    if (!record) return res.status(404).json({ success: false, error: "AI Ads session not found" });
    if (record.regenState === "processing") return res.status(409).json({ success: false, error: "regen_in_progress" });
    const preview = record.voicePreview?.toObject ? record.voicePreview.toObject() : record.voicePreview;
    if (!preview) return res.status(409).json({ success: false, error: "voice_preview_missing" });
    if (value.audioUrl !== preview.audioUrl || value.videoUrl !== preview.videoUrl) {
      return res.status(400).json({ success: false, error: "Preview URLs do not match the saved voice preview." });
    }

    const pending = record.pendingRegen?.toObject ? record.pendingRegen.toObject() : record.pendingRegen || {};
    const versionIndex = typeof record.version === "number" && record.results?.[record.version] ? record.version : 0;
    const baseVersion = record.results?.[versionIndex];
    const rawInputs = record.inputs.toObject ? record.inputs.toObject() : record.inputs;
    const { brandName, productName, productDescription, scenes: _scenes, ...restInputs } = rawInputs;
    const plan = Object.keys(req.user?.userSubscriptionType || {})[0];
    const watermark = plan === "8" ? true : (record.watermark ?? false);
    const cleanVideoUrl =
      normalizeAiAdsCleanVideoUrl(record.cleanVideoUrl) || "";
    const mergeVideoUrl =
      cleanVideoUrl || preview.videoUrl || baseVersion?.url || "";
    if (!mergeVideoUrl) {
      return res.status(409).json({
        success: false,
        error: "No source video is available for the final merge.",
      });
    }
    const inputs = applyAiAdsVersionLanguage({
      ...restInputs,
      ...(brandName || productName ? { name: brandName || productName } : {}),
      ...(productDescription ? { description: productDescription } : {}),
      voiceProvider: pending.voiceProvider || preview.voiceProvider || restInputs.voiceProvider || "",
      voiceId: pending.voiceId || "",
      voiceName: pending.voiceName || "",
      regenType: pending.regenType || preview.regenType,
      translateLang: pending.translateLang || "",
      generatedUrl: baseVersion?.url || "",
      cleanVideoUrl,
      videoUrl: mergeVideoUrl,
      audioUrl: preview.audioUrl,
      captionLanguage: resolveAiAdsCaptionLanguage({
        pending,
        baseVersion,
        inputs: rawInputs,
      }),
      scenes: pending.scenes || record.scenes || [],
    }, baseVersion);

    await VideoGeneration.findByIdAndUpdate(sessionId, { $set: { regenState: "processing" } }, NO_TOUCH);
    try {
      await axios.post(adVideoApiUrl("ai_ads_final_merge"), {
        sessionId, userId, watermark,
        subscription: req.body.subscription || { plan: "pro", credits: "100" },
        inputs,
      });
      return res.status(202).json({ status: "processing", sessionId, message: "Final merge started." });
    } catch (pythonError) {
      await VideoGeneration.findByIdAndUpdate(sessionId, { $set: { regenState: "idle" } }, NO_TOUCH);
      logger.error(`[AI Ads] final merge Python call failed: ${pythonError.message}`);
      return res.status(502).json({ success: false, error: "Final merge service failed. Please try again." });
    }
  } catch (error) {
    logger.error(`[AI Ads] final merge failed: ${error.message}`);
    return res.status(500).json({ success: false, error: error.message });
  }
};
// --- 3c. previewRegenerateScript (Step 1 of the 2-step translate flow) --------
// Asks Python to generate a translated/rewritten SCRIPT for a completed AI Ads
// video. Python delivers the new script via the shared scene-result callback;
// we set previewState="processing" so that callback forwards the script to the
// modal (socket 'aiAdsTranslateScriptReady') WITHOUT touching the committed
// video (scenes/status/version stay intact). Step 2 (regenerate-voice) actually
// renders the new voice-over once the user confirms/edits the script.
exports.previewRegenerateScript = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Preview a translated/rewritten AI Ads script (no render)'
       #swagger.description = 'Step 1 of translate/rewrite. Generates only the script (via the scene-result callback) so the user can review/edit before committing to regenerate-voice. Does not modify the committed video.'
       #swagger.security = [{ "BearerAuth": [] }]
       #swagger.parameters['sessionId'] = { in: 'path', required: true, schema: { type: 'string' } }
    */
    const { sessionId } = req.params;

    const { error, value } = regenerateVoiceSchema.validate(req.body, {
      abortEarly: false,
      stripUnknown: true,
    });
    if (error) {
      return res.status(400).json({
        success: false,
        error: error.details.map((d) => d.message).join(", "),
      });
    }

    const userId = req.user.user_id;

    const record = await VideoGeneration.findOne({
      _id: sessionId,
      userId,
      "inputs.type": "ai_ads",
    });
    if (!record) {
      return res.status(404).json({ success: false, error: "AI Ads session not found" });
    }

    // Only a finished video's script can be re-previewed.
    if (record.status !== "completed") {
      return res.status(400).json({
        success: false,
        error: "Script can only be regenerated on a completed video.",
      });
    }

    // Concurrency guard — one preview at a time per session.
    if (record.previewState === "processing") {
      return res.status(409).json({
        success: false,
        error: "preview_in_progress",
        message: "A script preview is already in progress for this ad.",
      });
    }

    if (!adVideoApiUrl("ai_ads_preview_regenerate_script")) {
      return res.status(500).json({
        success: false,
        error: "AI Ads preview-regenerate-script Python API not configured",
      });
    }

    // Base = the currently selected version's script (same logic as regen-voice).
    const versionIdx =
      typeof record.version === "number" && record.results?.[record.version]
        ? record.version
        : 0;
    const baseVersion = record.results?.[versionIdx];
    const toPlainScenes = (arr) =>
      (arr || []).map((s) =>
        s && typeof s.toObject === "function"
          ? s.toObject()
          : {
              segmentNumber: s?.segmentNumber,
              durationSeconds: s?.durationSeconds,
              script: s?.script,
            },
      );
    const baseScenes = baseVersion?.aiAds?.scenes?.length
      ? toPlainScenes(baseVersion.aiAds.scenes)
      : toPlainScenes(record.scenes);

    const delta = value.inputs; // { voiceProvider, voiceId, voiceName, regenType, translateLang }

    const { brandName, productName, productDescription, scenes: _dropScenes, ...restInputs } =
      record.inputs.toObject ? record.inputs.toObject() : record.inputs;
    const inputsForPython = applyAiAdsVersionLanguage({
      ...restInputs,
      ...(brandName || productName ? { name: brandName || productName } : {}),
      ...(productDescription ? { description: productDescription } : {}),
      voiceProvider: delta.voiceProvider,
      voiceId: delta.voiceId ?? "",
      voiceName: delta.voiceName ?? "",
      regenType: delta.regenType,
      translateLang: delta.translateLang ?? "",
      scenes: baseScenes,
      generatedUrl: baseVersion?.url || "",
    }, baseVersion);

    const plan = Object.keys(req.user?.userSubscriptionType || {})[0];
    const applyWatermark = plan === "8" ? true : (record.watermark ?? false);

    // Mark preview in-flight so the scene-result callback forwards the script
    // without disturbing the committed video, and a concurrent request 409s.
    record.previewState = "processing";
    await record.save(NO_TOUCH);

    try {
      await axios.post(adVideoApiUrl("ai_ads_preview_regenerate_script"), {
        sessionId,
        userId,
        watermark: applyWatermark,
        subscription:
          value.subscription || req.body.subscription || { plan: "pro", credits: "100" },
        inputs: inputsForPython,
      });

      // Python accepted → script arrives on the scene-result callback, which
      // (seeing previewState) emits 'aiAdsTranslateScriptReady'.
      return res.status(202).json({
        status: "processing",
        sessionId,
        message: "Script preview started. Listen on socket 'aiAdsTranslateScriptReady'.",
        regenType: delta.regenType,
      });
    } catch (pyErr) {
      // Roll back the guard so the user can retry.
      await VideoGeneration.findByIdAndUpdate(sessionId, {
        previewState: "idle",
      }, NO_TOUCH).catch(() => {});

      const status = pyErr.response?.status;
      const body = pyErr.response?.data;

      // Forward the already_in_language guard VERBATIM.
      if (status === 400) {
        return res.status(400).json(
          body || {
            error: "already_in_language",
            message: "This ad is already in the requested language.",
          },
        );
      }

      console.error("[AI Ads] preview-regenerate-script python call failed:", pyErr.message);
      logger.error(`[AI Ads] preview-regenerate-script python call failed: ${pyErr.message}`);
      return res.status(502).json({
        success: false,
        error: "Script preview service failed. Please try again.",
      });
    }
  } catch (err) {
    console.error("Error in previewRegenerateScript:", err);
    logger.error(`[AI Ads] previewRegenerateScript error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// --- 3d. selectAiAdsVersion ("Keep this one" / revert) -----------------------
// Moves the version pointer to a previously generated results[] entry. This is
// the ONLY action that changes what My Space shows; regenerated entries are
// appended but never auto-selected.
exports.selectAiAdsVersion = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Select which AI Ads version My Space shows (Keep this one / revert)'
       #swagger.security = [{ "BearerAuth": [] }]
       #swagger.parameters['sessionId'] = { in: 'path', required: true, schema: { type: 'string' } }
    */
    const { sessionId } = req.params;

    const { error, value } = selectVersionSchema.validate(req.body, {
      abortEarly: false,
    });
    if (error) {
      return res.status(400).json({
        success: false,
        error: error.details.map((d) => d.message).join(", "),
      });
    }

    const userId = req.user.user_id;
    const record = await VideoGeneration.findOne({
      _id: sessionId,
      userId,
      "inputs.type": "ai_ads",
    });
    if (!record) {
      return res.status(404).json({ success: false, error: "AI Ads session not found" });
    }

    const count = record.results?.length || 0;
    if (value.version < 0 || value.version >= count) {
      return res.status(400).json({
        success: false,
        error: `Invalid version. Must be 0 <= version < ${count}.`,
      });
    }

    record.version = value.version;
    await record.save();

    return res.status(200).json({ success: true, version: record.version });
  } catch (err) {
    console.error("Error in selectAiAdsVersion:", err);
    logger.error(`[AI Ads] selectAiAdsVersion error: ${err.message}`);
    return res.status(500).json({ success: false, error: err.message });
  }
};

// --- 4. getAiAdsBrand --------------------------------------------------------
exports.getAiAdsBrand = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Extract brand intelligence from a script or brand name'
       #swagger.description = 'Provide either script (any text about the brand) or name (brand name), or both. Returns brand intelligence instantly.'
       #swagger.security = [{ "BearerAuth": [] }]
       #swagger.requestBody = {
         required: true,
         content: {
           "application/json": {
             "schema": {
               "type": "object",
               "properties": {
                 "script": { "type": "string", "example": "Nike is a global sportswear brand..." },
                 "name": { "type": "string", "example": "Nike" }
               }
             },
             "example": { "script": "Nike is a global sportswear brand...", "name": "Nike" }
           }
         }
       }
    */
    const { error, value } = aiAdsBrandSchema.validate(req.body, {
      abortEarly: false,
    });
    if (error) {
      const msg = error.details.map((d) => d.message).join("; ");
      return res.status(400).json({ success: false, error: msg });
    }

    const pythonPayload = { script: value.script, name: value.name };

    const pythonResponse = await axios.post(
      process.env.AI_ADS_BRAND_PYTHON_API,
      pythonPayload
    );

    return res.status(pythonResponse.status).json(pythonResponse.data);
  } catch (err) {
    console.error("Error in getAiAdsBrand:", err);
    logger.error(`[AI Ads] getAiAdsBrand error: ${err.message}`);
    if (err.response) {
      return res.status(err.response.status).json(err.response.data);
    }
    return res.status(500).json({ error: err.message });
  }
};

// --- 5. getAiAdsProduct ------------------------------------------------------
exports.getAiAdsProduct = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Extract product intelligence from a script or product name'
       #swagger.description = 'Provide either script (any text about the product) or name (product name), or both. Returns product intelligence instantly.'
       #swagger.security = [{ "BearerAuth": [] }]
       #swagger.requestBody = {
         required: true,
         content: {
           "application/json": {
             "schema": {
               "type": "object",
               "properties": {
                 "script": { "type": "string", "example": "Nike Air Max 270 features a large Air unit..." },
                 "name": { "type": "string", "example": "Nike Air Max 270" }
               }
             },
             "example": { "script": "Nike Air Max 270 features a large Air unit...", "name": "Nike Air Max 270" }
           }
         }
       }
    */
    const { error, value } = aiAdsProductSchema.validate(req.body, {
      abortEarly: false,
    });
    if (error) {
      const msg = error.details.map((d) => d.message).join("; ");
      return res.status(400).json({ success: false, error: msg });
    }

    const pythonPayload = { script: value.script, name: value.name };

    const pythonResponse = await axios.post(
      process.env.AI_ADS_PRODUCT_PYTHON_API,
      pythonPayload
    );

    return res.status(pythonResponse.status).json(pythonResponse.data);
  } catch (err) {
    console.error("Error in getAiAdsProduct:", err);
    logger.error(`[AI Ads] getAiAdsProduct error: ${err.message}`);
    if (err.response) {
      return res.status(err.response.status).json(err.response.data);
    }
    return res.status(500).json({ error: err.message });
  }
};
exports.generateImageAndScriptClone = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Submit request for image and script generation for Avatar type'
       #swagger.description = 'Accepts inputs for Avatar type, generates an image and script by calling Python APIs, and updates the record accordingly. This is a two-step process where the frontend first calls this endpoint to generate the image and script, and then calls the /generate-avatar-video endpoint to create the final video using those assets.'
       #swagger.requestBody = {
            required: true,
            content: {
                "application/json": {
                    schema: {
                        type: 'object',
                        required: ['inputs'],
                        properties: { 
                            inputs:  { $ref: "#/components/schemas/avatar_Payload" }
                        }
                    }
                }
            }
        } 
      */
    // * STEP 1: Validate request body using avatarSchema
    const { error, value } = inputSchemasByType.clone.validate(
      req.body.inputs,
      {
        abortEarly: false,
      },
    );

    if (error) {
      const fieldErrors = error.details.map((d) => d.message).join("; ");
      return res.status(400).json({ success: false, error: fieldErrors });
    }

    const inputs = value;
    const userId = req.user.user_id; // Extracted from authenticateJWT middleware

    // * STEP 2: Model-based credit logic
    const selectedModel = inputs.model; // e.g., 'veo-3.1-fast'
    const durationNum = Number(inputs.duration.replace("s", "")) || 0; // Duration in seconds

    const detectionCredit = Number(
      modelConfigurationService.getRuntimeExtra(
        modelConfigurationService.getRuntimeModel(selectedModel),
        "clone",
      )?.credits,
    ) || 0;

    // Calculate how many credits 1 video takes: duration * (model_multiplier + detection_credit)
    const videoMinCount =
      durationNum * (UnifiedCreditController.getModelDeduction(selectedModel) + detectionCredit);

    const numberOfVideos = inputs.numberOfVideos;
    // Calculate total required credits for the entire batch
    const totalRequiredCredits = numberOfVideos * videoMinCount;

    // NOTE: no freeze here. generateImageAndScript is only the preview step
    // (generates image + script for user review) — the user hasn't committed
    // to spending video credits yet. The freeze happens at generateAvatarVideo,
    // which is the actual commit. This avoids leaked holds when users preview
    // a script and walk away.
    const unifiedCheck = await UnifiedCreditController.checkCredits(
      userId,
      totalRequiredCredits,
    );

    const userRemainingCredits = unifiedCheck.remainingCredits || 0;

    if (!unifiedCheck.isAllowed) {
      if (userRemainingCredits >= videoMinCount) {
        return res.status(400).json({
          success: false,
          error: `You have only ${userRemainingCredits} credits left, which is not enough for ${numberOfVideos} videos which requires ${totalRequiredCredits} credits. Please reduce the number of videos or upgrade your plan.`,
        });
      }
      return res.status(400).json({ success: false, error: "Not enough credits" });
    }

    const video = await VideoGeneration.create({
      userId,
      inputs: value,
      status: "pending",
    });

    const videoId = video._id.toString();

    const pythonPayload = {
      sessionId: videoId,
      userId,
      watermark: inputs.watermark ?? false,
      inputs: {
        model: inputs.model,
        person_images: inputs.uploadedAvatars || [],
        product_img: inputs.image ? [inputs.image] : [],
        productName: inputs.productName,
        promotion: inputs.promotion || "",
        duration: inputs.duration,
        aspectRatio: inputs.aspectRatio,
        tone: inputs.tone,
        notes: inputs.notes || "",
        voiceSampleUrl: inputs.voiceSampleUrl || null,
      },
    };

    // * Call Python API to generate clone avatar video
    const pythonResponse = await axios.post(
      adVideoApiUrl("clone_yourself_image_script"),
      pythonPayload,
    );

    const pyData = pythonResponse.data;

    if (pyData.error) {
      return res.status(500).json({ success: false, error: pyData.error });
    }

    return res.status(200).json({
      success: true,
      sessionId: videoId,
      userId,
      status: pyData.status || "accepted",
      message: pyData.message || "Clone yourself generation started",
      data: video,
    });
  } catch (err) {
    console.error("Error in generateImageAndScriptClone:", err);

    if (err.response || err.code === "ECONNREFUSED") {
      return res.status(500).json({
        success: false,
        error: `Python API error: ${err.message}`,
      });
    }

    return res.status(500).json({ success: false, error: err.message });
  }
};
exports.updateImageAndScriptClone = async (req, res) => {
  /*
    #swagger.tags = ['Video Generation']
    #swagger.summary = 'Callback: update generated image/script from Python clone worker'
    #swagger.description = 'Called by Python after script_generation step. Handles success and failure for type=image, type=text, or type=both. On failure only marks the relevant field(s) as failed. On text success also persists videoPrompt and duration.'
    #swagger.requestBody = {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: 'object',
            required: ['sessionId', 'type', 'status'],
            properties: {
              sessionId:   { type: 'string', example: '6654abc...' },
              type:        { type: 'string', enum: ['image', 'text', 'both'] },
              image:       { type: 'string', example: '/creatives/user_42/123.webp' },
              text:        { type: 'object', description: 'creativeBrief script object' },
              status:      { type: 'number', example: 200 },
              error:       { type: 'string', example: '' },
              videoPrompt: { type: 'string' },
              duration:    { type: 'number' }
            }
          }
        }
      }
    }
  */
  try {
    const { sessionId, type, image, text, status, error, videoPrompt, duration } = req.body;

    if (!sessionId || !type) {
      return res.status(400).json({ success: false, error: "sessionId and type are required" });
    }

    if (!["image", "text", "both"].includes(type)) {
      return res.status(400).json({ success: false, error: "type must be one of: image, text, both" });
    }

    if (status === undefined || status === null) {
      return res.status(400).json({ success: false, error: "status is required" });
    }

    // ── Failure path ──────────────────────────────────────────────────────────
    if (Number(status) !== 200 || (error && error !== "")) {
      const updateFields = { status: "failed" };
      if (type === "image" || type === "both") updateFields.generatedImage = "failed";
      if (type === "text"  || type === "both") updateFields.generatedScript = "failed";

      const video = await VideoGeneration.findByIdAndUpdate(
        sessionId,
        { $set: updateFields },
        { new: true, lean: true },
      );

      if (!video) {
        return res.status(404).json({ success: false, error: "Video record not found" });
      }

      if (global.io) {
        global.io.to(video.userId).emit("CloneImageScriptUpdate", {
          _id: video._id,
          userId: video.userId,
          status: "failed",
          error,
          ...updateFields,
        });
      }

      return res.status(200).json({ success: true, message: "Step failed, record updated", error });
    }

    // ── Success path — validate required fields ───────────────────────────────
    if (type === "image" && !image) {
      return res.status(400).json({ success: false, error: "image is required when type is 'image'" });
    }
    if (type === "text" && !text) {
      return res.status(400).json({ success: false, error: "text is required when type is 'text'" });
    }
    if (type === "both" && (!image || !text)) {
      return res.status(400).json({ success: false, error: "image and text are required when type is 'both'" });
    }

    // ── Build update ──────────────────────────────────────────────────────────
    const updateFields = {};

    if (type === "image" || type === "both") {
      updateFields.generatedImage = image;
    }
    if (type === "text" || type === "both") {
      updateFields.generatedScript = text;
      if (videoPrompt) updateFields.videoPrompt = videoPrompt;
      if (duration)    updateFields["inputs.duration"] = String(duration);
    }

    const video = await VideoGeneration.findByIdAndUpdate(
      sessionId,
      { $set: updateFields },
      { new: true, lean: true },
    );

    if (!video) {
      return res.status(404).json({ success: false, error: "Video record not found" });
    }

    if (global.io) {
      global.io.to(video.userId).emit("CloneImageScriptUpdate", {
        _id: video._id,
        userId: video.userId,
        ...updateFields,
      });
    }

    return res.status(200).json({ success: true, data: video });
  } catch (err) {
    console.error("Error in updateImageAndScriptClone:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
};
exports.regenerateScriptClone = async (req, res) => {
  /*
    #swagger.tags = ['Video Generation']
    #swagger.summary = 'Regenerate clone-yourself script with a new tone'
    #swagger.description = 'Accepts video ID and new tone, calls Python /api/v1/clone-yourself/script_generation, saves creativeBrief + tone to DB, and returns the updated script along with videoPrompt.'
    #swagger.requestBody = {
      required: true,
      content: {
        "application/json": {
          schema: {
            type: 'object',
            required: ['id', 'tone'],
            properties: {
              id:   { type: 'string', description: 'ID of the video record', example: '64a1f0e5c9d1b2a3f4e56789' },
              tone: { type: 'string', description: 'New tone for script regeneration', example: 'Casual' }
            }
          }
        }
      }
    }
  */
  try {
    const { id, tone } = req.body;

    if (!id || !tone) {
      return res.status(400).json({ success: false, error: "id and tone are required" });
    }

    const video = await VideoGeneration.findById(id);
    if (!video) {
      return res.status(404).json({ success: false, error: "Video not found" });
    }

    const inputs = video.inputs;
    const payload = {
      sessionId: video._id,
      userId: video.userId,
      watermark: video.watermark ?? false,
      inputs: {
        model: inputs.model,
        person_images: inputs.uploadedAvatars || [],
        product_img: inputs.image ? [inputs.image] : [],
        productName: inputs.productName,
        promotion: inputs.promotion || "",
        duration: inputs.duration,
        aspectRatio: inputs.aspectRatio,
        tone,
        notes: inputs.notes || "",
        voiceSampleUrl: inputs.voiceSampleUrl || null,
      },
    };

    const pythonResponse = await axios.post(
      adVideoApiUrl("clone_yourself_script_regeneration"),
      payload,
    );

    const data = pythonResponse.data;

    if (!data.success || data.error) {
      return res.status(500).json({ success: false, error: data.error || "Python service failed" });
    }

    const updateFields = {
      generatedScript: data.creativeBrief,
      "inputs.tone": tone,
    };
    if (data.videoPrompt) updateFields.videoPrompt = data.videoPrompt;

    await VideoGeneration.findByIdAndUpdate(id, { $set: updateFields });

    return res.status(200).json({
      success: true,
      sessionId: video._id,
      userId: video.userId,
      creativeBrief: data.creativeBrief,
      videoPrompt: data.videoPrompt,
      duration: data.duration,
      tone: data.tone,
      message: data.message,
    });
  } catch (error) {
    console.error("Error in regenerateScriptClone:", error);
    return res.status(500).json({ success: false, error: error.message });
  }
};
exports.generateCloneVideo = async (req, res) => {
  /*
      #swagger.tags = ['Video Generation']
      #swagger.summary = 'Generate Clone Yourself video using script and avatar images'
      #swagger.description = 'Called after script_generation is complete. Fetches the DB record, freezes credits, and sends the job to Python /api/v1/clone-yourself/generate_avatar.'
      #swagger.parameters['id'] = { in: 'path', description: 'ID of the video record to generate', required: true, schema: { type: 'string' } }
      #swagger.requestBody = {
          required: false,
          content: {
              "application/json": {
                  schema: {
                      type: 'object',
                      properties: {
                          script: { type: 'object', description: 'Script object to store in DB before generating video' }
                      }
                  }
              }
          }
      }
  */
  try {
    const { id } = req.params;
    const { script } = req.body;
    const userId = req.user.user_id;

    // * STEP 1: Fetch the video record
    const video = await VideoGeneration.findOne({ _id: id, userId });

    if (!video) {
      return res.status(404).json({
         success: false,
         error: "Clone video record not found" });
    }

    if (script) {
      video.generatedScript = script;
      video.markModified("generatedScript"); // Required for Mixed type fields
      await video.save();
    }

    if (!video.generatedScript) {
      return res.status(400).json({ success: false, error: "Script not yet generated for this record" });
    }

    const inputs = video.inputs;

    const selectedModel = inputs.model;
    const durationNum = Number(inputs.duration.replace("s", "")) || 0;
    
    const detectionCredit = Number(
      modelConfigurationService.getRuntimeExtra(
        modelConfigurationService.getRuntimeModel(selectedModel),
        "clone",
      )?.credits,
    ) || 0;
    
    const videoMinCount = durationNum * (UnifiedCreditController.getModelDeduction(selectedModel) + detectionCredit);
    const numberOfVideos = inputs.numberOfVideos;
    // Calculate total required credits for the entire batch
    const totalRequiredCredits = numberOfVideos * videoMinCount;
    const plan = Object.keys(req.user?.userSubscriptionType || {})[0];

    const freeze = await UnifiedCreditController.freezeCredits({
      userId,
      reservationKey: id,
      amount: totalRequiredCredits,
      meta: { service_type: "ad_video", model: selectedModel, duration: inputs.duration, numberOfVideos, phase: "cloneVideo" },
    });

    if (!freeze.ok) {
      if (freeze.reason === "NO_BASE_PLAN") {
        return res.status(403).json({
          success: false,
          error: "An active subscription plan is required."
        });
      }
      if (freeze.reason === "INSUFFICIENT") {
        return res.status(402).json({
          success: false,
          error: "Insufficient credits",
          required: totalRequiredCredits,
          remaining: freeze.remaining,
        });
      }
      return res.status(503).json({
        success: false,
        error: "Could not reserve credits. Please try again."
      });
    }

    // Normalize script items:
    // 1. Lowercase "Voice" → "voice"
    // 2. If user edited "text", sync voice field: keep [emotion] tag but replace spoken words with updated text
    const normalizeScriptItems = (items) =>
      (items || []).map((item) => {
        const normalized = { ...item };

        // Normalize key casing
        if ("Voice" in normalized && !("voice" in normalized)) {
          normalized.voice = normalized.Voice;
          delete normalized.Voice;
        }

        // Sync voice text with edited text (preserve [emotion] tag)
        if (normalized.voice && normalized.text) {
          const emotionMatch = normalized.voice.match(/^(\[.*?\])\s*/);
          if (emotionMatch) {
            const emotionTag = emotionMatch[1];
            const voiceText = normalized.voice.replace(/^(\[.*?\])\s*/, "").trim();
            if (voiceText !== normalized.text.trim()) {
              normalized.voice = `${emotionTag} ${normalized.text.trim()}`;
            }
          }
        }

        return normalized;
      });

    let scriptObject = Array.isArray(video.generatedScript)
      ? { script: video.generatedScript }
      : video.generatedScript || {};

    if (scriptObject.script && Array.isArray(scriptObject.script)) {
      scriptObject = { ...scriptObject, script: normalizeScriptItems(scriptObject.script) };
    }

    const pythonPayload = {
      sessionId: id,
      userId,
      watermark: plan == "8",
      subscription: req.user?.userSubscriptionType || null,
      inputs: {
        script: scriptObject,
        person_images: inputs.uploadedAvatars || [],
        product_img: inputs.image ? [inputs.image] : [],
        firstFrameUrl: video.generatedImage || null,
        videoPrompt: video.videoPrompt || null,
        duration: inputs.duration,
        aspectRatio: inputs.aspectRatio,
        productName: inputs.productName,
        promotion: inputs.promotion || "",
        model: inputs.model,
        voiceSampleUrl: inputs.voiceSampleUrl || null,
        existingVoiceId: inputs.voice || inputs.existingVoiceId || null,
      },
    };

    try {
      const pythonResponse = await axios.post(
        adVideoApiUrl("clone_yourself_generation"),
        pythonPayload
      );
      const pyData = pythonResponse.data;

      if (pyData.error) {
        await UnifiedCreditController.releaseCredits(id);
        return res.status(500).json({ success: false, error: pyData.error });
      }

      if (pythonResponse.status === 200) {
        await VideoGeneration.updateOne({ _id: id }, { $set: { status: "processing" } });
        return res.status(200).json({
          success: true,
          sessionId: pyData.sessionId || id,
          jobId: pyData.jobId || null,
          status: pyData.status || "processing",
          message: pyData.message || "Clone yourself video generation started",
        });
      }
    } catch (pythonErr) {
      // Python never accepted the job → refund the freeze.
      await UnifiedCreditController.releaseCredits(id);
      throw pythonErr;
    }
  } catch (err) {
    console.error("Error in generateCloneVideo:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
};
exports.regenerateFrameClone = async (req, res) => {
  try {
    /* #swagger.tags = ['Video Generation']
       #swagger.summary = 'Submit request for image and script generation for Avatar type'
       #swagger.description = 'Accepts inputs for Avatar type, generates an image and script by calling Python APIs, and updates the record accordingly. This is a two-step process where the frontend first calls this endpoint to generate the image and script, and then calls the /generate-avatar-video endpoint to create the final video using those assets.'
       #swagger.requestBody = {
            required: true,
            content: {
                "application/json": {
                    schema: {
                        type: 'object',
                        required: ['inputs'],
                        properties: { 
                            inputs:  { $ref: "#/components/schemas/avatar_Payload" }
                        }
                    }
                }
            }
        } 
      */
    // * STEP 1: Validate request body using avatarSchema
    const { error, value } = inputSchemasByType.clone.validate(
      req.body.inputs,
      {
        abortEarly: false,
      },
    );

    if (error) {
      const fieldErrors = error.details.map((d) => d.message).join("; ");
      return res.status(400).json({ success: false, error: fieldErrors });
    }

    const inputs = value;
    const userId = req.user.user_id; // Extracted from authenticateJWT middleware

    // * STEP 2: Model-based credit logic
    const selectedModel = inputs.model; // e.g., 'veo-3.1-fast'
    const durationNum = Number(inputs.duration.replace("s", "")) || 0; // Duration in seconds

    const detectionCredit = Number(
      modelConfigurationService.getRuntimeExtra(
        modelConfigurationService.getRuntimeModel(selectedModel),
        "clone",
      )?.credits,
    ) || 0;

    // Calculate how many credits 1 video takes: duration * (model_multiplier + detection_credit)
    const videoMinCount =
      durationNum * (UnifiedCreditController.getModelDeduction(selectedModel) + detectionCredit);

    const numberOfVideos = inputs.numberOfVideos;
    // Calculate total required credits for the entire batch
    const totalRequiredCredits = numberOfVideos * videoMinCount;

    // NOTE: no freeze here. generateImageAndScript is only the preview step
    // (generates image + script for user review) — the user hasn't committed
    // to spending video credits yet. The freeze happens at generateAvatarVideo,
    // which is the actual commit. This avoids leaked holds when users preview
    // a script and walk away.
    const unifiedCheck = await UnifiedCreditController.checkCredits(
      userId,
      totalRequiredCredits,
    );

    const userRemainingCredits = unifiedCheck.remainingCredits || 0;

    if (!unifiedCheck.isAllowed) {
      if (userRemainingCredits >= videoMinCount) {
        return res.status(400).json({
          success: false,
          error: `You have only ${userRemainingCredits} credits left, which is not enough for ${numberOfVideos} videos which requires ${totalRequiredCredits} credits. Please reduce the number of videos or upgrade your plan.`,
        });
      }
      return res.status(400).json({ success: false, error: "Not enough credits" });
    }

    const existingSessionId = req.body.sessionId || req.body.videoId;
    if (!existingSessionId) {
      return res.status(400).json({ success: false, error: "sessionId is required" });
    }

    const existing = await VideoGeneration.findByIdAndUpdate(
      existingSessionId,
      { $set: { inputs: value, status: "pending", generatedImage: null } },
      { new: true }
    );
    if (!existing) {
      return res.status(404).json({ success: false, error: "Session not found" });
    }

    const videoId = existingSessionId;

    const pythonPayload = {
      sessionId: videoId,
      userId,
      watermark: inputs.watermark ?? false,
      subscription: req.user?.userSubscriptionType || null,
      inputs: {
        type: "clone_yourself",
        person_images: inputs.uploadedAvatars || [],
        product_img: inputs.image ? [inputs.image] : [],
        productUrl: inputs.productUrl || null,
        productName: inputs.productName,
        promotion: inputs.promotion || "",
        duration: inputs.duration,
        aspectRatio: inputs.aspectRatio,
        tone: inputs.tone,
        notes: inputs.notes || "",
        model: inputs.model,
        voiceSampleUrl: inputs.voiceSampleUrl || null,
        existingVoiceId: inputs.existingVoiceId || null,
      },
    };

    const pythonResponse = await axios.post(
      adVideoApiUrl("clone_yourself_frame_regenerate"),
      pythonPayload,
    );

    const pyData = pythonResponse.data;
    if (!pyData.success) {
      await VideoGeneration.findByIdAndUpdate(videoId, {
        $set: { generatedImage: "failed" },
      });

      const errorMsg = pyData.error || pyData.message || "Unknown error";

      if (global.io) {
        global.io.to(userId).emit("CloneFrameRegenerate", {
          _id: videoId,
          userId,
          type: "image",
          status: 400,
          error: errorMsg,
          generatedImage: "failed",
        });
      }

      return res.status(400).json({ success: false, error: errorMsg });
    }

    return res.status(200).json({
      success: true,
      sessionId: videoId,
      userId,
      message: pyData.message,
    });
  } catch (err) {
    console.error("Error in regenerateFrameClone:", err);

    if (err.response || err.code === "ECONNREFUSED") {
      return res.status(500).json({
        success: false,
        error: `Python API error: ${err.message}`,
      });
    }

    return res.status(500).json({ success: false, error: err.message });
  }
};

exports.cloneAdAnalyze = async (req, res) => {
  let newVideo = null;
  try {
    const { error, value } = cloneAdAnalyzeSchema.validate(req.body, {
      abortEarly: false,
    });
    if (error) {
      return res.status(400).json({
        success: false,
        error: error.details.map((d) => d.message).join("; "),
      });
    }

    const userId = req.user?.user_id || req.body?.userId || req.user?.id;
    if (!userId) {
      return res.status(400).json({
        success: false,
        error: "userId is required",
      });
    }

    const inputs = value.inputs || {};

    const targetDurationNum = Number(inputs.targetDurationSeconds) || 8;
    const durationStr = String(targetDurationNum);
    const modelStr = inputs.model || "google-omni";
    const aspectRatioStr = inputs.aspectRatio || "9:16";
    const imagesArr = inputs.productImageUrls || [];
    const brandNameStr = inputs.productBrandName || "";
    const instructionsStr = inputs.additionalInstructions || "";
    const sourceVidUrl = inputs.sourceVideoUrl || "";
    const galleryVidUrl = inputs.galleryVideoUrl || "";

    const visualDescriptionStr = inputs.visualDescription || inputs.analysisSummary || "";

    // const creditPerSecond = UnifiedCreditController.getModelDeduction(modelStr);
    // const totalRequiredCredits = targetDurationNum * creditPerSecond;

    // const unifiedCheck = await UnifiedCreditController.checkCredits(
    //   userId,
    //   totalRequiredCredits
    // );

    // if (!unifiedCheck.isAllowed) {
    //   if (!unifiedCheck.totalAllowed) {
    //     return res.status(403).json({
    //       success: false,
    //       error: "An active subscription plan is required to analyze ad.",
    //     });
    //   }
    //   return res.status(402).json({
    //     success: false,
    //     error: "Insufficient credits",
    //     required: totalRequiredCredits,
    //     remaining: unifiedCheck.remainingCredits,
    //   });
    // }

    const videoData = {
      userId,
      status: "copy",
      promptPercentage: 0,
      inputs: {
        type: "clone_your_ad",
        model: modelStr,
        numberOfVideos: 1,
        duration: durationStr,
        aspectRatio: aspectRatioStr,
        brandName: brandNameStr,
        productBrandName: brandNameStr,
        visualDescription: visualDescriptionStr,
        userPrompt: instructionsStr,
        images: imagesArr,
        productImageUrls: imagesArr,
        sourceVideoUrl: sourceVidUrl,
        galleryVideoUrl: galleryVidUrl,
        videoSample: sourceVidUrl || galleryVidUrl,
      },
    };

    const existingSessionId = req.body.sessionId || req.body.inputs?.sessionId;
    let sessionId;
    if (existingSessionId && typeof existingSessionId === "string" && /^[0-9a-fA-F]{24}$/.test(existingSessionId)) {
      const existingDoc = await VideoGeneration.findById(existingSessionId);
      if (existingDoc) {
        sessionId = existingSessionId;
        await VideoGeneration.findByIdAndUpdate(sessionId, {
          $set: {
            status: "copy",
            promptPercentage: 0,
            inputs: videoData.inputs,
            identification: null,
          },
        });
      } else {
        newVideo = await VideoGeneration.create(videoData);
        sessionId = newVideo._id.toString();
      }
    } else {
      newVideo = await VideoGeneration.create(videoData);
      sessionId = newVideo._id.toString();
    }

    const pythonPayload = {
      sessionId,
      inputs: {
        sourceVideoUrl: sourceVidUrl,
        galleryVideoUrl: galleryVidUrl,
        productImageUrls: imagesArr,
        productBrandName: brandNameStr,
        visualDescription: visualDescriptionStr,
        additionalInstructions: instructionsStr,
        model: modelStr,
        targetDurationSeconds: targetDurationNum,
        aspectRatio: aspectRatioStr,
      },
      subscription: req.body.subscription || req.user?.userSubscriptionType || {},
      userId,
    };

    const pythonUrl = adVideoApiUrl("clone_your_ad_analyze");

    let pythonRes;
    try {
      pythonRes = await axios.post(pythonUrl, pythonPayload, { timeout: 15000 });
    } catch (pythonErr) {
      logger.error(`cloneAdAnalyze Python API call failed: ${pythonErr.message}`);
      await VideoGeneration.deleteOne({ _id: sessionId }).catch(() => {});

      if (pythonErr.response) {
        const errorMsg =
          pythonErr.response.data?.error ||
          pythonErr.response.data?.message ||
          "Something went wrong. Please try again in a moment.";
        return res.status(pythonErr.response.status || 400).json({
          success: false,
          error: errorMsg,
          details: pythonErr.response.data,
        });
      }

      return res.status(500).json({
        success: false,
        error: `Python service connection error: ${pythonErr.message}`,
      });
    }

    const { status: pyStatus, jobId: pyJobId, message: pyMessage } = pythonRes.data || {};

    if (pythonRes.status !== 202 && pyStatus !== "processing") {
      logger.error(`cloneAdAnalyze: Python service rejected job with status ${pythonRes.status}`);
      await VideoGeneration.deleteOne({ _id: sessionId }).catch(() => {});
      return res.status(pythonRes.status || 400).json({
        success: false,
        error: pyMessage || "Python service rejected analysis job",
      });
    }

    const actualJobId = pyJobId || sessionId;

    await VideoGeneration.findByIdAndUpdate(sessionId, {
      $set: { jobId: actualJobId },
    }).catch(() => {});

    return res.status(202).json({
      status: "processing",
      sessionId: sessionId,
      jobId: actualJobId,
      message: pyMessage || "Analysis started. Result will be sent via callback.",
    });
  } catch (err) {
    logger.error(`cloneAdAnalyze error: ${err.message}`);
    if (newVideo && newVideo._id) {
      await VideoGeneration.deleteOne({ _id: newVideo._id }).catch(() => {});
    }
    return res.status(500).json({
      success: false,
      error: err.message,
    });
  }
};

exports.updateCloneAdAnalyzeResult = async (req, res) => {
  try {
    const sessionId = req.params.sessionId || req.body?.sessionId;

    const {
      status,
      identification,
      error,
      userId,
      jobId,
      recommendedModel,
      recommendedDurationSeconds,
      recommendedAspectRatio,
      recommendationReason,
      durationSeconds,
      sourceVideoUrl,
      galleryVideoUrl,
      productImageUrls,
      additionalInstructions,
    } = req.body || {};

    if (!sessionId) {
      return res.status(400).json({
        success: false,
        error: "sessionId is required",
      });
    }

    const record = await VideoGeneration.findById(sessionId);
    if (!record) {
      return res.status(404).json({
        success: false,
        error: "SessionId not found",
      });
    }

    const effectiveUserId = record.userId || userId;
    const isSuccess = Number(status) === 200;

    if (isSuccess) {
      const rawIdentification = identification || req.body.identification || {};
      const extractedBrand =
        req.body.productBrandName ||
        req.body.brandName ||
        rawIdentification.productBrandName ||
        rawIdentification.brandName ||
        record.inputs?.brandName ||
        record.inputs?.productBrandName ||
        "";

      const recModel =
        recommendedModel ||
        req.body.model ||
        rawIdentification.recommendedModel ||
        rawIdentification.model ||
        "";
      const recDuration =
        recommendedDurationSeconds ||
        req.body.duration ||
        rawIdentification.recommendedDurationSeconds ||
        rawIdentification.duration ||
        (durationSeconds ? Math.round(Number(durationSeconds)) : null) ||
        (req.body.durationSeconds ? Math.round(Number(req.body.durationSeconds)) : null);
      const recAspect =
        recommendedAspectRatio ||
        req.body.aspectRatio ||
        rawIdentification.recommendedAspectRatio ||
        rawIdentification.aspectRatio ||
        "";
      const recReason =
        recommendationReason ||
        req.body.reason ||
        rawIdentification.recommendationReason ||
        rawIdentification.reason ||
        "";

      const finalIdentification = {
        ...rawIdentification,
        ...(extractedBrand ? { productBrandName: extractedBrand, brandName: extractedBrand } : {}),
        ...(recModel ? { recommendedModel: recModel, model: recModel } : {}),
        ...(recDuration ? { recommendedDurationSeconds: recDuration, duration: recDuration } : {}),
        ...(recAspect ? { recommendedAspectRatio: recAspect, aspectRatio: recAspect } : {}),
        ...(recReason ? { recommendationReason: recReason, reason: recReason } : {}),
      };

      const updatedRecord = await VideoGeneration.findByIdAndUpdate(
        sessionId,
        {
          $set: {
            status: "copy",
            promptPercentage: 100,
            identification: finalIdentification,
            ...(extractedBrand
              ? {
                  "inputs.brandName": extractedBrand,
                  "inputs.productBrandName": extractedBrand,
                }
              : {}),
            ...(recModel ? { "inputs.model": recModel } : {}),
            ...(recDuration ? { "inputs.duration": `${recDuration}s` } : {}),
            ...(recAspect ? { "inputs.aspectRatio": recAspect } : {}),
            ...(recReason ? { "inputs.reason": recReason } : {}),
            ...(sourceVideoUrl ? { "inputs.sourceVideoUrl": sourceVideoUrl } : {}),
            ...(galleryVideoUrl ? { "inputs.galleryVideoUrl": galleryVideoUrl } : {}),
            ...(productImageUrls?.length ? { "inputs.productImageUrls": productImageUrls } : {}),
            ...(additionalInstructions ? { "inputs.additionalInstructions": additionalInstructions } : {}),
            ...(jobId ? { jobId } : {}),
          },
        },
        { new: true }
      );

      if (global.io && effectiveUserId) {
        global.io.to(effectiveUserId).emit("cloneAdAnalyzeReady", {
          sessionId,
          status: 200,
          promptPercentage: 100,
          productBrandName: extractedBrand,
          brandName: extractedBrand,
          recommendedModel: recModel,
          recommendedDurationSeconds: recDuration,
          recommendedAspectRatio: recAspect,
          recommendationReason: recReason,
          identification: updatedRecord.identification,
          inputs: updatedRecord.inputs,
        });
      }

      return res.status(200).json({
        success: true,
        message: "Analysis result processed successfully",
        sessionId,
      });
    } else {
      const pythonError =
        error ||
        req.body.message ||
        `Analysis failed with status ${status}`;

      logger.error(`updateCloneAdAnalyzeResult failed for sessionId=${sessionId}: ${pythonError}`);

      if (global.io && effectiveUserId) {
        global.io.to(effectiveUserId).emit("cloneAdAnalyzeFailed", {
          sessionId,
          status: Number(status) || 400,
          error: pythonError,
        });
      }

      await VideoGeneration.deleteOne({ _id: sessionId }).catch(() => {});

      return res.status(200).json({
        success: true,
        message: "Failed analysis notification processed and temporary record cleaned up",
        error: pythonError,
        sessionId,
      });
    }
  } catch (err) {
    logger.error(`updateCloneAdAnalyzeResult error: ${err.message}`);
    return res.status(500).json({
      success: false,
      error: err.message,
    });
  }
};

exports.cloneAdGenerate = async (req, res) => {
  try {
    const { error, value } = cloneAdGenerateSchema.validate(req.body, {
      abortEarly: false,
    });
    if (error) {
      return res.status(400).json({
        success: false,
        error: error.details.map((d) => d.message).join("; "),
      });
    }

    const userId = req.user?.user_id || req.body?.userId || req.user?.id;
    if (!userId) {
      return res.status(400).json({
        success: false,
        error: "userId is required",
      });
    }

    // Step 1: Extract & validate sessionId
    const sessionId = value.sessionId || value.inputs?.sessionId || req.body.sessionId;
    if (!sessionId || typeof sessionId !== "string" || !/^[0-9a-fA-F]{24}$/.test(sessionId)) {
      return res.status(400).json({
        success: false,
        error: "Invalid or missing sessionId",
      });
    }

    // Step 2 & 3: Fetch existing Analyse record from MongoDB. If not found, return 404 immediately.
    const existingRecord = await VideoGeneration.findById(sessionId);
    if (!existingRecord) {
      return res.status(404).json({
        success: false,
        error: "Analyse record not found for the provided sessionId",
      });
    }

    // Step 4: Read required Analyse data from MongoDB record with optional user overrides from request
    const inputOverrides = value.inputs || req.body.inputs || {};
    const sourceVidUrl = existingRecord.inputs?.sourceVideoUrl || "";
    const galleryVidUrl = existingRecord.inputs?.galleryVideoUrl || "";

    const rawImages =
      (Array.isArray(inputOverrides.productImageUrls) && inputOverrides.productImageUrls.length > 0 ? inputOverrides.productImageUrls : null) ||
      (Array.isArray(inputOverrides.productImages) && inputOverrides.productImages.length > 0 ? inputOverrides.productImages : null) ||
      (Array.isArray(inputOverrides.images) && inputOverrides.images.length > 0 ? inputOverrides.images : null) ||
      (Array.isArray(req.body.productImageUrls) && req.body.productImageUrls.length > 0 ? req.body.productImageUrls : null) ||
      (Array.isArray(existingRecord.inputs?.productImageUrls) && existingRecord.inputs.productImageUrls.length > 0 ? existingRecord.inputs.productImageUrls : null) ||
      (Array.isArray(existingRecord.inputs?.images) && existingRecord.inputs.images.length > 0 ? existingRecord.inputs.images : null) ||
      (Array.isArray(existingRecord.inputs?.productImages) && existingRecord.inputs.productImages.length > 0 ? existingRecord.inputs.productImages : null) ||
      (existingRecord.inputs?.image ? [existingRecord.inputs.image] : []) ||
      [];

    const imagesArr = rawImages
      .map((img) => (typeof img === "string" ? img : img?.s3Url || img?.preview || img?.url || ""))
      .filter(Boolean);

    if (imagesArr.length === 0) {
      return res.status(400).json({
        success: false,
        error: "At least 1 product image URL is required to generate the recreated ad.",
      });
    }

    const hasBrandOverride =
      inputOverrides.productBrandName !== undefined ||
      inputOverrides.brandName !== undefined;
    const brandNameStr = hasBrandOverride
      ? String(inputOverrides.productBrandName ?? inputOverrides.brandName ?? "")
      : existingRecord.inputs?.brandName || existingRecord.inputs?.productBrandName || "";

    const hasDurationOverride =
      inputOverrides.targetDurationSeconds !== undefined ||
      inputOverrides.duration !== undefined;
    const rawDuration = hasDurationOverride
      ? (inputOverrides.targetDurationSeconds ?? inputOverrides.duration)
      : (existingRecord.inputs?.targetDurationSeconds ?? existingRecord.inputs?.duration ?? 8);
    const targetDurationNum = parseInt(String(rawDuration), 10) || 8;

    const hasAspectOverride = inputOverrides.aspectRatio !== undefined;
    const aspectRatioStr = hasAspectOverride
      ? String(inputOverrides.aspectRatio)
      : existingRecord.inputs?.aspectRatio || "9:16";

    const hasInstructionsOverride =
      inputOverrides.additionalInstructions !== undefined ||
      inputOverrides.userPrompt !== undefined;
    const instructionsStr = hasInstructionsOverride
      ? String(inputOverrides.additionalInstructions ?? inputOverrides.userPrompt ?? "")
      : existingRecord.inputs?.additionalInstructions || existingRecord.inputs?.userPrompt || "";

    const hasModelOverride = inputOverrides.model !== undefined;
    const modelStr = hasModelOverride
      ? String(inputOverrides.model)
      : existingRecord.inputs?.model || "google-omni";

    const hasVisualDescOverride =
      inputOverrides.visualDescription !== undefined ||
      inputOverrides.analysisSummary !== undefined;
    const visualDescStr = hasVisualDescOverride
      ? String(inputOverrides.visualDescription ?? inputOverrides.analysisSummary ?? "")
      : existingRecord.identification?.visualDescription || "";

    const identificationObj = existingRecord.identification || {};

    const logoImageUrlStr = value.logoImageUrl || value.inputs?.logoImageUrl || "";
    
    // Automatically determine watermark based on user subscription plan ("8" is free plan -> watermark=true)
    const plan = Object.keys(req.user?.userSubscriptionType || {})[0] || req.user?.subscription_plan_id || "8";
    const watermark = plan == "8";

    // If recreating from an existing generated video, create a BRAND NEW VideoGeneration record in DB
    // so the original video remains completely untouched in My Space.
    let targetSessionId = sessionId;
    const isRecreateFromExisting =
      existingRecord.status === "completed" ||
      Boolean(existingRecord.videoUrl) ||
      existingRecord.status === "success";

    if (isRecreateFromExisting) {
      const newVideoData = {
        userId,
        status: "processing",
        jobId: null,
        watermark,
        identification: {
          ...identificationObj,
          ...(hasVisualDescOverride
            ? {
                visualDescription: visualDescStr,
                analysisSummary: visualDescStr,
              }
            : {}),
        },
        inputs: {
          ...(existingRecord.inputs || {}),
          type: "clone_your_ad",
          sourceVideoUrl: sourceVidUrl,
          galleryVideoUrl: galleryVidUrl,
          productImageUrls: imagesArr,
          brandName: brandNameStr,
          productBrandName: brandNameStr,
          duration: String(targetDurationNum),
          targetDurationSeconds: targetDurationNum,
          aspectRatio: aspectRatioStr,
          model: modelStr,
          userPrompt: instructionsStr,
          additionalInstructions: instructionsStr,
          logoUrl: logoImageUrlStr,
        },
        results: [],
        videoSegments: [],
        promptPercentage: 0,
      };

      const newRecord = await VideoGeneration.create(newVideoData);
      targetSessionId = newRecord._id.toString();
    } else {
      // First generation directly after analysis: update the analysis record with overrides
      if (value.inputs || req.body.inputs) {
        await VideoGeneration.findByIdAndUpdate(sessionId, {
          $set: {
            "inputs.brandName": brandNameStr,
            "inputs.productBrandName": brandNameStr,
            "inputs.duration": String(targetDurationNum),
            "inputs.targetDurationSeconds": targetDurationNum,
            "inputs.aspectRatio": aspectRatioStr,
            "inputs.model": modelStr,
            "inputs.userPrompt": instructionsStr,
            "inputs.additionalInstructions": instructionsStr,
            ...(hasVisualDescOverride
              ? {
                  "identification.visualDescription": visualDescStr,
                  "identification.analysisSummary": visualDescStr,
                }
              : {}),
          },
        }).catch(() => {});
      }
    }

    // Step 5: Determine required credits
    const creditPerSecond = UnifiedCreditController.getModelDeduction(modelStr);
    const totalRequiredCredits = targetDurationNum * creditPerSecond;

    // Step 6: FREEZE / RESERVE CREDITS (Must happen BEFORE Python payload formation and Python call)
    const freeze = await UnifiedCreditController.freezeCredits({
      userId,
      reservationKey: targetSessionId,
      amount: totalRequiredCredits,
      meta: {
        service_type: "clone_your_ad",
        model: modelStr,
        duration: targetDurationNum,
      },
    });

    if (!freeze.ok) {
      if (freeze.reason === "NO_BASE_PLAN") {
        return res.status(403).json({
          success: false,
          error: "An active subscription plan is required to generate video.",
        });
      }
      if (freeze.reason === "INSUFFICIENT") {
        return res.status(402).json({
          success: false,
          error: "Insufficient credits",
          required: totalRequiredCredits,
          remaining: freeze.remaining,
        });
      }
      return res.status(503).json({
        success: false,
        error: "Could not reserve credits for this request. Please try again.",
      });
    }

    emitCreditStatus(userId).catch(() => {});

    // Step 7: ONLY AFTER CREDIT FREEZE SUCCEEDS - Form Python Generate payload exactly as required
    const pythonPayload = {
      sessionId: targetSessionId,
      inputs: {
        sourceVideoUrl: sourceVidUrl,
        galleryVideoUrl: galleryVidUrl,
        productImageUrls: imagesArr,
        productBrandName: brandNameStr,
        identification: {
          confidence: identificationObj.confidence || "high",
          productCategory: identificationObj.productCategory || "",
          visualDescription: visualDescStr || identificationObj.visualDescription || "",
          isCompositeImage: Boolean(identificationObj.isCompositeImage),
          imageType: identificationObj.imageType || "product",
        },
        targetDurationSeconds: targetDurationNum,
        aspectRatio: aspectRatioStr,
        additionalInstructions: instructionsStr,
        model: modelStr,
        generateAudio: true,
      },
      subscription: req.user?.userSubscriptionType || req.body.subscription || {},
      userId,
      watermark,
    };

    // Step 9: Call Python Generate API
    const pythonUrl = adVideoApiUrl("clone_your_ad_generate");

    let pythonRes;
    try {
      pythonRes = await axios.post(pythonUrl, pythonPayload, { timeout: 15000 });
    } catch (pythonErr) {
      logger.error(`cloneAdGenerate Python API call failed: ${pythonErr.message}`);
      // Release frozen credits if Python call failed
      await UnifiedCreditController.releaseCredits(targetSessionId).catch(() => {});

      if (pythonErr.response) {
        let errorMsg = "Failed to start video generation with Python service";
        const rawData = pythonErr.response.data;
        if (rawData) {
          if (typeof rawData.error === "string") {
            errorMsg = rawData.error;
          } else if (typeof rawData.message === "string") {
            errorMsg = rawData.message;
          } else if (typeof rawData.detail === "string") {
            errorMsg = rawData.detail;
          } else if (Array.isArray(rawData.detail)) {
            errorMsg = rawData.detail.map((d) => d?.msg || d?.message || JSON.stringify(d)).join("; ");
          } else if (Array.isArray(rawData.error)) {
            errorMsg = rawData.error.map((d) => d?.msg || d?.message || JSON.stringify(d)).join("; ");
          } else if (typeof rawData.detail === "object" && rawData.detail !== null) {
            errorMsg = rawData.detail?.msg || rawData.detail?.message || JSON.stringify(rawData.detail);
          } else if (typeof rawData.error === "object" && rawData.error !== null) {
            errorMsg = rawData.error?.msg || rawData.error?.message || JSON.stringify(rawData.error);
          }
        }
        return res.status(pythonErr.response.status || 400).json({
          success: false,
          error: errorMsg,
          details: rawData,
        });
      }

      return res.status(500).json({
        success: false,
        error: `Python service connection error: ${pythonErr.message}`,
      });
    }

    const { status: pyStatus, jobId: pyJobId, message: pyMessage, success: pySuccess } =
      pythonRes.data || {};

    if (pythonRes.status !== 202 && pyStatus !== "processing" && pySuccess !== true) {
      logger.error(`cloneAdGenerate: Python service rejected generation job with HTTP status ${pythonRes.status}`);
      await UnifiedCreditController.releaseCredits(targetSessionId).catch(() => {});
      return res.status(pythonRes.status || 400).json({
        success: false,
        error: pyMessage || "Python service rejected generation job",
      });
    }

    // Step 10: Store Python jobId and update DB status
    const actualJobId = pyJobId || targetSessionId;

    await VideoGeneration.findByIdAndUpdate(targetSessionId, {
      $set: {
        jobId: actualJobId,
        status: "processing",
        watermark: watermark,
        "inputs.logoUrl": logoImageUrlStr,
      },
    }).catch(() => {});

    // Step 11: Return 202 acknowledgement to frontend
    return res.status(202).json({
      status: "processing",
      sessionId: targetSessionId,
      jobId: actualJobId,
      message: pyMessage || "Generation started",
    });
  } catch (err) {
    logger.error(`cloneAdGenerate error: ${err.message}`);
    return res.status(500).json({
      success: false,
      error: err.message,
    });
  }
};

exports.updateCloneAdGenerateResult = async (req, res) => {
  try {
    // Accept sessionId from URL param OR from request body (DS team sends it in body)
    const sessionId = req.params.sessionId || req.body?.sessionId;
    const {
      url,
      videoStatus,
      error,
      userId,
      model,
      duration,
      status: pyStatus,
      message,
    } = req.body || {};

    const record = await VideoGeneration.findById(sessionId);
    if (!record) {
      return res.status(404).json({
        success: false,
        error: "SessionId not found",
      });
    }

    const effectiveUserId = record.userId || userId;
    const isSuccess = Number(videoStatus) === 200 && Boolean(url);

    if (isSuccess) {
      // Settle frozen credits on success
      await UnifiedCreditController.settleCredits(sessionId).catch((creditErr) => {
        logger.error(`Failed to settle credits for sessionId=${sessionId}: ${creditErr.message}`);
      });
      emitCreditStatus(effectiveUserId).catch(() => {});

      const vModel = model || record.inputs?.model || "seedance-2.5";
      const rawDur = duration || record.inputs?.duration || record.inputs?.targetDurationSeconds || "4";
      const durationInSeconds = parseInt(String(rawDur), 10) || 4;
      const vDuration = `${durationInSeconds}s`;

      const newResult = {
        model: vModel,
        url: url,
        waterMarkUrl: record.watermark ? url : "",
        duration: vDuration,
        videoStatus: 200,
        error: null,
      };

      const updatedRecord = await VideoGeneration.findByIdAndUpdate(
        sessionId,
        {
          $set: {
            status: "completed",
            cleanVideoUrl: url,
            promptPercentage: 100,
          },
          $push: { results: newResult },
        },
        { new: true }
      );

      // Save to GeneratedMedia for Admin panel visibility
      const creditPerSec = UnifiedCreditController.getModelDeduction(vModel);
      const totalCreditsToDeduct = durationInSeconds * creditPerSec;
      const actualCost = modelPricingConfig.getVideoCost(vModel, durationInSeconds);

      await GeneratedMediaController.saveGeneratedMedia({
        userId: effectiveUserId,
        model: vModel,
        type: "video",
        image: "",
        video: url,
        credit_deduction: totalCreditsToDeduct,
        cost: actualCost,
        duration: durationInSeconds,
        source: "clone_your_ad",
      }).catch((gmErr) => {
        logger.error(`Failed to save GeneratedMedia for sessionId=${sessionId}: ${gmErr.message}`);
      });

      if (global.io && effectiveUserId) {
        global.io.to(effectiveUserId).emit("cloneAdGenerateReady", {
          sessionId,
          status: 200,
          url,
          result: newResult,
          data: updatedRecord,
        });
      }

      await notifyUser(effectiveUserId, {
        event: "videoCreated",
        socketPayload: {
          _id: sessionId,
          video: {
            ...(updatedRecord?.toObject?.() || updatedRecord || {}),
            url: record.watermark ? (newResult.waterMarkUrl || url) : url,
          },
          userId: effectiveUserId,
        },
        push: {
          title: "Video ready 🎬",
          body: "Your generated video is ready. Tap to view it.",
          data: { type: "video", id: sessionId?.toString() || "" },
        },
      });

      return res.status(200).json({
        success: true,
        message: "Generation result processed successfully",
        sessionId,
      });
    } else {
      const pythonError =
        error ||
        message ||
        `Video generation failed with status ${videoStatus || pyStatus || 500}`;

      logger.error(`Video generation failed for sessionId=${sessionId}: ${pythonError}`);

      // Release frozen credits back to user on failed video generation
      await UnifiedCreditController.releaseCredits(sessionId).catch((creditErr) => {
        logger.error(`Failed to release credits for sessionId=${sessionId}: ${creditErr.message}`);
      });
      emitCreditStatus(effectiveUserId).catch(() => {});

      await VideoGeneration.findByIdAndUpdate(sessionId, {
        $set: {
          status: "failed",
          sceneError: pythonError,
        },
      }).catch(() => {});

      if (global.io && effectiveUserId) {
        global.io.to(effectiveUserId).emit("cloneAdGenerateFailed", {
          sessionId,
          status: Number(videoStatus) || 500,
          error: pythonError,
        });
      }

      await notifyUser(effectiveUserId, {
        event: "videoCreated",
        socketPayload: {
          _id: sessionId,
          video: {
            ...(record?.toObject?.() || record || {}),
            status: "failed",
            url: "failed",
          },
          userId: effectiveUserId,
        },
      });

      return res.status(200).json({
        success: true,
        message: "Failed generation notification processed",
        error: pythonError,
        sessionId,
      });
    }
  } catch (err) {
    logger.error(`updateCloneAdGenerateResult error: ${err.message}`);
    return res.status(500).json({
      success: false,
      error: err.message,
    });
  }
};

exports.resolveMedia = async (req, res) => {
  try {
    const { error, value } = resolveMediaSchema.validate(req.body, { abortEarly: false });
    if (error) {
      return res.status(400).json({
        success: false,
        error: error.details.map((d) => d.message).join("; "),
      });
    }

    const { url } = value;
    const result = await mediaResolverService.resolveMediaUrl(url);

    return res.status(200).json({
      success: true,
      originalUrl: result.originalUrl,
      playableUrl: result.playableUrl,
      embedHtml: result.embedHtml,
      iframeUrl: result.iframeUrl,
      platform: result.platform,
      isDirectStream: result.isDirectStream,
      type: result.type,
      meta: result.meta,
    });
  } catch (err) {
    logger.error(`resolveMedia error: ${err.message}`);
    return res.status(400).json({
      success: false,
      error: err.message || "Unable to preview this video. We couldn't load a preview for this video. Please try another URL or upload the video directly.",
    });
  }
};

exports.proxyMediaStream = async (req, res) => {
  try {
    const { url } = req.query;
    if (!url || typeof url !== "string") {
      return res.status(400).send("Missing url parameter");
    }

    const headers = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    };
    if (req.headers.range) {
      headers.range = req.headers.range;
    }

    const response = await axios({
      method: "get",
      url,
      headers,
      responseType: "stream",
      timeout: 15000,
    });

    res.status(response.status);
    if (response.headers["content-type"])
      res.setHeader("content-type", response.headers["content-type"]);
    if (response.headers["content-length"])
      res.setHeader("content-length", response.headers["content-length"]);
    if (response.headers["content-range"])
      res.setHeader("content-range", response.headers["content-range"]);
    if (response.headers["accept-ranges"])
      res.setHeader("accept-ranges", response.headers["accept-ranges"]);

    response.data.pipe(res);
  } catch (err) {
    logger.warn(`proxyMediaStream error: ${err.message}`);
    return res.status(500).send("Failed to stream media");
  }
};

exports.getInstagramOEmbed = async (req, res) => {
  try {
    const { url } = req.body;
    if (!url || typeof url !== "string") {
      return res.status(400).json({ status: false, error: "Valid Instagram URL is required" });
    }

    const trimmedUrl = url.trim();
    if (!/(?:instagram\.com|instagr\.am)/i.test(trimmedUrl)) {
      return res.status(400).json({ status: false, error: "URL must be an Instagram URL" });
    }

    // Call Meta's official instagram_oembed Graph API endpoint
    try {
      const metaEndpoint = `https://graph.facebook.com/v26.0/instagram_oembed?url=${encodeURIComponent(trimmedUrl)}&omitscript=true`;
      const response = await axios.get(metaEndpoint, {
        timeout: 5000,
        headers: { Accept: "application/json" },
      });

      if (response.data && response.data.html) {
        return res.status(200).json({
          status: true,
          data: {
            version: response.data.version || "1.0",
            provider_name: response.data.provider_name || "Instagram",
            provider_url: response.data.provider_url || "https://www.instagram.com",
            type: response.data.type || "rich",
            width: response.data.width,
            height: response.data.height,
            title: response.data.title,
            author_name: response.data.author_name,
            author_url: response.data.author_url,
            thumbnail_url: response.data.thumbnail_url,
            html: response.data.html,
          },
        });
      }
    } catch (graphErr) {
      logger.warn(`[InstagramOEmbed] Graph API notice: ${graphErr.message}`);
    }

    // Official Meta Instagram oEmbed standard blockquote fallback for embed.js
    // Reference: https://developers.facebook.com/documentation/instagram-platform/oembed
    const cleanUrl = trimmedUrl.split("?")[0].replace(/\/$/, "");
    const fallbackHtml = `<blockquote class="instagram-media" data-instgrm-captioned data-instgrm-permalink="${cleanUrl}/" data-instgrm-version="14" style="background:#000; border:0; border-radius:12px; margin: 1px; max-width:540px; min-width:326px; padding:0; width:100%;"><div style="padding:16px;"><a href="${cleanUrl}/" style="background:#000; line-height:0; padding:0 0; text-align:center; text-decoration:none; width:100%;" target="_blank">Instagram post</a></div></blockquote>`;

    return res.status(200).json({
      status: true,
      data: {
        version: "1.0",
        provider_name: "Instagram",
        provider_url: "https://www.instagram.com",
        type: "rich",
        html: fallbackHtml,
      },
    });
  } catch (error) {
    logger.warn(`[InstagramOEmbed] Request failed: ${error.message}`);
    return res.status(500).json({
      status: false,
      error: "Unable to load Instagram embed",
    });
  }
};

exports.getFacebookEmbed = async (req, res) => {
  try {
    const { url } = req.body;
    if (!url || typeof url !== "string") {
      return res.status(400).json({ status: false, error: "Valid Facebook video URL is required" });
    }

    const trimmedUrl = url.trim();
    if (!/(?:facebook\.com|fb\.watch)/i.test(trimmedUrl)) {
      return res.status(400).json({ status: false, error: "URL must be a Facebook URL" });
    }

    const encodedHref = encodeURIComponent(trimmedUrl);
    const embedUrl = `https://www.facebook.com/plugins/video.php?href=${encodedHref}&show_text=false&width=auto&t=0`;
    const standardIframeHtml = `<iframe src="${embedUrl}" width="100%" height="100%" style="border:none;overflow:hidden;min-height:320px;" scrolling="no" frameborder="0" allowfullscreen="true" allow="autoplay; clipboard-write; encrypted-media; picture-in-picture; web-share"></iframe>`;

    // Try Meta Graph API oembed_video endpoint first (same as Instagram oEmbed)
    try {
      const metaEndpoint = `https://graph.facebook.com/v26.0/oembed_video?url=${encodedHref}&omitscript=true`;
      const response = await axios.get(metaEndpoint, {
        timeout: 5000,
        headers: { Accept: "application/json" },
      });

      if (response.data && response.data.html) {
        return res.status(200).json({
          status: true,
          data: {
            version: response.data.version || "1.0",
            provider_name: response.data.provider_name || "Facebook",
            provider_url: response.data.provider_url || "https://www.facebook.com",
            type: response.data.type || "video",
            width: response.data.width,
            height: response.data.height,
            title: response.data.title,
            author_name: response.data.author_name,
            author_url: response.data.author_url,
            html: response.data.html,
            embedUrl,
            originalUrl: trimmedUrl,
            platform: "facebook",
          },
        });
      }
    } catch (_graphErr) {
      // If Graph API requires app token or rate-limits, proceed with official Facebook Embedded Video Player plugin
    }

    // Official Meta Facebook Embedded Video Player fallback
    // Reference: https://developers.facebook.com/docs/plugins/embedded-video-player/
    return res.status(200).json({
      status: true,
      data: {
        version: "1.0",
        provider_name: "Facebook",
        provider_url: "https://www.facebook.com",
        platform: "facebook",
        originalUrl: trimmedUrl,
        embedUrl,
        html: standardIframeHtml,
        type: "video",
      },
    });
  } catch (error) {
    logger.warn(`[FacebookEmbed] Request failed: ${error.message}`);
    return res.status(500).json({
      status: false,
      error: "Unable to load Facebook embed",
    });
  }
};


