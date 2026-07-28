import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { LANES, RUN_RADIUS, laneToAngle, sampleFrame } from './tunnel';
import type { Fork } from './tunnel';

/** What the runner must do to survive this obstacle. */
export type ObstacleKind =
  | 'log' // fallen tree trunk, low — jump over it
  | 'firepit' // glowing flames, low — jump over it
  | 'hurdle' // striped road barrier at head height — jump over or roll under
  | 'pipe' // overhead steel beam — roll under it (cannot jump)
  | 'crate' // stacked crates, full-height — change lane
  | 'boulder' // big rock, full-height — change lane
  | 'water'; // river band — decorative, pass straight through

export interface Obstacle {
  distance: number;
  /** Radians from bottom-centre of the tunnel — same coordinate the runner steers in. */
  angle: number;
  kind: ObstacleKind;
  /** Lateral half-extent along the floor arc, in world units. */
  halfWidth: number;
}

export interface ObstacleField {
  group: THREE.Group;
  obstacles: Obstacle[];
  /** Per-frame water shimmer — cheap material-uniform pulses, no matrix rewrites. */
  update: (elapsed: number) => void;
  dispose: () => void;
}

const MIN_GAP = 18;
const MAX_GAP = 34;
const SAFE_START = 140; // ~7s runway at base speed before the first obstacle
const END_MARGIN = 30;
const EASED_IN_COUNT = 3; // first few are always jumpable logs in side lanes

const LOG_RADIUS = 0.55;
const LOG_LENGTH = 3.2;
const FIREPIT_RADIUS = 1.15;
const HURDLE_WIDTH = 3.0;
const HURDLE_CLEARANCE = 1.5; // plank centre height above the floor — roll under it
const PIPE_WIDTH = 3.2;
const PIPE_HEIGHT = 1.7; // beam centre height — roll under it
const PIPE_RADIUS = 0.28;
const CRATE_SIZE = 1.5;
const BOULDER_RADIUS = 1.15;

const WATER_PROBABILITY = 0.16;
/** Visual band length along the track. */
const WATER_BAND_LENGTH = 4.2;
/** Extra clear track before/after a river so the scene stays readable. */
const WATER_RUNUP = 10;
const WATER_LANDING = 12;
/** Wide enough to cover every lane's arc-distance from angle 0. */
const WATER_HALF_WIDTH = Math.PI * RUN_RADIUS;

const KIND_HALF_WIDTH: Record<Exclude<ObstacleKind, 'water'>, number> = {
  log: LOG_LENGTH / 2,
  firepit: FIREPIT_RADIUS,
  hurdle: HURDLE_WIDTH / 2,
  pipe: PIPE_WIDTH / 2,
  crate: CRATE_SIZE + 0.05,
  boulder: BOULDER_RADIUS + 0.1,
};

/** Weighted random pick across the solid hazards, biased toward easy jumps. */
function pickSolidKind(index: number): Exclude<ObstacleKind, 'water'> {
  if (index < EASED_IN_COUNT) return 'log';
  const r = Math.random();
  if (r < 0.2) return 'log';
  if (r < 0.34) return 'firepit';
  if (r < 0.52) return 'hurdle';
  if (r < 0.68) return 'pipe';
  if (r < 0.84) return 'crate';
  return 'boulder';
}

interface ObstacleSpec {
  distance: number;
  angle: number;
  kind: ObstacleKind;
  halfWidth: number;
  position: THREE.Vector3;
  up: THREE.Vector3;
  tangent: THREE.Vector3;
}

function inFork(u: number, forks: Fork[]): boolean {
  // Skip a little before/after the split too, so nothing sits in the merge zone.
  return forks.some((f) => u >= f.uStart - 0.004 && u <= f.uEnd + 0.004);
}

function buildSpecs(curve: THREE.CatmullRomCurve3, curveLength: number, forks: Fork[]): ObstacleSpec[] {
  const specs: ObstacleSpec[] = [];
  const outward = new THREE.Vector3();
  const position = new THREE.Vector3();
  const up = new THREE.Vector3();

  let distance = SAFE_START;
  let index = 0;
  while (distance < curveLength - END_MARGIN) {
    if (inFork(distance / curveLength, forks)) {
      distance += MIN_GAP;
      continue;
    }
    const wantWater = index >= EASED_IN_COUNT && Math.random() < WATER_PROBABILITY;

    if (wantWater) {
      distance += WATER_RUNUP;
      if (distance >= curveLength - END_MARGIN) break;
      const frame = sampleFrame(curve, distance / curveLength);
      specs.push({
        distance,
        angle: 0,
        kind: 'water',
        halfWidth: WATER_HALF_WIDTH,
        position: frame.position.clone(),
        up: frame.up.clone(),
        tangent: frame.tangent.clone(),
      });
      distance += WATER_LANDING + MIN_GAP + Math.random() * (MAX_GAP - MIN_GAP);
      index += 1;
      continue;
    }

    const lane = LANES[Math.floor(Math.random() * LANES.length)];
    const angle = laneToAngle(lane);
    const kind = pickSolidKind(index);

    const frame = sampleFrame(curve, distance / curveLength);
    outward
      .copy(frame.up)
      .multiplyScalar(-Math.cos(angle))
      .addScaledVector(frame.right, Math.sin(angle));

    // All floor obstacles sit with their local origin ON the floor (geometry built y-up).
    position.copy(frame.position).addScaledVector(outward, RUN_RADIUS);
    up.copy(outward).negate();
    specs.push({
      distance,
      angle,
      kind,
      halfWidth: KIND_HALF_WIDTH[kind],
      position: position.clone(),
      up: up.clone(),
      tangent: frame.tangent.clone(),
    });

    distance += MIN_GAP + Math.random() * (MAX_GAP - MIN_GAP);
    index += 1;
  }

  return specs;
}

/** Bakes a flat colour into the vertices so one material can draw a multi-part object. */
function paint(geometry: THREE.BufferGeometry, hex: string): THREE.BufferGeometry {
  const color = new THREE.Color(hex);
  const count = geometry.attributes.position.count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) {
    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

/**
 * Fakes top-lit shading by ramping vertex colour low→high along local Y. The GL
 * path renders MeshBasic (unlit), so without this a rounded mesh reads as a flat
 * silhouette. Call AFTER the geometry's final rotate/translate.
 */
function paintGradient(geometry: THREE.BufferGeometry, lowHex: string, highHex: string): THREE.BufferGeometry {
  geometry.computeBoundingBox();
  const box = geometry.boundingBox!;
  const span = Math.max(1e-4, box.max.y - box.min.y);
  const low = new THREE.Color(lowHex);
  const high = new THREE.Color(highHex);
  const scratch = new THREE.Color();
  const pos = geometry.attributes.position;
  const colors = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i += 1) {
    const t = (pos.getY(i) - box.min.y) / span;
    scratch.copy(low).lerp(high, t);
    colors[i * 3] = scratch.r;
    colors[i * 3 + 1] = scratch.g;
    colors[i * 3 + 2] = scratch.b;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(parts);
  if (!merged) throw new Error('[obstacles] failed to merge geometry');
  for (const part of parts) part.dispose();
  return merged;
}

/** Fallen tree trunk lying across the lane — bark, pale end-grain caps, one branch stub. */
function buildLogGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  const trunk = new THREE.CylinderGeometry(LOG_RADIUS, LOG_RADIUS, LOG_LENGTH, 9);
  trunk.rotateZ(Math.PI / 2);
  trunk.translate(0, LOG_RADIUS, 0);
  parts.push(paint(trunk, '#6f4520'));

  for (const side of [-1, 1]) {
    const cap = new THREE.CylinderGeometry(LOG_RADIUS * 0.8, LOG_RADIUS * 0.8, 0.1, 9);
    cap.rotateZ(Math.PI / 2);
    cap.translate(side * (LOG_LENGTH / 2), LOG_RADIUS, 0);
    parts.push(paint(cap, '#d9a460'));
  }

  const stub = new THREE.CylinderGeometry(0.13, 0.18, 0.6, 6);
  stub.rotateX(-0.35);
  stub.translate(0.7, LOG_RADIUS + 0.4, 0);
  parts.push(paint(stub, '#7d5226'));

  return merge(parts);
}

/** Charred stone ring with glowing embers and a cluster of flames — jump it. */
function buildFirepitGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  const base = new THREE.CylinderGeometry(FIREPIT_RADIUS, FIREPIT_RADIUS * 1.1, 0.36, 14);
  base.translate(0, 0.18, 0);
  parts.push(paintGradient(base, '#241f1b', '#4c443b'));

  const embers = new THREE.CylinderGeometry(FIREPIT_RADIUS * 0.68, FIREPIT_RADIUS * 0.68, 0.06, 14);
  embers.translate(0, 0.38, 0);
  parts.push(paint(embers, '#ff7518'));

  const flameSpots: [number, number][] = [
    [-0.42, 0.18],
    [0.36, -0.16],
    [0.02, 0.4],
    [0.18, -0.34],
  ];
  for (const [fx, fz] of flameSpots) {
    const h = 0.8 + Math.random() * 0.55;
    const flame = new THREE.ConeGeometry(0.3, h, 7);
    flame.translate(fx, 0.4 + h / 2, fz);
    parts.push(paintGradient(flame, '#ff3d00', '#ffe23a'));
  }

  return merge(parts);
}

/** Road-works hurdle — two wooden posts holding a red/white striped plank. */
function buildHurdleGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const postX = HURDLE_WIDTH / 2 - 0.12;

  for (const side of [-1, 1]) {
    const post = new THREE.BoxGeometry(0.16, HURDLE_CLEARANCE, 0.16);
    post.translate(side * postX, HURDLE_CLEARANCE / 2, 0);
    parts.push(paint(post, '#5c4033'));

    const foot = new THREE.BoxGeometry(0.42, 0.1, 0.42);
    foot.translate(side * postX, 0.05, 0);
    parts.push(paint(foot, '#4a3327'));
  }

  const stripeWidth = HURDLE_WIDTH / 3;
  const stripeColors = ['#e63946', '#f1faee', '#e63946'];
  stripeColors.forEach((color, i) => {
    const stripe = new THREE.BoxGeometry(stripeWidth, 0.42, 0.18);
    stripe.translate((i - 1) * stripeWidth, HURDLE_CLEARANCE, 0);
    parts.push(paint(stripe, color));
  });

  return merge(parts);
}

/** Overhead steel beam with yellow hazard collars and hanging brackets — roll under it. */
function buildPipeGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  const pipe = new THREE.CylinderGeometry(PIPE_RADIUS, PIPE_RADIUS, PIPE_WIDTH, 10);
  pipe.rotateZ(Math.PI / 2);
  pipe.translate(0, PIPE_HEIGHT, 0);
  parts.push(paintGradient(pipe, '#5b636b', '#b7c0c8'));

  for (const cx of [-PIPE_WIDTH * 0.26, PIPE_WIDTH * 0.26]) {
    const collar = new THREE.CylinderGeometry(PIPE_RADIUS * 1.2, PIPE_RADIUS * 1.2, 0.3, 10);
    collar.rotateZ(Math.PI / 2);
    collar.translate(cx, PIPE_HEIGHT, 0);
    parts.push(paint(collar, '#ffcf33'));
  }

  for (const side of [-1, 1]) {
    const bracket = new THREE.BoxGeometry(0.14, 0.9, 0.14);
    bracket.translate(side * (PIPE_WIDTH / 2 - 0.25), PIPE_HEIGHT + 0.45, 0);
    parts.push(paint(bracket, '#4b5157'));
  }

  return merge(parts);
}

/** One wooden crate — panel body with darker frame beams along all 12 edges. */
function cratePart(parts: THREE.BufferGeometry[], size: number, x: number, y: number, rotY: number) {
  const local: THREE.BufferGeometry[] = [];
  const h = size / 2;
  const t = 0.12;

  const body = new THREE.BoxGeometry(size - t, size - t, size - t);
  local.push(paint(body, '#b07b3f'));

  const edge = (w: number, eh: number, d: number, ex: number, ey: number, ez: number) => {
    const beam = new THREE.BoxGeometry(w, eh, d);
    beam.translate(ex, ey, ez);
    local.push(paint(beam, '#77502a'));
  };
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) edge(t, size, t, sx * h, 0, sz * h);
  for (const sy of [-1, 1]) for (const sz of [-1, 1]) edge(size, t, t, 0, sy * h, sz * h);
  for (const sy of [-1, 1]) for (const sx of [-1, 1]) edge(t, t, size, sx * h, sy * h, 0);

  for (const geometry of local) {
    geometry.rotateY(rotY);
    geometry.translate(x, y, 0);
    parts.push(geometry);
  }
}

/** Two crates side by side with a third stacked on top — a full-height wall. */
function buildCrateGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const half = CRATE_SIZE / 2;
  cratePart(parts, CRATE_SIZE, -half - 0.03, half, 0.06);
  cratePart(parts, CRATE_SIZE, half + 0.03, half, -0.04);
  cratePart(parts, CRATE_SIZE * 0.96, 0, CRATE_SIZE + (CRATE_SIZE * 0.96) / 2 + 0.02, 0.45);
  return merge(parts);
}

/** Irregular shaded rock, full-height — change lane to avoid it. */
function buildBoulderGeometry(): THREE.BufferGeometry {
  const rock = new THREE.IcosahedronGeometry(BOULDER_RADIUS, 1);
  // Jitter vertices so it reads as a rough rock, not a faceted ball.
  const pos = rock.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i += 1) {
    const jitter = 0.86 + Math.random() * 0.28;
    pos.setXYZ(i, pos.getX(i) * jitter, pos.getY(i) * jitter, pos.getZ(i) * jitter);
  }
  pos.needsUpdate = true;
  rock.scale(1.1, 0.95, 1.05);
  rock.computeVertexNormals();
  rock.translate(0, BOULDER_RADIUS * 0.9, 0);
  return paintGradient(rock, '#3f3b37', '#8b857c');
}

function addInstances(
  group: THREE.Group,
  specs: ObstacleSpec[],
  kind: ObstacleKind,
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
): void {
  const filtered = specs.filter((spec) => spec.kind === kind);
  if (filtered.length === 0) {
    geometry.dispose();
    return;
  }

  const mesh = new THREE.InstancedMesh(geometry, material, filtered.length);
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;

  const dummy = new THREE.Object3D();
  const lookTarget = new THREE.Vector3();
  filtered.forEach((spec, index) => {
    dummy.position.copy(spec.position);
    dummy.up.copy(spec.up);
    lookTarget.copy(spec.position).add(spec.tangent);
    dummy.lookAt(lookTarget);
    dummy.updateMatrix();
    mesh.setMatrixAt(index, dummy.matrix);
  });
  mesh.instanceMatrix.needsUpdate = true;
  group.add(mesh);
}

/** Radians of tube arc the river covers, centred on the floor (bottom). Kept to the
 * lower hemisphere so the band never sits between the chase camera and the path. */
const WATER_ARC = THREE.MathUtils.degToRad(88);
const WATER_ARC_SEGMENTS = 10;

/**
 * A curved strip hugging the lower tunnel wall, built in a local frame where
 * X=right, Y=up, Z=along-track. Instanced per river via makeBasis, so it lies on
 * the floor and — crucially — is OPAQUE and only on the lower arc, so the camera
 * never passes through a full translucent shell (the old stutter).
 */
function buildWaterStripGeometry(radius: number, length: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const indices: number[] = [];
  const zHalf = length / 2;
  for (let i = 0; i <= WATER_ARC_SEGMENTS; i += 1) {
    const a = -WATER_ARC + 2 * WATER_ARC * (i / WATER_ARC_SEGMENTS);
    const x = Math.sin(a) * radius;
    const y = -Math.cos(a) * radius; // bottom of the tube is -up
    positions.push(x, y, -zHalf, x, y, zHalf);
  }
  for (let i = 0; i < WATER_ARC_SEGMENTS; i += 1) {
    const b = i * 2;
    // Wound so the FRONT face points up into the tube — the material is
    // FrontSide-only (DoubleSide rasterized the band twice and caused the
    // river-crossing lag), so this orientation is what makes it visible.
    indices.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function addWaterStrip(
  group: THREE.Group,
  specs: ObstacleSpec[],
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
): void {
  if (specs.length === 0) {
    geometry.dispose();
    return;
  }
  const mesh = new THREE.InstancedMesh(geometry, material, specs.length);
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;

  const matrix = new THREE.Matrix4();
  const right = new THREE.Vector3();
  specs.forEach((spec, index) => {
    right.crossVectors(spec.tangent, spec.up).normalize();
    matrix.makeBasis(right, spec.up, spec.tangent);
    matrix.setPosition(spec.position);
    mesh.setMatrixAt(index, matrix);
  });
  mesh.instanceMatrix.needsUpdate = true;
  group.add(mesh);
}

// One InstancedMesh draw call per solid kind, two more for the water band + foam.
export function buildObstacles(curve: THREE.CatmullRomCurve3, curveLength: number, forks: Fork[]): ObstacleField {
  const specs = buildSpecs(curve, curveLength, forks);
  // Water is decorative only — it renders as a band but never triggers a game
  // over, so it is excluded from the collision list the game loop scans.
  const obstacles: Obstacle[] = specs
    .filter((spec) => spec.kind !== 'water')
    .map(({ distance, angle, kind, halfWidth }) => ({ distance, angle, kind, halfWidth }));

  const solidMaterial = new THREE.MeshBasicMaterial({ vertexColors: true, fog: true });

  const group = new THREE.Group();
  group.matrixAutoUpdate = false;
  group.updateMatrix();

  const builders: Record<Exclude<ObstacleKind, 'water'>, () => THREE.BufferGeometry> = {
    log: buildLogGeometry,
    firepit: buildFirepitGeometry,
    hurdle: buildHurdleGeometry,
    pipe: buildPipeGeometry,
    crate: buildCrateGeometry,
    boulder: buildBoulderGeometry,
  };
  for (const kind of Object.keys(builders) as Exclude<ObstacleKind, 'water'>[]) {
    addInstances(group, specs, kind, builders[kind](), solidMaterial);
  }

  // River: an OPAQUE curved strip on the lower tube arc — see buildWaterStripGeometry.
  // Opaque (no alpha blending) and lower-arc-only (never wraps the camera), which is
  // what killed the crossing stutter of the old translucent full shell. A thin foam
  // strip sits just above the water for a readable edge. Shimmer is a cheap colour
  // pulse on the opaque material — no per-frame geometry or blend cost.
  // FrontSide only — the strip is always viewed from inside the tube, and
  // DoubleSide rasterized the whole band twice (the river-crossing lag).
  const waterMaterial = new THREE.MeshBasicMaterial({ color: '#2f9dd8', side: THREE.FrontSide, fog: true });
  const foamMaterial = new THREE.MeshBasicMaterial({ color: '#bfe9ff', side: THREE.FrontSide, fog: true });

  const waterSpecs = specs.filter((spec) => spec.kind === 'water');
  addWaterStrip(group, waterSpecs, buildWaterStripGeometry(RUN_RADIUS - 0.06, WATER_BAND_LENGTH), waterMaterial);
  addWaterStrip(group, waterSpecs, buildWaterStripGeometry(RUN_RADIUS - 0.02, 0.28), foamMaterial);

  const waterLow = new THREE.Color('#2680b8');
  const waterHigh = new THREE.Color('#54c0f0');
  const update = (elapsed: number) => {
    if (waterSpecs.length === 0) return;
    waterMaterial.color.copy(waterLow).lerp(waterHigh, 0.5 + 0.5 * Math.sin(elapsed * 2.4));
  };

  const dispose = () => {
    solidMaterial.dispose();
    waterMaterial.dispose();
    foamMaterial.dispose();
  };

  return { group, obstacles, update, dispose };
}
