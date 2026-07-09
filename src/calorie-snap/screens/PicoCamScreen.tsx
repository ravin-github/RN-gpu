import { LinearGradient } from 'expo-linear-gradient';
import { useState } from 'react';
import { Dimensions, StyleSheet, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { IslandCamera } from '../components/IslandCamera';
import { PicoLogo } from '../components/PicoLogo';
import type { PolaroidItem, PolaroidPhoto } from '../components/Polaroid';
import { PolaroidGrid } from '../components/PolaroidGrid';
import { PrintOverlay } from '../components/PrintOverlay';
import { colors } from '../theme';
import { PreviewScreen } from './PreviewScreen';

const SCREEN_W = Dimensions.get('window').width;

const FRAME_MARGIN = 14;
const FRAME_BORDER = 3;
const FRAME_PAD = 12;
const GAP = 10;
const COLS = 3;
// inner content width = screen - margins - borders - padding; leave a little slack.
const FRAME_INNER = SCREEN_W - FRAME_MARGIN * 2 - FRAME_BORDER * 2 - FRAME_PAD * 2;
const CELL_W = Math.floor((FRAME_INNER - GAP * (COLS - 1) - 6) / COLS);

const LOGO_TOP_CLOSED = 92;
const LOGO_TOP_OPEN = 350;
const GRID_TOP_CLOSED = 150;
const GRID_TOP_OPEN = 432;

let idCounter = 0;
function nextId() {
  idCounter += 1;
  return `pic-${idCounter}`;
}

export function PicoCamScreen() {
  const insets = useSafeAreaInsets();
  const [items, setItems] = useState<PolaroidItem[]>([]);
  const [printing, setPrinting] = useState<PolaroidPhoto | null>(null);
  const [preview, setPreview] = useState<PolaroidItem | null>(null);

  // 0 = island closed, 1 = camera fully pulled open. Owned here, driven by the
  // island's pull gesture, and shared to move the logo + grid out of the way.
  const progress = useSharedValue(0);
  // 0 = not printing, 1 = island is the print slot. Lets the camera morph
  // straight into the slot (no collapse-to-pill in between).
  const printSV = useSharedValue(0);
  const startP = useSharedValue(0);

  // Pull-to-open the camera from ANYWHERE on screen. Lives at the root so it's a
  // parent of the grid — child taps (opening a photo) still win, vertical drags
  // open the island. Disabled while printing or previewing.
  const pullGesture = Gesture.Pan()
    .enabled(!preview && !printing)
    .activeOffsetY([-16, 16])
    .onStart(() => {
      startP.value = progress.value;
    })
    .onUpdate((e) => {
      const next = startP.value + e.translationY / 230;
      progress.value = next < 0 ? 0 : next > 1 ? 1 : next;
    })
    .onEnd((e) => {
      const open = progress.value > 0.45 || e.velocityY > 600;
      progress.value = withSpring(open ? 1 : 0, { damping: 20, stiffness: 95, mass: 1.1 });
    });

  // Capture: morph the camera housing directly into the slot, then start the
  // print once it has settled (one continuous motion, same rim throughout).
  const onCapture = (photo: PolaroidPhoto) => {
    progress.value = withTiming(0, { duration: 520, easing: Easing.inOut(Easing.cubic) });
    printSV.value = withTiming(1, { duration: 520, easing: Easing.inOut(Easing.cubic) }, (f) => {
      if (f) runOnJS(setPrinting)(photo);
    });
  };

  // The print has presented at center — add it to the roll, open the preview,
  // and retract the slot back to the idle pill.
  const onPrinted = () => {
    setPrinting((photo) => {
      if (photo) {
        const item: PolaroidItem = { id: nextId(), photo };
        // Open the preview first; only drop it into the grid once the preview
        // has fully covered the screen, so it never visibly pops into the grid.
        setPreview(item);
        setTimeout(() => setItems((prev) => [item, ...prev]), 650);
      }
      return null;
    });
    printSV.value = withTiming(0, { duration: 340, easing: Easing.in(Easing.cubic) });
  };

  const logoStyle = useAnimatedStyle(() => ({
    top: interpolate(progress.value, [0, 1], [LOGO_TOP_CLOSED, LOGO_TOP_OPEN], Extrapolation.CLAMP),
    opacity: interpolate(progress.value, [0, 0.35], [1, 0], Extrapolation.CLAMP),
  }));

  const frameStyle = useAnimatedStyle(() => ({
    top: interpolate(progress.value, [0, 1], [GRID_TOP_CLOSED, GRID_TOP_OPEN], Extrapolation.CLAMP),
    opacity: interpolate(progress.value, [0, 1], [1, 0.55], Extrapolation.CLAMP),
  }));

  // A dark scrim that fades in while a photo is printing/presenting, so the
  // print stands out against a dimmed background. It's a gradient — clear at the
  // top so the header/island stay their normal colour — darkening lower down.
  const scrimStyle = useAnimatedStyle(() => ({
    opacity: interpolate(printSV.value, [0, 1], [0, 1], Extrapolation.CLAMP),
  }));

  return (
    <View style={styles.root}>
      <GestureDetector gesture={pullGesture}>
        <View style={StyleSheet.absoluteFill}>
      {/* the polaroid roll, in its rounded frame */}
      <Animated.View
        style={[styles.frame, { bottom: insets.bottom + 6 }, frameStyle]}
        pointerEvents="box-none"
      >
        <PolaroidGrid
          items={items}
          cellWidth={CELL_W}
          gap={GAP}
          bottomPad={insets.bottom + 30}
          onSelect={setPreview}
        />
      </Animated.View>

      {/* dim layer behind the print while it's printing / presenting */}
      <Animated.View style={[styles.scrim, scrimStyle]} pointerEvents="none">
        <LinearGradient
          colors={['rgba(0,0,0,0)', 'rgba(0,0,0,0.55)']}
          locations={[0.12, 0.55]}
          style={StyleSheet.absoluteFill}
        />
      </Animated.View>

      {/* wordmark */}
      <Animated.View style={[styles.logo, logoStyle]} pointerEvents="none">
        <PicoLogo />
      </Animated.View>

      {/* the pull-down island camera */}
      <IslandCamera progress={progress} printing={printSV} onCapture={onCapture} />

      {/* a photo currently printing out of the island */}
      {printing && <PrintOverlay photo={printing} onDone={onPrinted} />}
        </View>
      </GestureDetector>

      {/* full-screen detail preview — OUTSIDE the pull-gesture tree so its own
          drag-to-dismiss gesture isn't nested inside the root pan (which crashes
          on device). */}
      {preview && <PreviewScreen item={preview} onClose={() => setPreview(null)} />}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.body },
  scrim: { ...StyleSheet.absoluteFillObject, zIndex: 8 },
  logo: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 5 },
  frame: {
    position: 'absolute',
    left: FRAME_MARGIN,
    right: FRAME_MARGIN,
    paddingHorizontal: FRAME_PAD,
    paddingTop: FRAME_PAD,
    borderRadius: 20,
    backgroundColor: 'rgba(60, 16, 24, 0.28)',
    overflow: 'hidden',
  },
});
