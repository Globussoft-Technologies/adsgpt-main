#!/usr/bin/env node
/**
 * Tests for utils/adFactoryNodeMapper.js — how PUT /adsgpt/campaign/update
 * shapes brandInfo / objectives before saving.
 *
 * The regression this guards (issue #1707): the Python autofill response grew
 * `brandGuidelines.fontTheme`, the old Joi schema rejected it with a 400, the
 * brand never saved, and the Brand Info form showed the Studio brand instead.
 * A new upstream field must be dropped, never fail the save.
 *
 * Run:  node test/adFactory/adFactoryNodeMapper.test.js
 */

const assert = require("node:assert/strict");
const { mapNodeData } = require("../../utils/adFactoryNodeMapper");

let pass = 0;
let fail = 0;
function test(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    fail += 1;
    console.log(`  ✗ ${name}\n      ${err.message}`);
  }
}

// Trimmed copy of the real dev autofill response for shop.comofootball.com.
const autofillBrandInfo = {
  brandName: "Como 1907",
  brandDescription: "Como 1907 is the official store of the Italian football club.",
  brandLogo: ["https://shop.comofootball.com/logo.svg"],
  brandImages: ["https://shop.comofootball.com/a.png"],
  category: "sports",
  brandVoice: ["professional", "proud", "global"],
  brandGuidelines: {
    toneOfVoice: "proud",
    dos: ["Celebrate heritage"],
    donts: ["Avoid slang"],
    colorPalette: ["#344E71", "#AD0000"],
    fontTheme: { headingFont: "Libre Bodoni", fontWeights: { heading: 600 } },
  },
};

console.log("adFactoryNodeMapper");

test("brandInfo with unknown upstream fields maps without error", () => {
  const r = mapNodeData("brandInfo", autofillBrandInfo);
  assert.equal(r.handled, true);
  assert.equal(r.error, undefined);
  assert.equal(r.data.brandName, "Como 1907");
  assert.deepEqual(r.data.brandGuidelines, {
    toneOfVoice: "proud",
    dos: ["Celebrate heritage"],
    donts: ["Avoid slang"],
    colorPalette: ["#344E71", "#AD0000"],
  });
  assert.equal("brandImages" in r.data, false);
  assert.equal("fontTheme" in r.data.brandGuidelines, false);
});

test("a completely new top-level field is ignored", () => {
  const r = mapNodeData("brandInfo", { brandName: "X", somethingNew: { a: 1 } });
  assert.deepEqual(r.data, { brandName: "X" });
});

test("partial update stays partial (only sent keys are returned)", () => {
  const r = mapNodeData("brandInfo", { brandDescription: "only this" });
  assert.deepEqual(r.data, { brandDescription: "only this" });
});

test("empty voice / palette no longer fail the save", () => {
  const r = mapNodeData("brandInfo", {
    brandName: "X",
    brandVoice: [],
    brandGuidelines: { colorPalette: [] },
  });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.data.brandVoice, []);
});

test("wrong types are coerced, not rejected", () => {
  const r = mapNodeData("brandInfo", {
    brandName: 42,
    brandLogo: "https://x/logo.png",
    brandVoice: ["ok", { bad: true }, null],
  });
  assert.equal(r.data.brandName, "42");
  assert.deepEqual(r.data.brandLogo, ["https://x/logo.png"]);
  assert.deepEqual(r.data.brandVoice, ["ok"]);
});

test("brandId is kept so the controller can link the saved brand", () => {
  const r = mapNodeData("brandInfo", { brandId: "abc", brandName: "X" });
  assert.equal(r.data.brandId, "abc");
});

test("objectives keep known fields and drop unknown ones", () => {
  const r = mapNodeData("objectives", {
    primaryObjective: "Sell jerseys",
    targetAudience: ["fans"],
    coreIdea: "Spirit of Como",
    newField: "x",
  });
  assert.deepEqual(r.data, {
    primaryObjective: "Sell jerseys",
    targetAudience: ["fans"],
    coreIdea: "Spirit of Como",
  });
});

test("non-object data is a clear 400 error", () => {
  assert.match(mapNodeData("brandInfo", "nope").error, /must be an object/);
  assert.match(mapNodeData("objectives", []).error, /must be an object/);
});

test("other node types are left to their own validators", () => {
  assert.deepEqual(mapNodeData("services", { a: 1 }), { handled: false });
  assert.deepEqual(mapNodeData("creatives", { a: 1 }), { handled: false });
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
