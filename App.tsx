import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { PicoCamScreen } from './src/calorie-snap/screens/PicoCamScreen';

export default function App() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <StatusBar style="light" hidden />
        <PicoCamScreen />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
