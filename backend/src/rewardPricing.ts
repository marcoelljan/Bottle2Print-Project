export interface RewardPricing {
  pricePhp: number;
  creditsApplied: number;
  discountPhp: number;
  amountDuePhp: number;
  maxCreditsUsable: number;
}

export function calculateRewardPricing(
  pricePhp: number,
  creditsApplied: number,
  creditsPerPeso: number,
  availableCredits: number,
): RewardPricing {
  if (!Number.isFinite(pricePhp) || pricePhp < 0) throw new Error("Reward price must be a non-negative amount.");
  if (!Number.isSafeInteger(creditsApplied) || creditsApplied < 0) {
    throw new Error("Credits applied must be a non-negative whole number.");
  }
  if (!Number.isSafeInteger(creditsPerPeso) || creditsPerPeso < 1) {
    throw new Error("Credits per peso must be a whole number greater than or equal to one.");
  }
  if (!Number.isSafeInteger(availableCredits) || availableCredits < 0) {
    throw new Error("Available credits must be a non-negative whole number.");
  }

  const priceCents = Math.round(pricePhp * 100);
  if (!Number.isSafeInteger(priceCents)) throw new Error("Reward price is too large.");
  const maxCreditsForPrice = (BigInt(priceCents) * BigInt(creditsPerPeso) + 99n) / 100n;
  const maxCreditsUsable = maxCreditsForPrice < BigInt(availableCredits)
    ? Number(maxCreditsForPrice)
    : availableCredits;
  if (creditsApplied > availableCredits) {
    throw new Error(`Credits applied cannot exceed your available balance of ${availableCredits}.`);
  }
  if (BigInt(creditsApplied) > maxCreditsForPrice) {
    throw new Error(`Credits applied cannot exceed ${maxCreditsUsable} for this offer.`);
  }

  const discountCentsBig = (BigInt(creditsApplied) * 100n) / BigInt(creditsPerPeso);
  const discountCents = Number(discountCentsBig < BigInt(priceCents) ? discountCentsBig : BigInt(priceCents));
  return {
    pricePhp: priceCents / 100,
    creditsApplied,
    discountPhp: discountCents / 100,
    amountDuePhp: (priceCents - discountCents) / 100,
    maxCreditsUsable,
  };
}
