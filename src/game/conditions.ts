import type { Outlook, Time, Weather } from '../../shared/protocol.ts';

type Rgb = readonly [number, number, number];
/** Everything about light and air that depends on the time of day and the weather. Hex colours are sRGB, triples are linear light. */
export interface Conditions {
  /** Where the sun stands, of any length, and where light that throws shadows comes from: under a closed cover that is overhead. */
  sun: Rgb; rays: Rgb;
  sunColour: number; sunPower: number;
  /** Width of the soft edge of shadows, in texels. */
  soft: number;
  /** Light from all around: from above, back up from the ground, and how much. */
  above: number; below: number; fill: number;
  /** The sky at the horizon, which is also the colour of haze, and overhead. */
  horizon: number; zenith: number;
  /** Light scattered around the sun: its colour, and its strength close to the sun and in a wide arc. */
  glow: Rgb; halo: readonly [number, number];
  /** Colour of the disc itself and of the clouds close to it, and how bright the disc is. */
  flare: Rgb; disc: number;
  /** Clouds: the thickness at which they start and are solid, how closed the cover is, and the size of their pattern. */
  cover: readonly [from: number, solid: number, closed: number, scale: number];
  cloudLit: Rgb; cloudDark: Rgb;
  /** Metres at which haze has swallowed everything, if that is nearer than the graphics setting draws. */
  sight: number;
  exposure: number;
  /** Strength of reflections, and the ground seen in them. */
  mirror: number; floor: number;
  /** What becomes of the green of leaves and grass: a tint, and how much of its colour is left. Without sun it is dull, and far from what paint of that colour would do. */
  greens: readonly [number, number, number, number];
  /** How wet everything is and how hard it rains, 0 to 1, and how strong the wind is, 1 being a light breeze. */
  wet: number; rain: number; wind: number;
  /** Half the width of the shadowed area, in metres, where a small one will do and sharper shadows are better. */
  reach?: number;
}

const DAY: Conditions = {
  sun: [0.62, 0.55, 0.42], rays: [0.62, 0.55, 0.42], sunColour: 0xffe2b8, sunPower: 4.3, soft: 1.5,
  above: 0xbcd6f5, below: 0x6b6450, fill: 1.65,
  horizon: 0xd3d6d2, zenith: 0x2f6bb5, glow: [1, 0.8, 0.52], halo: [0.4, 0.14], flare: [1, 0.85, 0.6], disc: 6,
  cover: [0.46, 0.78, 0, 1], cloudLit: [1.02, 1, 0.97], cloudDark: [0.62, 0.67, 0.74],
  sight: Infinity, exposure: 1.04, mirror: 0.6, floor: 0x4c4f4e, greens: [1, 1, 1, 1], wet: 0, rain: 0, wind: 1,
};
/** Under a closed cover light comes from everywhere: hardly a shadow, but the ground still darkens where things hide the sky. */
const GREY: Conditions = {
  ...DAY, rays: [0.2, 0.95, 0.14], sunColour: 0xf4f5f4, sunPower: 1.15, soft: 5,
  above: 0xdde5ee, below: 0x73706a, fill: 2.35,
  horizon: 0xc3c9cc, zenith: 0x8d98a3, glow: [1, 0.95, 0.86], halo: [0.05, 0.07], disc: 0,
  cover: [0.12, 0.34, 1, 0.8], cloudLit: [0.78, 0.8, 0.82], cloudDark: [0.3, 0.33, 0.37],
  sight: 2600, exposure: 1.02, mirror: 0.62, floor: 0x55585a, greens: [0.74, 0.72, 0.74, 0.6], wind: 1.5,
};
/** Ten degrees up: lower than that, shadows get longer than a track is wide and it is all shade. */
const LAST: Rgb = [0.78, 0.17, 0.6];
const LOW: Conditions = {
  ...DAY, sun: LAST, rays: LAST, sunColour: 0xffae70, sunPower: 4.8,
  // Only what the sun reaches is warm. The shadows get their light from a blue sky, and that is what makes it an evening and not a filter.
  above: 0xa9bde6, below: 0x6a5c52, fill: 1.5,
  horizon: 0xb9aeb0, zenith: 0x2f5796, glow: [1, 0.5, 0.17], halo: [0.85, 0.24], flare: [1, 0.66, 0.34], disc: 7,
  cover: [0.5, 0.82, 0, 1], cloudLit: [0.95, 0.66, 0.47], cloudDark: [0.3, 0.29, 0.38],
  exposure: 1.16, floor: 0x3f3c3c, greens: [0.92, 0.74, 0.58, 0.8], wind: 0.8,
};
const DUSK: Conditions = {
  ...GREY, sun: LAST, sunColour: 0xe6e0e4, sunPower: 0.9,
  above: 0xb9bfd2, below: 0x625b58, fill: 1.85,
  horizon: 0xb0a7a6, zenith: 0x6b7386, glow: [1, 0.55, 0.28], halo: [0.22, 0.2],
  cloudLit: [0.62, 0.52, 0.48], cloudDark: [0.19, 0.2, 0.26], exposure: 1.1, floor: 0x424143, greens: [0.74, 0.67, 0.66, 0.6],
};
const RAIN = { wet: 1, rain: 1, wind: 2.2, sight: 1500 };

const TABLE: Record<Time, Record<Weather, Conditions>> = {
  day: {
    clear: DAY, overcast: GREY,
    rain: { ...GREY, ...RAIN, sunPower: 0.8, fill: 2, horizon: 0xaeb5ba, zenith: 0x747e89, cloudLit: [0.55, 0.58, 0.61], cloudDark: [0.2, 0.225, 0.26], halo: [0.03, 0.04], exposure: 1.06 },
  },
  sunset: {
    clear: LOW, overcast: DUSK,
    rain: { ...DUSK, ...RAIN, sunPower: 0.7, fill: 1.6, horizon: 0x9c9699, zenith: 0x596173, cloudLit: [0.46, 0.4, 0.39], cloudDark: [0.14, 0.15, 0.2], halo: [0.14, 0.13], exposure: 1.12 },
  },
};
export const conditionsOf = ({ time, weather }: Outlook): Conditions => TABLE[time][weather];
