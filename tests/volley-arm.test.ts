import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { armFromPhone } from '../display/scene/VolleyWorld.ts';
import { fromAxisAngle } from '../shared/quat.ts';

const DEG = Math.PI / 180;

/** Where the hand ends up (the hanging arm's tip, local frame: x = right, −z = forward) for a phone pose. */
function hand(q: [number, number, number, number]): THREE.Vector3 {
  return new THREE.Vector3(0, -1, 0).applyQuaternion(armFromPhone(q, new THREE.Quaternion()));
}

describe('volleyball arm follows the phone', () => {
  it('phone held still: the arm hangs straight down', () => {
    const h = hand([0, 0, 0, 1]);
    expect(h.y).toBeCloseTo(-1, 5);
  });

  it('tilting the phone’s top to the right moves the hand right, not left', () => {
    // Top of the phone toward +x = a negative rotation about z (the screen normal).
    expect(hand(fromAxisAngle(0, 0, 1, -30 * DEG)).x).toBeGreaterThan(0.3);
    expect(hand(fromAxisAngle(0, 0, 1, 30 * DEG)).x).toBeLessThan(-0.3);
  });

  it('turning the phone to the right swings the arm out to the right', () => {
    expect(hand(fromAxisAngle(0, 1, 0, -40 * DEG)).x).toBeGreaterThan(0.3);
    expect(hand(fromAxisAngle(0, 1, 0, 40 * DEG)).x).toBeLessThan(-0.3);
  });

  it('tipping the phone’s top forward raises the hand forward', () => {
    // Top toward −z (the net) = a negative rotation about x.
    expect(hand(fromAxisAngle(1, 0, 0, -40 * DEG)).z).toBeLessThan(-0.3);
  });
});
