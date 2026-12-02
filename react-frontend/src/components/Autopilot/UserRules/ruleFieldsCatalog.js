/**
 * Frontend mirror of the Joi validator's allowed field/op/severity enums.
 *
 * Single source of truth for what the rule builder dropdowns offer. Must
 * stay in sync with `Validations/autopilotUserRule.validator.js`. If the
 * backend grows a new field, add it here too — otherwise users won't see
 * it in the picker even though the cron would evaluate it.
 */

export const NUMERIC_FIELDS = [
  { value: "spend", label: "Spend", hint: "Spend over the lookback window. Smallest currency unit (paise / cents)." },
  { value: "ctr", label: "CTR", hint: "Click-through rate (%)." },
  { value: "cpc", label: "CPC", hint: "Cost per click (smallest currency unit)." },
  { value: "cpm", label: "CPM", hint: "Cost per 1,000 impressions." },
  { value: "cpa", label: "CPA", hint: "Cost per acquisition (per purchase). 0 on Registration / Lead campaigns — use Cost per registration there." },
  { value: "cost_per_registration", label: "Cost per registration", hint: "Spend ÷ registrations (Meta CompleteRegistration). Use this for Registration-goal campaigns; 0 when nothing registered." },
  { value: "registrations", label: "Registrations", hint: "CompleteRegistration count (website pixel + app)." },
  { value: "cost_per_custom_event", label: "Cost per custom event", hint: "Spend ÷ custom pixel events (e.g. AppInstallation). Meta's \"Cost per custom pixel event defined by the advertiser\". 0 when none fired." },
  { value: "custom_events", label: "Custom pixel events", hint: "Custom pixel events defined by the advertiser. Meta reports all custom events from the pixel as one total." },
  { value: "cpi", label: "CPI", hint: "Cost per app install. Only meaningful for App Promotion campaigns; 0 elsewhere." },
  { value: "roas", label: "ROAS", hint: "Return on ad spend (multiplier)." },
  { value: "frequency", label: "Frequency", hint: "Avg impressions per unique user." },
  { value: "purchases", label: "Purchases", hint: "Conversion / purchase count." },
  { value: "installs", label: "App installs", hint: "Mobile + omni app install count. Zero outside App Promotion." },
  { value: "clicks", label: "Clicks", hint: "Total clicks." },
  { value: "impressions", label: "Impressions", hint: "Total impressions." },
  { value: "conversion_rate", label: "Conversion rate", hint: "Conversions / clicks (%)." },
  { value: "engagement_rate", label: "Engagement rate", hint: "Engagement / impressions (%)." },
  { value: "budget_pacing", label: "Budget pacing", hint: "1.0 = on track, >1 overpacing." },
  { value: "add_to_cart", label: "Add-to-cart count" },
  { value: "ad_spend_share", label: "Ad spend share", hint: "Share of campaign spend." },
  { value: "historical_roas", label: "Historical ROAS" },
  { value: "prev_spend", label: "Previous-period spend" },
  { value: "prev_ctr", label: "Previous-period CTR" },
  { value: "prev_cpc", label: "Previous-period CPC" },
  { value: "prev_cpm", label: "Previous-period CPM" },
  { value: "prev_cpa", label: "Previous-period CPA" },
  { value: "prev_cpi", label: "Previous-period CPI" },
  { value: "prev_installs", label: "Previous-period installs" },
  { value: "prev_roas", label: "Previous-period ROAS" },
  { value: "prev_conversion_rate", label: "Previous-period conversion rate" },
];

export const STRING_FIELDS = [
  {
    value: "status",
    label: "Status",
    options: ["ACTIVE", "PAUSED", "DELETED", "ARCHIVED"],
  },
  {
    value: "effective_status",
    label: "Effective status",
    options: ["ACTIVE", "PAUSED", "DISAPPROVED", "PENDING_REVIEW"],
  },
  {
    value: "learning_status",
    label: "Learning status",
    options: ["LEARNING", "LEARNING_LIMITED", "ACTIVE"],
  },
  {
    value: "review_status",
    label: "Review status",
    options: ["APPROVED", "DISAPPROVED", "PENDING"],
  },
  {
    value: "relevance_score",
    label: "Quality ranking",
    options: ["ABOVE_AVERAGE", "AVERAGE", "BELOW_AVERAGE"],
  },
];

export const NUMERIC_FIELD_VALUES = new Set(NUMERIC_FIELDS.map((f) => f.value));
export const STRING_FIELD_VALUES = new Set(STRING_FIELDS.map((f) => f.value));

// `value` is the operator the validator + cron evaluator expects
// (must match Validations/autopilotUserRule.validator.js exactly).
// `label` is the human-readable text shown in the rule-builder UI.
// The two are intentionally decoupled so we can polish copy without
// touching the wire format.
export const NUMERIC_OPS = [
  { value: ">", label: "Greater than (>)" },
  { value: "<", label: "Less than (<)" },
  { value: ">=", label: "Greater than or equal (≥)" },
  { value: "<=", label: "Less than or equal (≤)" },
  { value: "==", label: "Equal to (=)" },
  { value: "!=", label: "Not equal to (≠)" },
];

export const STRING_OPS = [
  { value: "==", label: "Is" },
  { value: "!=", label: "Is not" },
];

export const SEVERITIES = [
  {
    value: "low",
    label: "Low",
    tone: "border-sky-400/30 bg-sky-400/10 text-sky-300",
    dot: "bg-sky-400",
  },
  {
    value: "medium",
    label: "Medium",
    tone: "border-amber-400/30 bg-amber-400/10 text-amber-300",
    dot: "bg-amber-400",
  },
  {
    value: "high",
    label: "High",
    tone: "border-red-400/30 bg-red-400/10 text-red-300",
    dot: "bg-red-400",
  },
];

export const ACTION_TYPES = [
  {
    value: "pause",
    label: "Pause the entity",
    hint: "Set status to PAUSED on Meta and stop delivery.",
  },
  {
    value: "resume",
    label: "Resume the entity",
    hint: "Set status to ACTIVE on Meta for anything currently paused that matches. Only reaches entities that delivered inside the lookback window — a long-paused one has no recent numbers to judge.",
  },
  {
    value: "alert",
    label: "Alert me",
    hint: "Just notify (Slack / email). No Meta change.",
  },
  {
    value: "scale",
    label: "Change the budget",
    hint: "Raise or lower the daily budget each time this rule fires. Budgets live on campaigns and ad sets, so an ad-level rule changes the ad's parent ad set.",
    // HIDDEN, NOT REMOVED. Budget scaling is fully built and tested end to end
    // — validator, cron, ceilings, action log — it is simply not being offered
    // to users yet. Everything behind this flag stays live: rules already
    // saved with `action.type: 'scale'` keep running on the cron, and the
    // ScaleStepEditor below still renders for anyone editing one.
    //
    // To ship it: delete this line. Nothing else needs changing.
    hidden: true,
  },
];

// The options a user may CHOOSE from. Hidden ones are still valid values —
// see `visibleActionTypes` in RuleFormModal for why an existing rule using a
// hidden action must still show it.
export const SELECTABLE_ACTION_TYPES = ACTION_TYPES.filter((a) => !a.hidden);

// Bounds on a SINGLE step. Must match MIN_RULE_STEP_PCT / MAX_RULE_STEP_PCT in
// nodejs-backend/services/autopilot/scalePolicy.js — the form and Joi are a
// unit, and a mismatch shows up as a server rejection the form said was fine.
//
// Everything above this bound is engine policy and deliberately not exposed:
// a 7-day cumulative ceiling (at most double / at most halve), a per-account
// per-cycle cap, and a per-cycle action count. A rule may ask for a step; it
// may not raise the ceiling.
export const MIN_SCALE_PCT = 1;
export const MAX_SCALE_PCT = 50;

export const SCALE_DIRECTIONS = [
  {
    value: "up",
    label: "Increase",
    hint: "Raise the daily budget. Applies every time the rule fires, so growth compounds — Autopilot will not let an entity more than double in 7 days.",
  },
  {
    value: "down",
    label: "Decrease",
    hint: "Lower the daily budget. Autopilot will not let an entity fall below half its level from 7 days ago.",
  },
];

export const EVALUATE_ON = [
  { value: "campaign", label: "Campaign", hint: "Test conditions on the attached campaign itself." },
  { value: "adset", label: "Ad set", hint: "Walk every ad set under the attached campaign." },
  { value: "ad", label: "Ad", hint: "Walk every ad under the attached campaign." },
];

/**
 * Which metrics actually exist at which level.
 *
 * NOT COSMETIC. The three audit normalizers emit three different shapes, and
 * the cron's evaluator fails a condition closed on a missing field — so a rule
 * using a field its level does not produce never matches, never errors, and
 * looks perfectly healthy here forever. That shipped: eight of one account's
 * ten enabled rules were ad-level rules on `cpa` / `purchases` and sat at zero
 * fires for weeks.
 *
 * Mirrors nodejs-backend/services/autopilot/fieldAvailability.js, which the
 * validator enforces — so an out-of-sync entry here shows up as a server
 * rejection rather than a silently dead rule.
 */
export const FIELDS_BY_LEVEL = {
  campaign: [
    "spend", "impressions", "clicks", "ctr", "cpc", "cpm", "roas", "cpa",
    "installs", "cpi", "purchases", "registrations", "cost_per_registration",
    "custom_events", "cost_per_custom_event",
    "add_to_cart", "conversion_rate", "engagement_rate", "budget_pacing", "status",
    "prev_spend", "prev_installs", "prev_cpi", "prev_ctr", "prev_cpc",
    "prev_cpm", "prev_roas", "prev_conversion_rate",
  ],
  adset: [
    "spend", "impressions", "clicks", "ctr", "cpc", "cpm", "roas", "cpa",
    "installs", "cpi", "purchases", "registrations", "cost_per_registration",
    "custom_events", "cost_per_custom_event",
    "add_to_cart", "conversion_rate", "engagement_rate", "frequency", "status",
    "historical_roas",
    "learning_status", "prev_cpa", "prev_installs", "prev_cpi",
  ],
  ad: [
    "spend", "impressions", "clicks", "ctr", "cpc", "cpm", "roas", "cpa",
    "installs", "cpi", "purchases", "registrations", "cost_per_registration",
    "custom_events", "cost_per_custom_event",
    "add_to_cart", "conversion_rate", "engagement_rate", "frequency",
    "ad_spend_share", "status",
    "review_status", "effective_status", "relevance_score",
    "prev_spend", "prev_ctr", "prev_installs", "prev_cpi", "prev_cpc",
    "prev_cpm", "prev_roas", "prev_cpa", "prev_conversion_rate",
  ],
};

/** True when `field` is measured at `level`. Unknown level allows everything. */
export function isFieldAvailable(fieldValue, level) {
  const list = FIELDS_BY_LEVEL[level];
  if (!list) return true;
  return list.includes(fieldValue);
}

/** The numeric/string field lists filtered to what `level` can measure. */
export function fieldsForLevel(level) {
  return {
    numeric: NUMERIC_FIELDS.filter((f) => isFieldAvailable(f.value, level)),
    string: STRING_FIELDS.filter((f) => isFieldAvailable(f.value, level)),
  };
}

/**
 * Helpers for the form: pick the right ops list + value-input shape
 * based on the chosen field.
 */
export function isNumericField(fieldValue) {
  return NUMERIC_FIELD_VALUES.has(fieldValue);
}
export function isStringField(fieldValue) {
  return STRING_FIELD_VALUES.has(fieldValue);
}
export function opsForField(fieldValue) {
  if (isStringField(fieldValue)) return STRING_OPS;
  return NUMERIC_OPS;
}
export function fieldMeta(fieldValue) {
  return (
    NUMERIC_FIELDS.find((f) => f.value === fieldValue) ||
    STRING_FIELDS.find((f) => f.value === fieldValue) ||
    null
  );
}

// ─── zero-filled metrics ────────────────────────────────────────────────────
//
// MUST MATCH nodejs-backend/config/zeroFilledMetrics.js. The backend rejects
// the save; this exists so the author sees it while typing instead of after
// pressing Save.
//
// These metrics are 0 when their denominator is 0, so a `<` or `<=` on one
// also matches every entity that has no denominator at all. A production
// rule reading `cpi <= 50` resumed 153 ads, 103 of which had zero installs.
export const DENOMINATOR_BY_METRIC = {
  cpi: "installs",
  cpa: "purchases",
  cost_per_registration: "registrations",
  cost_per_custom_event: "custom_events",
  roas: "purchases",
  cpc: "clicks",
  cpm: "impressions",
  conversion_rate: "clicks",
  prev_cpi: "prev_installs",
  prev_cpa: "purchases",
  prev_roas: "purchases",
  prev_cpc: "clicks",
  prev_cpm: "impressions",
  prev_conversion_rate: "clicks",
};

const INVERTING_OPS = ["<", "<="];

/** Conditions comparing a zero-filled metric with `<`/`<=` and unguarded. */
export function findUnguardedConditions(conditions) {
  const list = Array.isArray(conditions) ? conditions : [];
  const present = new Set(list.map((c) => c && c.field).filter(Boolean));
  const out = [];
  list.forEach((cond, index) => {
    if (!cond || !DENOMINATOR_BY_METRIC[cond.field]) return;
    if (!INVERTING_OPS.includes(cond.op)) return;
    const denom = DENOMINATOR_BY_METRIC[cond.field];
    const bare = denom.replace(/^prev_/, "");
    if (present.has(denom) || present.has(bare)) return;
    out.push({ index, field: cond.field, op: cond.op, value: cond.value, denominator: denom });
  });
  return out;
}
