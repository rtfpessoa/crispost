import type { LayoutSettings } from './layout';
import type { Kind } from './sniff';

export type Resampler = 'lanczos3' | 'mks2021';

export interface ProcessSettings extends LayoutSettings {
  /** MozJPEG quality 1…100. */
  quality: number;
  /** 4:4:4 chroma (full colour resolution) instead of 4:2:0. */
  chroma444: boolean;
  resampler: Resampler;
  background: { mode: 'color' | 'blur'; color: string };
  /** Output Ultra HDR (gain-map JPEG) when the source is HDR. */
  hdr: boolean;
  /** Keep Display P3 when the source is wide-gamut (else convert to sRGB). */
  wideColour: boolean;
  /** Light luminance unsharp mask after resizing (screen output sharpening). */
  sharpen: boolean;
  /**
   * Preview for the Adjust editor: the whole photo, upright, at most this many pixels on its long
   * side, no layout. srcW/srcH in the reply are still the full (oriented) size.
   */
  preview?: number;
}

export interface ProcessRequest {
  type: 'process';
  id: number;
  bytes: ArrayBuffer;
  kind: Kind;
  settings: ProcessSettings;
}

export type ProcessResponse =
  | {
      type: 'done';
      id: number;
      jpeg: ArrayBuffer;
      width: number;
      height: number;
      quality: number;
      srcW: number;
      srcH: number;
      cropped: boolean;
      padded: boolean;
      hdr: boolean;
      colour: 'srgb' | 'p3';
      warnings: string[];
    }
  | { type: 'error'; id: number; message: string };
