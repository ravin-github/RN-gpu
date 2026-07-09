import { LinearGradient } from 'expo-linear-gradient';
import { useEffect, useRef, useState } from 'react';
import { Dimensions, Pressable, StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import {
  Camera,
  useCameraDevice,
  useCameraPermission,
  usePhotoOutput,
} from 'react-native-vision-camera';
import { colors } from '../theme';
import type { PolaroidPhoto } from './Polaroid';

const SCREEN_W = Dimensions.get('window').width;
const SCREEN_H = Dimensions.get('window').height;

// Graded opacities for the 12 capture-spinner dots (bright head → dim tail).
const SPINNER_DOTS = [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.42, 0.34, 0.27, 0.21, 0.16, 0.12];
const SPINNER_STEP = 360 / SPINNER_DOTS.length;

// Collapsed: matches the physical Dynamic Island footprint.
const PILL_W = 128;
const PILL_H = 36;
const PILL_R = PILL_H / 2;
const ISLAND_TOP = 11;

// Open: the island stretches into a compact, near-square camera module.
const VF = 156;
const BEZEL = 22;
const BEZEL_TOP = 38;
const HOUSE_W = VF + BEZEL * 2; // 200
const HOUSE_H = BEZEL_TOP + VF + BEZEL; // 216
const HOUSE_RADIUS = 46;
const VF_TOP = BEZEL_TOP;
const VF_RADIUS = 26;

// Print: the same housing shrinks to a wide slot the photo feeds out of.
const SLOT_W = 198;
const SLOT_H = 42;
const SLOT_R = 21;

const RIM = 4; // the beveled red lip, shared across all states
const OPEN_DIST = 230;

export const CONTROLS_TOP = ISLAND_TOP + HOUSE_H + 24;

const PLACEHOLDER_TINTS: [string, string][] = [
  ['#3A6EA5', '#102A4C'],
  ['#C98A2E', '#6E4A12'],
  ['#7C9E55', '#39521F'],
  ['#9E5577', '#4A2336'],
];
let tintCursor = 0;

type Props = {
  /** 0 (island) -> 1 (camera open); driven by the pull gesture. */
  progress: SharedValue<number>;
  /** 0 (not printing) -> 1 (slot). Lets the camera morph straight into the slot. */
  printing: SharedValue<number>;
  onOpenChange?: (open: boolean) => void;
  onCapture: (photo: PolaroidPhoto) => void;
};

function clampW(v: number, min: number, max: number) {
  'worklet';
  return Math.min(Math.max(v, min), max);
}

/**
 * The Dynamic Island as a pull-down instant camera. The single black housing
 * morphs continuously: pill -> camera (pull) -> slot (capture) -> pill, keeping
 * one shared beveled rim the whole time. The photo feeds out from behind it.
 */
export function IslandCamera({ progress, printing, onOpenChange, onCapture }: Props) {
  const { hasPermission, requestPermission } = useCameraPermission();
  const [facing, setFacing] = useState<'back' | 'front'>('back');
  const device = useCameraDevice(facing);
  const photoOutput = usePhotoOutput({ qualityPrioritization: 'speed' });
  const [active, setActive] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const busy = useRef(false);

  const shutterPress = useSharedValue(1);
  // Continuous rotation for the capture spinner (always running, only shown
  // while capturing). Pure Reanimated — no Skia, which was crashing on device.
  const spin = useSharedValue(0);
  useEffect(() => {
    // Ease-in-out per revolution so the spin "swoops" — accelerating through the
    // middle and easing at the ends — instead of a flat constant rotation.
    spin.value = withRepeat(withTiming(1, { duration: 1150, easing: Easing.inOut(Easing.cubic) }), -1, false);
  }, [spin]);

  const wake = () => {
    setActive(true);
    if (!hasPermission) requestPermission();
  };

  const settle = (open: boolean) => {
    onOpenChange?.(open);
  };

  // Wake the camera the moment the island starts opening (the pull gesture lives
  // at the screen root now), and sleep it once it's fully back to idle.
  useAnimatedReaction(
    () => progress.value + printing.value,
    (v, prev) => {
      if (v > 0.01 && (prev === null || prev <= 0.01)) runOnJS(wake)();
      else if (v < 0.01 && (prev === null || prev > 0.01)) runOnJS(setActive)(false);
    },
  );

  // Tapping the island toggles it open/closed. (Pull-to-open works anywhere on
  // screen and is handled by the root gesture in PicoCamScreen.)
  const tap = Gesture.Tap()
    .maxDuration(260)
    .onEnd(() => {
      const open = progress.value < 0.5;
      progress.value = withSpring(open ? 1 : 0, { damping: 20, stiffness: 95, mass: 1.1 }, () =>
        runOnJS(settle)(open),
      );
    });

  const cameraReady = active && hasPermission && device != null;

  const onShutter = async () => {
    if (busy.current) return;
    busy.current = true;
    setCapturing(true);
    shutterPress.value = withSequence(
      withTiming(0.85, { duration: 90 }),
      withSpring(1, { damping: 12, stiffness: 240 }),
    );
    // Hold the in-button loader for 3s no matter what the capture does.
    const hold = new Promise((r) => setTimeout(r, 3000));

    let photo: PolaroidPhoto;
    try {
      const file = await photoOutput.capturePhotoToFile({ flashMode: 'off' }, {});
      photo = { kind: 'uri', uri: `file://${file.filePath}` };
    } catch {
      const tint = PLACEHOLDER_TINTS[tintCursor % PLACEHOLDER_TINTS.length];
      tintCursor += 1;
      photo = { kind: 'placeholder', tint };
    }

    await hold;
    setCapturing(false);
    busy.current = false;
    // The parent morphs camera -> slot and kicks off the print.
    onCapture(photo);
  };

  // Single housing size, blended across pill / camera / slot.
  const housingStyle = useAnimatedStyle(() => {
    const w = PILL_W + (HOUSE_W - PILL_W) * progress.value + (SLOT_W - PILL_W) * printing.value;
    const h = PILL_H + (HOUSE_H - PILL_H) * progress.value + (SLOT_H - PILL_H) * printing.value;
    const r = PILL_R + (HOUSE_RADIUS - PILL_R) * progress.value + (SLOT_R - PILL_R) * printing.value;
    return { top: ISLAND_TOP, left: (SCREEN_W - w) / 2, width: w, height: h, borderRadius: r };
  });

  // The one rim, visible whenever the housing is bigger than the idle pill.
  const bezelStyle = useAnimatedStyle(() => {
    const w = PILL_W + (HOUSE_W - PILL_W) * progress.value + (SLOT_W - PILL_W) * printing.value + RIM * 2;
    const h = PILL_H + (HOUSE_H - PILL_H) * progress.value + (SLOT_H - PILL_H) * printing.value + RIM * 2;
    const r = PILL_R + (HOUSE_RADIUS - PILL_R) * progress.value + (SLOT_R - PILL_R) * printing.value + RIM;
    const amt = Math.max(progress.value, printing.value);
    return {
      top: ISLAND_TOP - RIM,
      left: (SCREEN_W - w) / 2,
      width: w,
      height: h,
      borderRadius: r,
      opacity: interpolate(amt, [0.02, 0.14], [0, 1], Extrapolation.CLAMP),
    };
  });

  const vfStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0.45, 0.9], [0, 1], Extrapolation.CLAMP),
  }));

  const dotStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0.4, 0.85], [0, 1], Extrapolation.CLAMP),
  }));

  const grabberStyle = useAnimatedStyle(() => ({
    opacity: interpolate(Math.max(progress.value, printing.value), [0, 0.25], [0.6, 0], Extrapolation.CLAMP),
  }));

  const controlsStyle = useAnimatedStyle(() => ({
    opacity: interpolate(progress.value, [0.6, 1], [0, 1], Extrapolation.CLAMP),
    transform: [
      { translateY: interpolate(progress.value, [0, 1], [-12, 0], Extrapolation.CLAMP) },
    ],
  }));

  const shutterStyle = useAnimatedStyle(() => ({
    transform: [{ scale: shutterPress.value }],
  }));

  const spinnerStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${spin.value * 360}deg` }],
  }));

  return (
    <>
      {/* Tap zone over the island footprint — tap to toggle open/closed. */}
      <GestureDetector gesture={tap}>
        <Animated.View style={styles.tapZone} />
      </GestureDetector>

      {/* the one beveled rim */}
      <Animated.View style={[styles.bezel, bezelStyle]} pointerEvents="none">
        <LinearGradient
          colors={['#FF9166', '#C72A1C', '#7A1A0E']}
          locations={[0, 0.45, 1]}
          style={StyleSheet.absoluteFill}
        />
      </Animated.View>

      {/* the one housing: pill / camera / slot */}
      <Animated.View style={[styles.housing, housingStyle]} pointerEvents="none">
        <Animated.View style={[styles.grabber, grabberStyle]} pointerEvents="none" />
        <Animated.View style={[styles.dot, dotStyle]} pointerEvents="none" />
        <Animated.View style={[styles.vf, vfStyle]} pointerEvents="none">
          {cameraReady ? (
            <Camera
              style={StyleSheet.absoluteFill}
              device={device}
              outputs={[photoOutput]}
              isActive={active}
              resizeMode="cover"
            />
          ) : (
            <View style={[StyleSheet.absoluteFill, styles.noCam]}>
              <Text style={styles.noCamText}>{hasPermission ? 'no camera' : 'allow camera'}</Text>
            </View>
          )}
        </Animated.View>
      </Animated.View>

      {/* shutter controls (only while the camera is open) */}
      <Animated.View style={[styles.controls, controlsStyle]} pointerEvents="box-none">
        <Pressable style={styles.flashBtn}>
          <Text style={styles.flashGlyph}>⚡︎</Text>
        </Pressable>

        <Animated.View style={shutterStyle}>
          <Pressable onPress={onShutter} disabled={capturing}>
            <View style={styles.shutterShadow}>
              {/* lit red lip raised around the recess */}
              <View style={styles.shutterLip}>
                <LinearGradient
                  colors={['#F4604E', '#D43124', '#A52016']}
                  locations={[0, 0.5, 1]}
                  style={StyleSheet.absoluteFill}
                />
                {/* dark recess shadow gap */}
                <View style={styles.shutterRecess}>
                  {/* the amber button sitting down in the well */}
                  <View style={styles.shutterRim}>
                    <LinearGradient
                      colors={['#F8BE5A', '#F0991E', '#E08200']}
                      locations={[0, 0.55, 1]}
                      style={StyleSheet.absoluteFill}
                    />
                    {capturing && (
                      <View style={[StyleSheet.absoluteFill, styles.shutterLoader]}>
                        <Animated.View style={[styles.spinner, spinnerStyle]}>
                          {SPINNER_DOTS.map((opacity, i) => (
                            <View
                              key={i}
                              style={[styles.dotWrap, { transform: [{ rotate: `${i * SPINNER_STEP}deg` }] }]}
                            >
                              <View style={[styles.dot, { opacity }]} />
                            </View>
                          ))}
                        </Animated.View>
                      </View>
                    )}
                  </View>
                </View>
              </View>
            </View>
          </Pressable>
        </Animated.View>

        <Pressable
          style={styles.flipBtn}
          onPress={() => setFacing((f) => (f === 'back' ? 'front' : 'back'))}
        >
          <Text style={styles.flipGlyph}>⟳</Text>
        </Pressable>
      </Animated.View>
    </>
  );
}

const styles = StyleSheet.create({
  pullZone: { position: 'absolute', top: 0, left: 0, right: 0, backgroundColor: 'transparent', zIndex: 20 },
  bezel: {
    position: 'absolute',
    overflow: 'hidden',
    zIndex: 29,
    shadowColor: colors.shadow,
    shadowOpacity: 0.45,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 9 },
  },
  housing: {
    position: 'absolute',
    backgroundColor: colors.island,
    overflow: 'hidden',
    alignItems: 'center',
    zIndex: 30,
  },
  grabber: {
    position: 'absolute',
    top: PILL_H / 2 - 2,
    width: 44,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.55)',
  },
  dot: { position: 'absolute', top: 17, width: 8, height: 8, borderRadius: 4, backgroundColor: '#34C759' },
  vf: {
    position: 'absolute',
    top: VF_TOP,
    width: VF,
    height: VF,
    borderRadius: VF_RADIUS,
    overflow: 'hidden',
    backgroundColor: '#0b0b0b',
  },
  noCam: { alignItems: 'center', justifyContent: 'center' },
  noCamText: { color: colors.whiteFaint, fontSize: 11, letterSpacing: 1 },
  controls: {
    position: 'absolute',
    top: CONTROLS_TOP,
    left: 0,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 38,
    zIndex: 25,
  },
  flashBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.bodyDeep,
    alignItems: 'center',
    justifyContent: 'center',
  },
  flashGlyph: { color: 'rgba(255,255,255,0.85)', fontSize: 16 },
  flipBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  flipGlyph: { color: 'rgba(255,255,255,0.85)', fontSize: 18 },
  shutterShadow: {
    borderRadius: 48,
    shadowColor: '#3A0E00',
    shadowOpacity: 0.5,
    shadowRadius: 7,
    shadowOffset: { width: 0, height: 5 },
  },
  shutterLip: {
    width: 96,
    height: 96,
    borderRadius: 48,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutterRecess: {
    width: 84,
    height: 84,
    borderRadius: 42,
    backgroundColor: '#3E1006',
    alignItems: 'center',
    justifyContent: 'center',
  },
  shutterRim: {
    width: 80,
    height: 80,
    borderRadius: 40,
    overflow: 'hidden',
  },
  shutterLoader: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  // Classic "comet" spinner: 8 dots around a circle with graded opacity; the
  // whole ring rotates, so the bright head sweeps around the dim tail.
  spinner: {
    width: 42,
    height: 42,
  },
  dotWrap: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#FFFFFF',
  },
});
