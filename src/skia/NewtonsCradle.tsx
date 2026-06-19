import { useMemo } from 'react';
import {
  Dimensions,
  Platform,
  Pressable,
  StatusBar as RNStatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  Canvas,
  Circle,
  Group,
  Line,
  Path,
  Rect,
  Skia,
  LinearGradient,
  useClock,
  vec,
} from '@shopify/react-native-skia';
import { useDerivedValue, type SharedValue } from 'react-native-reanimated';
import { BlurView } from 'expo-blur';
import { LinearGradient as RNLinearGradient } from 'expo-linear-gradient';
import MaskedView from '@react-native-masked-view/masked-view';
import { Ionicons } from '@expo/vector-icons';

const { width: SCREEN_W } = Dimensions.get('window');

// Status-bar inset (no safe-area lib installed): real height on Android, a
// sensible notch-friendly default on iOS.
const TOP_INSET = Platform.OS === 'android' ? RNStatusBar.currentHeight ?? 24 : 50;

// Header band height — the canvas spans up behind it so the cradle strings can
// be blurred through a real frosted bar.
const HEADER_H = TOP_INSET + 54;

// ----- Cradle geometry -----------------------------------------------------
const BALL_R = 28; // every ball is the same size
const GAP = 0.5; // tiny gap so balls don't overlap when resting
const SPACING = BALL_R * 2 + GAP; // distance between pivots
const STRING_LEN = 145; // pendulum string length
// Pivots sit a little above the header's bottom edge, so the string tops pass
// behind the frosted bar and get blurred.
const PIVOT_Y = HEADER_H - 26;
const AMPLITUDE = 0.52; // max swing angle (radians ~ 30deg)
const OMEGA = 2.1; // angular speed of the swing

const CANVAS_W = SCREEN_W;
const CANVAS_H = PIVOT_Y + STRING_LEN + BALL_R + 30;
const CENTER_X = CANVAS_W / 2;

// Four characters, matching the reference art (skin tones, accessories).
type FaceKind = 'auburn' | 'glasses' | 'beard' | 'mustache';
const CHARACTERS: { skin: string; cheek: string; kind: FaceKind }[] = [
  { skin: '#F2A6A6', cheek: '#E87E87', kind: 'auburn' },
  { skin: '#5A3A2C', cheek: '#3F271D', kind: 'glasses' },
  { skin: '#D98E55', cheek: '#B86E36', kind: 'beard' },
  { skin: '#E9B98C', cheek: '#D79A6A', kind: 'mustache' },
];
const LAST = CHARACTERS.length - 1;

// Pivot x for each ball, centred on screen.
function pivotX(i: number) {
  return CENTER_X + (i - LAST / 2) * SPACING;
}

// ----- Face drawing --------------------------------------------------------
// All face paths are built once in head-local space (origin = head centre).
function useFacePaths() {
  return useMemo(() => {
    const r = BALL_R;

    const smile = Skia.Path.Make();
    smile.moveTo(-0.32 * r, 0.18 * r);
    smile.quadTo(0, 0.5 * r, 0.32 * r, 0.18 * r);

    const auburnHair = Skia.Path.Make();
    auburnHair.moveTo(-0.92 * r, -0.32 * r);
    auburnHair.cubicTo(-0.85 * r, -1.15 * r, 0.85 * r, -1.15 * r, 0.92 * r, -0.32 * r);
    auburnHair.cubicTo(0.55 * r, -0.78 * r, -0.55 * r, -0.78 * r, -0.92 * r, -0.32 * r);
    auburnHair.close();

    const beard = Skia.Path.Make();
    beard.moveTo(-0.92 * r, -0.08 * r);
    beard.cubicTo(-0.85 * r, 0.95 * r, 0.85 * r, 0.95 * r, 0.92 * r, -0.08 * r);
    beard.cubicTo(0.5 * r, 0.2 * r, -0.5 * r, 0.2 * r, -0.92 * r, -0.08 * r);
    beard.close();

    const mustache = Skia.Path.Make();
    mustache.moveTo(0, 0.12 * r);
    mustache.cubicTo(-0.22 * r, -0.05 * r, -0.5 * r, 0.05 * r, -0.5 * r, 0.28 * r);
    mustache.cubicTo(-0.35 * r, 0.42 * r, -0.12 * r, 0.32 * r, 0, 0.18 * r);
    mustache.cubicTo(0.12 * r, 0.32 * r, 0.35 * r, 0.42 * r, 0.5 * r, 0.28 * r);
    mustache.cubicTo(0.5 * r, 0.05 * r, 0.22 * r, -0.05 * r, 0, 0.12 * r);
    mustache.close();

    const hairSideL = Skia.Path.Make();
    hairSideL.moveTo(-0.45 * r, -0.78 * r);
    hairSideL.cubicTo(-1.05 * r, -0.7 * r, -1.05 * r, 0.1 * r, -0.78 * r, 0.45 * r);
    hairSideL.cubicTo(-0.78 * r, -0.1 * r, -0.7 * r, -0.5 * r, -0.45 * r, -0.78 * r);
    hairSideL.close();

    const hairSideR = Skia.Path.Make();
    hairSideR.moveTo(0.45 * r, -0.78 * r);
    hairSideR.cubicTo(1.05 * r, -0.7 * r, 1.05 * r, 0.1 * r, 0.78 * r, 0.45 * r);
    hairSideR.cubicTo(0.78 * r, -0.1 * r, 0.7 * r, -0.5 * r, 0.45 * r, -0.78 * r);
    hairSideR.close();

    return { smile, auburnHair, beard, mustache, hairSideL, hairSideR };
  }, []);
}

function Face({ kind, paths }: { kind: FaceKind; paths: ReturnType<typeof useFacePaths> }) {
  const r = BALL_R;
  const eyeR = 0.08 * r;
  const eyeY = -0.12 * r;
  const eyeX = 0.3 * r;
  const black = '#1c1c1c';

  return (
    <Group>
      {kind === 'auburn' && <Path path={paths.auburnHair} color="#8C4A2F" />}
      {kind === 'mustache' && (
        <>
          <Path path={paths.hairSideL} color="#6B4A35" />
          <Path path={paths.hairSideR} color="#6B4A35" />
        </>
      )}
      {kind === 'beard' && <Path path={paths.beard} color="#A0451F" />}

      {/* eyes */}
      {kind === 'glasses' ? (
        <Group>
          <Circle cx={-eyeX} cy={eyeY} r={0.22 * r} style="stroke" strokeWidth={3.5} color="#3FA0F0" />
          <Circle cx={eyeX} cy={eyeY} r={0.22 * r} style="stroke" strokeWidth={3.5} color="#3FA0F0" />
          <Line p1={vec(-0.08 * r, eyeY)} p2={vec(0.08 * r, eyeY)} strokeWidth={3.5} color="#3FA0F0" />
          <Circle cx={-eyeX} cy={eyeY} r={eyeR} color={black} />
          <Circle cx={eyeX} cy={eyeY} r={eyeR} color={black} />
        </Group>
      ) : (
        <Group>
          <Circle cx={-eyeX} cy={eyeY} r={eyeR} color={black} />
          <Circle cx={eyeX} cy={eyeY} r={eyeR} color={black} />
        </Group>
      )}

      {/* mouth */}
      {kind === 'glasses' ? (
        <Circle cx={0} cy={0.32 * r} r={0.16 * r} color={black} />
      ) : (
        <Path path={paths.smile} style="stroke" strokeWidth={3.5} strokeCap="round" color={black} />
      )}

      {kind === 'mustache' && <Path path={paths.mustache} color="#3A2A20" />}
    </Group>
  );
}

// ----- One swinging pendulum ----------------------------------------------
// The whole arm is a single rotation about its pivot, driven on the UI thread
// by `clock` — no React re-renders, so the swing stays buttery.
function Pendulum({
  index,
  clock,
  paths,
}: {
  index: number;
  clock: SharedValue<number>;
  paths: ReturnType<typeof useFacePaths>;
}) {
  const px = pivotX(index);
  const { skin, cheek, kind } = CHARACTERS[index];

  // Physical swing angle, positive = the ball hangs to the RIGHT of its pivot.
  // Newton's cradle motion: the two middle balls never move; only an END ball
  // swings, and it lifts OUTWARD (left end to the left, right end to the
  // right), alternating. Velocity peaks at the bottom (derivative of sin at 0),
  // so the hand-off reads as a crisp "click".
  const phi = useDerivedValue(() => {
    const t = clock.value / 1000;
    const s = Math.sin(OMEGA * t);
    if (index === 0) return Math.min(0, s) * AMPLITUDE; // left end lifts left
    if (index === LAST) return Math.max(0, s) * AMPLITUDE; // right end lifts right
    return 0; // middle balls stay put
  }, [index]);

  // Rotate the whole arm about its pivot (keeps the string attached for free).
  const arm = useDerivedValue(
    () => [{ translateX: px }, { translateY: PIVOT_Y }, { rotate: -phi.value }],
    [px],
  );
  // Counter-rotate the head by +phi so the face always stays upright.
  const head = useDerivedValue(() => [{ translateY: STRING_LEN }, { rotate: phi.value }], []);

  return (
    <Group transform={arm}>
      <Line p1={vec(0, 0)} p2={vec(0, STRING_LEN)} strokeWidth={2} color="#3a3a3a" />
      <Group transform={head}>
        <Circle cx={0} cy={0} r={BALL_R} color={skin} />
        {/* rosy cheeks */}
        <Circle cx={-0.46 * BALL_R} cy={0.12 * BALL_R} r={0.13 * BALL_R} color={cheek} opacity={0.7} />
        <Circle cx={0.46 * BALL_R} cy={0.12 * BALL_R} r={0.13 * BALL_R} color={cheek} opacity={0.7} />
        <Face kind={kind} paths={paths} />
      </Group>
    </Group>
  );
}

// ----- Top bar -------------------------------------------------------------
// Frosted blur strip with NO hard edge: a top→bottom gradient masks the blur so
// it's full-strength up top and dissolves to nothing at the bottom.
function TopBar() {
  return (
    <View style={styles.topBar} pointerEvents="none">
      <MaskedView
        style={StyleSheet.absoluteFill}
        maskElement={
          <RNLinearGradient
            colors={['#000', '#000', 'transparent']}
            locations={[0, 0.55, 1]}
            style={StyleSheet.absoluteFill}
          />
        }
      >
        <BlurView intensity={15} tint="systemMaterialLight" style={StyleSheet.absoluteFill} />
      </MaskedView>
    </View>
  );
}

// ----- Auth actions --------------------------------------------------------
// Modern login footer: social sign-in up top, then a primary sign-up button
// and a sign-in link at the bottom.
function SocialButton({ icon, label }: { icon: 'logo-apple' | 'logo-google'; label: string }) {
  return (
    <Pressable style={({ pressed }) => [styles.socialBtn, pressed && styles.pressed]}>
      <Ionicons name={icon} size={20} color="#1b1b1b" />
      <Text style={styles.socialText}>{label}</Text>
    </Pressable>
  );
}

function AuthActions() {
  return (
    <View style={styles.actions}>
      <SocialButton icon="logo-apple" label="Continue with Apple" />
      <SocialButton icon="logo-google" label="Continue with Google" />

      <View style={styles.divider}>
        <View style={styles.dividerLine} />
        <Text style={styles.dividerText}>or</Text>
        <View style={styles.dividerLine} />
      </View>

      <Pressable style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}>
        <Text style={styles.primaryText}>Sign up with email</Text>
      </Pressable>

      <View style={styles.signinRow}>
        <Text style={styles.signinMuted}>Already have an account?</Text>
        <Pressable hitSlop={8}>
          <Text style={styles.signinLink}>Sign in</Text>
        </Pressable>
      </View>
    </View>
  );
}

// ----- The cradle ----------------------------------------------------------
export function NewtonsCradle() {
  const paths = useFacePaths();
  const clock = useClock();

  return (
    <View style={styles.root}>
      <Canvas style={{ width: CANVAS_W, height: CANVAS_H }}>
        <Rect x={0} y={0} width={CANVAS_W} height={CANVAS_H}>
          <LinearGradient
            start={vec(0, 0)}
            end={vec(0, CANVAS_H)}
            colors={['#d4d9e0', '#eef1f4']}
          />
        </Rect>
        {CHARACTERS.map((_, i) => (
          <Pendulum key={i} index={i} clock={clock} paths={paths} />
        ))}
      </Canvas>
      <TopBar />

      <View style={styles.copy}>
        <Text style={styles.title}>Better together</Text>
        <Text style={styles.subtitle}>
          Create an account to share your progress{'\n'}and keep your friends motivated.
        </Text>
      </View>

      <AuthActions />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'flex-start',
    backgroundColor: '#f4f5f7',
  },
  topBar: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    // taller than before so the feathered blur has room to fade out gradually
    height: HEADER_H + 30,
    zIndex: 10,
  },
  copy: {
    alignItems: 'center',
    paddingHorizontal: 24,
    marginTop: 8,
  },
  title: {
    fontSize: 34,
    fontWeight: '800',
    color: '#111',
    marginBottom: 12,
  },
  subtitle: {
    fontSize: 17,
    lineHeight: 24,
    color: '#333',
    textAlign: 'center',
  },
  // ----- login footer -----
  actions: {
    width: '100%',
    paddingHorizontal: 24,
    marginTop: 'auto',
    marginBottom: 40,
    gap: 12,
  },
  socialBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    height: 54,
    borderRadius: 27,
    backgroundColor: '#fff',
    borderWidth: 1.5,
    borderColor: '#e6e8ec',
  },
  socialText: {
    fontSize: 16,
    fontWeight: '600',
    color: '#1b1b1b',
  },
  divider: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginVertical: 2,
  },
  dividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: '#dfe2e7',
  },
  dividerText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#9aa0a6',
  },
  primaryBtn: {
    height: 54,
    borderRadius: 27,
    backgroundColor: '#111',
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  signinRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    marginTop: 4,
  },
  signinMuted: {
    fontSize: 15,
    color: '#6b7280',
  },
  signinLink: {
    fontSize: 15,
    fontWeight: '700',
    color: '#111',
  },
  pressed: {
    opacity: 0.55,
  },
});
