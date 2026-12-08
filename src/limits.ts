/**
 * Hard safety limits. Every untrusted input is checked against these
 * BEFORE any expensive work (decompression, decoding) happens.
 */
export const LIMITS = {
  /** Max number of images in one batch (after expanding zips). */
  maxImages: 200,
  /** Max size of a single non-zip input file. */
  maxImageFileBytes: 150 * 1024 * 1024,
  /** Max size of an uploaded .zip (compressed). */
  maxZipBytes: 1024 * 1024 * 1024,
  /** Max entries we are willing to look at inside one zip (incl. skipped ones). */
  maxZipEntries: 2000,
  /** Max real (inflated) bytes of one zip entry. Counted while inflating, never trusted from headers. */
  maxZipEntryBytes: 150 * 1024 * 1024,
  /** Max real (inflated) bytes of all entries of all zips in a batch. */
  maxZipTotalBytes: 1536 * 1024 * 1024,
  /** Inflated/compressed ratio above which an entry is treated as a zip bomb (only checked past 1 MiB). */
  maxCompressionRatio: 100,
  /** Decoded pixel budget per image (decompression-bomb guard). 100 MP ≈ 400 MB RGBA. */
  maxPixels: 100_000_000,
  /** Max length of either side, in pixels. */
  maxSide: 30_000,
} as const;

export const INSTAGRAM = {
  /** Meta Graph API: "File size: 8 MB maximum". We aim a little under. */
  maxOutputBytes: 8 * 1000 * 1000 - 64 * 1024,
  /** Meta Graph API: feed aspect ratio must be within 4:5 … 1.91:1. The app also accepts 3:4 since 2025. */
  minFeedRatio: 3 / 4,
  maxFeedRatio: 1.91,
  minWidth: 320,
  /** Meta Graph API: "Maximum width: 1440". The app help centre still says 1080. */
  maxWidth: 1440,
  maxCarouselItems: 20,
} as const;
