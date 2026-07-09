import * as Haptics from 'expo-haptics';
import { useEffect } from 'react';
import { Dimensions, StyleSheet, View } from 'react-native';
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from 'react-native-reanimated';
import { Polaroid, type PolaroidPhoto } from './Polaroid';

const SCREEN_W = Dimensions.get('window').width;

// The island's own housing (drawn by IslandCamera) acts as the slot; these match
// its print-slot height so the photo rests flush below it.
const ISLAND_TOP = 11;
const SLOT_H = 42;

const PRINT_W = 146; // the printed photo (narrower than the slot)
const PRINT_H = Math.round(PRINT_W * 1.525);

const DETACH_GAP = -4;
const REST_Y = SLOT_H + DETACH_GAP; // tucks flush under the slot — no visible gap

// Presented (centered + enlarged) before the preview opens.
const PRESENT_Y = 210; // clip-relative top while presented
const PRESENT_SCALE = 1.18;

type Props = {
  photo: PolaroidPhoto;
  /** Fired once the photo has fed out, developed, and presented at center. */
  onDone: () => void;
};

function tap() {
  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
}

/**
 * One printed photo: it feeds out from behind the island slot (curled), detaches,
 * then glides to center and enlarges while developing. When it has settled it
 * calls onDone (the screen then opens the full preview).
 */
export function PrintOverlay({ photo, onDone }: Props) {
  const feed = useSharedValue(0); // emerge from the slot
  const present = useSharedValue(0); // glide to center + enlarge + flatten
  const dev = useSharedValue(0); // develop
  const done = useSharedValue(0); // schedules onDone after a hold

  useEffect(() => {
    // Slow, deliberate feed that ACCELERATES as it clears the slot (Easing.in),
    // so it ends with momentum and flows straight into the drop — no mid-pause.
    // Feed eases out at the END (inOut) so the full print emerges and settles
    // gently instead of snapping out fast on the last stretch.
    feed.value = withDelay(
      300,
      withTiming(1, { duration: 2900, easing: Easing.inOut(Easing.cubic) }, (f) => {
        if (f) runOnJS(tap)();
      }),
    );
    // Starts EXACTLY when the feed ends (300 + 2900 = 3200) so the print never
    // stops/hangs: the instant it's fully out and flush with the island, it
    // continues straight into a slow, gentle drop to center.
    present.value = withDelay(3200, withTiming(1, { duration: 900, easing: Easing.in(Easing.cubic) }));
    dev.value = withDelay(3260, withTiming(1, { duration: 780, easing: Easing.inOut(Easing.quad) }));
    // Hold after it settles so the full preview fades in slowly and calmly.
    done.value = withDelay(
      4300,
      withTiming(1, { duration: 1 }, (f) => {
        if (f) runOnJS(onDone)();
      }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const cardStyle = useAnimatedStyle(() => {
    const feedY = interpolate(feed.value, [0, 1], [-PRINT_H, REST_Y], Extrapolation.CLAMP);
    const presentY = interpolate(present.value, [0, 1], [REST_Y, PRESENT_Y], Extrapolation.CLAMP);
    const y = present.value > 0 ? presentY : feedY;
    const scale = interpolate(present.value, [0, 1], [1, PRESENT_SCALE], Extrapolation.CLAMP);
    // curled while feeding, flattens as it presents
    const tilt = interpolate(present.value, [0, 1], [24, 0], Extrapolation.CLAMP);
    return {
      transform: [
        { perspective: 650 },
        { translateY: y },
        { rotateX: `${tilt}deg` },
        { scale },
      ],
    };
  });

  const pad = PRINT_W * 0.075;
  const windowSize = PRINT_W - pad * 2;
  const washStyle = useAnimatedStyle(() => ({
    opacity: interpolate(dev.value, [0, 1], [1, 0], Extrapolation.CLAMP),
  }));

  return (
    <View style={[StyleSheet.absoluteFill, styles.root]} pointerEvents="none">
      {/* the photo emerges from behind the island's own housing (drawn above) */}
      <View style={styles.clip}>
        <Animated.View style={[styles.card, cardStyle]}>
          <Polaroid item={{ id: 'printing', photo }} width={PRINT_W} bottomRatio={0.6} />
          <Animated.View
            style={[styles.wash, { top: pad, left: pad, width: windowSize, height: windowSize }, washStyle]}
          />
        </Animated.View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // The whole overlay sits between the red rim (29) and the black housing (30)
  // at the ROOT stacking level, so the paper slides down OVER the red lip while
  // still being hidden behind the black slot until it clears it.
  root: { zIndex: 29 },
  clip: {
    position: 'absolute',
    top: ISLAND_TOP,
    left: 0,
    right: 0,
    bottom: 0,
    overflow: 'hidden',
  },
  card: {
    position: 'absolute',
    top: 0,
    left: (SCREEN_W - PRINT_W) / 2,
    width: PRINT_W,
  },
  wash: {
    position: 'absolute',
    backgroundColor: '#F7F5EF',
  },
});
