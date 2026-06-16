/**
 * 3D falling-sand cellular automaton inside an hourglass volume.
 * Raw WebGPU compute + instanced billboard render.
 */

export const GX = 38;
export const GY = 128;
export const GZ = 38;
export const CELL_COUNT = GX * GY * GZ;
const WG = 4;

const EMPTY = 0;
const SAND  = 1;
const WALL  = 2;

function halfWidthAtRow(iy: number): number {
  const t = iy < GY / 2 ? iy / (GY / 2) : (iy - GY / 2) / (GY / 2);
  const outer = GX / 2 - 2;
  const neck  = 1.6;
  return iy < GY / 2 ? outer * (1 - t) + neck * t : neck * (1 - t) + outer * t;
}

export function buildGrid3D(sandOnTop: boolean): Uint32Array {
  const grid = new Uint32Array(CELL_COUNT).fill(WALL);
  const cx = GX / 2;
  const cz = GZ / 2;

  for (let iz = 0; iz < GZ; iz++) {
    for (let iy = 0; iy < GY; iy++) {
      const hw = halfWidthAtRow(iy);
      for (let ix = 0; ix < GX; ix++) {
        const dx = ix - cx;
        const dz = iz - cz;
        if (dx * dx + dz * dz <= hw * hw) {
          grid[ix + iy * GX + iz * GX * GY] = EMPTY;
        }
      }
    }
  }

  // Fill only the portion of the bulb nearest the neck so the timer starts
  // ~70% full (an air gap at the far end) rather than packed to the brim.
  const FILL_FRAC = 0.70;
  const lo = sandOnTop ? 2 : GY / 2 + 2;
  const hi = sandOnTop ? GY / 2 - 3 : GY - 3;
  const y0 = Math.floor(hi - (hi - lo) * FILL_FRAC);
  const y1 = hi;
  for (let iz = 1; iz < GZ - 1; iz++) {
    for (let iy = y0; iy < y1; iy++) {
      for (let ix = 1; ix < GX - 1; ix++) {
        const i = ix + iy * GX + iz * GX * GY;
        if (grid[i] === EMPTY && Math.random() < 0.70) grid[i] = SAND;
      }
    }
  }
  return grid;
}

export function countSandHalves(grid: Uint32Array): { top: number; bottom: number } {
  let top = 0;
  let bottom = 0;
  for (let iz = 0; iz < GZ; iz++) {
    for (let iy = 0; iy < GY; iy++) {
      for (let ix = 0; ix < GX; ix++) {
        const i = ix + iy * GX + iz * GX * GY;
        if (grid[i] !== SAND) continue;
        if (iy < GY / 2) top++;
        else bottom++;
      }
    }
  }
  return { top, bottom };
}

const COPY_WGSL = /* wgsl */`
@group(0) @binding(0) var<storage, read>       src : array<u32>;
@group(0) @binding(1) var<storage, read_write> dst : array<u32>;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i < ${CELL_COUNT}u) { dst[i] = src[i]; }
}`;

// Rotates the whole grid 180° about the X axis (iy/iz/ix inverted). A physical
// flip: settled grains at the bottom move to the top and fall again, mid-drain
// progress preserved. Shares COPY's bind-group layout (read src, write dst).
const FLIP_WGSL = /* wgsl */`
@group(0) @binding(0) var<storage, read>       src : array<u32>;
@group(0) @binding(1) var<storage, read_write> dst : array<u32>;
const GX : u32 = ${GX}u;
const GY : u32 = ${GY}u;
const GZ : u32 = ${GZ}u;
@compute @workgroup_size(256)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= ${CELL_COUNT}u) { return; }
  let z = i / (GX * GY);
  let rem = i % (GX * GY);
  let y = rem / GX;
  let x = rem % GX;
  // 180° rotation about the X axis: invert Y and Z, keep X. (A full x/y/z
  // inversion would be a mirror, not a rotation, and wouldn't match the
  // visual tumble that rotates about X.)
  let s = x + (GY - 1u - y) * GX + (GZ - 1u - z) * GX * GY;
  dst[i] = src[s];
}`;

const UPDATE_WGSL = /* wgsl */`
@group(0) @binding(0) var<storage, read>           src : array<u32>;
@group(0) @binding(1) var<storage, read_write>     dst : array<atomic<u32>>;
@group(0) @binding(2) var<uniform>                 params : Params;
struct Params { phase : u32, shake : u32 }

const GX : u32 = ${GX}u;
const GY : u32 = ${GY}u;
const GZ : u32 = ${GZ}u;
const SAND : u32 = 1u;

fn idx(x: i32, y: i32, z: i32) -> u32 {
  return u32(x) + u32(y) * GX + u32(z) * GX * GY;
}

fn src_at(x: i32, y: i32, z: i32) -> u32 {
  if (x < 0 || u32(x) >= GX || y < 0 || u32(y) >= GY || z < 0 || u32(z) >= GZ) { return 2u; }
  return src[idx(x, y, z)];
}

fn try_claim(x: i32, y: i32, z: i32) -> bool {
  if (src_at(x, y, z) != 0u) { return false; }
  let j = idx(x, y, z);
  return atomicCompareExchangeWeak(&dst[j], 0u, SAND).exchanged;
}

@compute @workgroup_size(${WG}, ${WG}, ${WG})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let x = i32(gid.x);
  let y = i32(gid.y);
  let z = i32(gid.z);
  if (u32(x) >= GX || u32(y) >= GY || u32(z) >= GZ) { return; }
  let i = idx(x, y, z);
  if (src[i] != SAND) { return; }

  if (try_claim(x, y + 1, z)) { atomicStore(&dst[i], 0u); return; }

  let parity = (u32(x) + u32(y) + u32(z) + params.phase + params.shake) & 1u;
  if (parity == 0u) {
    if (try_claim(x - 1, y + 1, z))     { atomicStore(&dst[i], 0u); return; }
    if (try_claim(x + 1, y + 1, z))     { atomicStore(&dst[i], 0u); return; }
    if (try_claim(x,     y + 1, z - 1)) { atomicStore(&dst[i], 0u); return; }
    if (try_claim(x,     y + 1, z + 1)) { atomicStore(&dst[i], 0u); return; }
  } else {
    if (try_claim(x + 1, y + 1, z))     { atomicStore(&dst[i], 0u); return; }
    if (try_claim(x - 1, y + 1, z))     { atomicStore(&dst[i], 0u); return; }
    if (try_claim(x,     y + 1, z + 1)) { atomicStore(&dst[i], 0u); return; }
    if (try_claim(x,     y + 1, z - 1)) { atomicStore(&dst[i], 0u); return; }
  }
}`;

const SAND_RENDER_WGSL = /* wgsl */`
struct Scene { mvp : mat4x4f, flipRot : f32, time : f32, _p : vec2f }
@group(0) @binding(0) var<storage, read> grid : array<u32>;
@group(0) @binding(1) var<uniform>         scene : Scene;

const GX : u32 = ${GX}u;
const GY : u32 = ${GY}u;
const GZ : u32 = ${GZ}u;

// Glass profile constants — kept in sync with Sand3DTimer.tsx so grains land
// inside the rendered glass shell.
const NECK : f32 = 0.042;
const BULB_MAX : f32 = 0.466;
const GLASS_THICK : f32 = 0.018;

fn sand_bulb_r(y: f32) -> f32 {
  let ay = abs(y);
  let bulge = pow(ay, 0.52) * (1.0 + 0.14 * ay * (1.0 - ay));
  let br = NECK + (BULB_MAX - NECK) * bulge;
  let gr = max(br - GLASS_THICK, NECK * 0.32);
  return gr * 0.87;
}

// Normalised cavity half-width (in fx units) at grid row iy — matches the CPU
// halfWidthAtRow used to carve the EMPTY interior.
fn row_half_width(iy: f32) -> f32 {
  let half = f32(GY) * 0.5;
  let outer = f32(GX) * 0.5 - 2.0;
  let neck = 1.6;
  var hw : f32;
  if (iy < half) {
    let t = iy / half;
    hw = outer * (1.0 - t) + neck * t;
  } else {
    let t = (iy - half) / half;
    hw = neck * (1.0 - t) + outer * t;
  }
  return hw / f32(GX);
}

fn cell_pos(ix: u32, iy: u32, iz: u32) -> vec3f {
  let fx = (f32(ix) + 0.5) / f32(GX) - 0.5;
  let fy = 1.0 - 2.0 * (f32(iy) + 0.5) / f32(GY);
  let fz = (f32(iz) + 0.5) / f32(GZ) - 0.5;
  // Scale the cell's position within its row's cavity out to the live bulb
  // radius at that height, so grains exactly fill the glass interior.
  let hwn = row_half_width(f32(iy));
  let wr = sand_bulb_r(fy);
  let sc = wr / max(hwn, 0.0001);
  return vec3f(fx * sc, fy, fz * sc);
}

fn rot_x(p: vec3f, a: f32) -> vec3f {
  let c = cos(a); let s = sin(a);
  return vec3f(p.x, p.y * c - p.z * s, p.y * s + p.z * c);
}

struct VOut {
  @builtin(position) pos : vec4f,
  @location(0) uv : vec2f,
  @location(1) worldY : f32,
  @location(2) seed : f32,
}

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  var quad = array<vec2f, 6>(
    vec2f(-1,-1), vec2f(1,-1), vec2f(-1,1), vec2f(-1,1), vec2f(1,-1), vec2f(1,1),
  );
  let iz = ii / (GX * GY);
  let rem = ii % (GX * GY);
  let iy = rem / GX;
  let ix = rem % GX;
  let cell = grid[ii];
  var o: VOut;
  if (cell != 1u) {
    o.pos = vec4f(0.0, 0.0, -2.0, 1.0);
    o.uv = vec2f(0.0); o.worldY = 0.0; o.seed = 0.0;
    return o;
  }
  let wp = rot_x(cell_pos(ix, iy, iz), scene.flipRot);
  let clip = scene.mvp * vec4f(wp, 1.0);
  let qv = quad[vi];
  // Per-grain size jitter so the sand looks granular rather than a uniform mesh.
  // Grains still overlap their neighbours so the volume reads as solid.
  let szj = 0.80 + fract(f32(ii) * 0.0137) * 0.45;
  let gsz = 0.0125 * szj;
  o.pos = vec4f(clip.x + qv.x * gsz * clip.w, clip.y + qv.y * gsz * clip.w, clip.z, clip.w);
  o.uv = qv * 0.5 + 0.5;
  o.worldY = wp.y;
  o.seed = fract(f32(ii) * 0.0137);
  return o;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let cx = in.uv.x - 0.5; let cy = in.uv.y - 0.5;
  let d2 = cx*cx + cy*cy;
  if (d2 > 0.25) { discard; }
  // Opaque grains (alpha = 1): with depth-write on, soft transparent rims would
  // cull the grains behind them and read as gaps. Shade each grain as a tiny
  // lit sphere so the pile catches light with rounded, granular relief.
  let nx = cx * 2.0;
  let ny = cy * 2.0;
  let nz = sqrt(max(1.0 - nx*nx - ny*ny, 0.0));
  let N = vec3f(nx, ny, nz);
  let L = normalize(vec3f(-0.32, 0.58, 0.75));
  let ndotl = clamp(dot(N, L), 0.0, 1.0);
  let spec = pow(ndotl, 18.0) * 0.25;
  // Higher grains catch more light; deeper grains sit in soft ambient occlusion.
  let ao = clamp(0.58 + in.worldY * 0.18, 0.46, 1.0);
  let lit = (0.46 + 0.60 * ndotl) * ao;
  let s = in.seed;
  let col = vec3f(0.93 + s * 0.07, 0.73 + s * 0.11, 0.33 + s * 0.13);
  return vec4f(col * lit + spec, 1.0);
}`;

export interface SandGpu {
  device: GPUDevice;
  bufA: GPUBuffer;
  bufB: GPUBuffer;
  paramsUni: GPUBuffer;
  sceneUni: GPUBuffer;
  copyPipe: GPUComputePipeline;
  flipPipe: GPUComputePipeline;
  updatePipe: GPUComputePipeline;
  renderPipe: GPURenderPipeline;
  copyAB: GPUBindGroup;
  copyBA: GPUBindGroup;
  updateAB: GPUBindGroup;
  updateBA: GPUBindGroup;
  renderA: GPUBindGroup;
  renderB: GPUBindGroup;
}

export function createSandGpu(device: GPUDevice, colorFormat: GPUTextureFormat): SandGpu {
  const bufUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const bufA = device.createBuffer({ size: CELL_COUNT * 4, usage: bufUsage });
  const bufB = device.createBuffer({ size: CELL_COUNT * 4, usage: bufUsage });
  const paramsUni = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  const sceneUni = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

  const copyMod = device.createShaderModule({ code: COPY_WGSL });
  const copyBGL = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
    { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
  ]});
  const copyPipe = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [copyBGL] }),
    compute: { module: copyMod, entryPoint: 'main' },
  });

  const flipMod = device.createShaderModule({ code: FLIP_WGSL });
  const flipPipe = device.createComputePipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [copyBGL] }),
    compute: { module: flipMod, entryPoint: 'main' },
  });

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

  const renderMod = device.createShaderModule({ code: SAND_RENDER_WGSL });
  const renderBGL = device.createBindGroupLayout({ entries: [
    { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
  ]});
  const renderPipe = device.createRenderPipeline({
    layout: device.createPipelineLayout({ bindGroupLayouts: [renderBGL] }),
    vertex: { module: renderMod, entryPoint: 'vs' },
    fragment: {
      module: renderMod, entryPoint: 'fs',
      targets: [{
        format: colorFormat,
        blend: {
          color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
          alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
        },
      }],
    },
    primitive: { topology: 'triangle-list' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  });

  const mkCopy = (a: GPUBuffer, b: GPUBuffer) => device.createBindGroup({ layout: copyBGL, entries: [
    { binding: 0, resource: { buffer: a } }, { binding: 1, resource: { buffer: b } },
  ]});
  const mkUpdate = (a: GPUBuffer, b: GPUBuffer) => device.createBindGroup({ layout: updateBGL, entries: [
    { binding: 0, resource: { buffer: a } }, { binding: 1, resource: { buffer: b } },
    { binding: 2, resource: { buffer: paramsUni } },
  ]});
  const mkRender = (buf: GPUBuffer) => device.createBindGroup({ layout: renderBGL, entries: [
    { binding: 0, resource: { buffer: buf } },
    { binding: 1, resource: { buffer: sceneUni } },
  ]});

  return {
    device, bufA, bufB, paramsUni, sceneUni,
    copyPipe, flipPipe, updatePipe, renderPipe,
    copyAB: mkCopy(bufA, bufB), copyBA: mkCopy(bufB, bufA),
    updateAB: mkUpdate(bufA, bufB), updateBA: mkUpdate(bufB, bufA),
    renderA: mkRender(bufA), renderB: mkRender(bufB),
  };
}

export function uploadGrid(gpu: SandGpu, data: Uint32Array) {
  gpu.device.queue.writeBuffer(gpu.bufA, 0, data.buffer as ArrayBuffer, 0, data.byteLength);
  gpu.device.queue.writeBuffer(gpu.bufB, 0, data.buffer as ArrayBuffer, 0, data.byteLength);
}

export function flipGrid(gpu: SandGpu, encoder: GPUCommandEncoder, useAB: boolean) {
  const cp = encoder.beginComputePass();
  cp.setPipeline(gpu.flipPipe);
  cp.setBindGroup(0, useAB ? gpu.copyAB : gpu.copyBA);
  cp.dispatchWorkgroups(Math.ceil(CELL_COUNT / 256));
  cp.end();
}

export function stepSand(gpu: SandGpu, encoder: GPUCommandEncoder, useAB: boolean, phase: number, shake: number) {
  const p = new Uint32Array([phase & 1, Math.min(shake, 3)]);
  gpu.device.queue.writeBuffer(gpu.paramsUni, 0, p);
  const cp = encoder.beginComputePass();
  cp.setPipeline(gpu.copyPipe);
  cp.setBindGroup(0, useAB ? gpu.copyAB : gpu.copyBA);
  cp.dispatchWorkgroups(Math.ceil(CELL_COUNT / 256));
  cp.end();
  const up = encoder.beginComputePass();
  up.setPipeline(gpu.updatePipe);
  up.setBindGroup(0, useAB ? gpu.updateAB : gpu.updateBA);
  up.dispatchWorkgroups(Math.ceil(GX / WG), Math.ceil(GY / WG), Math.ceil(GZ / WG));
  up.end();
}

export function writeSceneUni(
  gpu: SandGpu,
  mvp: Float32Array,
  flipRot: number,
  time: number,
) {
  const buf = new ArrayBuffer(80);
  const f32 = new Float32Array(buf);
  f32.set(mvp, 0);
  f32[16] = flipRot;
  f32[17] = time;
  gpu.device.queue.writeBuffer(gpu.sceneUni, 0, buf);
}

export function renderSand(
  gpu: SandGpu,
  pass: GPURenderPassEncoder,
  useAB: boolean,
) {
  pass.setPipeline(gpu.renderPipe);
  pass.setBindGroup(0, useAB ? gpu.renderA : gpu.renderB);
  pass.draw(6, CELL_COUNT);
}
