import { Suspense } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { Root } from '@typegpu/react';
import { Sand3DTimer } from './src/typegpu/Sand3DTimer';

function GpuLoading() {
  return (
    <View style={styles.loading}>
      <ActivityIndicator size="large" color="#1d72d4" />
      <Text style={styles.loadingText}>Initializing WebGPU…</Text>
    </View>
  );
}

export default function App() {
  return (
    <Root>
      <StatusBar style="light" />
      <Suspense fallback={<GpuLoading />}>
        <View style={styles.screen}>
          <Sand3DTimer />
        </View>
      </Suspense>
    </Root>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: '#07090f',
    alignItems: 'center',
    justifyContent: 'center',
  },
  loading: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#07090f',
    gap: 12,
  },
  loadingText: {
    color: '#888',
    fontSize: 14,
  },
});
