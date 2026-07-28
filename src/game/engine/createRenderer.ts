import * as THREE from 'three';
import { Renderer } from 'expo-three';
import type { ExpoWebGLRenderingContext } from 'expo-gl';
import type { SharedValue } from 'react-native-reanimated';
import type { SwipeDirection, LaneDrag } from '../controls/useSwipeControl';
import { buildTunnel } from './tunnel';
import { buildObstacles } from './obstacles';
import { buildCoins } from './coins';
import { buildNPCs } from './npcs';
import { loadCharacter } from './character';
import { GameState } from './loop';
import { colors } from '../theme';

export interface GameRendererOptions {
  gl: ExpoWebGLRenderingContext;
  swipeQueue: { current: SwipeDirection[] };
  laneDrag: { current: LaneDrag };
  scoreSV: SharedValue<number>;
  coinsSV: SharedValue<number>;
  speedSV: SharedValue<number>;
  onGameOver: () => void;
  onCoinCollect?: () => void;
}

export interface GameRendererHandles {
  gameState: GameState | null;
  dispose: () => void;
}

const CAMERA_FOV = 72;
const CAMERA_NEAR = 0.1;
const CAMERA_FAR = 800;
/** Cap the frame delta so a stall (GC, JS thread hitch) can't teleport the runner into a hazard. */
const MAX_DT = 1 / 20;

// expo-gl has no DOM canvas; three only reads width/height/style off it, so a stub
// is enough. Kept loosely typed — three's canvas type wants a full HTMLCanvasElement.
function stubCanvas(width: number, height: number) {
  return {
    width,
    height,
    style: {} as CSSStyleDeclaration,
    addEventListener: () => {},
    removeEventListener: () => {},
    clientHeight: height,
  };
}

export function createGameRenderer(options: GameRendererOptions): GameRendererHandles {
  const { gl, swipeQueue, laneDrag, scoreSV, coinsSV, speedSV, onGameOver, onCoinCollect } = options;
  const width = gl.drawingBufferWidth;
  const height = gl.drawingBufferHeight;

  const renderer = new Renderer({
    gl,
    width,
    height,
    canvas: stubCanvas(width, height) as unknown as HTMLCanvasElement,
  });
  renderer.setSize(width, height);
  renderer.setClearColor(new THREE.Color(colors.bg), 1);

  const scene = new THREE.Scene();
  // Cave feel: distant geometry fades into the background so you mostly see what's
  // ahead of you, and the far-wall / other-branch line clutter is masked out.
  scene.fog = new THREE.Fog(new THREE.Color(colors.bg), 26, 78);
  const camera = new THREE.PerspectiveCamera(CAMERA_FOV, width / height, CAMERA_NEAR, CAMERA_FAR);
  scene.add(camera);

  const { curve, length, forks, mesh: tunnelMesh } = buildTunnel();
  scene.add(tunnelMesh);

  const obstacleField = buildObstacles(curve, length, forks);
  const { group: obstacleGroup, obstacles, dispose: disposeObstacles } = obstacleField;
  scene.add(obstacleGroup);

  const coins = buildCoins(curve, length, obstacles, forks);
  scene.add(coins.group);

  const npcs = buildNPCs(curve, length, forks, obstacles);
  scene.add(npcs.group);

  let gameState: GameState | null = null;
  let characterDispose = () => {};

  let disposed = false;
  let rafId: number | null = null;
  let lastTime = 0;

  // Character loads asynchronously; the loop runs meanwhile (gameState stays null
  // until the rig is ready, so nothing steps the simulation before then).
  loadCharacter()
    .then((character) => {
      if (disposed) {
        character.dispose();
        return;
      }
      scene.add(character.group);
      characterDispose = () => character.dispose();
      gameState = new GameState({
        curve,
        curveLength: length,
        forks,
        obstacles,
        coins,
        npcs,
        character,
        camera,
        scoreSV,
        coinsSV,
        speedSV,
        onGameOver,
        onCoinCollect,
      });
    })
    .catch((error) => {
      console.warn('[createRenderer] failed to load character', error);
    });

  const frame = (time: number) => {
    if (disposed) return;
    rafId = requestAnimationFrame(frame);
    const dt = lastTime === 0 ? 0 : Math.min((time - lastTime) / 1000, MAX_DT);
    lastTime = time;

    try {
      gameState?.update(dt, swipeQueue.current, laneDrag.current);
      obstacleField.update(time / 1000);
      renderer.render(scene, camera);
      gl.endFrameEXP();
    } catch (error) {
      console.warn('[createRenderer] frame error', error);
    }
  };
  rafId = requestAnimationFrame(frame);

  const dispose = () => {
    disposed = true;
    if (rafId !== null) cancelAnimationFrame(rafId);
    characterDispose();
    disposeObstacles();
    coins.dispose();
    npcs.dispose();
    tunnelMesh.traverse((node) => {
      if (node instanceof THREE.LineSegments || node instanceof THREE.Mesh) {
        node.geometry.dispose();
        const material = node.material;
        (Array.isArray(material) ? material : [material]).forEach((m) => m.dispose());
      }
    });
    renderer.dispose();
  };

  // gameState is created after the async character load, so expose it via a getter
  // — callers (restart) must always read the current instance, not a null snapshot.
  return {
    get gameState() {
      return gameState;
    },
    dispose,
  };
}
