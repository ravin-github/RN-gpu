import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import {
  Canvas,
  Circle,
  Group,
  Path,
  Rect,
  RoundedRect,
  LinearGradient,
  DashPathEffect,
  Skia,
  useClock,
  vec,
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
import { colors, spacing } from '../theme';

// --- Perspective model -----------------------------------------------------
// p is depth: 0 = far (horizon), 1 = at the player, >1 = past the camera.
const HORIZON = 0.32; // fraction of height where the road vanishes
const PLAYER_Y = 0.8; // fraction of height where the runner stands
const FAR_HALF = 0.045; // road half-width at horizon (fraction of width)
const NEAR_HALF = 0.52; // road half-width at the player plane
const EASE = 1.9; // perspective curve; >1 accelerates things toward the camera
const LANE_SPREAD = 0.62; // how far lane centres sit across the road half-width
const PLAYER_P = 1.0;

const POOL = 12;
const BASE_PSPEED = 0.72;
const MAX_PSPEED = 1.7;
const RAMP = 70; // seconds to reach top speed
const COLLIDE_MIN = 0.85;
const COLLIDE_MAX = 1.08;
const DESPAWN_P = 1.2;

const OBSTACLE_COLORS = ['#e53935', '#8e24aa', '#00897b', '#fb8c00', '#3949ab'];

function ease(p: number): number {
  'worklet';
  return Math.pow(Math.max(p, 0), EASE);
}
function projY(p: number, height: number): number {
  'worklet';
  const h = height * HORIZON;
  return h + (height * PLAYER_Y - h) * ease(p);
}
function roadHalf(p: number, width: number): number {
  'worklet';
  return width * (FAR_HALF + (NEAR_HALF - FAR_HALF) * ease(p));
}
function laneCenterX(lane: number, p: number, width: number): number {
  'worklet';
  return width / 2 + lane * roadHalf(p, width) * LANE_SPREAD;
}
function scaleAt(p: number): number {
  'worklet';
  return 0.12 + 1.28 * ease(p);
}

interface Obstacle {
  active: boolean;
  lane: number; // -1, 0, 1
  p: number;
  colorIndex: number;
}

interface World {
  time: number;
  pspeed: number;
  distance: number;
  spawnTimer: number;
  spawnCount: number;
  playerLane: number;
  dead: boolean;
  slots: Obstacle[];
}

function freshWorld(): World {
  return {
    time: 0,
    pspeed: BASE_PSPEED,
    distance: 0,
    spawnTimer: 1.7, // safe runway before the first obstacle
    spawnCount: 0,
    playerLane: 0,
    dead: false,
    slots: Array.from({ length: POOL }, () => ({ active: false, lane: 0, p: 0, colorIndex: 0 })),
  };
}

// --- Static road background (computed once from screen size) ----------------
function useRoadPath(width: number, height: number) {
  const hy = height * HORIZON;
  return Skia.PathBuilder.Make()
    .moveTo(width / 2 - roadHalf(0, width), hy)
    .lineTo(width / 2 + roadHalf(0, width), hy)
    .lineTo(width / 2 + roadHalf(DESPAWN_P, width), height)
    .lineTo(width / 2 - roadHalf(DESPAWN_P, width), height)
    .close()
    .build();
}

function LaneDivider({
  boundary,
  width,
  height,
  clock,
}: {
  boundary: number; // lane boundary in lane units, e.g. -0.5 / +0.5
  width: number;
  height: number;
  clock: SharedValue<number>;
}) {
  const path = Skia.PathBuilder.Make()
    .moveTo(laneCenterX(boundary, 0.02, width), projY(0.02, height))
    .lineTo(laneCenterX(boundary, DESPAWN_P, width), projY(DESPAWN_P, height))
    .build();

  const phase = useDerivedValue(() => -(clock.value / 1000) * 340);
  return (
    <Path path={path} style="stroke" strokeWidth={6} color="rgba(255,255,255,0.65)">
      <DashPathEffect intervals={[34, 26]} phase={phase} />
    </Path>
  );
}

function ObstacleNode({
  index,
  obstaclesSV,
  width,
  height,
}: {
  index: number;
  obstaclesSV: SharedValue<Obstacle[]>;
  width: number;
  height: number;
}) {
  const transform = useDerivedValue(() => {
    const o = obstaclesSV.value[index];
    const s = o.active ? scaleAt(o.p) : 0;
    return [
      { translateX: laneCenterX(o.lane, o.p, width) },
      { translateY: projY(o.p, height) },
      { scale: s },
    ];
  });
  const opacity = useDerivedValue(() => (obstaclesSV.value[index].active ? 1 : 0));
  const color = useDerivedValue(() => OBSTACLE_COLORS[obstaclesSV.value[index].colorIndex]);
  const topColor = useDerivedValue(() => {
    const c = Skia.Color(OBSTACLE_COLORS[obstaclesSV.value[index].colorIndex]);
    // lighten the top face
    return Skia.Color([
      Math.min(1, c[0] + 0.18),
      Math.min(1, c[1] + 0.18),
      Math.min(1, c[2] + 0.18),
      1,
    ]);
  });

  // Drawn around local origin (0,0) at the base, standing upright.
  return (
    <Group transform={transform} opacity={opacity}>
      {/* front face */}
      <RoundedRect x={-52} y={-96} width={104} height={96} r={10} color={color} />
      {/* top face slab for a chunky, pseudo-3D read */}
      <RoundedRect x={-52} y={-112} width={104} height={26} r={9} color={topColor} />
    </Group>
  );
}

function Runner({
  laneSV,
  width,
  height,
  clock,
}: {
  laneSV: SharedValue<number>;
  width: number;
  height: number;
  clock: SharedValue<number>;
}) {
  const transform = useDerivedValue(() => {
    const bob = Math.abs(Math.sin((clock.value / 1000) * 9)) * 4;
    return [
      { translateX: laneCenterX(laneSV.value, PLAYER_P, width) },
      { translateY: projY(PLAYER_P, height) - bob },
      { scale: scaleAt(PLAYER_P) },
    ];
  });

  const swing = useDerivedValue(() => Math.sin((clock.value / 1000) * 9) * 8);
  const leftLegT = useDerivedValue(() => [{ translateY: swing.value }]);
  const rightLegT = useDerivedValue(() => [{ translateY: -swing.value }]);
  const leftArmT = useDerivedValue(() => [{ translateY: -swing.value * 0.6 }]);
  const rightArmT = useDerivedValue(() => [{ translateY: swing.value * 0.6 }]);

  // Back view of a runner, base at local (0,0), ~110px tall pre-scale.
  return (
    <Group transform={transform}>
      {/* legs */}
      <Group transform={leftLegT}>
        <RoundedRect x={-15} y={-34} width={12} height={36} r={5} color="#263238" />
      </Group>
      <Group transform={rightLegT}>
        <RoundedRect x={3} y={-34} width={12} height={36} r={5} color="#263238" />
      </Group>
      {/* arms */}
      <Group transform={leftArmT}>
        <RoundedRect x={-27} y={-78} width={10} height={34} r={5} color="#ff7043" />
      </Group>
      <Group transform={rightArmT}>
        <RoundedRect x={17} y={-78} width={10} height={34} r={5} color="#ff7043" />
      </Group>
      {/* torso / hoodie */}
      <RoundedRect x={-20} y={-82} width={40} height={52} r={12} color="#ff9800" />
      {/* backpack */}
      <RoundedRect x={-14} y={-74} width={28} height={34} r={8} color="#e53935" />
      {/* head */}
      <Circle cx={0} cy={-96} r={15} color="#ffcc80" />
      {/* cap */}
      <Path
        path={Skia.PathBuilder.Make()
          .addArc({ x: -16, y: -114, width: 32, height: 32 }, 180, 180)
          .build()}
        color="#1e88e5"
      />
    </Group>
  );
}

export function SubwayRunnerScreen() {
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const clock = useClock();

  const obstaclesSV = useSharedValue<Obstacle[]>(freshWorld().slots);
  const laneSV = useSharedValue(0);
  const scoreSV = useSharedValue(0);

  const worldRef = useRef<World>(freshWorld());
  const rafRef = useRef<number | null>(null);
  const lastRef = useRef(0);

  const [alive, setAlive] = useState(true);
  const [finalScore, setFinalScore] = useState(0);
  const [score, setScore] = useState(0);

  const roadPath = useRoadPath(width, height);

  const changeLane = useCallback(
    (dir: number) => {
      const w = worldRef.current;
      if (w.dead) return;
      w.playerLane = Math.max(-1, Math.min(1, w.playerLane + dir));
      laneSV.value = withTiming(w.playerLane, { duration: 110 });
    },
    [laneSV],
  );

  const tapAt = useCallback((x: number) => changeLane(x < width / 2 ? -1 : 1), [changeLane, width]);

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
      w.distance += w.pspeed * dt * 42;
      scoreSV.value = Math.floor(w.distance);

      // spawn
      w.spawnTimer -= dt;
      if (w.spawnTimer <= 0) {
        w.spawnTimer = 0.92 - 0.4 * ramp + Math.random() * 0.25;
        const slot = w.slots.find((o) => !o.active);
        if (slot) {
          slot.active = true;
          slot.p = 0;
          // First couple of obstacles avoid the player's lane so the opening
          // is survivable without input; after that, anything goes.
          if (w.spawnCount < 2) {
            const options = [-1, 0, 1].filter((l) => l !== w.playerLane);
            slot.lane = options[Math.floor(Math.random() * options.length)];
          } else {
            slot.lane = Math.floor(Math.random() * 3) - 1;
          }
          slot.colorIndex = Math.floor(Math.random() * OBSTACLE_COLORS.length);
          w.spawnCount += 1;
        }
      }

      // advance + collide
      for (const o of w.slots) {
        if (!o.active) continue;
        o.p += w.pspeed * dt;
        if (o.p > DESPAWN_P) {
          o.active = false;
          continue;
        }
        if (!w.dead && o.p >= COLLIDE_MIN && o.p <= COLLIDE_MAX && o.lane === w.playerLane) {
          w.dead = true;
        }
      }

      // publish a fresh array so Skia derived values recompute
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

  // run the loop while alive
  useEffect(() => {
    if (!alive) return;
    lastRef.current = 0;
    rafRef.current = requestAnimationFrame(step);
    return () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    };
  }, [alive, step]);

  // throttled score readout
  useEffect(() => {
    if (!alive) return;
    const id = setInterval(() => setScore(Math.floor(scoreSV.value)), 120);
    return () => clearInterval(id);
  }, [alive, scoreSV]);

  const handleRestart = useCallback(() => {
    worldRef.current = freshWorld();
    obstaclesSV.value = worldRef.current.slots.map((o) => ({ ...o }));
    laneSV.value = 0;
    scoreSV.value = 0;
    setScore(0);
    setFinalScore(0);
    setAlive(true);
  }, [obstaclesSV, laneSV, scoreSV]);

  const flingLeft = Gesture.Fling()
    .direction(Directions.LEFT)
    .onStart(() => runOnJS(changeLane)(-1));
  const flingRight = Gesture.Fling()
    .direction(Directions.RIGHT)
    .onStart(() => runOnJS(changeLane)(1));
  const tap = Gesture.Tap().onStart((e) => runOnJS(tapAt)(e.x));
  const gesture = Gesture.Race(flingLeft, flingRight, tap);

  const groundY = height * HORIZON;

  return (
    <GestureDetector gesture={gesture}>
      <View style={styles.root}>
        <Canvas style={StyleSheet.absoluteFill}>
          {/* sky */}
          <Rect x={0} y={0} width={width} height={groundY}>
            <LinearGradient
              start={vec(0, 0)}
              end={vec(0, groundY)}
              colors={['#4fc3f7', '#b3e5fc']}
            />
          </Rect>
          {/* grass */}
          <Rect x={0} y={groundY} width={width} height={height - groundY}>
            <LinearGradient
              start={vec(0, groundY)}
              end={vec(0, height)}
              colors={['#7cb342', '#558b2f']}
            />
          </Rect>
          {/* road */}
          <Path path={roadPath} color="#37474f" />
          <LaneDivider boundary={-0.5} width={width} height={height} clock={clock} />
          <LaneDivider boundary={0.5} width={width} height={height} clock={clock} />

          {Array.from({ length: POOL }, (_, i) => (
            <ObstacleNode key={i} index={i} obstaclesSV={obstaclesSV} width={width} height={height} />
          ))}

          <Runner laneSV={laneSV} width={width} height={height} clock={clock} />
        </Canvas>

        <View style={[styles.scoreBox, { top: insets.top + spacing.md }]} pointerEvents="none">
          <Text style={styles.scoreLabel}>SCORE</Text>
          <Text style={styles.scoreValue}>{score}</Text>
        </View>

        {!alive && (
          <View style={styles.overlay}>
            <Text style={styles.overlayTitle}>GAME OVER</Text>
            <Text style={styles.overlayScore}>{finalScore}</Text>
            <Text style={styles.overlayScoreLabel}>score</Text>
            <Pressable
              style={({ pressed }) => [styles.restartBtn, pressed && styles.restartBtnPressed]}
              onPress={handleRestart}
            >
              <Text style={styles.restartText}>PLAY AGAIN</Text>
            </Pressable>
          </View>
        )}
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#4fc3f7' },
  scoreBox: { position: 'absolute', left: 0, right: 0, alignItems: 'center' },
  scoreLabel: {
    color: 'rgba(255,255,255,0.85)',
    fontSize: 12,
    letterSpacing: 3,
    fontWeight: '700',
  },
  scoreValue: {
    color: '#ffffff',
    fontSize: 40,
    fontWeight: '900',
    fontVariant: ['tabular-nums'],
    textShadowColor: 'rgba(0,0,0,0.35)',
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 4,
  },
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(10,20,30,0.78)',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
  },
  overlayTitle: {
    color: '#ff5252',
    fontSize: 26,
    fontWeight: '900',
    letterSpacing: 3,
    marginBottom: spacing.md,
  },
  overlayScore: { color: '#fff', fontSize: 60, fontWeight: '900', fontVariant: ['tabular-nums'] },
  overlayScoreLabel: {
    color: 'rgba(255,255,255,0.6)',
    fontSize: 13,
    letterSpacing: 2,
    marginBottom: spacing.xl,
  },
  restartBtn: {
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderRadius: 999,
    backgroundColor: '#ffb300',
  },
  restartBtnPressed: { opacity: 0.75 },
  restartText: { color: '#1a1a1a', fontSize: 16, fontWeight: '900', letterSpacing: 1 },
});
