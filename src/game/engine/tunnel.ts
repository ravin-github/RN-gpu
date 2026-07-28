import * as THREE from 'three';

export const TUNNEL_RADIUS = 6;
/** Radius at which the runner's feet sit — just inside the tunnel wall. */
export const RUN_RADIUS = TUNNEL_RADIUS - 0.4;
export const TUNNEL_SIDES = 8;
/** Angular spacing between adjacent octagon segments (radians off bottom-centre). */
export const LANE_ANGLE = (Math.PI * 2) / TUNNEL_SIDES;
/** Lane indices — one per wireframe panel; 0 is bottom-centre. */
export const LANE_MIN = -Math.floor(TUNNEL_SIDES / 2);
export const LANE_MAX = LANE_MIN + TUNNEL_SIDES - 1;
export const LANES = Array.from({ length: TUNNEL_SIDES }, (_, i) => LANE_MIN + i) as number[];

/** Panel centre on the octagonal floor — between wireframe edge lines. */
export function laneToAngle(lane: number): number {
  return (lane + 0.5) * LANE_ANGLE;
}

const SEGMENT_LENGTH = 30;
const CONTROL_POINTS = 120;
const MAX_DEVIATION = 12;
const WALK_ACCEL = 2;
const TUNNEL_RINGS = 80;
const BRANCH_RINGS = 14;

// Fork tuning (world units along the track).
const FORK_FIRST = 220;
const FORK_SPACING = 360;
const FORK_LENGTH = 150; // how long the two branches run before merging
const FORK_OFFSET = 12; // lateral separation of each branch from the centre-line
const FORK_ANCHORS = 14;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = THREE.MathUtils.clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const WORLD_X = new THREE.Vector3(1, 0, 0);

/** A place where the tunnel splits into two branches, then merges back. u = 0..1 along the trunk. */
export interface Fork {
  uStart: number;
  uEnd: number;
  left: THREE.CatmullRomCurve3;
  right: THREE.CatmullRomCurve3;
  /** Wireframe tubes for each branch — the non-chosen one is hidden on commit. */
  leftMesh: THREE.Object3D;
  rightMesh: THREE.Object3D;
}

export interface TunnelPath {
  curve: THREE.CatmullRomCurve3;
  length: number;
  forks: Fork[];
  mesh: THREE.Object3D;
}

function buildControlPoints(): THREE.Vector3[] {
  const points: THREE.Vector3[] = [];
  let x = 0;
  let y = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < CONTROL_POINTS; i += 1) {
    vx = THREE.MathUtils.clamp(vx + (Math.random() - 0.5) * WALK_ACCEL, -WALK_ACCEL * 2, WALK_ACCEL * 2);
    vy = THREE.MathUtils.clamp(vy + (Math.random() - 0.5) * WALK_ACCEL, -WALK_ACCEL * 2, WALK_ACCEL * 2);
    x = THREE.MathUtils.clamp(x + vx, -MAX_DEVIATION, MAX_DEVIATION);
    y = THREE.MathUtils.clamp(y + vy, -MAX_DEVIATION, MAX_DEVIATION);
    points.push(new THREE.Vector3(x, y, -i * SEGMENT_LENGTH));
  }
  return points;
}

export interface PathFrame {
  position: THREE.Vector3;
  tangent: THREE.Vector3;
  right: THREE.Vector3;
  up: THREE.Vector3;
}

function frameFrom(position: THREE.Vector3, tangent: THREE.Vector3): PathFrame {
  tangent.normalize();
  const ref = Math.abs(tangent.y) > 0.85 ? WORLD_X : WORLD_UP;
  const right = new THREE.Vector3().crossVectors(tangent, ref).normalize();
  const up = new THREE.Vector3().crossVectors(right, tangent).normalize();
  return { position, tangent, right, up };
}

/** Arc-length sample (u = 0..1) — used for the trunk and for placing content by distance. */
export function sampleFrame(curve: THREE.CatmullRomCurve3, u: number): PathFrame {
  const clamped = THREE.MathUtils.clamp(u, 0, 1);
  return frameFrom(curve.getPointAt(clamped), curve.getTangentAt(clamped));
}

/** Uniform-parameter sample (t = 0..1) — used for the short branch curves. */
export function sampleFrameUniform(curve: THREE.CatmullRomCurve3, t: number): PathFrame {
  const clamped = THREE.MathUtils.clamp(t, 0, 1);
  return frameFrom(curve.getPoint(clamped), curve.getTangent(clamped));
}

function ringPoint(frame: PathFrame, angle: number, radius: number, target: THREE.Vector3): THREE.Vector3 {
  return target
    .copy(frame.up)
    .multiplyScalar(-Math.cos(angle))
    .addScaledVector(frame.right, Math.sin(angle))
    .multiplyScalar(radius)
    .add(frame.position);
}

function makeLineMesh(positions: number[], color: string): THREE.LineSegments {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  // fog: true — distant lines fade into the background, masking the far-wall clutter.
  const mesh = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color, fog: true }));
  mesh.frustumCulled = false;
  return mesh;
}

// --- Turn glow walls -------------------------------------------------------
// Only the fork branches (the "turns") get filled panes, so the tube glows just
// where it bends. expo-gl can't light real glass, so the glow is baked into
// vertex colours; BackSide draws only the far wall, so the panes wrapping the
// camera are culled and never flood the screen.
const GLOW_TINT = new THREE.Color('#5ae6ff');

/** Side walls glow, floor/ceiling stay faint — a cheap fresnel fake for the turn panes. */
function glowBrightness(side: number): number {
  const angle = (side / TUNNEL_SIDES) * Math.PI * 2;
  return 0.05 + 0.3 * Math.pow(Math.abs(Math.sin(angle)), 1.5);
}

/**
 * Triangulated glow panes (positions + baked per-vertex tint) for a stream of frames.
 * `dir` is the branch's turn direction (-1 left / 1 right): only the OUTER wall of
 * the bend gets panes — that's the wall the camera actually faces in a turn. This
 * keeps the additive fill-rate low (blended overdraw on the sim GPU is what made
 * turns stutter when every pane was drawn).
 */
function buildGlowStream(frames: PathFrame[], positions: number[], colorArr: number[], dir: 1 | -1): void {
  if (frames.length < 2) return;
  const rings = frames.map((frame) => {
    const pts: THREE.Vector3[] = [];
    for (let side = 0; side < TUNNEL_SIDES; side += 1) {
      pts.push(ringPoint(frame, (side / TUNNEL_SIDES) * Math.PI * 2, TUNNEL_RADIUS, new THREE.Vector3()));
    }
    return pts;
  });
  const bright = Array.from({ length: TUNNEL_SIDES }, (_, side) => glowBrightness(side));
  // Outer wall of a left turn is the +sin (right) side and vice versa.
  const keep = (side: number) => {
    const mid = ((side + 0.5) / TUNNEL_SIDES) * Math.PI * 2;
    return Math.sin(mid) * dir < -0.25;
  };
  const pushV = (v: THREE.Vector3, b: number) => {
    positions.push(v.x, v.y, v.z);
    colorArr.push(GLOW_TINT.r * b, GLOW_TINT.g * b, GLOW_TINT.b * b);
  };
  for (let r = 0; r < rings.length - 1; r += 1) {
    for (let side = 0; side < TUNNEL_SIDES; side += 1) {
      if (!keep(side)) continue;
      const next = (side + 1) % TUNNEL_SIDES;
      const a = rings[r][side];
      const b = rings[r][next];
      const c = rings[r + 1][next];
      const d = rings[r + 1][side];
      pushV(a, bright[side]); pushV(b, bright[next]); pushV(c, bright[next]);
      pushV(a, bright[side]); pushV(c, bright[next]); pushV(d, bright[side]);
    }
  }
}

function makeGlowMesh(positions: number[], colorArr: number[]): THREE.Mesh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colorArr, 3));
  const mesh = new THREE.Mesh(
    geometry,
    new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      blending: THREE.AdditiveBlending,
      side: THREE.BackSide, // far wall only — near panes are culled, so no screen flood
      depthWrite: false,
      fog: true,
    }),
  );
  mesh.frustumCulled = false;
  mesh.renderOrder = -1; // draw beneath the wireframe frame
  return mesh;
}

/** Wireframe tube + outer-wall glow panes for one branch curve (the turns), grouped together. */
function buildBranchMesh(branch: THREE.CatmullRomCurve3, color: string, dir: 1 | -1): THREE.Object3D {
  const frames: PathFrame[] = [];
  for (let i = 0; i <= BRANCH_RINGS; i += 1) frames.push(sampleFrameUniform(branch, i / BRANCH_RINGS));
  const positions: number[] = [];
  buildStream(frames, positions);
  const glowPos: number[] = [];
  const glowCol: number[] = [];
  buildGlowStream(frames, glowPos, glowCol, dir);
  const group = new THREE.Group();
  group.add(makeGlowMesh(glowPos, glowCol));
  group.add(makeLineMesh(positions, color));
  return group;
}

/** Splits the trunk into forks — each branch peels off (±right) then merges back (offset eases to 0). */
function buildForks(trunk: THREE.CatmullRomCurve3, length: number): Fork[] {
  const forks: Fork[] = [];
  for (let d = FORK_FIRST; d + FORK_LENGTH < length - 80; d += FORK_SPACING) {
    const uStart = d / length;
    const uEnd = (d + FORK_LENGTH) / length;
    const left: THREE.Vector3[] = [];
    const right: THREE.Vector3[] = [];
    for (let i = 0; i < FORK_ANCHORS; i += 1) {
      const s = i / (FORK_ANCHORS - 1);
      const frame = sampleFrame(trunk, uStart + (uEnd - uStart) * s);
      // Diverge fast, hold a plateau, merge fast — a clean Y instead of a long
      // overlap. Full separation for most of the window; only the short ramps overlap.
      const bump = Math.min(smoothstep(0, 0.18, s), 1 - smoothstep(0.82, 1, s));
      const offset = FORK_OFFSET * bump;
      left.push(frame.position.clone().addScaledVector(frame.right, -offset));
      right.push(frame.position.clone().addScaledVector(frame.right, offset));
    }
    const leftCurve = new THREE.CatmullRomCurve3(left, false, 'catmullrom', 0.3);
    const rightCurve = new THREE.CatmullRomCurve3(right, false, 'catmullrom', 0.3);
    forks.push({
      uStart,
      uEnd,
      left: leftCurve,
      right: rightCurve,
      leftMesh: buildBranchMesh(leftCurve, '#5ae6ff', -1),
      rightMesh: buildBranchMesh(rightCurve, '#5ae6ff', 1),
    });
  }
  return forks;
}

/** Appends ring-loop + longitudinal wireframe segments for one stream of frames. */
function buildStream(frames: PathFrame[], positions: number[]): void {
  if (frames.length < 2) return;
  const rings = frames.map((frame) => {
    const pts: THREE.Vector3[] = [];
    for (let side = 0; side < TUNNEL_SIDES; side += 1) {
      pts.push(ringPoint(frame, (side / TUNNEL_SIDES) * Math.PI * 2, TUNNEL_RADIUS, new THREE.Vector3()));
    }
    return pts;
  });
  const push = (a: THREE.Vector3, b: THREE.Vector3) => positions.push(a.x, a.y, a.z, b.x, b.y, b.z);
  for (const ring of rings) {
    for (let side = 0; side < TUNNEL_SIDES; side += 1) push(ring[side], ring[(side + 1) % TUNNEL_SIDES]);
  }
  for (let r = 0; r < rings.length - 1; r += 1) {
    for (let side = 0; side < TUNNEL_SIDES; side += 1) push(rings[r][side], rings[r + 1][side]);
  }
}

/** A glowing double-chevron arrow floating just before a fork mouth, pointing to its branch. */
function buildForkArrow(frame: PathFrame, dir: 1 | -1): THREE.Object3D {
  const group = new THREE.Group();
  const material = new THREE.MeshBasicMaterial({ color: '#ffd166', fog: false });
  for (let c = 0; c < 2; c += 1) {
    const cone = new THREE.ConeGeometry(0.5, 1.0, 4);
    cone.rotateZ((dir * -Math.PI) / 2); // point +Y toward ±X
    const mesh = new THREE.Mesh(cone, material);
    mesh.position
      .copy(frame.position)
      .addScaledVector(frame.tangent, -10) // sit ahead of the split, toward the runner
      .addScaledVector(frame.right, dir * (2.0 + c * 1.2))
      .addScaledVector(frame.up, 2.0);
    group.add(mesh);
  }
  return group;
}

/** Glowing ceiling lamps at intervals — no real illumination (unlit on expo-gl),
 * just bright emissive dots that recede down the tunnel and fade with the fog. */
function buildLights(curve: THREE.CatmullRomCurve3, length: number, forks: Fork[]): THREE.Object3D {
  const LIGHT_SPACING = 15;
  const positions: THREE.Vector3[] = [];
  for (let d = 12; d < length - 20; d += LIGHT_SPACING) {
    const u = d / length;
    if (forks.some((f) => u >= f.uStart - 0.004 && u <= f.uEnd + 0.004)) continue;
    const frame = sampleFrame(curve, u);
    // Ceiling is the +up side of the tube (the floor, where the runner is, is -up).
    positions.push(frame.position.clone().addScaledVector(frame.up, TUNNEL_RADIUS - 0.12));
  }

  const group = new THREE.Group();
  const dummy = new THREE.Object3D();
  const addRow = (radius: number, color: string, renderOrder: number) => {
    const geometry = new THREE.SphereGeometry(radius, 10, 8);
    const mesh = new THREE.InstancedMesh(
      geometry,
      // Additive + transparent: they ADD light over the scene (a real glow) instead
      // of drawing as solid balls; depthWrite off so they never occlude the tunnel.
      new THREE.MeshBasicMaterial({
        color,
        fog: true,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
      positions.length,
    );
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = renderOrder;
    positions.forEach((p, i) => {
      dummy.position.copy(p);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  };
  addRow(0.7, '#4a3410', 2); // soft warm halo
  addRow(0.24, '#ffe4b0', 3); // bright lamp core
  return group;
}

export function buildTunnel(): TunnelPath {
  const curve = new THREE.CatmullRomCurve3(buildControlPoints(), false, 'catmullrom', 0.25);
  curve.arcLengthDivisions = 400;
  const length = curve.getLength();
  const forks = buildForks(curve, length);

  const trunkPositions: number[] = [];

  // Trunk: draw the ranges BETWEEN forks (the fork windows are covered by branch tubes).
  const ranges: [number, number][] = [];
  let cursor = 0;
  for (const fork of forks) {
    ranges.push([cursor, fork.uStart]);
    cursor = fork.uEnd;
  }
  ranges.push([cursor, 1]);
  for (const [uA, uB] of ranges) {
    const rings = Math.max(2, Math.round((uB - uA) * TUNNEL_RINGS));
    const frames: PathFrame[] = [];
    for (let i = 0; i <= rings; i += 1) frames.push(sampleFrame(curve, uA + (uB - uA) * (i / rings)));
    buildStream(frames, trunkPositions);
  }

  const trunkLines = makeLineMesh(trunkPositions, '#5ae6ff');

  const group = new THREE.Group();
  group.add(trunkLines);
  group.add(buildLights(curve, length, forks));
  // Each branch is its own toggleable mesh — loop.ts hides the one you don't pick,
  // so after the split only the path you're on is drawn (no web of overlapping lines).
  for (const fork of forks) {
    group.add(fork.leftMesh);
    group.add(fork.rightMesh);
    const mouth = sampleFrame(curve, fork.uStart);
    group.add(buildForkArrow(mouth, -1));
    group.add(buildForkArrow(mouth, 1));
  }
  group.matrixAutoUpdate = false;
  group.updateMatrix();

  return { curve, length, forks, mesh: group };
}
