/**
 * Sand Timer — WebGPU Simulation
 *
 * Cellular-automaton falling sand inside an hourglass, rendered entirely on GPU.
 *
 * Architecture:
 *   • Two ping-pong storage buffers (grid_A / grid_B) of u32 cells.
 *   • Pass 1 each frame — "copy" compute: copies src → dst so we have a clean
 *     baseline to write the new state into.
 *   • Pass 2 each frame — "update" compute: each thread is one cell; SAND grains
 *     try to fall via atomicCompareExchangeWeak, so two grains can never claim
 *     the same empty cell (provably race-free).
 *   • Pass 3 — render: a full-screen-quad vertex shader + fragment shader that
 *     reads the updated buffer and colours each pixel by cell type.
 *
 * Cell types: EMPTY = 0 | SAND = 1 | WALL = 2
 */

import { useRef, useCallback, useState, useEffect } from 'react';
import { StyleSheet, View, Text, TouchableOpacity } from 'react-native';
import { Canvas } from 'react-native-wgpu';
import { useRoot, useFrame, useConfigureContext } from '@typegpu/react';

// ─── Grid dimensions ──────────────────────────────────────────────────────────

const GW = 120;         // grid width  (pixels wide per cell = canvas / GW)
const GH = 200;         // grid height
const CELL_COUNT = GW * GH;
const WORKGROUP = 8;    // compute workgroup edge size

// ─── Initial grid ─────────────────────────────────────────────────────────────

function buildGrid(sandOnTop: boolean): Uint32Array {
  const grid = new Uint32Array(CELL_COUNT).fill(2); // start all WALL

  const cx       = GW / 2;
  const outerHW  = GW / 2 - 4;   // half-width at top & bottom edges
  const neckHW   = 2;             // half-width at the neck

  // Carve the interior of the hourglass
  for (let y = 0; y < GH; y++) {
    const t       = y < GH / 2
      ? y / (GH / 2)                    // 0→1 top-half (widest→neck)
      : (y - GH / 2) / (GH / 2);       // 0→1 bottom-half (neck→widest)
    const halfW   = y < GH / 2
      ? outerHW * (1 - t) + neckHW * t
      : neckHW  * (1 - t) + outerHW * t;

    const left  = Math.ceil (cx - halfW);
    const right = Math.floor(cx + halfW);
    for (let x = left; x <= right; x++) {
      if (x >= 0 && x < GW) grid[y * GW + x] = 0; // EMPTY
    }
  }

  // Fill the appropriate half with sand (~65 % density)
  const sandTop    = 2;
  const sandBottom = GH / 2 - 4;
  const srcOffset  = sandOnTop ? 0 : GH / 2;

  for (let y = sandTop; y < sandBottom; y++) {
    for (let x = 0; x < GW; x++) {
      const idx = (y + srcOffset) * GW + x;
      if (grid[idx] === 0 && Math.random() < 0.65) grid[idx] = 1; // SAND
    }
  }

  return grid;
}

// ─── WGSL shaders ─────────────────────────────────────────────────────────────

const COPY_WGSL = /* wgsl */`
@group(0) @binding(0) var<storage, read>           src : array<u32>;
@group(0) @binding(1) var<storage, read_write>     dst : array<u32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i < ${CELL_COUNT}u) { dst[i] = src[i]; }
}
`;

const UPDATE_WGSL = /* wgsl */`
// Reads the current (immutable-this-frame) grid; writes the new grid
// using atomic compare-exchange so no two grains can land on the same cell.

@group(0) @binding(0) var<storage, read>           src    : array<u32>;
@group(0) @binding(1) var<storage, read_write>     dst    : array<atomic<u32>>;
@group(0) @binding(2) var<uniform>                 params : Params;

struct Params { phase : u32 }

const GW   : u32 = ${GW}u;
const GH   : u32 = ${GH}u;
const SAND : u32 = 1u;
const WALL : u32 = 2u;

fn src_cell(x: i32, y: i32) -> u32 {
  if (x < 0 || u32(x) >= GW || y < 0 || u32(y) >= GH) { return WALL; }
  return src[u32(y) * GW + u32(x)];
}

// Atomically claim cell (tx, ty) in dst if it was EMPTY in src.
// Returns true and writes SAND; otherwise leaves dst unchanged.
fn try_claim(tx: i32, ty: i32) -> bool {
  if (tx < 0 || u32(tx) >= GW || ty < 0 || u32(ty) >= GH) { return false; }
  if (src_cell(tx, ty) != 0u) { return false; }     // not empty in src
  let j = u32(ty) * GW + u32(tx);
  let r = atomicCompareExchangeWeak(&dst[j], 0u, SAND);
  return r.exchanged;
}

@compute @workgroup_size(${WORKGROUP}, ${WORKGROUP})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let x = i32(gid.x);
  let y = i32(gid.y);
  if (u32(x) >= GW || u32(y) >= GH) { return; }

  let i = u32(y) * GW + u32(x);
  if (src[i] != SAND) { return; }  // only move sand

  // 1. Try to fall straight down
  if (try_claim(x, y + 1)) {
    atomicStore(&dst[i], 0u);  // vacate source (safe: no other thread targets SAND cells)
    return;
  }

  // 2. Diagonal spread — alternate direction each frame + per-cell parity
  let go_left = ((u32(x) + u32(y) + params.phase) & 1u) == 0u;
  if (go_left) {
    if (try_claim(x - 1, y + 1)) { atomicStore(&dst[i], 0u); return; }
    if (try_claim(x + 1, y + 1)) { atomicStore(&dst[i], 0u); return; }
  } else {
    if (try_claim(x + 1, y + 1)) { atomicStore(&dst[i], 0u); return; }
    if (try_claim(x - 1, y + 1)) { atomicStore(&dst[i], 0u); return; }
  }
  // Grain stays — dst[i] already == SAND from the copy pass
}
`;

const RENDER_WGSL = /* wgsl */`
@group(0) @binding(0) var<storage, read> grid : array<u32>;

struct VOut {
  @builtin(position) pos : vec4f,
  @location(0)       uv  : vec2f,
}

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> VOut {
  // Two triangles forming a full-screen quad, UV origin top-left
  var xy = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f( 1.0, -1.0), vec2f(-1.0,  1.0),
    vec2f(-1.0,  1.0), vec2f( 1.0, -1.0), vec2f( 1.0,  1.0),
  );
  var uv = array<vec2f, 6>(
    vec2f(0.0, 1.0), vec2f(1.0, 1.0), vec2f(0.0, 0.0),
    vec2f(0.0, 0.0), vec2f(1.0, 1.0), vec2f(1.0, 0.0),
  );
  var o: VOut;
  o.pos = vec4f(xy[vi], 0.0, 1.0);
  o.uv  = uv[vi];
  return o;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let gx   = u32(in.uv.x * f32(${GW}u));
  let gy   = u32(in.uv.y * f32(${GH}u));
  let cell = grid[min(gy, ${GH - 1}u) * ${GW}u + min(gx, ${GW - 1}u)];

  switch (cell) {
    case 2u: {  // WALL — frosted glass panel
      return vec4f(0.10, 0.14, 0.22, 1.0);
    }
    case 1u: {  // SAND — warm gold with per-grain noise
      let h    = f32(gx * 1973u + gy * 9277u);
      let n    = fract(sin(h) * 43758.547);
      return vec4f(0.84 + n * 0.06, 0.62 + n * 0.08, 0.18 + n * 0.07, 1.0);
    }
    default: {  // EMPTY — dark void
      return vec4f(0.04, 0.07, 0.12, 1.0);
    }
  }
}
`;

// ─── GPU state ────────────────────────────────────────────────────────────────

interface GpuCtx {
  device        : GPUDevice;
  bufA          : GPUBuffer;
  bufB          : GPUBuffer;
  phaseUni      : GPUBuffer;
  copyPipe      : GPUComputePipeline;
  updatePipe    : GPUComputePipeline;
  renderPipe    : GPURenderPipeline;
  // bind-groups for A→B direction
  copyBG_AB     : GPUBindGroup;
  updateBG_AB   : GPUBindGroup;
  renderBG_B    : GPUBindGroup;
  // bind-groups for B→A direction
  copyBG_BA     : GPUBindGroup;
  updateBG_BA   : GPUBindGroup;
  renderBG_A    : GPUBindGroup;
}

function buildGpuCtx(device: GPUDevice, canvasFormat: GPUTextureFormat): GpuCtx {
  // ── Buffers ──────────────────────────────────────────────────────────────
  const bufUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const bufA = device.createBuffer({ size: CELL_COUNT * 4, usage: bufUsage });
  const bufB = device.createBuffer({ size: CELL_COUNT * 4, usage: bufUsage });

  const phaseUni = device.createBuffer({
    size: 16,   // minimum uniform size
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  // ── Copy pipeline ─────────────────────────────────────────────────────────
  const copyMod = device.createShaderModule({ code: COPY_WGSL });
  const copyBGL = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
  ]});
  const copyPipe = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [copyBGL] }),
    compute: { module: copyMod, entryPoint: 'main' },
  });

  // ── Update pipeline ───────────────────────────────────────────────────────
  const updateMod = device.createShaderModule({ code: UPDATE_WGSL });
  const updateBGL = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
    { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
  ]});
  const updatePipe = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [updateBGL] }),
    compute: { module: updateMod, entryPoint: 'main' },
  });

  // ── Render pipeline ───────────────────────────────────────────────────────
  const renderMod = device.createShaderModule({ code: RENDER_WGSL });
  const renderBGL = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
  ]});
  const renderPipe = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [renderBGL] }),
    vertex:   { module: renderMod, entryPoint: 'vs' },
    fragment: { module: renderMod, entryPoint: 'fs',
                targets: [{ format: canvasFormat }] },
    primitive: { topology: 'triangle-list' },
  });

  // ── Bind groups (both ping-pong directions) ───────────────────────────────
  const copyBG_AB = device.createBindGroup({ layout: copyBGL, entries: [
    { binding: 0, resource: { buffer: bufA } },
    { binding: 1, resource: { buffer: bufB } },
  ]});
  const copyBG_BA = device.createBindGroup({ layout: copyBGL, entries: [
    { binding: 0, resource: { buffer: bufB } },
    { binding: 1, resource: { buffer: bufA } },
  ]});
  const updateBG_AB = device.createBindGroup({ layout: updateBGL, entries: [
    { binding: 0, resource: { buffer: bufA } },
    { binding: 1, resource: { buffer: bufB } },
    { binding: 2, resource: { buffer: phaseUni } },
  ]});
  const updateBG_BA = device.createBindGroup({ layout: updateBGL, entries: [
    { binding: 0, resource: { buffer: bufB } },
    { binding: 1, resource: { buffer: bufA } },
    { binding: 2, resource: { buffer: phaseUni } },
  ]});
  const renderBG_A = device.createBindGroup({ layout: renderBGL, entries: [
    { binding: 0, resource: { buffer: bufA } },
  ]});
  const renderBG_B = device.createBindGroup({ layout: renderBGL, entries: [
    { binding: 0, resource: { buffer: bufB } },
  ]});

  return {
    device, bufA, bufB, phaseUni,
    copyPipe, updatePipe, renderPipe,
    copyBG_AB, updateBG_AB, renderBG_B,
    copyBG_BA, updateBG_BA, renderBG_A,
  };
}

// ─── Component ────────────────────────────────────────────────────────────────

export function SandTimerDemo() {
  const root = useRoot();
  const { ref, ctxRef } = useConfigureContext({ alphaMode: 'opaque' });

  // GPU context created lazily on first frame (needs canvas format)
  const gpuRef   = useRef<GpuCtx | null>(null);
  const frameRef = useRef(0);

  // Upload a fresh grid to both buffers and reset frame counter
  const loadGrid = useCallback((sandOnTop: boolean) => {
    const gpu = gpuRef.current;
    if (!gpu) return;
    const data = buildGrid(sandOnTop);
    // Uint32Array generic overload — cast avoids SharedArrayBuffer ambiguity
    gpu.device.queue.writeBuffer(gpu.bufA, 0, data.buffer as ArrayBuffer, 0, data.byteLength);
    gpu.device.queue.writeBuffer(gpu.bufB, 0, data.buffer as ArrayBuffer, 0, data.byteLength);
    frameRef.current = 0;
  }, []);

  const [flipped, setFlipped] = useState(false);

  const handleFlip = useCallback(() => {
    setFlipped(f => {
      loadGrid(f);   // if was flipped→sand was on bottom, now put it on top
      return !f;
    });
  }, [loadGrid]);

  useFrame(() => {
    const ctx = ctxRef.current;
    if (!ctx) return;

    // ── Lazy initialisation ──────────────────────────────────────────────
    if (!gpuRef.current) {
      const tex    = ctx.getCurrentTexture();
      const format = tex.format as GPUTextureFormat;
      gpuRef.current = buildGpuCtx(root.device, format);
      const data = buildGrid(true);
      gpuRef.current.device.queue.writeBuffer(gpuRef.current.bufA, 0, data.buffer as ArrayBuffer, 0, data.byteLength);
      gpuRef.current.device.queue.writeBuffer(gpuRef.current.bufB, 0, data.buffer as ArrayBuffer, 0, data.byteLength);
    }

    const gpu   = gpuRef.current;
    const frame = frameRef.current++;
    const useAB = (frame & 1) === 0;   // even frames: A→B, odd: B→A

    // Update phase uniform (alternates diagonal direction)
    const phaseData = new Uint32Array([frame & 1]);
    gpu.device.queue.writeBuffer(gpu.phaseUni, 0, phaseData);

    const enc = gpu.device.createCommandEncoder();

    // Pass 1: Copy src → dst  (initialises dst so grains that don't move stay)
    {
      const cp = enc.beginComputePass();
      cp.setPipeline(gpu.copyPipe);
      cp.setBindGroup(0, useAB ? gpu.copyBG_AB : gpu.copyBG_BA);
      cp.dispatchWorkgroups(Math.ceil(CELL_COUNT / 64));
      cp.end();
    }

    // Pass 2: Falling-sand update  (atomic CAS, reads src, writes dst)
    {
      const cp = enc.beginComputePass();
      cp.setPipeline(gpu.updatePipe);
      cp.setBindGroup(0, useAB ? gpu.updateBG_AB : gpu.updateBG_BA);
      cp.dispatchWorkgroups(
        Math.ceil(GW / WORKGROUP),
        Math.ceil(GH / WORKGROUP),
      );
      cp.end();
    }

    // Pass 3: Render  (read the freshly-written dst buffer)
    {
      const view = ctx.getCurrentTexture().createView();
      const rp   = enc.beginRenderPass({
        colorAttachments: [{
          view,
          clearValue: { r: 0.04, g: 0.07, b: 0.12, a: 1 },
          loadOp:  'clear',
          storeOp: 'store',
        }],
      });
      rp.setPipeline(gpu.renderPipe);
      rp.setBindGroup(0, useAB ? gpu.renderBG_B : gpu.renderBG_A);
      rp.draw(6);
      rp.end();
    }

    gpu.device.queue.submit([enc.finish()]);
    ctx.present?.();
  });

  return (
    <View style={s.wrap}>
      <Text style={s.title}>Sand Timer</Text>
      <Text style={s.subtitle}>WebGPU • falling-sand simulation</Text>

      <View style={s.canvasWrap}>
        <Canvas ref={ref} style={s.canvas} transparent={false} />
      </View>

      <TouchableOpacity style={s.btn} onPress={handleFlip} activeOpacity={0.75}>
        <Text style={s.btnTxt}>⟳  Flip</Text>
      </TouchableOpacity>
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const CANVAS_W = 300;
const CANVAS_H = CANVAS_W * (GH / GW);   // keep aspect ratio

const s = StyleSheet.create({
  wrap: {
    alignItems: 'center',
    gap: 12,
    paddingVertical: 8,
  },
  title: {
    color: '#fff',
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.4,
  },
  subtitle: {
    color: '#555',
    fontSize: 12,
    marginTop: -6,
  },
  canvasWrap: {
    borderRadius: 12,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#1e2535',
    shadowColor: '#000',
    shadowOpacity: 0.6,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 8 },
  },
  canvas: {
    width:  CANVAS_W,
    height: CANVAS_H,
  },
  btn: {
    backgroundColor: '#1d3860',
    paddingHorizontal: 36,
    paddingVertical: 13,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#2a5090',
  },
  btnTxt: {
    color: '#a8c8ff',
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
});
