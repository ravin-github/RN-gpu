import { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { GLView } from 'expo-gl';
import type { ExpoWebGLRenderingContext } from 'expo-gl';
import * as Haptics from 'expo-haptics';
import { GestureDetector } from 'react-native-gesture-handler';
import { useSharedValue } from 'react-native-reanimated';
import { createGameRenderer, type GameRendererHandles } from '../engine/createRenderer';
import { useSwipeControl } from '../controls/useSwipeControl';
import { HUD } from '../hud/HUD';
import { colors } from '../theme';

export function TunnelRunnerScreen() {
  const swipe = useSwipeControl();

  const scoreSV = useSharedValue(0);
  const coinsSV = useSharedValue(0);
  const speedSV = useSharedValue(0);

  const [alive, setAlive] = useState(true);
  const [finalScore, setFinalScore] = useState(0);
  const rendererRef = useRef<GameRendererHandles | null>(null);

  const handleGameOver = useCallback(() => {
    setFinalScore(Math.floor(scoreSV.value));
    setAlive(false);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
  }, [scoreSV]);

  const onContextCreate = useCallback(
    (gl: ExpoWebGLRenderingContext) => {
      rendererRef.current = createGameRenderer({
        gl,
        swipeQueue: swipe.queue,
        laneDrag: swipe.drag,
        scoreSV,
        coinsSV,
        speedSV,
        onGameOver: handleGameOver,
      });
    },
    [swipe.queue, swipe.drag, scoreSV, coinsSV, speedSV, handleGameOver],
  );

  useEffect(() => () => rendererRef.current?.dispose(), []);

  const handleRestart = useCallback(() => {
    rendererRef.current?.gameState?.reset();
    setFinalScore(0);
    setAlive(true);
  }, []);

  return (
    <GestureDetector gesture={swipe.gesture}>
      <View style={styles.root}>
        <GLView style={StyleSheet.absoluteFill} msaaSamples={0} onContextCreate={onContextCreate} />
        <HUD scoreSV={scoreSV} coinsSV={coinsSV} speedSV={speedSV} alive={alive} finalScore={finalScore} onRestart={handleRestart} />
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
});
