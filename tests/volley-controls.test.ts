import { describe, expect, it } from 'vitest';
import { SwingDetector, poseOf } from '../controller/motion.ts';
import { defaultConfig } from '../engine/config.ts';
import type { GameEvent, GameSettings } from '../engine/game.ts';
import type { SwingFeatures } from '../engine/shot.ts';
import { type VContact, VolleyGame } from '../engine/volley/game.ts';
import { fromAxisAngle } from '../shared/quat.ts';

const DEG = Math.PI / 180;
type Hit = Extract<GameEvent, { type: 'hit' }>;

describe('phone pose for volleyball (heading, tilt, sweep)', () => {
  it('turning the phone to the right reads as the right side; right edge down reads as a pass to the right', () => {
    // Arrange: calibrated frame, y up. Turning right = negative rotation about y; right edge down = negative about z.
    const right = poseOf(fromAxisAngle(0, 1, 0, -30 * DEG), [0, 0, 0]);
    const left = poseOf(fromAxisAngle(0, 1, 0, 30 * DEG), [0, 0, 0]);
    const tipped = poseOf(fromAxisAngle(0, 0, 1, -25 * DEG), [0, 0, 0]);
    // Assert
    expect(right.yaw / DEG).toBeCloseTo(30, 0);
    expect(left.yaw / DEG).toBeCloseTo(-30, 0);
    expect(tipped.tilt / DEG).toBeCloseTo(25, 0);
    expect(Math.abs(tipped.yaw)).toBeLessThan(0.01);
  });

  it('heading still works with the phone held flat like a platform', () => {
    // Flat, screen up (tipped back 90° about x), then turned 30° right.
    const flatRight = poseOf(fromAxisAngle(0, 1, 0, -30 * DEG), [0, 0, 0]);
    const flat = fromAxisAngle(1, 0, 0, -90 * DEG);
    const turned = poseOf([...multiplyQ(fromAxisAngle(0, 1, 0, -30 * DEG), flat)] as [number, number, number, number], [0, 0, 0]);
    expect(turned.yaw / DEG).toBeCloseTo(flatRight.yaw / DEG, 0);
  });

  it('a straight chop has little sweep; a swing across the body has a lot', () => {
    const swing = (w: [number, number, number]) => {
      const d = new SwingDetector({ ...defaultConfig.swing });
      const r = fromAxisAngle(0, 0, 1, 0);
      let out = null;
      for (let i = 0, t = 0; i < 40 && !out; i++, t += 10) {
        const k = i < 10 ? i / 10 : Math.max(0, 1 - (i - 10) / 5);
        const ww: [number, number, number] = [w[0] * k, w[1] * k, w[2] * k];
        out = d.push(t, ww, 0, poseOf(r, ww));
      }
      return out!;
    };
    expect(swing([-900, 0, 0]).sweep!).toBeLessThan(0.1);
    expect(swing([-700, 0, 700]).sweep!).toBeGreaterThan(0.6);
  });
});

function multiplyQ(a: [number, number, number, number], b: [number, number, number, number]): [number, number, number, number] {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
}

const volley = (over: Partial<GameSettings> = {}): VolleyGame =>
  new VolleyGame({ cpuLevel: 'easy', assist: 'normal', bestOf: 1, controllers: ['human', 'cpu'], initialServer: 1, seed: 5, ...over }, defaultConfig);

/**
 * Play until side 0 has a touch of `kind` due, then swing with `f(c)`. Returns the hit (or undefined) and
 * the contact planned right after it.
 */
function playUntil(g: VolleyGame, kind: VContact['kind'], f: (c: VContact) => SwingFeatures, before?: (g: VolleyGame) => void): { hit?: Hit; next: VContact | null } {
  for (let i = 0; i < 60 * 60; i++) {
    g.update(1 / 60);
    before?.(g);
    const c = g.contact;
    if (c && c.side === 0 && c.who === 0 && !c.done && g.simTime >= c.t) {
      const feat = c.kind === kind ? f(c) : { peak: 1100, face: 0, path: c.kind === 'attack' ? -300 : 60, roll: 0, yaw: (c.reach ?? 0) * 0.5, tilt: 0 };
      g.swing(0, 0, feat);
      const hit = g.drainEvents().find((e): e is Hit => e.type === 'hit' && e.side === 0 && e.who === 0);
      if (c.kind === kind) return { hit, next: g.contact };
    } else g.drainEvents();
  }
  return { next: null };
}

const dig = (yawSide: number, tiltDeg = 0) => (c: VContact) => ({ peak: 1000, face: 0, path: 60, roll: 0, yaw: yawSide * (c.reach ?? 1) * 0.5, tilt: tiltDeg * DEG });

describe('volleyball receive: body side and phone angle', () => {
  it('the receiver stands so the ball comes to one side of the body', () => {
    const g = volley();
    let seen: VContact | null = null;
    for (let i = 0; i < 60 * 20 && !seen; i++) {
      g.update(1 / 60);
      const c = g.contact;
      if (c && c.kind === 'dig' && c.side === 0 && g.simTime >= c.t - 0.05) seen = c;
    }
    expect(seen?.reach === -1 || seen?.reach === 1).toBe(true);
    const me = g.teams[0][0];
    // Side 0 faces −z, so the player's right is +x.
    expect(Math.sign(seen!.p.x - me.x)).toBe(seen!.reach);
  });

  it('phone on the ball side with a level angle: a clean pass to the setter', () => {
    const { hit, next } = playUntil(volley(), 'dig', dig(1));
    expect(hit?.touch).toBe('dig');
    expect(hit?.note).toBeUndefined();
    expect(next).toMatchObject({ kind: 'set', who: 1 });
    expect(Math.abs(next!.p.x)).toBeLessThan(0.9);
    expect(next!.difficulty).toBe(0);
  });

  it('phone on the wrong side: a shank', () => {
    const { hit, next } = playUntil(volley(), 'dig', dig(-1));
    expect(hit?.note).toBe('wrong-side');
    // A shank seldom stays playable as a set near the setter.
    expect(next === null || Math.hypot(next.p.x, next.p.z - defaultConfig.volley.setterGap) > 0.9).toBe(true);
  });

  it('phone angled hard right: the pass goes right and the set gets harder', () => {
    const { hit, next } = playUntil(volley(), 'dig', dig(1, 40));
    expect(hit?.note).toBe('wide-pass');
    expect(next!.p.x).toBeGreaterThan(1.2);
    expect(next!.difficulty!).toBeGreaterThan(0);
  });

  it('a wide pass shrinks a human setter’s timing window', () => {
    // Same-team: player 2 sets. Swing ~120 ms late on a clean pass vs a wide one.
    const late = (tilt: number) => {
      const g = volley({ humanSetter: [true, false] });
      playUntil(g, 'dig', dig(1, tilt));
      for (let i = 0; i < 60 * 10; i++) {
        const c = g.contact;
        if (c && c.kind === 'set' && g.simTime >= c.t + 0.12 * defaultConfig.volley.gameSpeed) return g.swing(0, 0, { peak: 800, face: 0, path: 60, roll: 0 }, 1).timing;
        g.update(1 / 120);
      }
      return undefined;
    };
    expect(late(0)).toBe('good');
    expect(late(60)).not.toBe('good');
  });
});

describe('volleyball attack: optional jump for power, then line, cross or tip', () => {
  const attack = (feat: Partial<SwingFeatures>, jump = true) => {
    const g = volley();
    let jumped = false;
    const { hit } = playUntil(
      g,
      'attack',
      () => ({ peak: 1450, face: 0, path: -300, roll: 0, yaw: 0, tilt: 0, sweep: 0.1, ...feat }),
      (gg) => {
        const c = gg.contact;
        // Take off (phone accelerometer) ~0.4 s before the attack is due.
        if (jump && !jumped && c && c.kind === 'attack' && c.side === 0 && gg.simTime >= c.t - 0.4 * defaultConfig.volley.gameSpeed) {
          jumped = true;
          gg.jump(0, 0);
        }
      },
    );
    return { hit, g };
  };

  it('a jump adds power; without one the spike is still playable', () => {
    const jumped = attack({});
    const standing = attack({}, false);
    expect(jumped.hit?.standing).toBe(false);
    expect(standing.hit?.standing).toBe(true);
    expect(jumped.hit!.speed).toBeGreaterThan(standing.hit!.speed * 1.15);
    expect(standing.hit!.speed * 3.6).toBeGreaterThan(60); // km/h: still a real spike
  });

  it('straight down goes down the line, across the body goes cross-court', () => {
    const line = attack({ sweep: 0.1 });
    const cross = attack({ sweep: 0.8 });
    expect(line.hit?.note).toBe('line');
    expect(cross.hit?.note).toBe('cross');
    // Attacker is on their right (+x for side 0): line stays right, cross goes left.
    expect(line.g.ball.v.x).toBeGreaterThan(cross.g.ball.v.x + 2);
  });

  it('a light tap is a tip', () => {
    const { hit } = attack({ peak: 400 });
    expect(hit?.touch).toBe('tip');
  });
});
