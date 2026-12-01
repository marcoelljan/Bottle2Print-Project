import type { ChangeEvent } from "react";
import { getOfferImageSource, handleOfferImageError } from "../offerImage";

interface Offer {
  id: number;
  title: string;
  description: string;
  terms: string;
  image: string | null;
  pricePhp: number;
  priceCredits: number;
  maxCreditsUsable: number;
  isNew: boolean;
  quantityAvailable: number | null;
  endsOn: string | null;
}

interface Preview {
  creditsApplied: number;
  discountPhp: number;
  amountDuePhp: number;
}

interface Props {
  offer: Offer;
  creditsApplied: number;
  preview?: Preview;
  submitting: boolean;
  submitDisabled: boolean;
  error: string;
  creditExpiryMessage: string;
  onCreditsChange: (credits: number) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

function clampCredits(value: number, max: number): number {
  return Math.min(max, Math.max(0, Math.trunc(value)));
}

export default function RewardRedeemModal({
  offer,
  creditsApplied,
  preview,
  submitting,
  submitDisabled,
  error,
  creditExpiryMessage,
  onCreditsChange,
  onCancel,
  onSubmit,
}: Props) {
  const maxCredits = Math.max(0, offer.maxCreditsUsable);
  const amount = clampCredits(creditsApplied, maxCredits);
  const activePreview = preview?.creditsApplied === amount ? preview : undefined;

  const handleNumberChange = (event: ChangeEvent<HTMLInputElement>) => {
    const raw = event.currentTarget.value;
    if (raw === "") {
      onCreditsChange(0);
      return;
    }
    const value = Number(raw);
    if (Number.isFinite(value)) onCreditsChange(clampCredits(value, maxCredits));
  };

  return (
    <div className="kiosk-redeem-overlay">
      <section
        className="kiosk-redeem-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="selected-offer-title"
      >
        <div className="kiosk-redeem-main">
          <div className="kiosk-redeem-image-wrap">
            <img
              className="kiosk-redeem-image"
              src={getOfferImageSource(offer.image)}
              alt={offer.title}
              onError={handleOfferImageError}
            />
            {offer.isNew && <span className="kiosk-redeem-new">NEW</span>}
          </div>

          <div className="kiosk-redeem-details">
            <div className="kiosk-redeem-description">
              <h2 id="selected-offer-title" className="kiosk-redeem-title">{offer.title}</h2>
              <p>{offer.description || "No description provided."}</p>
              {offer.terms && <p className="kiosk-redeem-terms">{offer.terms}</p>}
            </div>

            <div className="kiosk-redeem-availability">
              <span>
                Availability: {offer.quantityAvailable === null ? "Unlimited" : `${offer.quantityAvailable} available`}
                {offer.endsOn ? ` · ends ${offer.endsOn}` : ""}
              </span>
              <span>Price: {offer.priceCredits} credits</span>
            </div>

            <label className="kiosk-redeem-credits-label" htmlFor="kiosk-redeem-slider">
              Credits to apply (up to {maxCredits})
            </label>
            <div className="kiosk-redeem-controls">
              <input
                id="kiosk-redeem-slider"
                className="kiosk-redeem-slider"
                type="range"
                min={0}
                max={maxCredits}
                step={1}
                value={amount}
                aria-label={`Credits to apply, maximum ${maxCredits}`}
                onChange={event => onCreditsChange(clampCredits(Number(event.currentTarget.value), maxCredits))}
              />
              <input
                className="kiosk-redeem-number"
                aria-label={`Credits to apply for ${offer.title}`}
                type="number"
                inputMode="numeric"
                min={0}
                max={maxCredits}
                step={1}
                value={amount}
                onChange={handleNumberChange}
              />
              <button type="button" className="kiosk-redeem-quick" onClick={() => onCreditsChange(maxCredits)}>Use max</button>
              <button type="button" className="kiosk-redeem-quick" onClick={() => onCreditsChange(0)}>Use none</button>
            </div>

            <div className="kiosk-redeem-summary">
              <div><span>Price</span><strong>{offer.priceCredits} credits</strong></div>
              <div><span>Credits applied</span><strong>{amount}</strong></div>
              <div><span>Discount</span><strong>{activePreview ? `₱${activePreview.discountPhp.toFixed(2)}` : "Updating…"}</strong></div>
              <div className="kiosk-redeem-due"><span>Pay at pickup</span><strong>{activePreview ? `₱${activePreview.amountDuePhp.toFixed(2)}` : "Updating…"}</strong></div>
            </div>

            <p className="kiosk-redeem-disclaimer">
              Redemptions are reviewed by the organization. Credits are deducted when you submit and eligible credits are returned if a request is declined.
            </p>
            <p className="kiosk-redeem-disclaimer">{creditExpiryMessage}</p>
            {error && <div className="kiosk-redeem-error" role="alert">{error}</div>}
          </div>
        </div>

        <footer className="kiosk-redeem-footer">
          <button type="button" className="kiosk-redeem-cancel" onClick={onCancel}>Cancel</button>
          <button
            type="button"
            className="kiosk-redeem-submit"
            disabled={submitDisabled}
            onClick={onSubmit}
          >
            {submitting ? "Submitting..." : "Submit Redemption"}
          </button>
        </footer>
      </section>
    </div>
  );
}
