import type { SyntheticEvent } from "react";
import { API } from "./config";

const placeholderSvg = `
  <svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
    <rect width="640" height="360" fill="#252525"/>
    <path d="M270 118h100v124H270z" fill="none" stroke="#777" stroke-width="10"/>
    <circle cx="300" cy="152" r="13" fill="#777"/>
    <path d="m278 220 54-48 30 27 18-15 18 36z" fill="#777"/>
    <text x="320" y="286" text-anchor="middle" fill="#aaa" font-family="sans-serif" font-size="22">Offer image unavailable</text>
  </svg>
`;

export const OFFER_IMAGE_PLACEHOLDER = `data:image/svg+xml,${encodeURIComponent(placeholderSvg)}`;

export function getOfferImageSource(image: string | null): string {
  if (!image) return OFFER_IMAGE_PLACEHOLDER;
  return image.startsWith("/") ? `${API}${image}` : image;
}

export function handleOfferImageError(event: SyntheticEvent<HTMLImageElement>) {
  const image = event.currentTarget;
  image.onerror = null;
  image.src = OFFER_IMAGE_PLACEHOLDER;
}
