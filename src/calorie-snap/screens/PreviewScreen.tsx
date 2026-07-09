import { LinearGradient } from 'expo-linear-gradient';
import { useEffect } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Polaroid, type PolaroidItem } from '../components/Polaroid';

type Props = {
  item: PolaroidItem;
  onClose: () => void;
};

type IconName = 'back' | 'more' | 'share' | 'markup' | 'trash';
const GLYPHS: Record<IconName, string> = {
  back: '‹',
  more: '⋯',
  share: '↑',
  markup: '✎',
  trash: '🗑',
};

// Plain text glyphs instead of a Skia <Canvas> — Skia canvases re-mounting on
// the second time this screen opens were crashing on device.
function Icon({ name, size = 24 }: { name: IconName; size?: number }) {
  return (
    <Text
      style={{
        color: '#fff',
        fontSize: name === 'back' ? size + 8 : size,
        lineHeight: size + 6,
        textAlign: 'center',
        width: size + 8,
      }}
    >
      {GLYPHS[name]}
    </Text>
  );
}

function nowLabel() {
  try {
    const d = new Date();
    let h = d.getHours();
    const m = d.getMinutes().toString().padStart(2, '0');
    const ap = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return `${h}:${m} ${ap}`;
  } catch {
    return '';
  }
}

const DISMISS_DIST = 130;

/** Full-screen Photos-style detail preview, with drag-to-dismiss. */
export function PreviewScreen({ item, onClose }: Props) {
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const photoW = Math.min(width * 0.66, 300);

  const tx = useSharedValue(0);
  const ty = useSharedValue(0);

  // Manual fade-in on mount instead of a Reanimated layout animation (entering),
  // which crashes on the new arch when this screen is mounted a second time.
  const mount = useSharedValue(0);
  useEffect(() => {
    mount.value = withTiming(1, { duration: 600 });
  }, [mount]);
  const rootStyle = useAnimatedStyle(() => ({ opacity: mount.value }));

  const pan = Gesture.Pan()
    .onUpdate((e) => {
      tx.value = e.translationX;
      ty.value = e.translationY;
    })
    .onEnd((e) => {
      const dist = Math.sqrt(e.translationX * e.translationX + e.translationY * e.translationY);
      if (dist > DISMISS_DIST || Math.abs(e.velocityY) > 900) {
        const dir = e.translationY >= 0 ? 1 : -1;
        tx.value = withTiming(e.translationX + e.velocityX * 0.12, { duration: 240 });
        ty.value = withTiming(dir * height, { duration: 280 }, (f) => {
          if (f) runOnJS(onClose)();
        });
      } else {
        tx.value = withSpring(0, { damping: 18, stiffness: 200 });
        ty.value = withSpring(0, { damping: 18, stiffness: 200 });
      }
    });

  const photoStyle = useAnimatedStyle(() => {
    const dist = Math.min(Math.sqrt(tx.value * tx.value + ty.value * ty.value), 320);
    const scale = interpolate(dist, [0, 320], [1, 0.72], Extrapolation.CLAMP);
    return { transform: [{ translateX: tx.value }, { translateY: ty.value }, { scale }] };
  });

  const backdropStyle = useAnimatedStyle(() => {
    const dist = Math.min(Math.sqrt(tx.value * tx.value + ty.value * ty.value), 320);
    return { opacity: interpolate(dist, [0, 300], [1, 0], Extrapolation.CLAMP) };
  });

  const chromeStyle = useAnimatedStyle(() => {
    const dist = Math.min(Math.sqrt(tx.value * tx.value + ty.value * ty.value), 320);
    return { opacity: interpolate(dist, [0, 120], [1, 0], Extrapolation.CLAMP) };
  });

  return (
    <Animated.View style={[styles.root, rootStyle]}>
      <GestureDetector gesture={pan}>
        <View style={StyleSheet.absoluteFill}>
          <Animated.View style={[StyleSheet.absoluteFill, backdropStyle]}>
            <LinearGradient colors={['#4E2E43', '#241420']} style={StyleSheet.absoluteFill} />
          </Animated.View>

          {/* top bar */}
          <Animated.View style={[styles.topBar, { paddingTop: insets.top + 6 }, chromeStyle]}>
            <Pressable style={styles.circleBtn} onPress={onClose} hitSlop={10}>
              <Icon name="back" size={24} />
            </Pressable>
            <View style={styles.titleWrap}>
              <Text style={styles.title}>Today</Text>
              <Text style={styles.subtitle}>{nowLabel()}</Text>
            </View>
            <Pressable style={styles.circleBtn} hitSlop={10}>
              <Icon name="more" size={22} />
            </Pressable>
          </Animated.View>

          {/* the photo */}
          <View style={styles.center} pointerEvents="box-none">
            <Animated.View style={photoStyle}>
              <Polaroid item={item} width={photoW} />
            </Animated.View>
          </View>

          {/* bottom toolbar */}
          <Animated.View
            style={[styles.toolbar, { paddingBottom: insets.bottom + 12 }, chromeStyle]}
          >
            <Pressable style={styles.toolBtn} hitSlop={12}>
              <Icon name="share" size={26} />
            </Pressable>
            <Pressable style={styles.toolBtn} hitSlop={12}>
              <Icon name="markup" size={26} />
            </Pressable>
            <Pressable style={styles.toolBtn} hitSlop={12}>
              <Icon name="trash" size={24} />
            </Pressable>
          </Animated.View>
        </View>
      </GestureDetector>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  root: { ...StyleSheet.absoluteFillObject, zIndex: 100 },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
  },
  circleBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: 'rgba(255,255,255,0.14)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleWrap: { alignItems: 'center' },
  title: { color: '#fff', fontSize: 16, fontWeight: '600' },
  subtitle: { color: 'rgba(255,255,255,0.65)', fontSize: 12, marginTop: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingHorizontal: 36,
  },
  toolBtn: { padding: 10 },
});
