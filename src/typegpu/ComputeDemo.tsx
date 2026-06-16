/**
 * TypeGPU — Compute Pipeline Demo
 *
 * Runs a GPU compute shader that increments a counter across N parallel threads.
 * Each thread atomically adds 1 to a shared counter buffer.
 * Demonstrates: root.createMutable, d.atomic, createGuardedComputePipeline, read()
 */

import { useState, useCallback } from 'react';
import { StyleSheet, View, Text, TouchableOpacity, ActivityIndicator } from 'react-native';
import tgpu, { d } from 'typegpu';
import { useRootWithStatus } from '@typegpu/react';

const THREAD_COUNT = 1024;

export function ComputeDemo() {
  const rootStatus = useRootWithStatus();
  const [result, setResult] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const root = rootStatus.status === 'resolved' ? rootStatus.value : null;

  const runCompute = useCallback(async () => {
    if (!root) return;

    setRunning(true);
    setResult(null);

    // Create a GPU buffer holding one atomic u32, initialized to 0
    const counterBuffer = root.createMutable(d.atomic(d.u32), 0);

    // Build a compute pipeline that atomically increments the counter
    const pipeline = root.createGuardedComputePipeline((threadIdx) => {
      'use gpu';
      // Each of the THREAD_COUNT threads adds 1 atomically
      counterBuffer.$++;
    });

    // Dispatch THREAD_COUNT threads
    pipeline.dispatchThreads(THREAD_COUNT);

    // Read the result back from the GPU to the CPU
    const value = await counterBuffer.read();

    counterBuffer.destroy();
    setResult(value);
    setRunning(false);
  }, [root]);

  if (rootStatus.status === 'pending') {
    return (
      <View style={styles.container}>
        <ActivityIndicator color="#1d72d4" />
      </View>
    );
  }

  if (rootStatus.status === 'rejected') {
    return (
      <View style={styles.container}>
        <Text style={styles.description}>
          WebGPU failed to initialize: {String(rootStatus.error)}
        </Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <Text style={styles.label}>Compute Pipeline — Parallel Counter</Text>
      <Text style={styles.description}>
        Dispatches {THREAD_COUNT} threads, each atomically incrementing a GPU counter.
      </Text>

      <TouchableOpacity
        style={[styles.button, running && styles.buttonDisabled]}
        onPress={runCompute}
        disabled={running}
      >
        {running ? (
          <ActivityIndicator color="#fff" size="small" />
        ) : (
          <Text style={styles.buttonText}>Run on GPU</Text>
        )}
      </TouchableOpacity>

      {result !== null && (
        <View style={styles.resultBox}>
          <Text style={styles.resultLabel}>Result</Text>
          <Text style={styles.resultValue}>{result}</Text>
          <Text style={styles.resultNote}>
            {result === THREAD_COUNT ? '✓ All threads counted correctly' : '⚠ Unexpected result'}
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    gap: 12,
    padding: 16,
  },
  label: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 13,
  },
  description: {
    color: '#aaa',
    fontSize: 12,
    textAlign: 'center',
    maxWidth: 280,
  },
  button: {
    backgroundColor: '#1d72d4',
    paddingHorizontal: 28,
    paddingVertical: 12,
    borderRadius: 8,
    minWidth: 140,
    alignItems: 'center',
  },
  buttonDisabled: {
    opacity: 0.5,
  },
  buttonText: {
    color: '#fff',
    fontWeight: '600',
    fontSize: 14,
  },
  resultBox: {
    backgroundColor: '#111',
    borderRadius: 10,
    padding: 16,
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderColor: '#333',
  },
  resultLabel: {
    color: '#888',
    fontSize: 11,
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  resultValue: {
    color: '#4ade80',
    fontSize: 40,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  resultNote: {
    color: '#aaa',
    fontSize: 12,
  },
});
