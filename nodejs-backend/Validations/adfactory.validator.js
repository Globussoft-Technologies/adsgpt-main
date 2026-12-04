const Joi = require("joi");

// brandInfo and objectives are intentionally NOT validated here: they carry
// the Python autofill response, whose fields change over time. They are
// shaped by utils/adFactoryNodeMapper.js instead (issue #1707).

const assetsSchema = Joi.object({
  keyVisuals: Joi.object({
    type: Joi.string().valid("image", "video", "svg", "gif").required(),
    urls: Joi.array().items(Joi.string().uri()).required(),
  }).optional(),
});

const distributionSchema = Joi.object({
  platforms: Joi.array()
    .items(
      Joi.object({
        platformName: Joi.string().required(),
        creativeRatios: Joi.array().items(Joi.string()).required(),
      })
    )
    .required(),
});

const servicesSchema = Joi.object({
  servicesSelected: Joi.array()
    .items(
      Joi.object({
        serviceName: Joi.string().valid("text", "image", "video").required(),

        serviceParams: Joi.object({
          quantity: Joi.number().required(),
          model: Joi.string().required(),
        }).required(),
      })
    )
    .min(1)
    .required(),
});
const creativesSchema = Joi.object({
  creativeId: Joi.string().required(),
  imageUrl: Joi.string().uri().required(),
  headline: Joi.string().required(),
  message: Joi.string().required(),
  linkUrl: Joi.string()
    .uri()
    .required()
    .messages({
      "string.uri": "CTA link must be a valid URL",
      "string.empty": "CTA link cannot be empty",
      "any.required": "CTA link is required"
    }),
  callToAction: Joi.string().required(),
  description: Joi.string().allow("").optional(),
  platform: Joi.string().allow("").optional(),
}).required();






exports.adFactoryValidators = {
  assets: assetsSchema,
  distribution: distributionSchema,
  services: servicesSchema,
  creatives: creativesSchema,
};