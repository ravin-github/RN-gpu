import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Canvas, Line, Rect, RadialGradient, useClock, vec } from '@shopify/react-native-skia';
import Animated, {
  FadeIn,
  FadeOut,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, spacing } from '../theme';

const STREAK_COUNT = 20;
const SCORE_POLL_MS = 150;

function Streak({
  index,
  clock,
  speedSV,
  cx,
  cy,
  maxR,
}: {
  index: number;
  clock: SharedValue<number>;
  speedSV: SharedValue<number>;
  cx: number;
  cy: number;
  maxR: number;
}) {
  const angle = (index / STREAK_COUNT) * Math.PI * 2 + (index % 2) * 0.15;
  const phase = index / STREAK_COUNT;

  const travel = useDerivedValue(() => {
    const rate = 0.15 + speedSV.value * 0.6;
    return ((clock.value / 1000) * rate + phase) % 1;
  }, [phase]);

  const p1 = useDerivedValue(() => {
    const r = travel.value * maxR;
    return vec(cx + Math.cos(angle) * r, cy + Math.sin(angle) * r);
  }, [angle]);

  const p2 = useDerivedValue(() => {
    const len = 14 + speedSV.value * 60;
    const r = Math.max(0, travel.value * maxR - len);
    return vec(cx + Math.cos(angle) * r, cy + Math.sin(angle) * r);
  }, [angle]);

  const opacity = useDerivedValue(
    () => Math.min(1, speedSV.value * 1.4) * (0.15 + 0.5 * travel.value),
    [],
  );

  return <Line p1={p1} p2={p2} color={colors.accent} strokeWidth={2} opacity={opacity} />;
}

function SpeedStreaks({ speedSV }: { speedSV: SharedValue<number> }) {
  const { width, height } = useWindowDimensions();
  const clock = useClock();
  // Anchor to the tunnel's vanishing point (~40% down), not screen centre — otherwise
  // the streaks appear to spray out of the runner's head with an empty ring around him.
  const cx = width / 2;
  const cy = height * 0.4;
  const maxR = Math.hypot(width, height) * 0.7;

  const vignetteOpacity = useDerivedValue(() => 0.25 + speedSV.value * 0.45, []);

  return (
    <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
      {Array.from({ length: STREAK_COUNT }, (_, i) => (
        <Streak key={i} index={i} clock={clock} speedSV={speedSV} cx={cx} cy={cy} maxR={maxR} />
      ))}
      <Rect x={0} y={0} width={width} height={height} opacity={vignetteOpacity}>
        <RadialGradient
          c={vec(cx, cy)}
          r={maxR}
          colors={['transparent', colors.bg]}
          positions={[0.55, 1]}
        />
      </Rect>
    </Canvas>
  );
}

function CoinCounter({ coinsSV, alive }: { coinsSV: SharedValue<number>; alive: boolean }) {
  const [coins, setCoins] = useState(0);
  const [pop, setPop] = useState<{ id: number; delta: number } | null>(null);
  const scale = useSharedValue(1);
  const popX = useSharedValue(0);
  const popOpacity = useSharedValue(0);

  useEffect(() => {
    if (alive) setCoins(Math.floor(coinsSV.value));
  }, [alive, coinsSV]);

  const flashPop = (delta: number) => {
    setPop({ id: Date.now(), delta });
    popX.value = 0;
    popOpacity.value = 1;
    popX.value = withTiming(12, { duration: 520 });
    popOpacity.value = withSequence(withTiming(1, { duration: 80 }), withTiming(0, { duration: 440 }));
    setTimeout(() => setPop(null), 560);
  };

  useAnimatedReaction(
    () => coinsSV.value,
    (value, prev) => {
      const next = Math.floor(value);
      const before = Math.floor(prev ?? 0);
      if (next <= before) return;
      scale.value = withSequence(
        withTiming(1.5, { duration: 90 }),
        withSpring(1, { damping: 7, stiffness: 320 }),
      );
      runOnJS(setCoins)(next);
      runOnJS(flashPop)(next - before);
    },
    [coinsSV],
  );

  const countStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  const popStyle = useAnimatedStyle(() => ({
    opacity: popOpacity.value,
    transform: [{ translateX: popX.value }, { scale: 1.15 }],
  }));

  return (
    <View style={styles.coinCounter}>
      <Text style={styles.coinLabel}>COINS</Text>
      <View style={styles.coinValueRow}>
        <Animated.Text style={[styles.coinValue, countStyle]}>{coins}</Animated.Text>
        {pop ? (
          <Animated.Text key={pop.id} style={[styles.coinPop, popStyle]}>
            +{pop.delta}
          </Animated.Text>
        ) : null}
      </View>
    </View>
  );
}

function useThrottledSharedInt(valueSV: SharedValue<number>, alive: boolean) {
  const [value, setValue] = useState(0);
  useEffect(() => {
    if (!alive) return;
    const id = setInterval(() => setValue(Math.floor(valueSV.value)), SCORE_POLL_MS);
    return () => clearInterval(id);
  }, [valueSV, alive]);
  return value;
}

export interface HUDProps {
  scoreSV: SharedValue<number>;
  coinsSV: SharedValue<number>;
  speedSV: SharedValue<number>;
  alive: boolean;
  finalScore: number;
  onRestart: () => void;
}

export function HUD({ scoreSV, coinsSV, speedSV, alive, finalScore, onRestart }: HUDProps) {
  const insets = useSafeAreaInsets();
  const score = useThrottledSharedInt(scoreSV, alive);

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
      <SpeedStreaks speedSV={speedSV} />

      <View style={[styles.scoreBox, { top: insets.top + spacing.md }]} pointerEvents="none">
        <Text style={styles.scoreLabel}>DISTANCE</Text>
        <Text style={styles.scoreValue}>{score}</Text>
        <CoinCounter coinsSV={coinsSV} alive={alive} />
      </View>

      {!alive && (
        <Animated.View
          entering={FadeIn.duration(350)}
          exiting={FadeOut.duration(200)}
          style={styles.overlay}
        >
          <Text style={styles.overlayTitle}>RUN OVER</Text>
          <Text style={styles.overlayScore}>{finalScore}</Text>
          <Text style={styles.overlayScoreLabel}>distance travelled</Text>
          <Pressable style={({ pressed }) => [styles.restartBtn, pressed && styles.restartBtnPressed]} onPress={onRestart}>
            <Text style={styles.restartText}>RESTART</Text>
          </Pressable>
        </Animated.View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  scoreBox: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  scoreLabel: {
    color: colors.textMuted,
    fontSize: 11,
    letterSpacing: 2,
    fontWeight: '600',
  },
  scoreValue: {
    color: colors.textPrimary,
    fontSize: 34,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  coinLabel: {
    color: colors.textMuted,
    fontSize: 11,
    letterSpacing: 2,
    fontWeight: '600',
    marginTop: spacing.sm,
  },
  coinCounter: {
    alignItems: 'center',
  },
  coinValueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  coinValue: {
    color: '#ffd166',
    fontSize: 28,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  coinPop: {
    color: '#ffe599',
    fontSize: 20,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
    textShadowColor: '#ffd166',
    textShadowRadius: 8,
  },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: colors.overlay,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  overlayTitle: {
    color: colors.danger,
    fontSize: 22,
    fontWeight: '800',
    letterSpacing: 3,
    marginBottom: spacing.md,
  },
  overlayScore: {
    color: colors.textPrimary,
    fontSize: 56,
    fontWeight: '800',
    fontVariant: ['tabular-nums'],
  },
  overlayScoreLabel: {
    color: colors.textMuted,
    fontSize: 13,
    letterSpacing: 1,
    marginBottom: spacing.xl,
  },
  restartBtn: {
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderRadius: 999,
    backgroundColor: colors.accent,
  },
  restartBtnPressed: {
    opacity: 0.7,
  },
  restartText: {
    color: colors.bg,
    fontSize: 16,
    fontWeight: '800',
    letterSpacing: 1,
  },
});
