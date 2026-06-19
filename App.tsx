import { StyleSheet, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { Puzzle3D } from './src/typegpu/Puzzle3D';

export default function App() {
  return (
    <View style={styles.screen}>
      <StatusBar style="light" />
      <Puzzle3D />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: '#0b0b16',
  },
});
