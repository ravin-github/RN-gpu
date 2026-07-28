import * as THREE from 'three';
import type { SharedValue } from 'react-native-reanimated';
import type { SwipeDirection, LaneDrag } from '../controls/useSwipeControl';
import { LANE_ANGLE, LANE_MAX, LANE_MIN, RUN_RADIUS, laneToAngle, sampleFrame, sampleFrameUniform } from './tunnel';
import type { Fork } from './tunnel';
import type { Obstacle } from './obstacles';
import type { CoinField } from './coins';
import type { NPCField } from './npcs';
import { collectCoins } from './coins';
import type { CharacterRig } from './character';
import { checkCollision } from './collision';

const BASE_SPEED = 18; // units/sec
const MAX_SPEED = 55; // units/sec
const RAMP_SECONDS = 90; // time to reach max speed
/** Seconds to ease into a new lane — higher = smoother lane changes. */
const LANE_SMOOTH_TIME = 0.22;
/** Follow finger while dragging; close to release smooth time to avoid a snap on lift. */
const LANE_DRAG_SMOOTH_TIME = 0.16;
/** Horizontal drag (px) to move one full lane width. */
const SLIDE_PX_PER_LANE = 52;
/** Minimum horizontal drag (px) before a lane change commits on release. */
const SWIPE_COMMIT_PX = 32;
/** Fastest lane-cross rate (radians/sec); caps how quickly chained swipes can sweep. */
const LANE_MAX_SPEED = LANE_ANGLE / 0.12;
const LANE_DRAG_MAX_SPEED = LANE_ANGLE / 0.1;
const CAMERA_BACK = 10;
const CAMERA_HEIGHT = 3.5; // above the track floor
const CAMERA_LOOK_AHEAD = 14;
const HIT_WINDOW = 2.4; // scan ahead for nearby hazards — actual hit uses HIT_DISTANCE in collision.ts

const JUMP_DURATION = 0.62; // seconds airborne
const JUMP_HEIGHT = 3.2; // peak height above the floor — clears horizontal bars
const ROLL_DURATION = 0.6; // seconds spent rolled up
/** Brushing a human: both stumble — the runner briefly slows and pitches, never a game over. */
const STUMBLE_DURATION = 0.9;
const STUMBLE_SPEED_FACTOR = 0.45;

export interface GameStateOptions {
  curve: THREE.CatmullRomCurve3;
  curveLength: number;
  forks: Fork[];
  obstacles: Obstacle[];
  coins: CoinField;
  npcs: NPCField;
  character: CharacterRig;
  camera: THREE.PerspectiveCamera;
  scoreSV: SharedValue<number>;
  coinsSV: SharedValue<number>;
  speedSV: SharedValue<number>;
  onGameOver: () => void;
  onCoinCollect?: () => void;
}

/** Critically-damped spring toward `target` — smooth at any frame rate, no snap at the end. */
function smoothDamp(
  current: number,
  target: number,
  velocity: number,
  smoothTime: number,
  maxSpeed: number,
  dt: number,
): { value: number; velocity: number } {
  const time = Math.max(0.0001, smoothTime);
  const omega = 2 / time;
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  let change = current - target;
  const maxChange = maxSpeed * time;
  change = Math.sign(change) * Math.min(Math.abs(change), maxChange);
  const temp = (velocity + omega * change) * dt;
  let nextVelocity = (velocity - omega * temp) * exp;
  let value = target + (change + temp) * exp;
  if ((target - current > 0) === (value > target)) {
    value = target;
    nextVelocity = 0;
  }
  return { value, velocity: nextVelocity };
}

/** Mutable per-run game state and the per-frame update step. */
export class GameState {
  distance = 0;
  alive = true;

  private elapsed = 0;
  private lane = 0; // nearest committed lane index
  private targetLane = 0; // float lane target — smoothed into `angle`
  private angle = 0; // runner's position on the floor arc, radians off bottom-centre
  private angleVelocity = 0;
  private dragStartTargetLane = 0;
  private wasDragging = false;
  private leanSmoothed = 0;
  private jumpTime = JUMP_DURATION; // >= JUMP_DURATION means grounded
  private rollTime = ROLL_DURATION; // >= ROLL_DURATION means upright
  private stumbleTime = STUMBLE_DURATION; // >= STUMBLE_DURATION means recovered
  private obstacleCursor = 0;
  private coinCursor = 0;
  private lastScore = -1;
  private activeFork: Fork | null = null; // fork the runner is currently inside
  private forkChoice: 'left' | 'right' = 'left'; // branch committed on entering activeFork
  private readonly committedForks = new Set<Fork>(); // forks whose branch is locked in

  private readonly outward = new THREE.Vector3();
  private readonly surfaceUp = new THREE.Vector3();
  private readonly lookTarget = new THREE.Vector3();

  constructor(private options: GameStateOptions) {
    this.angle = laneToAngle(0);
    // Start with a single branch shown per fork (no overlapping web on the first frames).
    for (const fork of options.forks) {
      fork.leftMesh.visible = false;
      fork.rightMesh.visible = true;
    }
  }

  reset() {
    this.distance = 0;
    this.elapsed = 0;
    this.alive = true;
    this.lane = 0;
    this.targetLane = 0;
    this.angle = laneToAngle(0);
    this.angleVelocity = 0;
    this.dragStartTargetLane = 0;
    this.wasDragging = false;
    this.leanSmoothed = 0;
    this.jumpTime = JUMP_DURATION;
    this.rollTime = ROLL_DURATION;
    this.stumbleTime = STUMBLE_DURATION;
    this.obstacleCursor = 0;
    this.coinCursor = 0;
    this.lastScore = -1;
    this.activeFork = null;
    // Reset every fork to a single visible branch; the preview corrects it per-frame.
    this.committedForks.clear();
    for (const fork of this.options.forks) {
      fork.leftMesh.visible = false;
      fork.rightMesh.visible = true;
    }
    this.options.scoreSV.value = 0;
    this.options.coinsSV.value = 0;
    this.options.speedSV.value = 0;
    this.options.coins.reset();
    this.options.character.reset();
    this.options.npcs.reset();
  }

  /** Advances the simulation by `dt` seconds, consuming (and clearing) queued swipes. */
  update(dt: number, swipes: SwipeDirection[], drag: LaneDrag) {
    const actions = swipes.splice(0, swipes.length);
    if (!this.alive) return;
    const { curve, curveLength, obstacles, coins, character, camera, scoreSV, coinsSV, speedSV, onGameOver, onCoinCollect } =
      this.options;

    for (const action of actions) {
      const grounded = this.jumpTime >= JUMP_DURATION;
      const upright = this.rollTime >= ROLL_DURATION;
      if (action === 'left') {
        this.targetLane = Math.max(Math.round(this.targetLane) - 1, LANE_MIN);
        this.lane = Math.round(this.targetLane);
      } else if (action === 'right') {
        this.targetLane = Math.min(Math.round(this.targetLane) + 1, LANE_MAX);
        this.lane = Math.round(this.targetLane);
      } else if (action === 'up' && grounded && upright) this.jumpTime = 0;
      else if (action === 'down' && upright) {
        this.jumpTime = JUMP_DURATION; // swiping down mid-air slams straight into a roll
        this.rollTime = 0;
      }
    }

    if (drag.active) {
      if (!this.wasDragging) this.dragStartTargetLane = this.targetLane;
      this.targetLane = THREE.MathUtils.clamp(
        this.dragStartTargetLane + drag.dx / SLIDE_PX_PER_LANE,
        LANE_MIN,
        LANE_MAX,
      );
    } else if (this.wasDragging) {
      if (Math.abs(drag.dx) >= SWIPE_COMMIT_PX) {
        const signedDelta = drag.dx > 0 ? 1 : -1;
        this.targetLane = THREE.MathUtils.clamp(
          Math.round(this.dragStartTargetLane) + signedDelta,
          LANE_MIN,
          LANE_MAX,
        );
      } else {
        this.targetLane = THREE.MathUtils.clamp(Math.round(this.dragStartTargetLane), LANE_MIN, LANE_MAX);
      }
      this.lane = Math.round(this.targetLane);
    }
    this.wasDragging = drag.active;

    this.elapsed += dt;
    if (this.jumpTime < JUMP_DURATION) this.jumpTime = Math.min(this.jumpTime + dt, JUMP_DURATION);
    if (this.rollTime < ROLL_DURATION) this.rollTime = Math.min(this.rollTime + dt, ROLL_DURATION);
    if (this.stumbleTime < STUMBLE_DURATION) this.stumbleTime = Math.min(this.stumbleTime + dt, STUMBLE_DURATION);
    const jumpT = this.jumpTime / JUMP_DURATION;
    const jumpHeight = jumpT < 1 ? JUMP_HEIGHT * 4 * jumpT * (1 - jumpT) : 0;
    const rolling = this.rollTime < ROLL_DURATION;
    const airborne = this.jumpTime < JUMP_DURATION;

    const rampT = Math.min(this.elapsed / RAMP_SECONDS, 1);
    // A stumble knocks the pace down, easing back to full over its duration.
    const stumble01 = 1 - this.stumbleTime / STUMBLE_DURATION;
    const stumbleFactor = STUMBLE_SPEED_FACTOR + (1 - STUMBLE_SPEED_FACTOR) * (1 - stumble01);
    const speed = (BASE_SPEED + rampT * (MAX_SPEED - BASE_SPEED)) * stumbleFactor;
    speedSV.value = rampT;
    this.distance = Math.min(this.distance + speed * dt, curveLength - 1);

    const dragging = drag.active;
    const targetAngle = laneToAngle(this.targetLane);
    const damped = smoothDamp(
      this.angle,
      targetAngle,
      this.angleVelocity,
      dragging ? LANE_DRAG_SMOOTH_TIME : LANE_SMOOTH_TIME,
      dragging ? LANE_DRAG_MAX_SPEED : LANE_MAX_SPEED,
      dt,
    );
    this.angle = damped.value;
    this.angleVelocity = damped.velocity;

    // Place the runner on the tunnel floor, feet down, facing along the path.
    // Inside a fork, follow the committed branch curve; otherwise the trunk.
    const u = this.distance / curveLength;
    this.updateForkVisibility(u);
    const frame = this.sampleActivePath(u);
    this.outward
      .copy(frame.up)
      .multiplyScalar(-Math.cos(this.angle))
      .addScaledVector(frame.right, Math.sin(this.angle));
    this.surfaceUp.copy(this.outward).negate();
    character.group.position
      .copy(frame.position)
      .addScaledVector(this.outward, RUN_RADIUS)
      .addScaledVector(this.surfaceUp, jumpHeight);
    character.group.up.copy(this.surfaceUp);
    this.lookTarget.copy(character.group.position).addScaledVector(frame.tangent, 5);
    character.group.lookAt(this.lookTarget);
    const targetLean = THREE.MathUtils.clamp((targetAngle - this.angle) / LANE_ANGLE, -1, 1);
    this.leanSmoothed += (targetLean - this.leanSmoothed) * Math.min(1, dt * 8);
    character.animate(
      dt,
      this.leanSmoothed,
      jumpHeight / JUMP_HEIGHT,
      rolling ? 1 - this.rollTime / ROLL_DURATION : 0,
      stumble01,
    );

    // Bystanders: brushing a human topples them and costs the runner a stumble;
    // crossed dogs give chase behind the runner for a few meters.
    if (this.options.npcs.update(dt, this.distance, this.angle).stumbled) {
      this.stumbleTime = 0;
    }

    // Chase camera: stay on the track behind the runner instead of near the tube centre.
    camera.position
      .copy(character.group.position)
      .addScaledVector(frame.tangent, -CAMERA_BACK)
      .addScaledVector(this.surfaceUp, CAMERA_HEIGHT);
    camera.up.copy(this.surfaceUp);
    this.lookTarget.copy(character.group.position).addScaledVector(frame.tangent, CAMERA_LOOK_AHEAD);
    camera.lookAt(this.lookTarget);

    const { picked, cursor } = collectCoins(this.angle, this.distance, coins.coins, this.coinCursor);
    this.coinCursor = cursor;
    if (picked > 0) {
      coinsSV.value += picked;
      coins.hideCollected();
      onCoinCollect?.();
    }

    while (
      this.obstacleCursor < obstacles.length - 1 &&
      obstacles[this.obstacleCursor].distance < this.distance - HIT_WINDOW
    ) {
      this.obstacleCursor += 1;
    }
    const nearby = obstacles
      .slice(this.obstacleCursor, this.obstacleCursor + 2)
      .filter((obstacle) => Math.abs(obstacle.distance - this.distance) <= HIT_WINDOW);
    if (checkCollision(this.angle, airborne, rolling, nearby, this.distance)) {
      this.alive = false;
      onGameOver();
      return;
    }

    if (this.distance >= curveLength - 1) {
      this.alive = false;
      onGameOver();
      return;
    }

    const score = Math.floor(this.distance);
    if (score !== this.lastScore) {
      this.lastScore = score;
      scoreSV.value = score;
    }
  }

  /**
   * Only ever one branch tube is drawn — no overlapping "web". For a fork not yet
   * entered, the visible branch tracks the current steer, so steering left/right
   * just makes the tunnel ahead turn that way. Entering the fork locks the choice.
   */
  private updateForkVisibility(u: number): void {
    const side: 'left' | 'right' = this.targetLane < 0 ? 'left' : 'right';
    const { forks, curveLength } = this.options;
    for (const fork of forks) {
      // Draw-call culling: branch tubes far beyond the fog (or well behind the
      // runner) aren't drawn at all — with many forks on the track, keeping them
      // all live was measurable per-frame overhead on expo-gl.
      const startDistance = fork.uStart * curveLength;
      const endDistance = fork.uEnd * curveLength;
      if (startDistance - this.distance > 160 || this.distance - endDistance > 25) {
        fork.leftMesh.visible = false;
        fork.rightMesh.visible = false;
        continue;
      }
      if (this.committedForks.has(fork) || u >= fork.uStart) continue;
      fork.leftMesh.visible = side === 'left';
      fork.rightMesh.visible = side === 'right';
    }
  }

  /**
   * Returns the path frame at `u`. Inside a fork we commit to the steered branch on
   * entry and follow that branch curve; its ends meet the trunk exactly, so it is
   * seamless.
   */
  private sampleActivePath(u: number): ReturnType<typeof sampleFrame> {
    const { curve, forks } = this.options;
    const fork = forks.find((f) => u >= f.uStart && u <= f.uEnd) ?? null;
    if (!fork) {
      this.activeFork = null;
      return sampleFrame(curve, u);
    }
    if (this.activeFork !== fork) {
      this.activeFork = fork;
      this.forkChoice = this.targetLane < 0 ? 'left' : 'right';
      this.committedForks.add(fork);
      fork.leftMesh.visible = this.forkChoice === 'left';
      fork.rightMesh.visible = this.forkChoice === 'right';
    }
    const t = (u - fork.uStart) / (fork.uEnd - fork.uStart);
    return sampleFrameUniform(this.forkChoice === 'left' ? fork.left : fork.right, t);
  }
}
