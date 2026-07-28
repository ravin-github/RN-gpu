import { useRef } from 'react';
import { Gesture } from 'react-native-gesture-handler';

export type SwipeDirection = 'left' | 'right' | 'up' | 'down';

export interface LaneDrag {
  active: boolean;
  /** Horizontal finger travel since touch began (px). */
  dx: number;
}

const TRIGGER_DISTANCE = 20;
const FLICK_VELOCITY = 450; // px/s

export interface SwipeControl {
  gesture: ReturnType<typeof Gesture.Pan>;
  /** FIFO of swipes not yet consumed by the game loop (drained in GameState.update). */
  queue: { current: SwipeDirection[] };
  /** Live horizontal drag while the finger is down. */
  drag: { current: LaneDrag };
}

function pushVerticalSwipe(
  queue: { current: SwipeDirection[] },
  ty: number,
): void {
  queue.current.push(ty > 0 ? 'down' : 'up');
}

/** Subway-surfer controls: slide left/right to steer, flick up/down to jump/roll. */
export function useSwipeControl(): SwipeControl {
  const queue = useRef<SwipeDirection[]>([]);
  const drag = useRef<LaneDrag>({ active: false, dx: 0 });
  const firedRef = useRef(false);

  const gesture = Gesture.Pan()
    .runOnJS(true)
    .onStart(() => {
      firedRef.current = false;
      drag.current = { active: true, dx: 0 };
    })
    .onUpdate((e) => {
      const { translationX: tx, translationY: ty, velocityX: vx, velocityY: vy } = e;
      const horizontal = Math.abs(tx) >= Math.abs(ty) * 0.85;

      if (horizontal) {
        drag.current.active = true;
        drag.current.dx = tx;
        return;
      }

      if (firedRef.current) return;
      const travel = Math.max(Math.abs(tx), Math.abs(ty));
      const speed = Math.max(Math.abs(vx), Math.abs(vy));
      if (travel < TRIGGER_DISTANCE && speed < FLICK_VELOCITY) return;

      firedRef.current = true;
      pushVerticalSwipe(queue, Math.abs(vy) >= Math.abs(vx) ? vy : ty);
    })
    .onEnd((e) => {
      const { translationX: tx, translationY: ty } = e;
      const horizontal = Math.abs(tx) >= Math.abs(ty) * 0.85;
      drag.current = { active: false, dx: horizontal ? tx : 0 };

      if (firedRef.current) return;

      if (horizontal) {
        // Lane commit happens in the game loop from drag.dx on release.
        return;
      }

      if (Math.abs(ty) >= TRIGGER_DISTANCE) {
        pushVerticalSwipe(queue, ty);
      }
    });

  return { gesture, queue, drag };
}
