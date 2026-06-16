/**
 * Sand3DTimer — 3D hourglass with real-time GPU particle physics
 */

import { useMemo, useRef, useCallback, useState } from 'react';
import {
  StyleSheet, View, Text, PanResponder, useWindowDimensions,
} from 'react-native';
import { Canvas } from 'react-native-wgpu';
import { d } from 'typegpu';
import { sqrt, clamp, mul, cos, sin, mix, normalize, dot, pow, abs, min } from 'typegpu/std';
import {
  useRoot, useFrame, useConfigureContext,
  useReadonly, useUniform,
} from '@typegpu/react';
import {
  createSandGpu, buildGrid3D, uploadGrid, stepSand, flipGrid,
  writeSceneUni, renderSand, type SandGpu,
} from './sandGrid3D';

// ─── Constants ────────────────────────────────────────────────────────────────

const NECK  = 0.042;
const SLOPE = 0.40;
const BULB_MAX = NECK + SLOPE * 1.06;
const GLASS_RINGS = 40;
const GLASS_SEGS  = 32;
const GLASS_THICK = 0.018;
const FLIP_DUR    = 1.15;
const BG = { r: 0.027, g: 0.035, b: 0.059 };

// Only the glass / wood / frame pipelines read uniforms now — the sand is a
// GPU cellular-automaton driven through sandGrid3D's own scene uniform.
const UniformsSchema = d.struct({
  mvp:         d.mat4x4f,
  eyePos:      d.vec3f,
  lightDir:    d.vec3f,
  flipRot:     d.f32,
});

// ─── Glass mesh (outer shell + inner shell + end caps) ───────────────────────

interface GlassPart {
  positions: d.v3f[];
  indices: Uint16Array;
  idxCount: number;
}

function bulbBulge(t: number) {
  return Math.pow(t, 0.52) * (1.0 + 0.14 * t * (1.0 - t));
}

function bulbRadius(y: number) {
  return NECK + (BULB_MAX - NECK) * bulbBulge(Math.abs(y));
}

function glassRadius(y: number, inset: number) {
  return Math.max(bulbRadius(y) - inset, NECK * 0.32);
}

function sandBulbRadius(y: number) {
  return glassRadius(y, GLASS_THICK) * 0.87;
}

function buildShell(inset: number, flip: boolean): GlassPart {
  const pos: d.v3f[] = [];
  const idx: number[] = [];
  for (let ring = 0; ring <= GLASS_RINGS; ring++) {
    const y = -1 + 2 * ring / GLASS_RINGS;
    const r = glassRadius(y, inset);
    for (let seg = 0; seg <= GLASS_SEGS; seg++) {
      const ang = (2 * Math.PI * seg) / GLASS_SEGS;
      pos.push(d.vec3f(r * Math.cos(ang), y, r * Math.sin(ang)));
    }
  }
  for (let ring = 0; ring < GLASS_RINGS; ring++) {
    for (let seg = 0; seg < GLASS_SEGS; seg++) {
      const a = ring * (GLASS_SEGS + 1) + seg;
      const b = a + 1;
      const c = a + GLASS_SEGS + 1;
      const dd = c + 1;
      if (flip) idx.push(a, b, c, b, dd, c);
      else       idx.push(a, c, b, b, c, dd);
    }
  }
  return { positions: pos, indices: new Uint16Array(idx), idxCount: idx.length };
}

function buildCap(y: number, inset: number, flip: boolean): GlassPart {
  const pos: d.v3f[] = [];
  const idx: number[] = [];
  const r = glassRadius(y, inset);
  const centre = pos.length;
  pos.push(d.vec3f(0, y, 0));
  const ringStart = pos.length;
  for (let seg = 0; seg < GLASS_SEGS; seg++) {
    const ang = (2 * Math.PI * seg) / GLASS_SEGS;
    pos.push(d.vec3f(r * Math.cos(ang), y, r * Math.sin(ang)));
  }
  for (let seg = 0; seg < GLASS_SEGS; seg++) {
    const a = ringStart + seg;
    const b = ringStart + ((seg + 1) % GLASS_SEGS);
    const up = y > 0;
    if (up === flip) idx.push(centre, a, b);
    else             idx.push(centre, b, a);
  }
  return { positions: pos, indices: new Uint16Array(idx), idxCount: idx.length };
}

function mergeGlassParts(parts: GlassPart[]): GlassPart {
  const positions: d.v3f[] = [];
  const indices: number[] = [];
  let offset = 0;
  for (const part of parts) {
    positions.push(...part.positions);
    for (const i of part.indices) indices.push(i + offset);
    offset += part.positions.length;
  }
  return { positions, indices: new Uint16Array(indices), idxCount: indices.length };
}

const GLASS_OUTER = mergeGlassParts([
  buildShell(0, false),
  buildCap(1.0,  0, false),
  buildCap(-1.0, 0, true),
]);
const GLASS_INNER = mergeGlassParts([
  buildShell(GLASS_THICK, true),
  buildCap(1.0,  GLASS_THICK, true),
  buildCap(-1.0, GLASS_THICK, false),
]);

// ─── Wooden stand + solid top/bottom bases ────────────────────────────────────

function buildSolidPlate(yBot: number, yTop: number, radius: number, segs = 24): GlassPart {
  const pos: d.v3f[] = [];
  const idx: number[] = [];
  const bevelH = 0.016;
  const sideRings = [
    { y: yBot, r: radius },
    { y: yTop - bevelH, r: radius },
    { y: yTop, r: radius * 0.972 },
  ];
  for (const ring of sideRings) {
    for (let s = 0; s < segs; s++) {
      const ang = (2 * Math.PI * s) / segs;
      pos.push(d.vec3f(ring.r * Math.cos(ang), ring.y, ring.r * Math.sin(ang)));
    }
  }
  for (let ring = 0; ring < sideRings.length - 1; ring++) {
    const base0 = ring * segs;
    const base1 = base0 + segs;
    for (let s = 0; s < segs; s++) {
      const a = base0 + s;
      const b = base0 + ((s + 1) % segs);
      const c = base1 + s;
      const dd = base1 + ((s + 1) % segs);
      idx.push(a, c, b, b, c, dd);
    }
  }
  const topCentre = pos.length;
  pos.push(d.vec3f(0, yTop, 0));
  const topRing = pos.length;
  for (let s = 0; s < segs; s++) {
    const ang = (2 * Math.PI * s) / segs;
    pos.push(d.vec3f(radius * 0.972 * Math.cos(ang), yTop, radius * 0.972 * Math.sin(ang)));
  }
  for (let s = 0; s < segs; s++) {
    const a = topRing + s;
    const b = topRing + ((s + 1) % segs);
    idx.push(topCentre, b, a);
  }
  const botCentre = pos.length;
  pos.push(d.vec3f(0, yBot, 0));
  const botRing = pos.length;
  for (let s = 0; s < segs; s++) {
    const ang = (2 * Math.PI * s) / segs;
    pos.push(d.vec3f(radius * Math.cos(ang), yBot, radius * Math.sin(ang)));
  }
  for (let s = 0; s < segs; s++) {
    const a = botRing + s;
    const b = botRing + ((s + 1) % segs);
    idx.push(botCentre, a, b);
  }
  return { positions: pos, indices: new Uint16Array(idx), idxCount: idx.length };
}

function buildStand(): GlassPart {
  const pos: d.v3f[] = [];
  const idx: number[] = [];
  const segs = 20;
  const yTop = BOT_PLATE_BOT;
  const yBot = BOT_PLATE_BOT - 0.14;
  const rTop = 0.46;
  const rBot = 0.52;
  for (let ring = 0; ring <= 1; ring++) {
    const y = ring === 0 ? yTop : yBot;
    const r = ring === 0 ? rTop : rBot;
    for (let s = 0; s <= segs; s++) {
      const a = (2 * Math.PI * s) / segs;
      pos.push(d.vec3f(r * Math.cos(a), y, r * Math.sin(a)));
    }
  }
  for (let s = 0; s < segs; s++) {
    const a = s;
    const b = s + 1;
    const c = segs + 1 + s;
    const dd = segs + 1 + s + 1;
    idx.push(a, c, b, b, c, dd);
  }
  return { positions: pos, indices: new Uint16Array(idx), idxCount: idx.length };
}

const BASE_R = glassRadius(1, 0) + 0.09;
const GLASS_TOP = 1.0;
const GLASS_BOT = -1.0;
const PLATE_THICK = 0.075;
const TOP_PLATE_BOT = GLASS_TOP;
const TOP_PLATE_TOP = GLASS_TOP + PLATE_THICK;
const BOT_PLATE_TOP = GLASS_BOT;
const BOT_PLATE_BOT = GLASS_BOT - PLATE_THICK;

const WOOD = mergeGlassParts([
  buildSolidPlate(TOP_PLATE_BOT, TOP_PLATE_TOP, BASE_R),
  buildSolidPlate(BOT_PLATE_BOT, BOT_PLATE_TOP, BASE_R),
  buildStand(),
]);

// ─── Frame rods (left / right) ────────────────────────────────────────────────

function buildRod(x: number, yBot: number, yTop: number, radius: number, segs = 10): GlassPart {
  const pos: d.v3f[] = [];
  const idx: number[] = [];
  for (let ring = 0; ring <= 1; ring++) {
    const y = ring === 0 ? yBot : yTop;
    for (let s = 0; s < segs; s++) {
      const ang = (2 * Math.PI * s) / segs;
      pos.push(d.vec3f(x + radius * Math.cos(ang), y, radius * Math.sin(ang)));
    }
  }
  for (let s = 0; s < segs; s++) {
    const a = s;
    const b = (s + 1) % segs;
    const c = segs + s;
    const dd = segs + ((s + 1) % segs);
    idx.push(a, c, b, b, c, dd);
  }
  return { positions: pos, indices: new Uint16Array(idx), idxCount: idx.length };
}

const ROD_X = glassRadius(1, 0) + 0.055;
const ROD_R = 0.026;
const FRAME = mergeGlassParts([
  buildRod(-ROD_X, BOT_PLATE_BOT, TOP_PLATE_TOP, ROD_R),
  buildRod( ROD_X, BOT_PLATE_BOT, TOP_PLATE_TOP, ROD_R),
]);

function normalizeVec3(x: number, y: number, z: number): d.v3f {
  const l = Math.sqrt(x * x + y * y + z * z);
  return d.vec3f(x / l, y / l, z / l);
}

// Flatten a column-major mat4 into the Float32Array layout sandGrid3D expects.
function mat4ToArray(m: d.m4x4f): Float32Array {
  const c = m.columns;
  return new Float32Array([
    c[0].x, c[0].y, c[0].z, c[0].w,
    c[1].x, c[1].y, c[1].z, c[1].w,
    c[2].x, c[2].y, c[2].z, c[2].w,
    c[3].x, c[3].y, c[3].z, c[3].w,
  ]);
}

// ─── CPU matrix helpers ───────────────────────────────────────────────────────

function matMul(a: d.m4x4f, b: d.m4x4f): d.m4x4f {
  const ac = a.columns, bc = b.columns;
  const ga = (c: number, r: number) => [ac[c].x, ac[c].y, ac[c].z, ac[c].w][r];
  const gb = (c: number, r: number) => [bc[c].x, bc[c].y, bc[c].z, bc[c].w][r];
  const res: number[] = [];
  for (let col = 0; col < 4; col++)
    for (let row = 0; row < 4; row++) {
      let v = 0;
      for (let k = 0; k < 4; k++) v += ga(k, row) * gb(col, k);
      res.push(v);
    }
  return d.mat4x4f(
    d.vec4f(res[0], res[1], res[2], res[3]),
    d.vec4f(res[4], res[5], res[6], res[7]),
    d.vec4f(res[8], res[9], res[10], res[11]),
    d.vec4f(res[12], res[13], res[14], res[15]),
  );
}

function perspectiveMat(fovY: number, aspect: number, near: number, far: number): d.m4x4f {
  const f = 1 / Math.tan(fovY / 2);
  return d.mat4x4f(
    d.vec4f(f / aspect, 0, 0,  0),
    d.vec4f(0,          f, 0,  0),
    d.vec4f(0,          0, far / (near - far),        -1),
    d.vec4f(0,          0, (near * far) / (near - far), 0),
  );
}

function lookAtMat(eyeX: number, eyeY: number, eyeZ: number): d.m4x4f {
  const fLen = Math.sqrt(eyeX*eyeX + eyeY*eyeY + eyeZ*eyeZ);
  const fnx = -eyeX/fLen, fny = -eyeY/fLen, fnz = -eyeZ/fLen;
  const rLen = Math.sqrt(fnz*fnz + fnx*fnx);
  const rx = -fnz/rLen, rz = fnx/rLen;
  const ux = -rx*fny*rLen / rLen, uy = fnx*fnx/rLen + fnz*fnz/rLen, uz = -rz*fny*rLen / rLen;
  // Simplified: compute up = right × forward analytically
  const ux2 = 0 * fnz - rz * fny;
  const uy2 = rz * fnx - rx * fnz;
  const uz2 = rx * fny - 0 * fnx;
  const tx = -(rx*eyeX + rz*eyeZ);
  const ty = -(ux2*eyeX + uy2*eyeY + uz2*eyeZ);
  const tz = fnx*eyeX + fny*eyeY + fnz*eyeZ;
  return d.mat4x4f(
    d.vec4f(rx,  ux2, -fnx, 0),
    d.vec4f(0,   uy2, -fny, 0),
    d.vec4f(rz,  uz2, -fnz, 0),
    d.vec4f(tx,  ty,   tz,  1),
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export function Sand3DTimer() {
  const root = useRoot();
  const { ref, ctxRef } = useConfigureContext({ alphaMode: 'premultiplied' });
  const { width: winW, height: winH } = useWindowDimensions();
  const [gpuError, setGpuError] = useState<string | null>(null);
  const [demoMode, setDemoMode] = useState(false);

  const glassOuterPos = useReadonly(d.arrayOf(d.vec3f, GLASS_OUTER.positions.length), {
    initial: GLASS_OUTER.positions,
  });
  const glassInnerPos = useReadonly(d.arrayOf(d.vec3f, GLASS_INNER.positions.length), {
    initial: GLASS_INNER.positions,
  });
  const woodPos = useReadonly(d.arrayOf(d.vec3f, WOOD.positions.length), {
    initial: WOOD.positions,
  });
  const framePos = useReadonly(d.arrayOf(d.vec3f, FRAME.positions.length), {
    initial: FRAME.positions,
  });

  const uniforms = useUniform(UniformsSchema);

  const glassOuterPipeline = useMemo(
    () => root.createRenderPipeline({
      vertex: ({ $vertexIndex: vid }) => {
        'use gpu';
        const p = glassOuterPos.$[vid];
        const fr = uniforms.$.flipRot;
        const c = cos(fr);
        const sn = sin(fr);
        const ry = p.y * c - p.z * sn;
        const rz = p.y * sn + p.z * c;
        const wp = d.vec3f(p.x, ry, rz);
        const r = sqrt(wp.x * wp.x + wp.z * wp.z + 0.0001);
        const ay = abs(wp.y);
        const bulge = pow(ay, 0.52) * (1.0 + 0.14 * ay * (1.0 - ay));
        const ay2 = min(ay + 0.012, 1.0);
        const bulge2 = pow(ay2, 0.52) * (1.0 + 0.14 * ay2 * (1.0 - ay2));
        const drdy = (BULB_MAX - NECK) * (bulge2 - bulge) / 0.012;
        const signY = mix(-1.0, 1.0, clamp(wp.y * 100000.0 + 0.5, 0.0, 1.0));
        const shellNy = -drdy * signY;
        const atCapY = clamp((abs(wp.y) - 0.996) * 600.0, 0.0, 1.0);
        const capCentre = atCapY * clamp(1.0 - r * 28.0, 0.0, 1.0);
        const capNy = signY * mix(0.55, 1.0, capCentre);
        const shellW = 1.0 - atCapY;
        const nx = wp.x / r * shellW + wp.x * atCapY * 0.18;
        const ny = shellNy * shellW + capNy * atCapY;
        const nz = wp.z / r * shellW + wp.z * atCapY * 0.18;
        const nl = sqrt(nx * nx + ny * ny + nz * nz + 0.0001);
        const norm = d.vec3f(nx / nl, ny / nl, nz / nl);
        const eye = uniforms.$.eyePos;
        const vd = normalize(d.vec3f(eye.x - wp.x, eye.y - wp.y, eye.z - wp.z));
        return {
          $position: mul(uniforms.$.mvp, d.vec4f(wp.x, wp.y, wp.z, 1.0)),
          norm,
          viewDir: vd,
        };
      },
      fragment: ({ norm, viewDir }) => {
        'use gpu';
        const N = norm;
        const V = viewDir;
        const L = normalize(uniforms.$.lightDir);
        const ndotv = clamp(dot(N, V), 0.0, 1.0);
        const ndotl = clamp(dot(N, L), 0.0, 1.0);
        const fresnel = pow(1.0 - ndotv, 4.5) * 0.82 + 0.04;
        const H = normalize(d.vec3f(L.x + V.x, L.y + V.y, L.z + V.z));
        const spec = pow(clamp(dot(N, H), 0.0, 1.0), 72.0) * 0.75;
        const body = d.vec3f(0.11, 0.13, 0.16);
        const edge = d.vec3f(0.72, 0.88, 1.00);
        const col = d.vec3f(
          mix(body.x, edge.x, fresnel) + spec + ndotl * 0.06,
          mix(body.y, edge.y, fresnel) + spec + ndotl * 0.07,
          mix(body.z, edge.z, fresnel) + spec * 1.05 + ndotl * 0.08,
        );
        return d.vec4f(col.x, col.y, col.z, 0.05 + fresnel * 0.30 + spec * 0.35);
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      targets: {
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [root, glassOuterPos, uniforms],
  );

  const glassInnerPipeline = useMemo(
    () => root.createRenderPipeline({
      vertex: ({ $vertexIndex: vid }) => {
        'use gpu';
        const p = glassInnerPos.$[vid];
        const fr = uniforms.$.flipRot;
        const c = cos(fr);
        const sn = sin(fr);
        const ry = p.y * c - p.z * sn;
        const rz = p.y * sn + p.z * c;
        const wp = d.vec3f(p.x, ry, rz);
        const r = sqrt(wp.x * wp.x + wp.z * wp.z + 0.0001);
        const ay = abs(wp.y);
        const bulge = pow(ay, 0.52) * (1.0 + 0.14 * ay * (1.0 - ay));
        const ay2 = min(ay + 0.012, 1.0);
        const bulge2 = pow(ay2, 0.52) * (1.0 + 0.14 * ay2 * (1.0 - ay2));
        const drdy = (BULB_MAX - NECK) * (bulge2 - bulge) / 0.012;
        const signY = mix(-1.0, 1.0, clamp(wp.y * 100000.0 + 0.5, 0.0, 1.0));
        const shellNy = -drdy * signY;
        const atCapY = clamp((abs(wp.y) - 0.996) * 600.0, 0.0, 1.0);
        const capCentre = atCapY * clamp(1.0 - r * 28.0, 0.0, 1.0);
        const capNy = signY * mix(0.55, 1.0, capCentre);
        const shellW = 1.0 - atCapY;
        const nx = wp.x / r * shellW + wp.x * atCapY * 0.18;
        const ny = shellNy * shellW + capNy * atCapY;
        const nz = wp.z / r * shellW + wp.z * atCapY * 0.18;
        const nl = sqrt(nx * nx + ny * ny + nz * nz + 0.0001);
        const norm = d.vec3f(nx / nl, ny / nl, nz / nl);
        const eye = uniforms.$.eyePos;
        const vd = normalize(d.vec3f(eye.x - wp.x, eye.y - wp.y, eye.z - wp.z));
        return {
          $position: mul(uniforms.$.mvp, d.vec4f(wp.x, wp.y, wp.z, 1.0)),
          norm,
          viewDir: vd,
        };
      },
      fragment: ({ norm, viewDir }) => {
        'use gpu';
        const N = norm;
        const V = viewDir;
        const ndotv = clamp(dot(N, V), 0.0, 1.0);
        const fresnel = pow(1.0 - ndotv, 4.5) * 0.82 + 0.04;
        const body = d.vec3f(0.10, 0.13, 0.11);
        const edge = d.vec3f(0.65, 0.82, 0.78);
        const col = d.vec3f(
          mix(body.x, edge.x, fresnel),
          mix(body.y, edge.y, fresnel),
          mix(body.z, edge.z, fresnel),
        );
        return d.vec4f(col.x, col.y, col.z, 0.03 + fresnel * 0.10);
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      targets: {
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [root, glassInnerPos, uniforms],
  );

  const woodPipeline = useMemo(
    () => root.createRenderPipeline({
      vertex: ({ $vertexIndex: vid }) => {
        'use gpu';
        const p = woodPos.$[vid];
        const fr = uniforms.$.flipRot;
        const c = cos(fr);
        const sn = sin(fr);
        const ry = p.y * c - p.z * sn;
        const rz = p.y * sn + p.z * c;
        return {
          $position: mul(uniforms.$.mvp, d.vec4f(p.x, ry, rz, 1.0)),
          wpY: ry,
        };
      },
      fragment: ({ wpY }) => {
        'use gpu';
        const shade = clamp(0.88 + wpY * 0.06, 0.78, 1.0);
        return d.vec4f(0.44 * shade, 0.29 * shade, 0.16 * shade, 1.0);
      },
      primitive: { topology: 'triangle-list', cullMode: 'back' },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [root, woodPos, uniforms],
  );

  const framePipeline = useMemo(
    () => root.createRenderPipeline({
      vertex: ({ $vertexIndex: vid }) => {
        'use gpu';
        const p = framePos.$[vid];
        const fr = uniforms.$.flipRot;
        const c = cos(fr);
        const sn = sin(fr);
        const ry = p.y * c - p.z * sn;
        const rz = p.y * sn + p.z * c;
        return {
          $position: mul(uniforms.$.mvp, d.vec4f(p.x, ry, rz, 1.0)),
          wpY: ry,
        };
      },
      fragment: ({ wpY }) => {
        'use gpu';
        const shade = clamp(0.82 + wpY * 0.08, 0.72, 1.0);
        return d.vec4f(0.58 * shade, 0.46 * shade, 0.24 * shade, 1.0);
      },
      primitive: { topology: 'triangle-list', cullMode: 'back' },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [root, framePos, uniforms],
  );

  const flipAngleRef = useRef(0);
  const flipAnimRef = useRef(false);
  const flipFromRef = useRef(0);
  const flipToRef = useRef(0);
  const flipTRef = useRef(0);
  const shakeRef = useRef(0);
  const simTimeRef = useRef(0);
  const lastTsRef = useRef(0);
  const depthTexRef = useRef<GPUTexture | null>(null);
  const glassOuterIdxRef = useRef<GPUBuffer | null>(null);
  const glassInnerIdxRef = useRef<GPUBuffer | null>(null);
  const woodIdxRef = useRef<GPUBuffer | null>(null);
  const frameIdxRef = useRef<GPUBuffer | null>(null);

  // Falling-sand cellular automaton (raw WebGPU, shares root.device).
  const sandRef = useRef<SandGpu | null>(null);
  const frameRef = useRef(0);
  const srcIsARef = useRef(true);          // which ping-pong buffer holds the live grid
  const pendingGridFlipRef = useRef(false); // run the 180° grid rotation next frame

  const mvpCacheRef = useRef<{ tw: number; th: number; mvp: d.m4x4f } | null>(null);

  const startFlip = useCallback(() => {
    if (flipAnimRef.current) return;
    flipAnimRef.current = true;
    flipFromRef.current = flipAngleRef.current;
    // Always tumble a full half-turn; it snaps back to upright on completion.
    flipToRef.current = flipAngleRef.current + Math.PI;
    flipTRef.current = 0;
  }, []);

  const bumpShake = useCallback(() => {
    shakeRef.current = 1.0;
  }, []);

  // Swipe across the hourglass to flip it; a quick tap just shakes the sand.
  const touchStartRef = useRef(0);
  const panResponder = useMemo(
    () => PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) > 6 || Math.abs(g.dy) > 6,
      onPanResponderGrant: () => { touchStartRef.current = Date.now(); },
      onPanResponderRelease: (_, g) => {
        const dist = Math.sqrt(g.dx * g.dx + g.dy * g.dy);
        if (dist > 36) startFlip();
        else if (Date.now() - touchStartRef.current > 450) setDemoMode(v => !v);
        else bumpShake();
      },
    }),
    [startFlip, bumpShake],
  );

  useFrame(() => {
    try {
      const ctx = ctxRef.current;
      if (!ctx) return;

      const now = performance.now() / 1000;
      const dt = lastTsRef.current > 0 ? Math.min(now - lastTsRef.current, 0.05) : 0.016;
      lastTsRef.current = now;
      simTimeRef.current += dt;
      shakeRef.current *= 0.90;

      if (flipAnimRef.current) {
        flipTRef.current += dt / FLIP_DUR;
        const ft = clamp(flipTRef.current, 0.0, 1.0);
        const ease = ft * ft * (3.0 - 2.0 * ft);
        flipAngleRef.current = flipFromRef.current + (flipToRef.current - flipFromRef.current) * ease;
        if (ft >= 1.0) {
          flipAnimRef.current = false;
          // The hourglass is vertically symmetric, so snap the visual rotation
          // back to upright (0) and physically rotate the grid 180° next frame:
          // settled grains move to the top and start falling again, with any
          // mid-drain progress preserved exactly.
          flipAngleRef.current = 0;
          pendingGridFlipRef.current = true;
        }
      }

      const surfaceTex = ctx.getCurrentTexture();
      const tw = surfaceTex.width;
      const th = surfaceTex.height;

      if (!depthTexRef.current || depthTexRef.current.width !== tw || depthTexRef.current.height !== th) {
        depthTexRef.current?.destroy();
        depthTexRef.current = root.device.createTexture({
          size: [tw, th], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT,
        });
      }

      const ensureIdx = (bufRef: { current: GPUBuffer | null }, part: { indices: Uint16Array; idxCount: number }) => {
        if (!bufRef.current || bufRef.current.size !== part.indices.byteLength) {
          bufRef.current?.destroy();
          const buf = root.device.createBuffer({
            size: part.indices.byteLength,
            usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
          });
          root.device.queue.writeBuffer(
            buf, 0, part.indices.buffer as ArrayBuffer, 0, part.indices.byteLength,
          );
          bufRef.current = buf;
        }
      };
      ensureIdx(glassOuterIdxRef, GLASS_OUTER);
      ensureIdx(glassInnerIdxRef, GLASS_INNER);
      ensureIdx(woodIdxRef, WOOD);
      ensureIdx(frameIdxRef, FRAME);

      // Lazily build the sand simulation once the canvas format is known, and
      // seed it with a full upper bulb.
      if (!sandRef.current) {
        const fmt = surfaceTex.format as GPUTextureFormat;
        sandRef.current = createSandGpu(root.device, fmt);
        uploadGrid(sandRef.current, buildGrid3D(true));
        srcIsARef.current = true;
      }
      const sand = sandRef.current;

      const depthView = depthTexRef.current.createView();
      const t = simTimeRef.current;
      const eye = d.vec3f(0, 1.0, 3.2);
      const light = normalizeVec3(0.35, 1.2, 2.8);
      let mvp = mvpCacheRef.current?.mvp;
      if (!mvp || mvpCacheRef.current!.tw !== tw || mvpCacheRef.current!.th !== th) {
        const proj = perspectiveMat(0.72, tw / th, 0.1, 20.0);
        const view = lookAtMat(0, 1.0, 3.2);
        mvp = matMul(proj, view);
        mvpCacheRef.current = { tw, th, mvp };
      }
      const shake = shakeRef.current;

      uniforms.write({
        mvp, eyePos: eye, lightDir: light,
        flipRot: flipAngleRef.current,
      });

      woodPipeline
        .withColorAttachment({
          view: ctx,
          clearValue: { r: BG.r, g: BG.g, b: BG.b, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        })
        .withDepthStencilAttachment({
          view: depthView, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store',
        })
        .withIndexBuffer(woodIdxRef.current!, 'uint16')
        .drawIndexed(WOOD.idxCount);

      // ── Sand: step the cellular automaton, then draw the grains ──────────
      // Raw WebGPU on the shared device, composited between the wood (behind)
      // and the glass (in front), reusing the same colour + depth attachments.
      {
        const useAB = srcIsARef.current;        // src buffer is A → write into B
        const frame = frameRef.current++;
        const enc = root.device.createCommandEncoder();
        if (pendingGridFlipRef.current) {
          flipGrid(sand, enc, useAB);
          pendingGridFlipRef.current = false;
        } else {
          stepSand(sand, enc, useAB, frame & 1, Math.round(shake * 3));
        }
        const dstIsA = !useAB;                  // result now lives in the other buffer
        srcIsARef.current = dstIsA;
        writeSceneUni(sand, mat4ToArray(mvp), flipAngleRef.current, t);
        const rp = enc.beginRenderPass({
          colorAttachments: [{
            view: ctx.getCurrentTexture().createView(),
            loadOp: 'load', storeOp: 'store',
          }],
          depthStencilAttachment: {
            view: depthView, depthLoadOp: 'load', depthStoreOp: 'store',
          },
        });
        renderSand(sand, rp, dstIsA);
        rp.end();
        root.device.queue.submit([enc.finish()]);
      }

      const drawGlass = (
        pipe: typeof glassOuterPipeline,
        idxBuf: GPUBuffer,
        idxCount: number,
      ) => {
        pipe
          .withColorAttachment({ view: ctx, loadOp: 'load', storeOp: 'store' })
          .withDepthStencilAttachment({ view: depthView, depthLoadOp: 'load', depthStoreOp: 'store' })
          .withIndexBuffer(idxBuf, 'uint16')
          .drawIndexed(idxCount);
      };
      drawGlass(glassInnerPipeline, glassInnerIdxRef.current!, GLASS_INNER.idxCount);

      framePipeline
        .withColorAttachment({ view: ctx, loadOp: 'load', storeOp: 'store' })
        .withDepthStencilAttachment({ view: depthView, depthLoadOp: 'load', depthStoreOp: 'store' })
        .withIndexBuffer(frameIdxRef.current!, 'uint16')
        .drawIndexed(FRAME.idxCount);

      drawGlass(glassOuterPipeline, glassOuterIdxRef.current!, GLASS_OUTER.idxCount);

      ctx.present?.();
    } catch (e) {
      setGpuError(String(e));
    }
  });

  const canvasW = demoMode ? Math.min(winW, 400) : 320;
  const canvasH = demoMode ? Math.min(winH * 0.72, 560) : 500;

  return (
    <View style={[s.wrap, demoMode && s.wrapDemo]}>
      {!demoMode && (
        <>
          <Text style={s.title}>Hourglass</Text>
          <Text style={s.sub}>3D · WebGPU · TypeGPU</Text>
        </>
      )}
      {gpuError && <Text style={s.err} numberOfLines={6}>{gpuError}</Text>}

      <View {...panResponder.panHandlers}>
        <Canvas ref={ref} style={{ width: canvasW, height: canvasH }} transparent />
      </View>

      <Text style={s.hint}>Swipe to flip · tap to shake</Text>
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const s = StyleSheet.create({
  wrap:     { alignItems: 'center', gap: 14, paddingVertical: 8 },
  wrapDemo: { gap: 8, paddingVertical: 4 },
  title:    { color: '#e8f4ff', fontSize: 24, fontWeight: '700', letterSpacing: -0.5 },
  sub:      { color: '#3a5a80', fontSize: 11, letterSpacing: 1.5, textTransform: 'uppercase', marginTop: -8 },
  err:      { color: '#ff6060', fontSize: 11, maxWidth: 320, textAlign: 'center', paddingHorizontal: 8 },
  hint:     { color: '#3a5070', fontSize: 10 },
});
