/**
 * TypeGPU — Render Pipeline Demo
 *
 * Draws a blue triangle using a GPU render pipeline.
 * Demonstrates: tgpu.const, root.createRenderPipeline, useFrame, useConfigureContext
 */

import { useMemo } from 'react';
import { StyleSheet, View, Text } from 'react-native';
import { Canvas } from 'react-native-wgpu';
import tgpu, { d } from 'typegpu';
import { useRoot, useFrame, useConfigureContext } from '@typegpu/react';

// Define the three triangle vertices as GPU constants (compile-time data)
const positions = tgpu.const(d.arrayOf(d.vec2f), [
  d.vec2f(0.0, 0.5),   // top-center
  d.vec2f(-0.5, -0.5), // bottom-left
  d.vec2f(0.5, -0.5),  // bottom-right
]);

export function TriangleDemo() {
  // useRoot() returns the TypeGPU root (wraps the GPUDevice)
  const root = useRoot();

  // Create the render pipeline once on mount
  const pipeline = useMemo(() => {
    return root.createRenderPipeline({
      // Vertex shader: index into the positions array using the built-in vertex index
      vertex: ({ $vertexIndex: vid }) => {
        'use gpu';
        return {
          $position: d.vec4f(positions.$[vid], 0, 1),
        };
      },
      // Fragment shader: return a solid blue-ish color (RGBA)
      fragment: () => {
        'use gpu';
        return d.vec4f(0.114, 0.447, 0.941, 1.0);
      },
    });
  }, [root]);

  // Configure the WebGPU canvas context
  const { ref, ctxRef } = useConfigureContext({ alphaMode: 'premultiplied' });

  // useFrame runs every animation frame
  useFrame(() => {
    const ctx = ctxRef.current;
    if (!ctx) return;

    // Draw 3 vertices with a clear color (dark background)
    pipeline
      .withColorAttachment({
        view: ctx,
        clearValue: { r: 0.05, g: 0.05, b: 0.05, a: 1 },
        loadOp: 'clear',
        storeOp: 'store',
      })
      .draw(3);

    // Required by react-native-wgpu to flush the rendered frame
    ctx.present?.();
  });

  return (
    <View style={styles.container}>
      <Text style={styles.label}>Render Pipeline — Triangle</Text>
      <Canvas ref={ref} style={styles.canvas} transparent />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    gap: 8,
  },
  label: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 13,
  },
  canvas: {
    width: 280,
    height: 280,
  },
});
