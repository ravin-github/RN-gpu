import { Platform, TextStyle } from 'react-native';

/**
 * "pico cam" palette — a toy instant-camera in vivid red, white polaroids, and
 * an orange shutter. The whole UI sits on the red camera "body".
 */
export const colors = {
  body: '#E1352A', // the red camera body / background
  bodyDeep: '#C32A20', // recessed red (control well, shadows)
  island: '#000000', // the Dynamic Island / camera housing
  paper: '#FFFFFF', // polaroid stock
  paperEdge: '#ECE9E1', // polaroid inner bevel
  ink: '#1B1B1B',
  shutter: '#F2521E', // orange shutter button
  shutterRing: '#B8381244',
  white: '#FFFFFF',
  whiteSoft: 'rgba(255,255,255,0.7)',
  whiteFaint: 'rgba(255,255,255,0.4)',
  shadow: '#000000',
};

/** Rounded serif used for the "pico cam" wordmark. */
export const serif = Platform.select({
  ios: 'Georgia',
  android: 'serif',
  default: 'serif',
}) as string;

export const radii = {
  sm: 8,
  md: 14,
  lg: 22,
  pill: 999,
};

export const spacing = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 36,
};

/** Small uppercase caption used on polaroids / hints. */
export function caption(size = 11, color = colors.ink): TextStyle {
  return {
    fontFamily: serif,
    fontSize: size,
    letterSpacing: 0.5,
    color,
  };
}
