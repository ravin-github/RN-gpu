import type { Obstacle } from './obstacles';
import { RUN_RADIUS } from './tunnel';

const RUNNER_HALF_WIDTH = 0.45;
/** Only test collision when the runner is this close to the obstacle along the track. */
export const HIT_DISTANCE = 0.85;

/**
 * Lateral arc-distance check along the tunnel floor — runner and obstacles
 * share the same angular coordinate. Callers pre-filter to obstacles near
 * the runner's current distance along the curve (see GameState in loop.ts).
 */
export function checkCollision(
  runnerAngle: number,
  airborne: boolean,
  rolling: boolean,
  nearbyObstacles: Obstacle[],
  runnerDistance: number,
): boolean {
  for (const obstacle of nearbyObstacles) {
    // Water is decorative and never enters this list (see buildObstacles), so
    // every obstacle here is a solid the runner must jump, roll, or dodge.
    if (Math.abs(runnerDistance - obstacle.distance) > HIT_DISTANCE) continue;

    const lateral = shortestArcDistance(runnerAngle, obstacle.angle) * RUN_RADIUS;
    if (lateral >= RUNNER_HALF_WIDTH + obstacle.halfWidth) continue;

    // log / firepit: low — clear by jumping.
    if ((obstacle.kind === 'log' || obstacle.kind === 'firepit') && airborne) continue;
    // hurdle: jump over OR roll under.
    if (obstacle.kind === 'hurdle' && (airborne || rolling)) continue;
    // pipe: overhead beam — only rolling clears it (jumping goes into it).
    if (obstacle.kind === 'pipe' && rolling) continue;
    return true; // crate / boulder always hit — change lane
  }
  return false;
}

function shortestArcDistance(a: number, b: number): number {
  const diff = Math.abs(a - b) % (Math.PI * 2);
  return diff > Math.PI ? Math.PI * 2 - diff : diff;
}
