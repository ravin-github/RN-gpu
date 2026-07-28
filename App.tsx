import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { TunnelRunnerScreen } from './src/game/screens/TunnelRunnerScreen';

export default function App() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <StatusBar style="light" hidden />
        <TunnelRunnerScreen />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
