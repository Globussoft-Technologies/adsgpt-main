/**
 * adFactoryNodeMapper — shape the brandInfo / objectives payload of
 * PUT /adsgpt/campaign/update before it is written to the Campaign.
 *
 * Why a mapper and not a Joi schema (issue #1707):
 * this data arrives straight from the Python autofill response, and Python
 * adds fields over time (e.g. `brandGuidelines.fontTheme`). A strict schema
 * turned every new field into a 400, so the brand silently never saved and
 * the Brand Info form fell back to whatever brand the Studio dropdown held.
 *
 * Rules:
 *  - Only the fields the Campaign model stores are kept; anything else is
 *    dropped without an error, so a new upstream field can never break a save.
 *  - A key is copied only when it was sent. The controller `$set`s each key
 *    separately, so a partial update must stay partial.
 *  - Values are coerced to the stored type (string / string[]), which is what
 *    the Mongoose schema expects; a wrong type becomes an empty value instead
 *    of a cast error.
 *
 * Required-field checks for manual entry live in the BrandForm / objectives
 * forms on the frontend, as they do for Quick setup.
 */

const toStr = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));

const toStrArr = (v) => {
  if (Array.isArray(v)) {
    return v
      .filter((x) => x != null && typeof x !== "object")
      .map(String);
  }
  if (typeof v === "string" && v) return [v];
  return [];
};

const isPlainObject = (v) =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

// field name -> coercer. Mirrors Module/adFactory/adFactory.js.
const BRAND_GUIDELINE_FIELDS = {
  toneOfVoice: toStr,
  dos: toStrArr,
  donts: toStrArr,
  colorPalette: toStrArr,
};

const NODE_FIELDS = {
  brandInfo: {
    // Not stored on the campaign; the controller reads it to link the campaign
    // to a saved BrandIQ brand.
    brandId: toStr,
    brandName: toStr,
    brandDescription: toStr,
    brandLogo: toStrArr,
    brandVoice: toStrArr,
    category: toStr,
    brandGuidelines: (v) => pick(v, BRAND_GUIDELINE_FIELDS),
  },
  objectives: {
    primaryObjective: toStr,
    promotionalInfo: toStrArr,
    coreIdea: toStr,
    callToAction: toStrArr,
    additionalGuidelines: toStr,
    targetAudience: toStrArr,
  },
};

function pick(source, fields) {
  const out = {};
  if (!isPlainObject(source)) return out;
  for (const [key, coerce] of Object.entries(fields)) {
    if (source[key] !== undefined) out[key] = coerce(source[key]);
  }
  return out;
}

/**
 * @param {string} nodeType
 * @param {*} data  request body `data`
 * @returns {{ handled: boolean, data?: object, error?: string }}
 *   handled=false: this node type is not mapped here, leave `data` as it is.
 */
function mapNodeData(nodeType, data) {
  const fields = NODE_FIELDS[nodeType];
  if (!fields) return { handled: false };
  if (!isPlainObject(data)) {
    return { handled: true, error: `${nodeType} data must be an object` };
  }
  return { handled: true, data: pick(data, fields) };
}

module.exports = { mapNodeData, _internals: { pick, toStr, toStrArr } };
