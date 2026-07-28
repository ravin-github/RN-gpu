import { Asset } from 'expo-asset';
import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';

const runnerModel = require('../../../assets/models/Soldier.glb');

export interface CharacterRig {
  group: THREE.Group;
  animate: (dt: number, steer: number, jump01: number, roll01: number, stumble01?: number) => void;
  reset: () => void;
  dispose: () => void;
}

const RUN_CLIP = 'Run';
const IDLE_CLIP = 'Idle';
const RUN_TIME_SCALE = 1.15;
/** Soldier mesh front faces +Z; game lookAt forward is group −Z. */
const MODEL_YAW = Math.PI;

async function loadGltfFromAsset(moduleId: number): Promise<GLTF> {
  const asset = Asset.fromModule(moduleId);
  await asset.downloadAsync();
  const uri = asset.localUri ?? asset.uri;
  const buffer = await (await fetch(uri)).arrayBuffer();
  const loader = new GLTFLoader();
  return new Promise((resolve, reject) => {
    loader.parse(buffer, uri, resolve, reject);
  });
}

/**
 * Procedural matcap: a shaded sphere baked to a texture. MeshMatcapMaterial samples
 * it by view-space normal, so it fakes 3D lighting with NO scene lights (real lights
 * render black on expo-gl here). Studio look: warm key light, cool fill, ambient
 * occlusion toward the bottom, a tight spec highlight, and a glowing cyan fresnel
 * rim (theme accent) so the runner's silhouette lights up against the dark tunnel.
 */
export function makeMatcapTexture(): THREE.DataTexture {
  const size = 256;
  const data = new Uint8Array(size * size * 4);

  const keyDir = new THREE.Vector3(-0.4, 0.68, 0.62).normalize(); // warm key, upper-left
  const fillDir = new THREE.Vector3(0.55, -0.2, 0.5).normalize(); // cool fill, lower-right
  const base = { r: 0.5, g: 0.57, b: 0.72 }; // steel blue body
  const warm = { r: 1.0, g: 0.93, b: 0.82 }; // key tint
  const rim = { r: 0.49, g: 0.89, b: 1.0 }; // #7ee3ff cyan neon edge

  const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const smooth = (e0: number, e1: number, v: number) => {
    const t = clamp01((v - e0) / (e1 - e0));
    return t * t * (3 - 2 * t);
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i = (y * size + x) * 4;
      const nx = (x / (size - 1)) * 2 - 1;
      const ny = 1 - (y / (size - 1)) * 2;
      const r2 = nx * nx + ny * ny;
      if (r2 > 1) {
        data[i] = data[i + 1] = data[i + 2] = 4;
        data[i + 3] = 255;
        continue;
      }
      const nz = Math.sqrt(1 - r2);
      const key = Math.max(0, nx * keyDir.x + ny * keyDir.y + nz * keyDir.z);
      const fill = Math.max(0, nx * fillDir.x + ny * fillDir.y + nz * fillDir.z) * 0.3;
      const ao = 0.55 + 0.45 * smooth(-1, 0.35, ny); // darker toward the bottom
      const amb = 0.2;

      const shade = (amb + key * 0.95 + fill) * ao;
      // warm the lit side, keep shadows in the cool base tone
      const warmMix = key * 0.35;
      let r = (base.r * (1 - warmMix) + warm.r * warmMix) * shade;
      let g = (base.g * (1 - warmMix) + warm.g * warmMix) * shade;
      let b = (base.b * (1 - warmMix) + warm.b * warmMix) * shade;

      const fres = Math.pow(1 - nz, 3.2) * 0.9; // glowing cyan edge
      r += rim.r * fres;
      g += rim.g * fres;
      b += rim.b * fres;

      const spec = Math.pow(key, 44) * 1.15; // tight bright highlight
      r += spec;
      g += spec;
      b += spec;

      data[i] = clamp01(r) * 255;
      data[i + 1] = clamp01(g) * 255;
      data[i + 2] = clamp01(b) * 255;
      data[i + 3] = 255;
    }
  }

  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

/** Matcap gives real 3D shading without lights (expo-gl renders lit materials black). */
function prepareModelMaterials(root: THREE.Object3D, matcap: THREE.Texture) {
  root.traverse((node) => {
    if (!(node instanceof THREE.SkinnedMesh)) return;
    // A SkinnedMesh derives its bounding volume from the bind pose at the local
    // origin; once the runner is moved down the track that stale volume gets
    // misculled and the model flickers/vanishes. Everything else here is unculled
    // too, so keep the runner always-drawn.
    node.frustumCulled = false;

    const source = Array.isArray(node.material) ? node.material : [node.material];
    const converted = source.map(() => {
      const mat = new THREE.MeshMatcapMaterial({ matcap, color: '#ffffff', fog: false });
      (mat as THREE.MeshMatcapMaterial & { skinning: boolean }).skinning = true;
      return mat;
    });

    node.material = Array.isArray(node.material) ? converted : converted[0];
  });
}

function fadeToAction(
  actions: Map<string, THREE.AnimationAction>,
  active: { current: THREE.AnimationAction | null },
  name: string,
  duration: number,
) {
  const next = actions.get(name);
  if (!next || next === active.current) return;
  const timeScale = name === RUN_CLIP ? RUN_TIME_SCALE : 1;
  next.reset().setEffectiveTimeScale(timeScale).setEffectiveWeight(1).fadeIn(duration).play();
  active.current?.fadeOut(duration);
  active.current = next;
}

export async function loadCharacter(): Promise<CharacterRig> {
  const gltf = await loadGltfFromAsset(runnerModel);
  const model = gltf.scene;
  model.rotation.y = MODEL_YAW;

  const matcap = makeMatcapTexture();
  prepareModelMaterials(model, matcap);

  const group = new THREE.Group();
  const pivot = new THREE.Group();
  group.add(pivot);
  pivot.add(model);

  const mixer = new THREE.AnimationMixer(model);
  const actions = new Map<string, THREE.AnimationAction>();
  for (const clip of gltf.animations) {
    actions.set(clip.name, mixer.clipAction(clip));
  }

  if (!actions.has(RUN_CLIP)) {
    throw new Error(`[character] missing "${RUN_CLIP}" clip in Soldier.glb`);
  }

  const active = { current: null as THREE.AnimationAction | null };
  let motion: 'run' | 'idle' = 'run';
  fadeToAction(actions, active, RUN_CLIP, 0);

  let steerSmoothed = 0;

  const animate = (dt: number, steer: number, jump01: number, roll01: number, stumble01 = 0) => {
    if (dt > 0) mixer.update(dt);

    steerSmoothed += (steer - steerSmoothed) * Math.min(1, dt * 7);
    pivot.rotation.z = -steerSmoothed * 0.18;

    if (roll01 > 0) {
      if (motion !== 'idle' && actions.has(IDLE_CLIP)) {
        fadeToAction(actions, active, IDLE_CLIP, 0.15);
        motion = 'idle';
      }
      pivot.scale.y = THREE.MathUtils.lerp(1, 0.55, roll01);
      pivot.rotation.x = THREE.MathUtils.lerp(0, 0.5, roll01);
      pivot.position.y = 0;
    } else {
      if (motion !== 'run') {
        fadeToAction(actions, active, RUN_CLIP, 0.15);
        motion = 'run';
      }
      pivot.scale.y = 1;
      pivot.rotation.x = jump01 > 0 ? THREE.MathUtils.lerp(-0.06, -0.22, jump01) : 0;
      pivot.position.y = jump01 > 0 ? THREE.MathUtils.lerp(0, 0.15, jump01) : 0;
    }

    // Stumble: lurch forward and dip, recovering as stumble01 fades to 0.
    if (stumble01 > 0) {
      pivot.rotation.x += stumble01 * 0.5;
      pivot.position.y -= stumble01 * 0.12;
    }
  };

  const dispose = () => {
    mixer.stopAllAction();
    model.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      node.geometry.dispose();
      const { material } = node;
      const materials = Array.isArray(material) ? material : [material];
      for (const mat of materials) {
        mat.map?.dispose();
        mat.dispose();
      }
    });
    matcap.dispose();
  };

  return { group, animate, reset: () => {
    steerSmoothed = 0;
    motion = 'run';
    pivot.rotation.set(0, 0, 0);
    pivot.position.set(0, 0, 0);
    pivot.scale.set(1, 1, 1);
    fadeToAction(actions, active, RUN_CLIP, 0);
  }, dispose };
}
