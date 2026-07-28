import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import {
  Canvas,
  Circle,
  Group,
  Path,
  Rect,
  RadialGradient,
  Skia,
  useClock,
  vec,
  type SkPath,
} from '@shopify/react-native-skia';
import { Gesture, GestureDetector, Directions } from 'react-native-gesture-handler';
import {
  runOnJS,
  useDerivedValue,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { spacing } from '../theme';

// --- Tunnel model ----------------------------------------------------------
// The tube is a ring of SECTORS slots. p is depth: 0 = far (vanishing point),
// 1 = at the camera. Obstacles rush outward from the centre; the player
// rotates around the ring to stay clear of them.
const SECTORS = 8;
const STEP = (Math.PI * 2) / SECTORS;
const CENTER_Y = 0.44;
const R_EASE = 1.75;
const PLAYER_P = 0.46; // depth of the player's ring — kept on-screen at every sector
const COLLIDE_MIN = 0.4;
const COLLIDE_MAX = 0.54;
const DESPAWN = 1.05;
const RING_COUNT = 14;

const POOL = 12;
const BASE_PSPEED = 0.55;
const MAX_PSPEED = 1.3;
const RAMP = 70;

const BG = '#05060f';
const NEON = '#3df2ff';
const NEON_DIM = 'rgba(61,242,255,0.25)';
const DANGER = '#ff2d6b';
const DANGER_CORE = '#ff86ac';

function maxR(width: number, height: number): number {
  'worklet';
  return Math.hypot(width, height) * 0.62;
}
function ringR(p: number, width: number, height: number): number {
  'worklet';
  return maxR(width, height) * Math.pow(Math.max(p, 0), R_EASE);
}
function angleOf(sectorF: number): number {
  'worklet';
  return sectorF * STEP - Math.PI / 2;
}
function posX(sectorF: number, p: number, width: number, height: number): number {
  'worklet';
  return width / 2 + Math.cos(angleOf(sectorF)) * ringR(p, width, height);
}
function posY(sectorF: number, p: number, width: number, height: number): number {
  'worklet';
  return height * CENTER_Y + Math.sin(angleOf(sectorF)) * ringR(p, width, height);
}
function objScale(p: number): number {
  'worklet';
  return 0.12 + 1.15 * Math.pow(Math.max(p, 0), 1.4);
}

interface Obstacle {
  active: boolean;
  sector: number;
  p: number;
}

interface World {
  time: number;
  pspeed: number;
  distance: number;
  spawnTimer: number;
  spawnCount: number;
  sector: number; // unwrapped integer
  dead: boolean;
  slots: Obstacle[];
}

function freshWorld(): World {
  return {
    time: 0,
    pspeed: BASE_PSPEED,
    distance: 0,
    spawnTimer: 1.6,
    spawnCount: 0,
    sector: 0,
    dead: false,
    slots: Array.from({ length: POOL }, () => ({ active: false, sector: 0, p: 0 })),
  };
}

function wrapSector(s: number): number {
  return ((Math.round(s) % SECTORS) + SECTORS) % SECTORS;
}

function makeUnitDiamond(): SkPath {
  return Skia.PathBuilder.Make().moveTo(0, -1).lineTo(1, 0).lineTo(0, 1).lineTo(-1, 0).close().build();
}

// One neon ring, drawn as a plain circle whose radius scrolls with the clock.
// Circles take radius directly (no group scaling), so stroke width stays crisp.
function RingNode({
  index,
  clock,
  cx,
  cy,
  width,
  height,
}: {
  index: number;
  clock: SharedValue<number>;
  cx: number;
  cy: number;
  width: number;
  height: number;
}) {
  const r = useDerivedValue(() => {
    const phase = ((clock.value / 1000) * 0.4) % 1;
    const d = (index / RING_COUNT + phase) % 1;
    return ringR(d, width, height);
  });
  const opacity = useDerivedValue(() => {
    const phase = ((clock.value / 1000) * 0.4) % 1;
    const d = (index / RING_COUNT + phase) % 1;
    return Math.min(1, d * 3.5) * (1 - Math.max(0, (d - 0.82) / 0.18));
  });
  return (
    <Group opacity={opacity}>
      <Circle cx={cx} cy={cy} r={r} style="stroke" strokeWidth={7} color={NEON_DIM} />
      <Circle cx={cx} cy={cy} r={r} style="stroke" strokeWidth={2.5} color={NEON} />
    </Group>
  );
}

function Spokes({ width, height }: { width: number; height: number }) {
  const path = useMemo(() => {
    const b = Skia.PathBuilder.Make();
    const cx = width / 2;
    const cy = height * CENTER_Y;
    const rNear = maxR(width, height) * 1.15;
    for (let k = 0; k < SECTORS; k += 1) {
      const a = (k + 0.5) * STEP - Math.PI / 2;
      b.moveTo(cx, cy);
      b.lineTo(cx + Math.cos(a) * rNear, cy + Math.sin(a) * rNear);
    }
    return b.build();
  }, [width, height]);
  return <Path path={path} style="stroke" strokeWidth={1.5} color="rgba(61,242,255,0.16)" />;
}

function ObstacleNode({
  index,
  obstaclesSV,
  width,
  height,
  diamond,
}: {
  index: number;
  obstaclesSV: SharedValue<Obstacle[]>;
  width: number;
  height: number;
  diamond: SkPath;
}) {
  const transform = useDerivedValue(() => {
    const o = obstaclesSV.value[index];
    const s = o.active ? objScale(o.p) * 46 : 0;
    return [
      { translateX: posX(o.sector, o.p, width, height) },
      { translateY: posY(o.sector, o.p, width, height) },
      { scale: s },
    ];
  });
  const opacity = useDerivedValue(() => (obstaclesSV.value[index].active ? 1 : 0));
  return (
    <Group transform={transform} opacity={opacity}>
      <Path path={diamond} color={DANGER} />
      <Group transform={[{ scale: 0.5 }]}>
        <Path path={diamond} color={DANGER_CORE} />
      </Group>
    </Group>
  );
}

function PlayerMarker({
  sectorSV,
  width,
  height,
}: {
  sectorSV: SharedValue<number>;
  width: number;
  height: number;
}) {
  const cx = useDerivedValue(() => posX(sectorSV.value, PLAYER_P, width, height));
  const cy = useDerivedValue(() => posY(sectorSV.value, PLAYER_P, width, height));
  return (
    <Group>
      <Circle cx={cx} cy={cy} r={26} color={NEON_DIM} />
      <Circle cx={cx} cy={cy} r={17} color={NEON} />
      <Circle cx={cx} cy={cy} r={8} color="#eafcff" />
    </Group>
  );
}

export function TunnelRushScreen() {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const clock = useClock();

  const diamond = useMemo(makeUnitDiamond, []);

  const obstaclesSV = useSharedValue<Obstacle[]>(freshWorld().slots);
  const sectorSV = useSharedValue(0);
  const scoreSV = useSharedValue(0);

  const worldRef = useRef<World>(freshWorld());
  const rafRef = useRef<number | null>(null);
  const lastRef = useRef(0);

  const [alive, setAlive] = useState(true);
  const [finalScore, setFinalScore] = useState(0);
  const [score, setScore] = useState(0);

  const rotate = useCallback(
    (dir: number) => {
      const w = worldRef.current;
      if (w.dead) return;
      w.sector += dir;
      sectorSV.value = withTiming(w.sector, { duration: 120 });
    },
    [sectorSV],
  );

  const tapAt = useCallback((x: number) => rotate(x < width / 2 ? -1 : 1), [rotate, width]);

  const endRun = useCallback(() => {
    setFinalScore(Math.floor(worldRef.current.distance));
    setAlive(false);
  }, []);

  const step = useCallback(
    (t: number) => {
      const w = worldRef.current;
      const dt = lastRef.current ? Math.min((t - lastRef.current) / 1000, 1 / 15) : 0;
      lastRef.current = t;

      w.time += dt;
      const ramp = Math.min(w.time / RAMP, 1);
      w.pspeed = BASE_PSPEED + ramp * (MAX_PSPEED - BASE_PSPEED);
      w.distance += w.pspeed * dt * 55;
      scoreSV.value = Math.floor(w.distance);

      w.spawnTimer -= dt;
      if (w.spawnTimer <= 0) {
        w.spawnTimer = 0.85 - 0.38 * ramp + Math.random() * 0.22;
        const slot = w.slots.find((o) => !o.active);
        if (slot) {
          slot.active = true;
          slot.p = 0;
          const playerSector = wrapSector(w.sector);
          if (w.spawnCount < 2) {
            let s = Math.floor(Math.random() * SECTORS);
            if (s === playerSector) s = (s + 1) % SECTORS;
            slot.sector = s;
          } else {
            slot.sector = Math.floor(Math.random() * SECTORS);
          }
          w.spawnCount += 1;
        }
      }

      const playerSector = wrapSector(w.sector);
      for (const o of w.slots) {
        if (!o.active) continue;
        o.p += w.pspeed * dt;
        if (o.p > DESPAWN) {
          o.active = false;
          continue;
        }
        if (!w.dead && o.p >= COLLIDE_MIN && o.p <= COLLIDE_MAX && o.sector === playerSector) {
          w.dead = true;
        }
      }

      obstaclesSV.value = w.slots.map((o) => ({ ...o }));

      if (w.dead) {
        rafRef.current = null;
        runOnJS(endRun)();
        return;
      }
      rafRef.current = requestAnimationFrame(step);
    },
    [obstaclesSV, scoreSV, endRun],
  );

  useEffect(() => {
    if (!alive) return;
    lastRef.current = 0;
    rafRef.current = requestAnimationFrame(step);
    return () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    };
  }, [alive, step]);

  useEffect(() => {
    if (!alive) return;
    const id = setInterval(() => setScore(Math.floor(scoreSV.value)), 120);
    return () => clearInterval(id);
  }, [alive, scoreSV]);

  const handleRestart = useCallback(() => {
    worldRef.current = freshWorld();
    obstaclesSV.value = worldRef.current.slots.map((o) => ({ ...o }));
    sectorSV.value = 0;
    scoreSV.value = 0;
    setScore(0);
    setFinalScore(0);
    setAlive(true);
  }, [obstaclesSV, sectorSV, scoreSV]);

  const flingLeft = Gesture.Fling().direction(Directions.LEFT).onStart(() => runOnJS(rotate)(-1));
  const flingRight = Gesture.Fling().direction(Directions.RIGHT).onStart(() => runOnJS(rotate)(1));
  const tap = Gesture.Tap().onStart((e) => runOnJS(tapAt)(e.x));
  const gesture = Gesture.Race(flingLeft, flingRight, tap);

  const cx = width / 2;
  const cy = height * CENTER_Y;
  const glowR = maxR(width, height);

  return (
    <GestureDetector gesture={gesture}>
      <View style={styles.root}>
        <Canvas style={StyleSheet.absoluteFill}>
          <Rect x={0} y={0} width={width} height={height} color={BG} />
          <Rect x={0} y={0} width={width} height={height}>
            <RadialGradient c={vec(cx, cy)} r={glowR} colors={['#0d2a4a', BG]} />
          </Rect>

          <Spokes width={width} height={height} />
          {Array.from({ length: RING_COUNT }, (_, i) => (
            <RingNode key={i} index={i} clock={clock} cx={cx} cy={cy} width={width} height={height} />
          ))}
          {Array.from({ length: POOL }, (_, i) => (
            <ObstacleNode
              key={i}
              index={i}
              obstaclesSV={obstaclesSV}
              width={width}
              height={height}
              diamond={diamond}
            />
          ))}
          <PlayerMarker sectorSV={sectorSV} width={width} height={height} />
        </Canvas>

        <View style={[styles.scoreBox, { top: insets.top + spacing.md }]} pointerEvents="none">
          <Text style={styles.scoreLabel}>DISTANCE</Text>
          <Text style={styles.scoreValue}>{score}</Text>
        </View>

        {!alive && (
          <View style={styles.overlay}>
            <Text style={styles.overlayTitle}>CRASHED</Text>
            <Text style={styles.overlayScore}>{finalScore}</Text>
            <Text style={styles.overlayScoreLabel}>distance</Text>
            <Pressable
              style={({ pressed }) => [styles.restartBtn, pressed && styles.restartBtnPressed]}
              onPress={handleRestart}
            >
              <Text style={styles.restartText}>RETRY</Text>
            </Pressable>
          </View>
        )}
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: BG },
  scoreBox: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  scoreLabel: { color: 'rgba(61,242,255,0.7)', fontSize: 12, letterSpacing: 3, fontWeight: '700' },
  scoreValue: {
    color: '#eafcff',
    fontSize: 40,
    fontWeight: '900',
    fontVariant: ['tabular-nums'],
    textShadowColor: 'rgba(61,242,255,0.6)',
    textShadowOffset: { width: 0, height: 0 },
    textShadowRadius: 12,
  },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(5,6,15,0.82)',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  overlayTitle: { color: DANGER, fontSize: 26, fontWeight: '900', letterSpacing: 4, marginBottom: spacing.md },
  overlayScore: { color: '#eafcff', fontSize: 60, fontWeight: '900', fontVariant: ['tabular-nums'] },
  overlayScoreLabel: {
    color: 'rgba(234,252,255,0.55)',
    fontSize: 13,
    letterSpacing: 2,
    marginBottom: spacing.xl,
  },
  restartBtn: {
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderRadius: 999,
    backgroundColor: NEON,
  },
  restartBtnPressed: { opacity: 0.75 },
  restartText: { color: BG, fontSize: 16, fontWeight: '900', letterSpacing: 1 },
});
