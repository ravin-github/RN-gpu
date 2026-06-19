/**
 * Puzzle3D — a real 3×3×3 Rubik's Cube rendered with raw WebGPU.
 *
 *   • Swipe the background  → orbit the camera around the cube.
 *   • Swipe across a face   → twist that layer (like a real cube).
 *   • Shuffle button        → scramble with random turns.
 *
 * 27 cubies, each carrying baked sticker colors that travel with the cubie
 * as layers rotate. Layer turns update each cubie's integer grid position and
 * its orientation (a 3×3 basis), with a smooth animation in between.
 */

import { useRef, useMemo, useCallback, useState } from 'react';
import {
  StyleSheet, View, Text, PanResponder,
  TouchableOpacity, useWindowDimensions,
} from 'react-native';
import { Canvas } from 'react-native-wgpu';
import { useRoot, useFrame, useConfigureContext } from '@typegpu/react';

// ─── Constants ────────────────────────────────────────────────────────────────

const SPACING = 1.02;   // distance between cubie centers
const HALF    = 0.5;    // cubie half-size
const ANIM_MS = 150;
const FOVY    = 0.7;    // vertical field of view (radians)

type Vec3 = [number, number, number];

// Sticker palette (standard Rubik's scheme)
const RED    : Vec3 = [0.78, 0.15, 0.12];   // +X
const ORANGE : Vec3 = [0.95, 0.45, 0.10];   // -X
const WHITE  : Vec3 = [0.93, 0.93, 0.93];   // +Y (top)
const YELLOW : Vec3 = [0.98, 0.82, 0.10];   // -Y
const GREEN  : Vec3 = [0.10, 0.55, 0.22];   // +Z
const BLUE   : Vec3 = [0.10, 0.30, 0.78];   // -Z
const PLASTIC: Vec3 = [0.05, 0.05, 0.06];   // body + interior faces

const FLOATS_PER_VERT = 9;                 // pos(3) norm(3) color(3)
const VERTS_PER_CUBIE = 6 * 2 * 6;         // 6 faces × (plastic+sticker) × 6 verts
const MAX_VERTS       = 27 * VERTS_PER_CUBIE;

// ─── WGSL shader ─────────────────────────────────────────────────────────────

const SHADER = /* wgsl */`
struct Uni {
  mvp   : mat4x4<f32>,
  light : vec3<f32>,
  _pad  : f32,
}
@group(0) @binding(0) var<uniform> uni : Uni;

struct VOut {
  @builtin(position) clip : vec4<f32>,
  @location(0) n : vec3<f32>,
  @location(1) c : vec3<f32>,
}

@vertex fn vs(
  @location(0) p : vec3<f32>,
  @location(1) n : vec3<f32>,
  @location(2) c : vec3<f32>,
) -> VOut {
  return VOut(uni.mvp * vec4(p, 1.0), n, c);
}

@fragment fn fs(v : VOut) -> @location(0) vec4<f32> {
  let d = max(dot(normalize(v.n), uni.light), 0.0);
  let b = 0.42 + d * 0.58;
  return vec4(v.c * b, 1.0);
}
`;

// ─── Canonical cubie geometry ──────────────────────────────────────────────────
// 6 faces; each face emits a black "plastic" quad plus an inset colored sticker.

interface Quad { normal: Vec3; corners: [Vec3, Vec3, Vec3, Vec3]; faceIdx: number; sticker: boolean; }

function buildCanonicalQuads(): Quad[] {
  const h = HALF;
  // corners listed CCW; cullMode is 'none' so winding is not critical
  const faces: { n: Vec3; c: [Vec3,Vec3,Vec3,Vec3]; idx: number }[] = [
    { n: [ 1,0,0], idx: 0, c: [[h,-h,h],[h,-h,-h],[h,h,-h],[h,h,h]] },
    { n: [-1,0,0], idx: 1, c: [[-h,-h,-h],[-h,-h,h],[-h,h,h],[-h,h,-h]] },
    { n: [0, 1,0], idx: 2, c: [[-h,h,h],[h,h,h],[h,h,-h],[-h,h,-h]] },
    { n: [0,-1,0], idx: 3, c: [[-h,-h,-h],[h,-h,-h],[h,-h,h],[-h,-h,h]] },
    { n: [0,0, 1], idx: 4, c: [[-h,-h,h],[h,-h,h],[h,h,h],[-h,h,h]] },
    { n: [0,0,-1], idx: 5, c: [[h,-h,-h],[-h,-h,-h],[-h,h,-h],[h,h,-h]] },
  ];

  const quads: Quad[] = [];
  for (const f of faces) {
    // plastic backing quad
    quads.push({ normal: f.n, corners: f.c, faceIdx: f.idx, sticker: false });
    // inset sticker quad, pushed slightly outward
    const center: Vec3 = [f.n[0]*h, f.n[1]*h, f.n[2]*h];
    const eps = 0.012, scale = 0.82;
    const inset = f.c.map((p) => [
      center[0] + (p[0]-center[0])*scale + f.n[0]*eps,
      center[1] + (p[1]-center[1])*scale + f.n[1]*eps,
      center[2] + (p[2]-center[2])*scale + f.n[2]*eps,
    ] as Vec3) as [Vec3,Vec3,Vec3,Vec3];
    quads.push({ normal: f.n, corners: inset, faceIdx: f.idx, sticker: true });
  }
  return quads;
}

const CANON = buildCanonicalQuads();

// ─── Cubie model ────────────────────────────────────────────────────────────────

interface Cubie {
  pos : Vec3;           // integer grid coords, each ∈ {-1,0,1}
  cx  : Vec3;           // orientation basis: where local +X points, in world
  cy  : Vec3;
  cz  : Vec3;
  stickers: Vec3[];     // 6 colors indexed by face [+X,-X,+Y,-Y,+Z,-Z]
}

function makeSolved(): Cubie[] {
  const cubies: Cubie[] = [];
  for (let x = -1; x <= 1; x++)
    for (let y = -1; y <= 1; y++)
      for (let z = -1; z <= 1; z++) {
        cubies.push({
          pos: [x, y, z],
          cx: [1,0,0], cy: [0,1,0], cz: [0,0,1],
          stickers: [
            x ===  1 ? RED    : PLASTIC,
            x === -1 ? ORANGE : PLASTIC,
            y ===  1 ? WHITE  : PLASTIC,
            y === -1 ? YELLOW : PLASTIC,
            z ===  1 ? GREEN  : PLASTIC,
            z === -1 ? BLUE   : PLASTIC,
          ],
        });
      }
  return cubies;
}

// Rotate a vector 90° about a world axis (0=X,1=Y,2=Z), dir = ±1
function rot90(v: Vec3, axis: number, dir: number): Vec3 {
  const [x, y, z] = v;
  const s = dir;
  if (axis === 0) return [x, -z*s, y*s];
  if (axis === 1) return [z*s, y, -x*s];
  return [-y*s, x*s, z];
}

// Continuous rotation about a world axis by angle θ
function rotA(v: Vec3, axis: number, c: number, s: number): Vec3 {
  const [x, y, z] = v;
  if (axis === 0) return [x, y*c - z*s, y*s + z*c];
  if (axis === 1) return [x*c + z*s, y, -x*s + z*c];
  return [x*c - y*s, x*s + y*c, z];
}

// Apply a finished 90° turn to all cubies in the layer
function applyTurn(cubies: Cubie[], axis: number, layer: number, dir: number) {
  for (const cu of cubies) {
    if (Math.round(cu.pos[axis]) !== layer) continue;
    cu.pos = rot90(cu.pos, axis, dir).map(Math.round) as Vec3;
    cu.cx  = rot90(cu.cx, axis, dir);
    cu.cy  = rot90(cu.cy, axis, dir);
    cu.cz  = rot90(cu.cz, axis, dir);
  }
}

function isSolved(cubies: Cubie[]): boolean {
  // Solved ⇔ every cubie back to identity orientation
  for (const cu of cubies) {
    if (Math.abs(cu.cx[0]-1) > 0.01) return false;
    if (Math.abs(cu.cy[1]-1) > 0.01) return false;
    if (Math.abs(cu.cz[2]-1) > 0.01) return false;
  }
  return true;
}

// ─── Matrix helpers (column-major) ─────────────────────────────────────────────

function mat4Mul(a: Float32Array, b: Float32Array): Float32Array<ArrayBuffer> {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let v = 0;
      for (let k = 0; k < 4; k++) v += a[k*4+r] * b[c*4+k];
      o[c*4+r] = v;
    }
  return o;
}

function perspMat(fovy: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovy / 2);
  const m = new Float32Array(16);
  m[0] = f/aspect; m[5] = f; m[10] = far/(near-far); m[11] = -1; m[14] = near*far/(near-far);
  return m;
}

function lookAtMat(ex: number, ey: number, ez: number): Float32Array {
  // forward = normalize(target(0) - eye)
  const fl = Math.sqrt(ex*ex+ey*ey+ez*ez)+1e-8;
  const fx = -ex/fl, fy = -ey/fl, fz = -ez/fl;
  // right = normalize(cross(forward, worldUp(0,1,0)))
  let rx = fz, ry = 0, rz = -fx;
  const rl = Math.sqrt(rx*rx+ry*ry+rz*rz)+1e-8; rx/=rl; ry/=rl; rz/=rl;
  // up = cross(right, forward)
  const ux = ry*fz - rz*fy;
  const uy = rz*fx - rx*fz;
  const uz = rx*fy - ry*fx;
  const m = new Float32Array(16);
  m[0]=rx; m[1]=ux; m[2]=-fx; m[3]=0;
  m[4]=ry; m[5]=uy; m[6]=-fy; m[7]=0;
  m[8]=rz; m[9]=uz; m[10]=-fz; m[11]=0;
  m[12]=-(rx*ex+ry*ey+rz*ez);
  m[13]=-(ux*ex+uy*ey+uz*ez);
  m[14]=  fx*ex+fy*ey+fz*ez;
  m[15]=1;
  return m;
}

// Project a world point to pixel coords
function worldToPixel(vp: Float32Array, w: number, h: number, p: Vec3): [number, number] {
  const X = vp[0]*p[0]+vp[4]*p[1]+vp[8]*p[2]+vp[12];
  const Y = vp[1]*p[0]+vp[5]*p[1]+vp[9]*p[2]+vp[13];
  const W = vp[3]*p[0]+vp[7]*p[1]+vp[11]*p[2]+vp[15];
  const iw = 1/(W || 1e-6);
  const ndcx = X*iw, ndcy = Y*iw;
  return [(ndcx*0.5+0.5)*w, (1-(ndcy*0.5+0.5))*h];
}

// ─── GPU resources ──────────────────────────────────────────────────────────────

interface Gpu {
  pipeline : GPURenderPipeline;
  vertBuf  : GPUBuffer;
  uniBuf   : GPUBuffer;
  bindGroup: GPUBindGroup;
  depthTex : GPUTexture | null;
  depthW   : number;
  depthH   : number;
}

interface Turn { axis: number; layer: number; dir: number; startMs: number; }

// ─── Component ────────────────────────────────────────────────────────────────

export function Puzzle3D() {
  const root = useRoot();
  const { ref, ctxRef } = useConfigureContext({ alphaMode: 'opaque' });
  const { width: winW, height: winH } = useWindowDimensions();

  const gpuRef    = useRef<Gpu | null>(null);
  const cubiesRef = useRef<Cubie[]>(makeSolved());
  const turnRef   = useRef<Turn | null>(null);
  const [moves, setMoves]   = useState(0);
  const [solved, setSolved] = useState(true);

  const camRef = useRef({ theta: 0.6, phi: 0.5, radius: 15 });

  // Per-frame hit-test data
  const vpRef     = useRef<Float32Array<ArrayBuffer>>(new Float32Array(16));
  const eyeRef    = useRef<Vec3>([0, 0, 7.5]);
  const canvasRef = useRef({ w: 360, h: 500 });
  const aspectRef = useRef(1);
  const basisRef  = useRef<{ r: Vec3; u: Vec3; f: Vec3 }>({ r: [1,0,0], u: [0,1,0], f: [0,0,-1] });

  // Pan tracking
  const panRef = useRef({
    baseTheta: 0, basePhi: 0,
    grab: null as null | { pos: Vec3; n: Vec3; center: Vec3 },
  });

  // ── Ray-cast a touch pixel against the cube to find the exact face hit ────────
  const pickFace = useCallback((px: number, py: number) => {
    const cubies = cubiesRef.current;
    const eye = eyeRef.current;
    const { w, h } = canvasRef.current;
    const { r, u, f } = basisRef.current;
    const aspect = aspectRef.current;

    // Build a world-space ray from the camera through the touched pixel
    const ty = Math.tan(FOVY / 2), tx = ty * aspect;
    const ndcx = (px / w) * 2 - 1;
    const ndcy = 1 - (py / h) * 2;
    let dx = r[0]*ndcx*tx + u[0]*ndcy*ty + f[0];
    let dy = r[1]*ndcx*tx + u[1]*ndcy*ty + f[1];
    let dz = r[2]*ndcx*tx + u[2]*ndcy*ty + f[2];
    const dl = Math.hypot(dx, dy, dz) || 1; dx/=dl; dy/=dl; dz/=dl;

    let best: { pos: Vec3; n: Vec3; center: Vec3 } | null = null;
    let bestT = Infinity;
    const faceNormalsLocal: Vec3[] = [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]];

    for (const cu of cubies) {
      const { cx, cy, cz, pos } = cu;
      const base: Vec3 = [pos[0]*SPACING, pos[1]*SPACING, pos[2]*SPACING];
      for (let fi = 0; fi < 6; fi++) {
        if (cu.stickers[fi] === PLASTIC) continue;
        const nl = faceNormalsLocal[fi];
        const n: Vec3 = [
          cx[0]*nl[0]+cy[0]*nl[1]+cz[0]*nl[2],
          cx[1]*nl[0]+cy[1]*nl[1]+cz[1]*nl[2],
          cx[2]*nl[0]+cy[2]*nl[1]+cz[2]*nl[2],
        ];
        const denom = dx*n[0] + dy*n[1] + dz*n[2];
        if (denom > -1e-4) continue; // skip faces not facing the ray
        const center: Vec3 = [base[0]+n[0]*HALF, base[1]+n[1]*HALF, base[2]+n[2]*HALF];
        const t = ((center[0]-eye[0])*n[0] + (center[1]-eye[1])*n[1] + (center[2]-eye[2])*n[2]) / denom;
        if (t <= 0 || t >= bestT) continue;
        const hx = eye[0]+dx*t, hy = eye[1]+dy*t, hz = eye[2]+dz*t;
        // Hit must lie within the cubie face square (faces are axis-aligned at rest)
        if (Math.abs(hx-center[0]) > HALF+1e-3) continue;
        if (Math.abs(hy-center[1]) > HALF+1e-3) continue;
        if (Math.abs(hz-center[2]) > HALF+1e-3) continue;
        bestT = t;
        best = { pos: [...pos] as Vec3, n, center };
      }
    }
    return best;
  }, []);

  // ── Decide and start a layer turn from a swipe ────────────────────────────────
  const startTurnFromSwipe = useCallback((
    grab: { pos: Vec3; n: Vec3; center: Vec3 }, dx: number, dy: number,
  ) => {
    if (turnRef.current) return;
    const vp = vpRef.current;
    const { w, h } = canvasRef.current;
    const nAxis = grab.n[0] ? 0 : grab.n[1] ? 1 : 2;

    // candidate in-plane world axes (the two that aren't the face normal)
    const axes: Vec3[] = [[1,0,0],[0,1,0],[0,0,1]];
    let bestScore = 0; let moveVec: Vec3 | null = null;
    const sl = Math.hypot(dx, dy) || 1;
    for (let a = 0; a < 3; a++) {
      if (a === nAxis) continue;
      const p1: Vec3 = [grab.center[0]+axes[a][0]*0.6, grab.center[1]+axes[a][1]*0.6, grab.center[2]+axes[a][2]*0.6];
      const [s0x, s0y] = worldToPixel(vp, w, h, grab.center);
      const [s1x, s1y] = worldToPixel(vp, w, h, p1);
      let ddx = s1x - s0x, ddy = s1y - s0y;
      const dl = Math.hypot(ddx, ddy) || 1; ddx /= dl; ddy /= dl;
      const score = (dx/sl)*ddx + (dy/sl)*ddy; // dot of swipe with axis screen dir
      if (Math.abs(score) > Math.abs(bestScore)) {
        bestScore = score;
        const sgn = score > 0 ? 1 : -1;
        moveVec = [axes[a][0]*sgn, axes[a][1]*sgn, axes[a][2]*sgn];
      }
    }
    if (!moveVec) return;

    // rotation axis = cross(faceNormal, moveVec)
    const n = grab.n;
    const rx = n[1]*moveVec[2] - n[2]*moveVec[1];
    const ry = n[2]*moveVec[0] - n[0]*moveVec[2];
    const rz = n[0]*moveVec[1] - n[1]*moveVec[0];
    let axis = -1, dir = 1;
    if (Math.abs(rx) > 0.5) { axis = 0; dir = Math.sign(rx); }
    else if (Math.abs(ry) > 0.5) { axis = 1; dir = Math.sign(ry); }
    else if (Math.abs(rz) > 0.5) { axis = 2; dir = Math.sign(rz); }
    if (axis < 0) return;

    const layer = Math.round(grab.pos[axis]);
    turnRef.current = { axis, layer, dir, startMs: performance.now() };
    setMoves(m => m + 1);
    setSolved(false);
  }, []);

  // ── PanResponder ──────────────────────────────────────────────────────────────
  const panResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) > 4 || Math.abs(g.dy) > 4,

    onPanResponderGrant: (e) => {
      const { locationX, locationY } = e.nativeEvent;
      panRef.current = {
        baseTheta: camRef.current.theta,
        basePhi: camRef.current.phi,
        grab: pickFace(locationX, locationY),
      };
    },

    onPanResponderMove: (_, g) => {
      const p = panRef.current;
      // Orbit only when the drag did NOT start on a cube face
      if (!p.grab) {
        const { w, h } = canvasRef.current;
        camRef.current.theta = p.baseTheta - (g.dx / w) * Math.PI * 2;
        camRef.current.phi = Math.max(-1.45, Math.min(1.45, p.basePhi + (g.dy / h) * Math.PI * 1.3));
      }
    },

    onPanResponderRelease: (_, g) => {
      const p = panRef.current;
      if (p.grab && Math.hypot(g.dx, g.dy) > 10) {
        startTurnFromSwipe(p.grab, g.dx, g.dy);
      }
    },
  }), [pickFace, startTurnFromSwipe]);

  // ── Shuffle ───────────────────────────────────────────────────────────────────
  const handleShuffle = useCallback(() => {
    if (turnRef.current) return;
    const cubies = cubiesRef.current;
    for (let i = 0; i < 25; i++) {
      const axis = Math.floor(Math.random() * 3);
      const layer = Math.floor(Math.random() * 3) - 1;
      const dir = Math.random() < 0.5 ? 1 : -1;
      applyTurn(cubies, axis, layer, dir);
    }
    setMoves(0);
    setSolved(false);
  }, []);

  // ── Build the vertex buffer for the current frame ─────────────────────────────
  const buildVerts = useCallback((data: Float32Array): number => {
    const cubies = cubiesRef.current;
    const turn = turnRef.current;
    let c = 0, s = 0;
    if (turn) {
      const t = Math.min((performance.now() - turn.startMs) / ANIM_MS, 1);
      const ease = t * t * (3 - 2 * t);
      const ang = turn.dir * (Math.PI / 2) * ease;
      c = Math.cos(ang); s = Math.sin(ang);
    }

    let o = 0;
    for (const cu of cubies) {
      const { cx, cy, cz, pos, stickers } = cu;
      const inLayer = turn && Math.round(pos[turn.axis]) === turn.layer;
      const base: Vec3 = [pos[0]*SPACING, pos[1]*SPACING, pos[2]*SPACING];

      for (const q of CANON) {
        const col = q.sticker ? stickers[q.faceIdx] : PLASTIC;
        // world normal via orientation basis
        let nx = cx[0]*q.normal[0]+cy[0]*q.normal[1]+cz[0]*q.normal[2];
        let ny = cx[1]*q.normal[0]+cy[1]*q.normal[1]+cz[1]*q.normal[2];
        let nz = cx[2]*q.normal[0]+cy[2]*q.normal[1]+cz[2]*q.normal[2];
        if (inLayer) { const r = rotA([nx,ny,nz], turn!.axis, c, s); nx=r[0]; ny=r[1]; nz=r[2]; }

        const verts: Vec3[] = [];
        for (const lp of q.corners) {
          // local → world via orientation, then translate
          let wx = base[0] + cx[0]*lp[0]+cy[0]*lp[1]+cz[0]*lp[2];
          let wy = base[1] + cx[1]*lp[0]+cy[1]*lp[1]+cz[1]*lp[2];
          let wz = base[2] + cx[2]*lp[0]+cy[2]*lp[1]+cz[2]*lp[2];
          if (inLayer) { const r = rotA([wx,wy,wz], turn!.axis, c, s); wx=r[0]; wy=r[1]; wz=r[2]; }
          verts.push([wx, wy, wz]);
        }
        const emit = (v: Vec3) => {
          data[o++] = v[0]; data[o++] = v[1]; data[o++] = v[2];
          data[o++] = nx;   data[o++] = ny;   data[o++] = nz;
          data[o++] = col[0]; data[o++] = col[1]; data[o++] = col[2];
        };
        emit(verts[0]); emit(verts[1]); emit(verts[2]);
        emit(verts[0]); emit(verts[2]); emit(verts[3]);
      }
    }
    return o / FLOATS_PER_VERT;
  }, []);

  // ── Render loop ─────────────────────────────────────────────────────────────
  const vertScratch = useMemo(() => new Float32Array(MAX_VERTS * FLOATS_PER_VERT), []);

  useFrame(() => {
    const ctx = ctxRef.current;
    if (!ctx) return;

    const surf = ctx.getCurrentTexture();
    const tw = surf.width, th = surf.height;

    if (!gpuRef.current) {
      const fmt = surf.format as GPUTextureFormat;
      const device = root.device;
      const shader = device.createShaderModule({ code: SHADER });
      const pipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: {
          module: shader, entryPoint: 'vs',
          buffers: [{
            arrayStride: FLOATS_PER_VERT * 4,
            attributes: [
              { shaderLocation: 0, offset: 0,  format: 'float32x3' },
              { shaderLocation: 1, offset: 12, format: 'float32x3' },
              { shaderLocation: 2, offset: 24, format: 'float32x3' },
            ],
          }],
        },
        fragment: { module: shader, entryPoint: 'fs', targets: [{ format: fmt }] },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
      });
      const vertBuf = device.createBuffer({
        size: MAX_VERTS * FLOATS_PER_VERT * 4,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      const uniBuf = device.createBuffer({
        size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: uniBuf } }],
      });
      gpuRef.current = { pipeline, vertBuf, uniBuf, bindGroup, depthTex: null, depthW: 0, depthH: 0 };
    }
    const gpu = gpuRef.current;

    if (!gpu.depthTex || gpu.depthW !== tw || gpu.depthH !== th) {
      gpu.depthTex?.destroy();
      gpu.depthTex = root.device.createTexture({
        size: [tw, th], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      gpu.depthW = tw; gpu.depthH = th;
    }

    // Finalize a completed turn before building geometry
    const turn = turnRef.current;
    if (turn && (performance.now() - turn.startMs) / ANIM_MS >= 1) {
      applyTurn(cubiesRef.current, turn.axis, turn.layer, turn.dir);
      turnRef.current = null;
      if (isSolved(cubiesRef.current)) setSolved(true);
    }

    // Camera
    const { theta, phi, radius } = camRef.current;
    const ex = radius * Math.sin(theta) * Math.cos(phi);
    const ey = radius * Math.sin(phi);
    const ez = radius * Math.cos(theta) * Math.cos(phi);
    eyeRef.current = [ex, ey, ez];

    // Camera basis (must match lookAtMat) for touch ray-casting
    const fl = Math.hypot(ex, ey, ez) || 1e-8;
    const fwd: Vec3 = [-ex/fl, -ey/fl, -ez/fl];
    let rgx = fwd[2], rgy = 0, rgz = -fwd[0];
    const rgl = Math.hypot(rgx, rgy, rgz) || 1e-8; rgx/=rgl; rgy/=rgl; rgz/=rgl;
    const rt: Vec3 = [rgx, rgy, rgz];
    const up: Vec3 = [
      rt[1]*fwd[2]-rt[2]*fwd[1],
      rt[2]*fwd[0]-rt[0]*fwd[2],
      rt[0]*fwd[1]-rt[1]*fwd[0],
    ];
    basisRef.current = { r: rt, u: up, f: fwd };
    aspectRef.current = tw / th;

    const proj = perspMat(FOVY, tw / th, 0.1, 30);
    const view = lookAtMat(ex, ey, ez);
    const vp = mat4Mul(proj, view);
    vpRef.current = vp;

    const lx = 0.4, ly = 0.9, lz = 0.6;
    const ll = Math.hypot(lx, ly, lz);
    const uni = new Float32Array(20);
    uni.set(vp, 0);
    uni[16] = lx/ll; uni[17] = ly/ll; uni[18] = lz/ll; uni[19] = 0;
    root.device.queue.writeBuffer(gpu.uniBuf, 0, uni.buffer as ArrayBuffer, 0, uni.byteLength);

    const count = buildVerts(vertScratch);
    root.device.queue.writeBuffer(gpu.vertBuf, 0, vertScratch.buffer as ArrayBuffer, 0, count * FLOATS_PER_VERT * 4);

    const enc = root.device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view: surf.createView(),
        clearValue: { r: 0.10, g: 0.10, b: 0.12, a: 1 },
        loadOp: 'clear', storeOp: 'store',
      }],
      depthStencilAttachment: {
        view: gpu.depthTex.createView(),
        depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store',
      },
    });
    pass.setPipeline(gpu.pipeline);
    pass.setBindGroup(0, gpu.bindGroup);
    pass.setVertexBuffer(0, gpu.vertBuf);
    pass.draw(count);
    pass.end();
    root.device.queue.submit([enc.finish()]);
    ctx.present?.();
  });

  const canvasW = winW;
  const canvasH = winH;
  canvasRef.current = { w: canvasW, h: canvasH };

  return (
    <View style={st.root}>
      {/* Full-screen cube; pan handlers cover the whole canvas */}
      <View {...panResponder.panHandlers} style={StyleSheet.absoluteFill}>
        <Canvas ref={ref} style={{ width: canvasW, height: canvasH }} />
      </View>

      {/* Floating Shuffle button at the top */}
      <TouchableOpacity style={st.btn} onPress={handleShuffle} activeOpacity={0.75}>
        <Text style={st.btnTxt}>{solved ? 'Shuffle' : `Shuffle · ${moves}`}</Text>
      </TouchableOpacity>
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const st = StyleSheet.create({
  root: { flex: 1 },
  btn: {
    position: 'absolute',
    top: 64,
    alignSelf: 'center',
    backgroundColor: 'rgba(26,53,96,0.85)',
    paddingHorizontal: 40, paddingVertical: 12,
    borderRadius: 24, borderWidth: 1, borderColor: '#2a5090',
  },
  btnTxt: { color: '#cfe2ff', fontSize: 15, fontWeight: '600', letterSpacing: 0.3 },
});
