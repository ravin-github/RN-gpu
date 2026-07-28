import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { LANES, RUN_RADIUS, laneToAngle, sampleFrame } from './tunnel';
import type { Fork } from './tunnel';
import type { Obstacle } from './obstacles';
import { makeMatcapTexture } from './character';

/** Per-frame result — the loop reacts to these (runner stumble). */
export interface NPCEvents {
  stumbled: boolean;
}

export interface NPCField {
  group: THREE.Group;
  /** Steps topple/chase animations; returns events for the game loop. */
  update: (dt: number, runnerDistance: number, runnerAngle: number) => NPCEvents;
  reset: () => void;
  dispose: () => void;
}

// Placement along the track (world units).
const HUMAN_START = 60;
const HUMAN_SPACING_MIN = 45;
const HUMAN_SPACING_MAX = 85;
const DOG_START = 95;
const DOG_SPACING_MIN = 120;
const DOG_SPACING_MAX = 200;
const END_MARGIN = 40;
const OBSTACLE_CLEARANCE = 7; // don't stand an NPC inside/next to an obstacle

// Contact = stumble (both parties), never a game over.
const RUNNER_HALF_WIDTH = 0.45;
const HUMAN_HALF_WIDTH = 0.5;
const HIT_ALONG = 0.9; // along-track window for a touch

const TOPPLE_SECONDS = 0.65;
// Draw-call culling: fog fully hides anything past ~80 units, so NPCs outside
// this window are set invisible — on expo-gl every draw call crosses the JS
// bridge, and drawing the whole track's crowd each frame is what caused the
// constant jitter (worse at speed, when each hitch covers more ground).
const VIS_AHEAD = 90;
const VIS_BEHIND = 20;

// Dog chase behaviour.
const DOG_TRIGGER_LATERAL = 3.0; // crossing this close wakes the dog
const DOG_CHASE_METERS = 28; // it follows for a few meters, then gives up
const DOG_FOLLOW_BEHIND = 5.5; // how far behind the runner it runs
const DOG_ANGLE_CHASE_RATE = 5; // rad/s-ish lerp toward the runner's lane

interface HumanNPC {
  kind: 'human';
  distance: number;
  angle: number;
  group: THREE.Group;
  basePosition: THREE.Vector3;
  baseQuaternion: THREE.Quaternion;
  up: THREE.Vector3;
  toppled: boolean;
  fallT: number;
  bobPhase: number;
}

interface DogNPC {
  kind: 'dog';
  distance: number;
  /** Spawn distance — `distance` tracks the dog while it chases. */
  baseDistance: number;
  angle: number;
  group: THREE.Group;
  basePosition: THREE.Vector3;
  baseQuaternion: THREE.Quaternion;
  legs: THREE.Object3D[];
  tail: THREE.Object3D;
  state: 'waiting' | 'chasing' | 'done';
  chaseStart: number;
  chaseAngle: number;
  runPhase: number;
}

type NPC = HumanNPC | DogNPC;

function shortestArcDistance(a: number, b: number): number {
  const diff = Math.abs(a - b) % (Math.PI * 2);
  return diff > Math.PI ? Math.PI * 2 - diff : diff;
}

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

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const merged = mergeGeometries(parts);
  if (!merged) throw new Error('[npcs] failed to merge geometry');
  for (const part of parts) part.dispose();
  return merged;
}

interface HumanPalette {
  skin: string;
  top: string;
  bottom: string;
  hair: string;
  shoes: string;
}

/**
 * Standing human, feet at origin, facing +Z, ~1.75 (male) / ~1.65 (female) tall.
 * Rounded primitives + baked albedo; the shared matcap material supplies the
 * "real" 3D shading (same technique as the soldier — expo-gl has no lights).
 */
function buildHumanGeometry(female: boolean, p: HumanPalette): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const s = female ? 0.94 : 1; // overall scale for the female build

  // Legs / skirt.
  if (female) {
    const skirt = new THREE.CylinderGeometry(0.16, 0.3, 0.52, 10);
    skirt.translate(0, 0.62, 0);
    parts.push(paint(skirt, p.bottom));
    for (const side of [-1, 1]) {
      const shin = new THREE.CylinderGeometry(0.055, 0.05, 0.4, 8);
      shin.translate(side * 0.09, 0.2, 0);
      parts.push(paint(shin, p.skin));
    }
  } else {
    for (const side of [-1, 1]) {
      const leg = new THREE.CylinderGeometry(0.085, 0.07, 0.82, 8);
      leg.translate(side * 0.11, 0.41, 0);
      parts.push(paint(leg, p.bottom));
    }
  }
  for (const side of [-1, 1]) {
    const shoe = new THREE.BoxGeometry(0.14, 0.09, 0.26);
    shoe.translate(side * (female ? 0.09 : 0.11), 0.045, 0.04);
    parts.push(paint(shoe, p.shoes));
  }

  // Torso — slightly tapered so shoulders read.
  const torsoTop = female ? 0.17 : 0.21;
  const torsoBottom = female ? 0.14 : 0.17;
  const torso = new THREE.CylinderGeometry(torsoTop, torsoBottom, 0.55 * s, 10);
  torso.translate(0, (0.82 + 0.275) * s, 0);
  parts.push(paint(torso, p.top));

  // Arms, hanging with a small outward tilt; hands in skin tone.
  for (const side of [-1, 1]) {
    const arm = new THREE.CylinderGeometry(0.055, 0.05, 0.52 * s, 8);
    arm.translate(0, -0.2 * s, 0);
    arm.rotateZ(side * 0.14);
    arm.translate(side * (torsoTop + 0.07), 1.28 * s, 0);
    parts.push(paint(arm, p.top));
    const hand = new THREE.SphereGeometry(0.05, 8, 6);
    hand.translate(side * (torsoTop + 0.14), 0.78 * s, 0);
    parts.push(paint(hand, p.skin));
  }

  // Neck + head + hair.
  const neck = new THREE.CylinderGeometry(0.05, 0.055, 0.09, 8);
  neck.translate(0, 1.43 * s, 0);
  parts.push(paint(neck, p.skin));
  const head = new THREE.SphereGeometry(0.125, 12, 10);
  head.scale(1, 1.12, 1);
  head.translate(0, 1.58 * s, 0);
  parts.push(paint(head, p.skin));

  const hairCap = new THREE.SphereGeometry(0.132, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.55);
  hairCap.scale(1, 1.05, 1);
  hairCap.translate(0, 1.6 * s, -0.015);
  parts.push(paint(hairCap, p.hair));
  if (female) {
    // Long hair falling down the back.
    const back = new THREE.CylinderGeometry(0.09, 0.05, 0.42, 8);
    back.translate(0, 1.42 * s, -0.1);
    parts.push(paint(back, p.hair));
  }

  return merge(parts);
}

interface DogPalette {
  body: string;
  ears: string;
  snout: string;
  tail: string;
}

/** Dog body (no legs/tail — those are separate articulated parts), facing +Z. */
function buildDogBodyGeometry(p: DogPalette): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  const body = new THREE.CylinderGeometry(0.16, 0.17, 0.52, 10);
  body.rotateX(Math.PI / 2);
  body.translate(0, 0.4, 0);
  parts.push(paint(body, p.body));

  const chest = new THREE.SphereGeometry(0.17, 10, 8);
  chest.translate(0, 0.4, 0.24);
  parts.push(paint(chest, p.body));
  const rump = new THREE.SphereGeometry(0.16, 10, 8);
  rump.translate(0, 0.4, -0.24);
  parts.push(paint(rump, p.body));

  // Head + snout + ears.
  const head = new THREE.SphereGeometry(0.125, 10, 8);
  head.translate(0, 0.58, 0.36);
  parts.push(paint(head, p.body));
  const snout = new THREE.CylinderGeometry(0.05, 0.065, 0.14, 8);
  snout.rotateX(Math.PI / 2);
  snout.translate(0, 0.55, 0.48);
  parts.push(paint(snout, p.snout));
  const nose = new THREE.SphereGeometry(0.028, 6, 5);
  nose.translate(0, 0.56, 0.55);
  parts.push(paint(nose, '#1c1613'));
  for (const side of [-1, 1]) {
    const ear = new THREE.ConeGeometry(0.045, 0.11, 6);
    ear.rotateX(-0.25);
    ear.translate(side * 0.075, 0.7, 0.33);
    parts.push(paint(ear, p.ears));
  }

  return merge(parts);
}

/** One dog leg, pivot at the hip (origin), mesh hanging down. */
function buildDogLeg(material: THREE.Material, p: DogPalette): THREE.Object3D {
  const pivot = new THREE.Group();
  const geo = new THREE.CylinderGeometry(0.042, 0.034, 0.32, 6);
  geo.translate(0, -0.16, 0);
  paint(geo, p.body);
  const mesh = new THREE.Mesh(geo, material);
  pivot.add(mesh);
  return pivot;
}

function buildDogTail(material: THREE.Material, p: DogPalette): THREE.Object3D {
  const pivot = new THREE.Group();
  const geo = new THREE.CylinderGeometry(0.03, 0.014, 0.26, 6);
  geo.translate(0, 0.13, 0);
  geo.rotateX(-0.9); // angled up-back
  paint(geo, p.tail);
  const mesh = new THREE.Mesh(geo, material);
  pivot.add(mesh);
  return pivot;
}

const HUMAN_PALETTES: { female: boolean; p: HumanPalette }[] = [
  { female: false, p: { skin: '#c68863', top: '#3d7a8c', bottom: '#2e3a52', hair: '#2a2019', shoes: '#23201d' } },
  { female: false, p: { skin: '#8a5a3b', top: '#b8622f', bottom: '#4a4a4f', hair: '#151210', shoes: '#3a2e24' } },
  { female: true, p: { skin: '#c98f6d', top: '#a53a4e', bottom: '#a53a4e', hair: '#1d1712', shoes: '#4c3328' } },
  { female: true, p: { skin: '#96613f', top: '#5c4a9e', bottom: '#5c4a9e', hair: '#3a2a1a', shoes: '#2b2622' } },
];

const DOG_PALETTES: DogPalette[] = [
  { body: '#7a5433', ears: '#4c3116', snout: '#a8836a', tail: '#5d3f22' },
  { body: '#8d8d90', ears: '#5d5d61', snout: '#c9c1b8', tail: '#6f6f74' },
];

function inFork(u: number, forks: Fork[]): boolean {
  return forks.some((f) => u >= f.uStart - 0.004 && u <= f.uEnd + 0.004);
}

/** Positions `group` standing on the tunnel floor at (distance, angle), facing -tangent (toward the oncoming runner). */
function placeOnFloor(
  group: THREE.Group,
  curve: THREE.CatmullRomCurve3,
  curveLength: number,
  distance: number,
  angle: number,
): { position: THREE.Vector3; quaternion: THREE.Quaternion; up: THREE.Vector3 } {
  const frame = sampleFrame(curve, distance / curveLength);
  const outward = new THREE.Vector3()
    .copy(frame.up)
    .multiplyScalar(-Math.cos(angle))
    .addScaledVector(frame.right, Math.sin(angle));
  const position = frame.position.clone().addScaledVector(outward, RUN_RADIUS);
  const up = outward.clone().negate();
  group.position.copy(position);
  group.up.copy(up);
  const lookTarget = new THREE.Vector3().copy(position).addScaledVector(frame.tangent, -4);
  group.lookAt(lookTarget);
  return { position, quaternion: group.quaternion.clone(), up };
}

export function buildNPCs(
  curve: THREE.CatmullRomCurve3,
  curveLength: number,
  forks: Fork[],
  obstacles: Obstacle[],
): NPCField {
  const matcap = makeMatcapTexture();
  // One shared material: matcap supplies 3D shading, vertex colours the albedo.
  const material = new THREE.MeshMatcapMaterial({ matcap, vertexColors: true, color: '#ffffff', fog: true });

  const humanGeometries = HUMAN_PALETTES.map(({ female, p }) => buildHumanGeometry(female, p));
  const dogBodyGeometries = DOG_PALETTES.map((p) => buildDogBodyGeometry(p));

  const group = new THREE.Group();
  const npcs: NPC[] = [];
  const nearObstacle = (d: number) => obstacles.some((o) => Math.abs(o.distance - d) < OBSTACLE_CLEARANCE);

  // Humans.
  let d = HUMAN_START;
  while (d < curveLength - END_MARGIN) {
    if (inFork(d / curveLength, forks) || nearObstacle(d)) {
      d += 11;
      continue;
    }
    const angle = laneToAngle(LANES[Math.floor(Math.random() * LANES.length)]);
    const g = new THREE.Group();
    const variant = Math.floor(Math.random() * humanGeometries.length);
    g.add(new THREE.Mesh(humanGeometries[variant], material));
    const placed = placeOnFloor(g, curve, curveLength, d, angle);
    group.add(g);
    npcs.push({
      kind: 'human',
      distance: d,
      angle,
      group: g,
      basePosition: placed.position,
      baseQuaternion: placed.quaternion,
      up: placed.up,
      toppled: false,
      fallT: 0,
      bobPhase: Math.random() * Math.PI * 2,
    });
    d += HUMAN_SPACING_MIN + Math.random() * (HUMAN_SPACING_MAX - HUMAN_SPACING_MIN);
  }

  // Dogs.
  d = DOG_START;
  while (d < curveLength - END_MARGIN) {
    if (inFork(d / curveLength, forks) || nearObstacle(d)) {
      d += 13;
      continue;
    }
    const angle = laneToAngle(LANES[Math.floor(Math.random() * LANES.length)]);
    const palette = DOG_PALETTES[Math.floor(Math.random() * DOG_PALETTES.length)];
    const g = new THREE.Group();
    g.add(new THREE.Mesh(dogBodyGeometries[DOG_PALETTES.indexOf(palette)], material));
    const legs: THREE.Object3D[] = [];
    const legSpots: [number, number][] = [
      [0.1, 0.2],
      [-0.1, 0.2],
      [0.1, -0.2],
      [-0.1, -0.2],
    ];
    for (const [lx, lz] of legSpots) {
      const leg = buildDogLeg(material, palette);
      leg.position.set(lx, 0.36, lz);
      g.add(leg);
      legs.push(leg);
    }
    const tail = buildDogTail(material, palette);
    tail.position.set(0, 0.48, -0.3);
    g.add(tail);
    const placed = placeOnFloor(g, curve, curveLength, d, angle);
    group.add(g);
    npcs.push({
      kind: 'dog',
      distance: d,
      baseDistance: d,
      angle,
      group: g,
      basePosition: placed.position,
      baseQuaternion: placed.quaternion,
      legs,
      tail,
      state: 'waiting',
      chaseStart: 0,
      chaseAngle: angle,
      runPhase: 0,
    });
    d += DOG_SPACING_MIN + Math.random() * (DOG_SPACING_MAX - DOG_SPACING_MIN);
  }

  let elapsed = 0;
  const outward = new THREE.Vector3();
  const lookTarget = new THREE.Vector3();

  const update = (dt: number, runnerDistance: number, runnerAngle: number): NPCEvents => {
    elapsed += dt;
    const events: NPCEvents = { stumbled: false };

    for (const npc of npcs) {
      if (npc.kind === 'human') {
        const along = npc.distance - runnerDistance;
        const visible = along < VIS_AHEAD && along > -VIS_BEHIND;
        if (npc.group.visible !== visible) npc.group.visible = visible;
        if (!visible) continue;

        if (!npc.toppled) {
          // Idle sway so they read as alive, not statues.
          const bob = Math.sin(elapsed * 2 + npc.bobPhase) * 0.04;
          npc.group.position.copy(npc.basePosition).addScaledVector(npc.up, Math.abs(bob) * 0.4);
          npc.group.quaternion.copy(npc.baseQuaternion);
          npc.group.rotateY(bob * 0.6);

          // Touch → they topple, runner stumbles.
          if (
            Math.abs(along) < HIT_ALONG &&
            shortestArcDistance(runnerAngle, npc.angle) * RUN_RADIUS < RUNNER_HALF_WIDTH + HUMAN_HALF_WIDTH
          ) {
            npc.toppled = true;
            events.stumbled = true;
          }
        } else if (npc.fallT < 1) {
          npc.fallT = Math.min(1, npc.fallT + dt / TOPPLE_SECONDS);
          // Ease-out with a tiny bounce at the end; pivot is at the feet, so
          // rotating -X topples them backward away from the runner, like a plank.
          const t = npc.fallT;
          const ease = 1 - (1 - t) * (1 - t);
          const settle = t > 0.85 ? Math.sin((t - 0.85) / 0.15 * Math.PI) * 0.06 : 0;
          npc.group.quaternion.copy(npc.baseQuaternion);
          npc.group.rotateX(-(Math.PI / 2 - 0.12) * ease + settle);
        }
        continue;
      }

      // Dog.
      if (npc.state === 'waiting' || npc.state === 'done') {
        const along = npc.distance - runnerDistance;
        const visible = along < VIS_AHEAD && along > -VIS_BEHIND;
        if (npc.group.visible !== visible) npc.group.visible = visible;
        if (!visible || npc.state === 'done') continue;
        // Idle tail wag.
        npc.tail.rotation.z = Math.sin(elapsed * 6) * 0.35;
        // Runner crosses close by → give chase.
        if (
          along < 0.5 &&
          along > -2.5 &&
          shortestArcDistance(runnerAngle, npc.angle) * RUN_RADIUS < DOG_TRIGGER_LATERAL
        ) {
          npc.state = 'chasing';
          npc.chaseStart = runnerDistance;
          npc.chaseAngle = npc.angle;
        }
      } else if (npc.state === 'chasing') {
        if (npc.group.visible !== true) npc.group.visible = true;
        if (runnerDistance - npc.chaseStart > DOG_CHASE_METERS) {
          npc.state = 'done';
          for (const leg of npc.legs) leg.rotation.x = 0;
          npc.tail.rotation.z = 0;
          continue;
        }
        // Gallop behind the runner, drifting into the runner's lane.
        npc.runPhase += dt * 13;
        const dogDistance = Math.max(1, runnerDistance - DOG_FOLLOW_BEHIND);
        // Track where it actually is so the done-state culling window is right.
        npc.distance = dogDistance;
        const lerp = Math.min(1, dt * DOG_ANGLE_CHASE_RATE);
        npc.chaseAngle += (runnerAngle - npc.chaseAngle) * lerp;
        const frame = sampleFrame(curve, dogDistance / curveLength);
        outward
          .copy(frame.up)
          .multiplyScalar(-Math.cos(npc.chaseAngle))
          .addScaledVector(frame.right, Math.sin(npc.chaseAngle));
        const bounce = Math.abs(Math.sin(npc.runPhase)) * 0.1;
        npc.group.position.copy(frame.position).addScaledVector(outward, RUN_RADIUS - bounce);
        npc.group.up.copy(outward).negate();
        lookTarget.copy(npc.group.position).addScaledVector(frame.tangent, 4); // face down-track, after the runner
        npc.group.lookAt(lookTarget);
        npc.legs.forEach((leg, i) => {
          leg.rotation.x = Math.sin(npc.runPhase + (i % 2 === 0 ? 0 : Math.PI)) * 0.8;
        });
        npc.tail.rotation.z = Math.sin(elapsed * 10) * 0.5;
      }
      // 'done': dog stays where it stopped, frozen mid-track — cheap and reads fine.
    }

    return events;
  };

  const reset = () => {
    for (const npc of npcs) {
      npc.group.position.copy(npc.basePosition);
      npc.group.quaternion.copy(npc.baseQuaternion);
      npc.group.visible = true; // next update() re-applies the culling window
      if (npc.kind === 'human') {
        npc.toppled = false;
        npc.fallT = 0;
      } else {
        npc.state = 'waiting';
        npc.distance = npc.baseDistance;
        npc.runPhase = 0;
        npc.chaseAngle = npc.angle;
        for (const leg of npc.legs) leg.rotation.x = 0;
        npc.tail.rotation.z = 0;
      }
    }
  };

  const dispose = () => {
    for (const geo of humanGeometries) geo.dispose();
    for (const geo of dogBodyGeometries) geo.dispose();
    group.traverse((node) => {
      if (node instanceof THREE.Mesh) node.geometry.dispose();
    });
    matcap.dispose();
    material.dispose();
  };

  return { group, update, reset, dispose };
}
