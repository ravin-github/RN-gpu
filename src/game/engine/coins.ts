import * as THREE from 'three';
import type { Obstacle } from './obstacles';
import { LANES, RUN_RADIUS, laneToAngle, sampleFrame } from './tunnel';
import type { Fork } from './tunnel';

export interface Coin {
  distance: number;
  angle: number;
  collected: boolean;
  instanceIndex: number;
}

interface CoinSpec {
  distance: number;
  angle: number;
  position: THREE.Vector3;
  up: THREE.Vector3;
  tangent: THREE.Vector3;
}

export interface CoinField {
  group: THREE.Group;
  mesh: THREE.InstancedMesh;
  coins: Coin[];
  hideCollected: () => void;
  reset: () => void;
  dispose: () => void;
}

const COIN_RADIUS = 0.34;
const COIN_LIFT = 1.05;
/** Distance past an obstacle before coins may spawn. */
const AFTER_OBSTACLE = 5;
/** Distance before the next obstacle where coins stop. */
const BEFORE_OBSTACLE = 5;
const MIN_GAP_FOR_COINS = 14;
/** Coins per short row (Subway Surfers style). */
const COINS_PER_ROW = 5;
/** Spacing along the track inside one row. */
const COIN_ROW_SPACING = 2.4;

function pickCoinLane(neighbors: Obstacle[]): number | null {
  const open = LANES.filter((lane) => !isLaneBlocked(laneToAngle(lane), neighbors));
  if (open.length === 0) return null;
  open.sort((a, b) => Math.abs(a) - Math.abs(b));
  return open[0];
}

function isLaneBlocked(angle: number, obstacles: Obstacle[]): boolean {
  for (const obstacle of obstacles) {
    const lateral = Math.abs(angle - obstacle.angle) * RUN_RADIUS;
    if (lateral < obstacle.halfWidth + 0.35) return true;
  }
  return false;
}

function placeCoinSpec(
  curve: THREE.CatmullRomCurve3,
  curveLength: number,
  distance: number,
  lane: number,
  specs: CoinSpec[],
  outward: THREE.Vector3,
  position: THREE.Vector3,
) {
  const angle = laneToAngle(lane);
  const frame = sampleFrame(curve, distance / curveLength);
  outward
    .copy(frame.up)
    .multiplyScalar(-Math.cos(angle))
    .addScaledVector(frame.right, Math.sin(angle));
  const surfaceUp = outward.clone().negate();
  position.copy(frame.position).addScaledVector(outward, RUN_RADIUS - 0.15).addScaledVector(surfaceUp, COIN_LIFT);
  specs.push({
    distance,
    angle,
    position: position.clone(),
    up: surfaceUp.clone(),
    tangent: frame.tangent.clone(),
  });
}

/** One short coin row midway between each pair of obstacles. */
function buildCoinSpecs(
  curve: THREE.CatmullRomCurve3,
  curveLength: number,
  obstacles: Obstacle[],
  forks: Fork[],
): CoinSpec[] {
  const specs: CoinSpec[] = [];
  const outward = new THREE.Vector3();
  const position = new THREE.Vector3();
  const sorted = [...obstacles].sort((a, b) => a.distance - b.distance);

  for (let i = 0; i < sorted.length; i += 1) {
    const gapStart = sorted[i].distance + AFTER_OBSTACLE;
    const gapEnd =
      i + 1 < sorted.length ? sorted[i + 1].distance - BEFORE_OBSTACLE : curveLength - 40;
    if (gapEnd - gapStart < MIN_GAP_FOR_COINS) continue;

    const neighbors: Obstacle[] = [sorted[i]];
    if (i + 1 < sorted.length) neighbors.push(sorted[i + 1]);

    const lane = pickCoinLane(neighbors);
    if (lane === null) continue;

    const mid = (gapStart + gapEnd) / 2;
    const midU = mid / curveLength;
    if (forks.some((f) => midU >= f.uStart - 0.004 && midU <= f.uEnd + 0.004)) continue;
    const rowStart = mid - ((COINS_PER_ROW - 1) / 2) * COIN_ROW_SPACING;
    for (let c = 0; c < COINS_PER_ROW; c += 1) {
      placeCoinSpec(curve, curveLength, rowStart + c * COIN_ROW_SPACING, lane, specs, outward, position);
    }
  }

  return specs;
}

function writeInstanceMatrices(mesh: THREE.InstancedMesh, specs: CoinSpec[]) {
  const dummy = new THREE.Object3D();
  const lookTarget = new THREE.Vector3();
  specs.forEach((spec, index) => {
    dummy.position.copy(spec.position);
    dummy.up.copy(spec.up);
    lookTarget.copy(spec.position).add(spec.tangent);
    dummy.lookAt(lookTarget);
    dummy.rotateX(Math.PI / 2);
    dummy.updateMatrix();
    mesh.setMatrixAt(index, dummy.matrix);
  });
  mesh.instanceMatrix.needsUpdate = true;
}

export function buildCoins(
  curve: THREE.CatmullRomCurve3,
  curveLength: number,
  obstacles: Obstacle[],
  forks: Fork[],
): CoinField {
  const specs = buildCoinSpecs(curve, curveLength, obstacles, forks);

  const geometry = new THREE.CylinderGeometry(COIN_RADIUS, COIN_RADIUS, 0.08, 12);
  const material = new THREE.MeshBasicMaterial({ color: '#ffd166', fog: true });
  const mesh = new THREE.InstancedMesh(geometry, material, Math.max(specs.length, 1));
  mesh.frustumCulled = false;
  mesh.count = specs.length;

  if (specs.length > 0) writeInstanceMatrices(mesh, specs);

  const coins: Coin[] = specs.map((spec, instanceIndex) => ({
    distance: spec.distance,
    angle: spec.angle,
    collected: false,
    instanceIndex,
  }));

  const group = new THREE.Group();
  group.add(mesh);

  const zero = new THREE.Matrix4().makeScale(0, 0, 0);

  const hideCollected = () => {
    let dirty = false;
    for (const coin of coins) {
      if (!coin.collected) continue;
      mesh.setMatrixAt(coin.instanceIndex, zero);
      dirty = true;
    }
    if (dirty) mesh.instanceMatrix.needsUpdate = true;
  };

  return {
    group,
    mesh,
    coins,
    hideCollected,
    reset: () => {
      for (const coin of coins) coin.collected = false;
      writeInstanceMatrices(mesh, specs);
    },
    dispose: () => {
      geometry.dispose();
      material.dispose();
    },
  };
}

/** Pick up coins near the runner's current position on the track. */
export function collectCoins(
  runnerAngle: number,
  distance: number,
  coins: Coin[],
  cursor: number,
): { picked: number; cursor: number } {
  const PICKUP_ALONG = 1.6;
  const PICKUP_LATERAL = 0.8;
  let picked = 0;

  while (cursor < coins.length - 1 && coins[cursor].distance < distance - PICKUP_ALONG) {
    cursor += 1;
  }

  for (let i = cursor; i < coins.length; i += 1) {
    const coin = coins[i];
    if (coin.collected) continue;
    if (coin.distance > distance + PICKUP_ALONG) break;
    if (Math.abs(coin.distance - distance) > PICKUP_ALONG) continue;
    const lateral = Math.abs(runnerAngle - coin.angle) * RUN_RADIUS;
    if (lateral > PICKUP_LATERAL) continue;
    coin.collected = true;
    picked += 1;
  }

  return { picked, cursor };
}
