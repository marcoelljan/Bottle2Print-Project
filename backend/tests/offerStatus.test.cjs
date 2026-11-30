const assert = require("node:assert/strict");
const { test } = require("node:test");
const { getEffectiveOfferStatus, isValidOfferDateTime, parseOfferDate } = require("../dist/offerStatus.js");

const now = new Date("2026-11-30T12:00:00.000Z");
const offer = overrides => ({
  status: "active",
  startsOn: null,
  endsOn: null,
  quantityAvailable: null,
  ...overrides,
});

test("offer status recognizes scheduled, expired, paused, ended, sold-out and active offers", () => {
  assert.equal(getEffectiveOfferStatus(offer({ startsOn: "2026-11-30T13:00:00.000Z" }), now), "scheduled");
  assert.equal(getEffectiveOfferStatus(offer({ endsOn: "2026-11-30T11:59:59.000Z" }), now), "expired");
  assert.equal(getEffectiveOfferStatus(offer({ status: "paused" }), now), "paused");
  assert.equal(getEffectiveOfferStatus(offer({ status: "ended" }), now), "ended");
  assert.equal(getEffectiveOfferStatus(offer({ quantityAvailable: 0 }), now), "sold_out");
  assert.equal(getEffectiveOfferStatus(offer(), now), "active");
});

test("legacy date-only ends remain available through the end of their Manila date", () => {
  assert.equal(parseOfferDate("2026-11-30", "end").toISOString(), "2026-11-30T15:59:59.999Z");
  assert.equal(getEffectiveOfferStatus(offer({ endsOn: "2026-11-30" }), now), "active");
  assert.equal(getEffectiveOfferStatus(offer({ endsOn: "2026-11-29" }), now), "expired");
});

test("offer datetime validation accepts UTC timestamps and rejects malformed dates", () => {
  assert.equal(isValidOfferDateTime("2026-11-30T12:00:00.000Z"), true);
  assert.equal(isValidOfferDateTime("2026-11-30"), true);
  assert.equal(isValidOfferDateTime("2026-02-30T12:00:00Z"), false);
  assert.equal(isValidOfferDateTime("not a date"), false);
});
