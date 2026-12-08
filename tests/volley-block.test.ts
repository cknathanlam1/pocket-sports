import { describe, expect, it } from 'vitest';
import { defaultConfig } from '../engine/config.ts';
import type { GameEvent, GameSettings } from '../engine/game.ts';
import { VolleyGame } from '../engine/volley/game.ts';

type Hit = Extract<GameEvent, { type: 'hit' }>;
const GS = defaultConfig.volley.gameSpeed;

const volley = (over: Partial<GameSettings> = {}): VolleyGame =>
  new VolleyGame({ cpuLevel: 'hard', assist: 'normal', bestOf: 1, controllers: ['human', 'cpu'], initialServer: 1, seed: 11, ...over }, defaultConfig);

/**
 * A person on side 0 who plays every touch on time (right body side, jump before spikes) and, when at the net,
 * reacts to the block cue `blockDelayS` after the ideal moment (null = never blocks). Returns all events.
 */
function play(g: VolleyGame, blockDelayS: number | null, seconds = 240): { events: GameEvent[]; blockerZ: number[]; digsBehind: number } {
  const events: GameEvent[] = [];
  const blockerZ: number[] = [];
  let digsBehind = 0;
  let jumpedFor = -1;
  let blockedFor = -1;
  for (let i = 0; i < seconds * 120 && g.phase !== 'matchOver'; i++) {
    g.update(1 / 120);
    if (g.phase === 'serve' && g.server === 0) g.toss(0);
    const c = g.contact;
    if (c && c.side === 0 && !c.done && g.isHuman(0, c.who)) {
      if (c.kind === 'attack' && jumpedFor !== c.t && g.simTime >= c.t - 0.35 * GS) {
        jumpedFor = c.t;
        g.jump(0, 0);
      }
      if (g.simTime >= c.t) g.swing(0, 0, { peak: 1300, face: 0, path: c.kind === 'attack' ? -300 : 60, roll: 0, yaw: (c.reach ?? 0) * 0.5, tilt: 0, sweep: 0.1 }, c.who);
    }
    if (c && c.side === 0 && c.kind === 'dig' && c.who === 1 && !c.done && g.simTime >= c.t - 0.01) digsBehind++;
    const cue = g.blockCue;
    if (cue && blockDelayS !== null && blockedFor !== cue.from && g.simTime >= cue.t + blockDelayS * GS) {
      blockedFor = cue.from;
      blockerZ.push(g.teams[0][0].z);
      g.jump(0, 0);
    }
    events.push(...g.drainEvents());
  }
  return { events, blockerZ, digsBehind };
}

describe('volleyball blocking', () => {
  it('after your attack you wait at the net, and a well-timed jump blocks their attack', () => {
    const { events, blockerZ } = play(volley(), 0);
    const blocks = events.filter((e): e is Hit => e.type === 'hit' && e.touch === 'block');
    expect(blocks.length).toBeGreaterThan(2);
    expect(blocks.every((b) => b.side === 0 && (b.note === 'stuff' || b.note === 'block-touch'))).toBe(true);
    // The blocker was up at the net each time.
    expect(Math.max(...blockerZ)).toBeLessThan(1.5);
  });

  it('a stuff block wins the point; a block touch keeps the rally on your side', () => {
    const { events } = play(volley(), 0, 600);
    let stuffs = 0;
    let touches = 0;
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      if (e.type !== 'hit' || e.touch !== 'block') continue;
      const next = events.slice(i + 1).find((x) => x.type === 'point' || x.type === 'hit');
      if (e.note === 'stuff') {
        stuffs++;
        expect(next).toMatchObject({ type: 'point', winner: 0 });
      } else {
        touches++;
        // Our setter plays the touch (unless it was unplayable).
        if (next?.type === 'hit') expect(next).toMatchObject({ side: 0, touch: 'set' });
      }
    }
    expect(stuffs).toBeGreaterThan(0);
    expect(touches).toBeGreaterThan(0);
  });

  it('no block: the teammate behind digs their attack', () => {
    const { events, digsBehind } = play(volley(), null);
    expect(events.some((e) => e.type === 'hit' && e.touch === 'block')).toBe(false);
    expect(digsBehind).toBeGreaterThan(0);
  });

  it('a jump far too late is no block', () => {
    const { events } = play(volley(), 0.6);
    expect(events.some((e) => e.type === 'hit' && e.touch === 'block')).toBe(false);
  });

  it('serve receive is still yours: you only block after your own attack', () => {
    const g = volley();
    for (let i = 0; i < 120 * 10 && !(g.contact && g.contact.kind === 'dig'); i++) g.update(1 / 120);
    expect(g.contact).toMatchObject({ side: 0, who: 0, kind: 'dig' });
    expect(g.blockCue).toBeNull();
  });
});
