// Beach volleyball match: 2 v 2, each side one main player (you, or the CPU) plus an AI setter.
// The main player takes the 1st touch (dig) and the 3rd (attack); the setter always takes the 2nd.
// Same feel as table tennis: timing → quality and direction, swing speed → power, paddle (hand) tilt → depth,
// an upward brush → a soft tip. Rally scoring to 21 (15 in a deciding set), win by 2; the rally winner serves.
// Same public surface as `Game` (update/swing/toss/events/score...) so the display can drive either sport.
import type { Config } from '../config.ts';
import type { FinalVerdict, GameEvent, HitNote, GameSettings, LastPoint, MachineSettings, NetOut, Phase, SwingResult } from '../game.ts';
import { type Ball, type Side, cloneBall, other, sideSign } from '../physics.ts';
import type { PointReason } from '../referee.ts';
import { type Rng, createRng } from '../rng.ts';
import { type Score, awardPoint, newScore } from '../rules.ts';
import { type SwingFeatures, type TimingClass, classifyTiming } from '../shot.ts';
import { type V3, clamp, len, v3 } from '../vec.ts';
import { driveTo, flight, isIn, lobTo, stepVolley, untilDescending, type VolleyEvent } from './physics.ts';

export type TouchKind = 'serve' | 'dig' | 'set' | 'spike' | 'tip' | 'block';

/** The next planned touch: who plays the ball, where, and when (sim time). */
export interface VContact {
  side: Side;
  /** 0 = main player (human or CPU), 1 = the AI setter. */
  who: 0 | 1;
  /** 'block': only from `blockCue` (the moment a blocker should jump), never the planned contact. */
  kind: 'serve' | 'dig' | 'set' | 'attack' | 'block';
  t: number;
  p: V3;
  from: number;
  done: boolean;
  /** Dig: the side of the player's body the ball arrives on (own frame: −1 = left, +1 = right). */
  reach?: -1 | 1;
  /** Set: 0..1, how hard the pass made it (off target → smaller timing window, sprayed set). */
  difficulty?: number;
}

export interface VPlayer {
  x: number;
  z: number;
  targetX: number;
  targetZ: number;
  /** Last touch played, for animation. */
  action: TouchKind | null;
  actionAt: number;
}

const HAND_Y = 2.1; // m: serve toss release height

export class VolleyGame {
  readonly sport = 'volley' as const;
  readonly cfg: Config;
  readonly settings: GameSettings;
  readonly rng: Rng;
  readonly score: Score;

  phase: Phase = 'serve';
  simTime = 0;
  ball: Ball = { p: v3(), v: v3(), w: v3() };
  ballLive = false;
  /** [side][0 = main, 1 = setter]. */
  teams: [[VPlayer, VPlayer], [VPlayer, VPlayer]];
  contact: VContact | null = null;
  lastPoint: LastPoint | null = null;
  winner: Side | null = null;
  rallyShots = 0;
  rallies: number[] = [];
  /** Side serving this rally (the last rally's winner). */
  serving: Side;
  /** Unused in volleyball; present so the display can treat both sports alike. */
  readonly isPractice = false;
  practice = { streak: 0, best: 0, good: 0, total: 0 };
  /** Online, host: how long (real ms) to hold a ruling the remote team could still overturn. Set from RTT. */
  netGraceMs = 250;
  /** Online: extra timing window (real ms) for our player, from the one-way delay. */
  netWindowBonusMs = 0;
  /** Online: our touches, tosses and (host) rulings for the other laptop. */
  private outbox: NetOut[] = [];
  /** Online, host: a ruling held back while the remote team's touch may still be in flight. */
  private pending: { winner: Side; reason: PointReason; t: number; deadline: number } | null = null;

  private acc = 0;
  private pauseLeft = 0;
  private serveAt = Infinity;
  private ring: Array<{ t: number; ball: Ball }> = [];
  private events: GameEvent[] = [];
  /** Team that touched the ball last, and whether the net stopped it since. */
  private lastTouch: Side | null = null;
  private netBlocked = false;
  /** Sim time each side's main player last jumped (phone accelerometer or J key). */
  private jumpAt: [number, number] = [-Infinity, -Infinity];
  /** Side's main player is at the net to block (their team attacked last), human players only. */
  private blocker: [boolean, boolean] = [false, false];
  /** A block jump made before the other team's attack was hit (sim time). */
  private blockAt: [number | null, number | null] = [null, null];
  /** The attack in flight toward a blocker: where and when it crosses the net, and the block jump if any. */
  private attackX: { side: Side; tCross: number; x: number; y: number; blockAt: number | null; resolved: boolean } | null = null;
  /** Set by the last human attack: it was a standing hit (no jump). */
  private standing = false;
  /** Feedback note for the next hit event. */
  private note: HitNote | undefined;

  constructor(settings: GameSettings, cfg: Config) {
    this.cfg = cfg;
    this.settings = settings;
    this.rng = createRng(settings.seed);
    this.score = newScore(settings.bestOf, settings.initialServer ?? 0);
    this.serving = settings.initialServer ?? 0;
    const mk = (s: Side, x: number): VPlayer => {
      const z = sideSign(s) * 5.5;
      return { x, z, targetX: x, targetZ: z, action: null, actionAt: -Infinity };
    };
    this.teams = [
      [mk(0, 1.8), mk(0, -1.8)],
      [mk(1, -1.8), mk(1, 1.8)],
    ];
    this.setTarget();
    this.setupServe();
  }

  private get v(): Config['volley'] {
    return this.cfg.volley;
  }

  get dt(): number {
    return 1 / this.cfg.physics.stepHz;
  }

  get server(): Side {
    return this.serving;
  }

  get machine(): MachineSettings {
    return { speed: 0, spin: 'none', placement: 'middle', intervalMs: 0 };
  }

  /** Points to win the current set: 21, or 15 in a deciding set. */
  private setTarget(): void {
    const s = this.score;
    const deciding = s.bestOf > 1 && s.games[0] + s.games[1] === s.bestOf - 1;
    s.target = deciding ? this.v.decidingSetPoints : this.v.pointsToWin;
  }

  drainEvents(): GameEvent[] {
    const e = this.events;
    this.events = [];
    return e;
  }

  /** Online: the other laptop's team (its touches arrive as events, never played by our AI). */
  get remoteSide(): Side | null {
    return this.settings.controllers[1] === 'remote' ? 1 : this.settings.controllers[0] === 'remote' ? 0 : null;
  }

  get netSpeed(): number {
    return this.v.gameSpeed;
  }

  drainNet(): NetOut[] {
    const o = this.outbox;
    this.outbox = [];
    return o;
  }

  replayPoint(): void {
    if (this.phase !== 'matchOver') this.setupServe();
  }

  // ───────────────────────── Loop ─────────────────────────

  update(realDt: number): void {
    realDt = Math.min(realDt, 0.1);
    if (this.phase === 'pointOver') {
      this.pauseLeft -= realDt;
      if (this.pauseLeft <= 0) {
        if (this.winner !== null) this.phase = 'matchOver';
        else this.setupServe();
      }
    }
    this.acc += realDt * this.v.gameSpeed;
    while (this.acc >= this.dt) {
      this.acc -= this.dt;
      this.stepSim();
    }
  }

  private stepSim(): void {
    this.simTime += this.dt;
    if (this.pending && this.simTime >= this.pending.deadline) {
      const p = this.pending;
      this.pending = null;
      this.commit(p.winner, p.reason);
    }
    if (this.phase === 'serve') {
      this.ball = { p: this.handPos(this.serving), v: v3(), w: v3() };
      if (this.simTime >= this.serveAt) this.toss(this.serving, true);
    } else if (this.ballLive) {
      const e = stepVolley(this.ball, this.dt, this.v);
      this.record(this.simTime);
      if (e) this.onBallEvent(e);
    }
    this.checkBlock();
    this.runAi();
    this.movePlayers(this.dt);
  }

  private record(t: number): void {
    this.ring.push({ t, ball: cloneBall(this.ball) });
    const max = Math.ceil((this.cfg.physics.stepHz * this.cfg.hit.ringBufferMs * this.v.gameSpeed) / 1000) + 2;
    if (this.ring.length > max) this.ring.splice(0, this.ring.length - max);
  }

  private onBallEvent(e: VolleyEvent): void {
    if (e.type === 'net') {
      this.events.push({ type: 'net', kind: e.kind });
      if (e.kind === 'block') this.netBlocked = true;
      return;
    }
    this.events.push({ type: 'bounce', side: e.side, speed: e.speed });
    if (this.phase !== 'toss' && this.phase !== 'rally') return;
    // Landed in: that side failed to keep it up. Out: the last team to touch it hit it out.
    if (e.in) this.rule(other(e.side), this.netBlocked && this.lastTouch === e.side ? 'net' : 'missed return', e.side);
    else this.rule(this.lastTouch === null ? other(this.serving) : other(this.lastTouch), 'out', e.side);
  }

  /**
   * End the rally, or online: only the host rules, and when the ball came down on the remote team's side
   * it waits `netGraceMs` in case their dig is still on its way.
   */
  private rule(winner: Side, reason: PointReason, landedOn: Side): void {
    const net = this.settings.net;
    if (!net) return this.endRally(winner, reason);
    if (!net.authority || this.pending) return; // the guest waits for the host's verdict
    if (landedOn === this.remoteSide) {
      this.pending = { winner, reason, t: this.simTime, deadline: this.simTime + (this.netGraceMs / 1000) * this.v.gameSpeed };
      return;
    }
    this.commit(winner, reason);
  }

  private commit(winner: Side, reason: PointReason): void {
    const s = this.score;
    const v: FinalVerdict = { kind: 'point', winner, reason };
    this.outbox.push({ k: 'verdict', v, pre: { ...s, points: [...s.points], games: [...s.games], history: s.history.map((h) => [...h] as [number, number]) } });
    this.endRally(winner, reason);
  }

  // ───────────────────────── Online (remote laptop) ─────────────────────────

  /** The remote team tossed for their serve at sim time t (our clock). */
  remoteToss(t: number): boolean {
    const r = this.remoteSide;
    if (r === null || this.phase === 'matchOver') return false;
    if (this.phase === 'pointOver' && this.winner === null) this.setupServe();
    if (this.phase !== 'serve' || this.serving !== r) return false;
    this.toss(r, true);
    const from = clamp(t, this.simTime - 0.5 * this.v.gameSpeed, this.simTime);
    if (this.contact) this.contact.t -= this.simTime - from;
    this.ring = [{ t: from, ball: cloneBall(this.ball) }];
    this.replay(from);
    return true;
  }

  /** The remote team touched the ball at sim time t (our clock): rewind and apply their launch. */
  remoteHit(t: number, launched: Ball, _serve: boolean, touch: TouchKind = 'spike', who: 0 | 1 = 0): boolean {
    const r = this.remoteSide;
    if (r === null || (this.phase !== 'toss' && this.phase !== 'rally')) return false;
    if (this.pending) {
      if (t > this.pending.t + 1e-9) return false;
      this.pending = null;
    }
    const tHit = clamp(t, this.ring[0]?.t ?? this.simTime, this.simTime);
    this.strike(r, who, touch, launched, tHit);
    return true;
  }

  /** Guest: the host's ruling, applied to the same pre-point score. */
  remoteVerdict(v: FinalVerdict, pre: Score): void {
    if (this.phase === 'matchOver' || v.kind !== 'point') return;
    this.pending = null;
    this.score.points = [...pre.points];
    this.score.games = [...pre.games];
    this.score.history = pre.history.map((h) => [...h] as [number, number]);
    this.endRally(v.winner, v.reason);
  }

  private endRally(winner: Side, reason: PointReason): void {
    this.contact = null;
    this.ballLive = this.ball.p.y > this.v.ballR + 0.01; // let a ball in the air finish its fall
    if (this.rallyShots > 0) this.rallies.push(this.rallyShots);
    this.lastPoint = { winner, reason };
    this.events.push({ type: 'point', winner, reason });
    const r = awardPoint(this.score, winner);
    if (r.gameOver !== null) this.events.push({ type: 'game', winner: r.gameOver });
    if (r.matchOver !== null) {
      this.events.push({ type: 'match', winner: r.matchOver });
      this.winner = r.matchOver;
    }
    this.serving = winner;
    this.setTarget();
    this.phase = 'pointOver';
    this.pauseLeft = this.cfg.match.pointPauseMs / 1000;
  }

  // ───────────────────────── Serve ─────────────────────────

  private handPos(s: Side): V3 {
    const p = this.teams[s][0];
    return v3(p.x - 0.35 * sideSign(s), HAND_Y, p.z - 0.2 * sideSign(s));
  }

  setupServe(): void {
    const s = this.serving;
    this.phase = 'serve';
    this.ballLive = false;
    this.contact = null;
    this.ring = [];
    this.pending = null;
    this.blocker = [false, false];
    this.blockAt = [null, null];
    this.attackX = null;
    this.rallyShots = 0;
    this.lastTouch = null;
    this.netBlocked = false;
    for (const side of [0, 1] as const) {
      const g = sideSign(side);
      const [main, mate] = this.teams[side];
      if (side === s) {
        main.x = main.targetX = 1.2 * g;
        main.z = main.targetZ = g * (this.v.halfL + 0.8);
        mate.targetX = -1.8 * g;
        mate.targetZ = g * 4.2;
      } else {
        main.targetX = 1.8 * g;
        main.targetZ = g * 5.6;
        mate.targetX = -1.8 * g;
        mate.targetZ = g * 5.6;
      }
    }
    this.ball = { p: this.handPos(s), v: v3(), w: v3() };
    this.serveAt = this.settings.controllers[s] === 'cpu' ? this.simTime + (this.v.cpuServeDelayMs / 1000) * this.v.gameSpeed : Infinity;
  }

  /** Toss for the serve. Human: phone tap or Space. */
  toss(side: Side, fromCpu = false): boolean {
    if (this.phase !== 'serve' || side !== this.serving) return false;
    if (!fromCpu && this.settings.controllers[side] !== 'human') return false;
    const from = this.handPos(side);
    const vy = Math.sqrt(2 * this.v.gravity * (this.v.tossApex - from.y));
    // A small toss in front, toward the net: the server steps into it.
    this.ball = { p: from, v: v3(0, vy, -sideSign(side) * 0.8), w: v3() };
    this.ballLive = true;
    this.phase = 'toss';
    this.serveAt = Infinity;
    this.ring = [{ t: this.simTime, ball: cloneBall(this.ball) }];
    const r = untilDescending(this.ball, this.v.serveContact, this.v, this.dt);
    this.contact = { side, who: 0, kind: 'serve', t: this.simTime + r.t, p: r.p, from: this.simTime, done: false };
    this.events.push({ type: 'toss', side });
    if (this.settings.net && side !== this.remoteSide) this.outbox.push({ k: 'toss', t: this.simTime });
    return true;
  }

  // ───────────────────────── Human touches ─────────────────────────

  /** Is this player controlled by a person? who 0 = main player, 1 = setter. */
  isHuman(side: Side, who: 0 | 1): boolean {
    return who === 0 ? this.settings.controllers[side] === 'human' : !!this.settings.humanSetter?.[side];
  }

  /** Easy assist jumps automatically (full jump power on every spike and serve). */
  autoJump(): boolean {
    return this.settings.assist === 'easy';
  }

  /** Jumped within the spike window, counting back from now (for the HUD cue). */
  hasJumped(side: Side): boolean {
    return ((this.simTime - this.jumpAt[side]) / this.v.gameSpeed) * 1000 <= this.v.jumpLeadMaxMs;
  }

  /** The main player of `side` jumped `ageReal` seconds ago: a block if they're at the net, else power for the next hit. */
  jump(side: Side, ageReal: number): void {
    if (!this.isHuman(side, 0)) return;
    const t = Math.max(this.simTime - Math.max(ageReal, 0) * this.v.gameSpeed, this.ring[0]?.t ?? this.simTime);
    this.jumpAt[side] = t;
    this.tryBlock(side, t);
  }

  // ───────────────────────── Blocking ─────────────────────────

  /** Is `side`'s main player at the net while the other team has the ball? */
  private blocking(side: Side): boolean {
    return this.blocker[side] && this.isHuman(side, 0) && this.phase === 'rally' && this.lastTouch === other(side);
  }

  /** The moment a blocker should go up (for the timing circle and HUD), as a pseudo contact. */
  get blockCue(): VContact | null {
    const ax = this.attackX;
    if (ax && !ax.resolved && this.blocking(other(ax.side)))
      return { side: other(ax.side), who: 0, kind: 'block', t: ax.tCross, p: v3(ax.x, ax.y, 0), from: ax.tCross, done: false };
    const c = this.contact;
    if (c && !c.done && c.kind === 'attack' && this.blocking(other(c.side)))
      return { side: other(c.side), who: 0, kind: 'block', t: c.t + 0.1 * this.v.gameSpeed, p: v3(c.p.x, this.v.netHeight + 0.5, 0), from: c.t, done: false };
    return null;
  }

  /** A block attempt (jump, hands up or any swing) by `side`'s blocker at sim time t. False if they aren't blocking. */
  private tryBlock(side: Side, t: number): boolean {
    if (!this.blocking(side)) return false;
    const main = this.teams[side][0];
    main.action = 'block';
    main.actionAt = t;
    const ax = this.attackX;
    if (ax && !ax.resolved && ax.side !== side) {
      if (this.simTime >= ax.tCross) this.resolveBlock(ax, t); // the input arrived after the crossing: rewind to it
      else ax.blockAt = t;
    } else this.blockAt[side] = t;
    return true;
  }

  /** At the net crossing: resolve a block made in time, or give up once the window has passed. */
  private checkBlock(): void {
    const ax = this.attackX;
    if (!ax || ax.resolved || this.simTime < ax.tCross) return;
    if (ax.blockAt !== null) return this.resolveBlock(ax, ax.blockAt);
    if (this.simTime > ax.tCross + ((this.blockWindowMs() * this.cfg.shot.borderlineFactor) / 1000) * this.v.gameSpeed) ax.resolved = true;
  }

  private blockWindowMs(): number {
    return this.cfg.assist[this.settings.assist].timingWindowMs * this.v.windowScale;
  }

  /** Timing vs the crossing → stuff (straight back down on their side), a soft touch up on ours, or nothing. */
  private resolveBlock(ax: NonNullable<VolleyGame['attackX']>, tBlock: number): void {
    ax.resolved = true;
    const b = other(ax.side);
    const v = this.v;
    const offsetMs = ((tBlock - ax.tCross) / v.gameSpeed) * 1000;
    const timing = classifyTiming(offsetMs, this.blockWindowMs(), this.cfg);
    if (timing === 'miss') {
      this.events.push({ type: 'whiff', side: b, offsetMs, reason: 'timing' });
      return;
    }
    if (Math.abs(this.teams[b][0].x - ax.x) > v.blockReachM || ax.y > v.blockTopY) {
      this.events.push({ type: 'whiff', side: b, offsetMs, reason: 'reach' }); // around or over the hands
      return;
    }
    const r = this.rng.next();
    const good = timing === 'good';
    const stuff = r < (good ? v.stuffChance : v.stuffChance * 0.3);
    const touch = !stuff && r < (good ? 0.95 : 0.6);
    if (!stuff && !touch) return; // through the hands
    const g = sideSign(b);
    const jitter = (this.rng.next() * 2 - 1) * 1.2;
    const ball: Ball = stuff
      ? { p: v3(ax.x, ax.y, -g * 0.15), v: v3(jitter, -1.5 - this.rng.next() * 2, -g * (3 + this.rng.next() * 2)), w: v3() }
      : { p: v3(ax.x, ax.y, g * 0.15), v: v3(jitter, 3.5 + this.rng.next() * 1.5, g * (2 + this.rng.next())), w: v3() };
    this.note = stuff ? 'stuff' : 'block-touch';
    this.strike(b, 0, 'block', ball, ax.tCross, offsetMs, timing);
  }

  /** Where and when a just-launched ball crosses the net plane (ignoring the net itself). */
  private netCross(launched: Ball): { dt: number; x: number; y: number } | null {
    const s = cloneBall(launched);
    for (let t = 0; t < 2; t += this.dt) {
      const x0 = s.p.x;
      const y0 = s.p.y;
      const z0 = s.p.z;
      const e = stepVolley(s, this.dt, this.v, { ignoreNet: true });
      if (z0 !== 0 && Math.sign(z0) !== Math.sign(s.p.z)) {
        const f = z0 / (z0 - s.p.z);
        return { dt: t + this.dt * f, x: x0 + (s.p.x - x0) * f, y: y0 + (s.p.y - y0) * f };
      }
      if (e?.type === 'land') return null;
    }
    return null;
  }

  /** A swing from `side`'s player `who` (0 = main, 1 = human setter), `ageReal` seconds ago (judged at the swing moment). */
  swing(side: Side, ageReal: number, f: SwingFeatures, who: 0 | 1 = 0): SwingResult {
    if (!this.isHuman(side, who)) return { result: 'none' };
    const tSwing = Math.max(this.simTime - Math.max(ageReal, 0) * this.v.gameSpeed, this.ring[0]?.t ?? this.simTime);
    const c = this.contact;
    const main = this.teams[side][who];
    if (who === 0 && this.tryBlock(side, tSwing)) return { result: 'none' };
    const live = (this.phase === 'toss' || this.phase === 'rally') && c !== null && c.side === side && c.who === who && !c.done;
    if (!live) {
      main.action = 'spike';
      main.actionAt = tSwing;
      this.events.push({ type: 'whiff', side, reason: 'no-ball' });
      return { result: 'none' };
    }
    // A pass that's off target is harder to set: the human setter's window shrinks.
    const tighten = c.kind === 'set' ? 1 - 0.5 * (c.difficulty ?? 0) : 1;
    const windowMs = this.cfg.assist[this.settings.assist].timingWindowMs * this.v.windowScale * tighten + this.netWindowBonusMs;
    const offsetMs = ((tSwing - c.t) / this.v.gameSpeed) * 1000;
    const timing = classifyTiming(offsetMs, windowMs, this.cfg);
    if (timing === 'miss') {
      // The touch stays open: a stray early swing shouldn't cost the ball (same as table tennis).
      main.action = c.kind === 'dig' ? 'dig' : c.kind === 'set' ? 'set' : 'spike';
      main.actionAt = tSwing;
      this.events.push({ type: 'whiff', side, offsetMs, reason: 'timing' });
      return { result: 'miss', offsetMs, timing: 'miss' };
    }
    const at = this.ballAt(tSwing);
    this.standing = false;
    const touch =
      c.kind === 'serve'
        ? this.humanServe(side, f, offsetMs, windowMs, timing, at.ball, tSwing)
        : c.kind === 'dig'
          ? this.humanDig(side, f, timing, at.ball, c.reach)
          : c.kind === 'set'
            ? this.humanSet(side, who, offsetMs, windowMs, timing, at.ball, c.difficulty ?? 0)
            : this.humanAttack(side, f, offsetMs, windowMs, timing, at.ball, tSwing);
    this.strike(side, who, touch.kind, touch.ball, at.t, offsetMs, timing);
    const strength = clamp(len(touch.ball.v) / this.v.spikeMax, 0, 1);
    return { result: 'hit', offsetMs, timing, strength };
  }

  private ballAt(t: number): { t: number; ball: Ball } {
    for (let i = this.ring.length - 1; i >= 0; i--) if (this.ring[i]!.t <= t + 1e-9) return this.ring[i]!;
    return this.ring[0] ?? { t: this.simTime, ball: cloneBall(this.ball) };
  }

  /** Swing speed (deg/s) → 0..1, on the same curve as table tennis. */
  private power(f: SwingFeatures): number {
    const c = this.cfg.shot.speedCurve;
    return clamp((f.peak - c.minDegPerSec) / (c.maxDegPerSec - c.minDegPerSec), 0, 1);
  }

  /** Aim point on the opponent's court from timing (lateral) and hand tilt (depth), in the hitter's frame. */
  private aim(side: Side, f: SwingFeatures, offsetMs: number, windowMs: number, contactX: number, near: number, far: number, cross: boolean | null = null): { x: number; z: number } {
    const sign = sideSign(side);
    const offN = clamp(offsetMs / windowMs, -1, 1);
    const faceN = clamp(f.face / ((this.cfg.shot.faceFullDeg * Math.PI) / 180), -1, 1);
    const contactSide = contactX * sign >= 0 ? 1 : -1;
    // Early → cross-court (away from your side of the court), late → down the line.
    // With a chosen direction, timing only nudges it (early = a little more cross).
    const lateral =
      cross === null ? offN * this.v.lateralRange * contactSide + contactSide * 0.6 : cross ? -contactSide * (this.v.halfW - 1.1) + offN * 0.6 * contactSide : contactSide * (this.v.halfW - 0.9) + offN * 0.6 * contactSide;
    const ownX = clamp(lateral, -this.v.halfW + 0.4, this.v.halfW - 0.4);
    const depth = near + ((faceN + 1) / 2) * (far - near);
    const scatter = 0.25;
    return { x: ownX * sign + this.rng.gauss() * scatter, z: -sign * depth + this.rng.gauss() * scatter };
  }

  private humanServe(side: Side, f: SwingFeatures, offsetMs: number, windowMs: number, timing: TimingClass, at: Ball, tSwing: number): { kind: TouchKind; ball: Ball } {
    const v = this.v;
    const jumped = this.autoJump() || this.jumped(side, tSwing);
    this.note = jumped && !this.autoJump() ? 'jump-serve' : undefined;
    const speed = (v.serveMin + this.power(f) * (v.serveMax - v.serveMin)) * (jumped ? v.jumpBoost : 1);
    const target = this.aim(side, f, offsetMs, windowMs, at.p.x, 4.5, v.halfL - 0.6);
    const ball = this.drive(side, at.p, target, speed, timing === 'borderline' ? this.pickError() : 'none');
    return { kind: 'serve', ball };
  }

  /**
   * Dig: the phone must be on the side of the body the ball comes to (its heading), and its tilt aims the pass.
   * Wrong side = shank (Easy: just a sloppy pass); not moved to either side = sloppy. Borderline timing or a
   * chopping swing sprays it too.
   */
  private humanDig(side: Side, f: SwingFeatures, timing: TimingClass, at: Ball, reach: -1 | 1 | undefined): { kind: TouchKind; ball: Ball } {
    const v = this.v;
    const easy = this.settings.assist === 'easy';
    const deg = 180 / Math.PI;
    const phoneSide = f.yaw === undefined ? null : f.yaw * deg > v.reachSideDeg ? 1 : f.yaw * deg < -v.reachSideDeg ? -1 : 0;
    this.note = undefined;
    if (reach !== undefined && phoneSide !== null && phoneSide === -reach && !easy) {
      this.note = 'wrong-side';
      return { kind: 'dig', ball: this.shank(at.p) };
    }
    let sloppy = timing === 'borderline' || f.path < -400;
    if (reach !== undefined && phoneSide !== null && phoneSide !== reach) {
      this.note = phoneSide === 0 ? 'no-reach' : 'wrong-side';
      if (!easy || phoneSide !== 0) sloppy = true;
    }
    // Platform angle → where the pass goes (own frame: + = to the player's right).
    const tiltDeg = (f.tilt ?? 0) * deg;
    const over = Math.sign(tiltDeg) * Math.max(0, Math.abs(tiltDeg) - v.passDeadDeg);
    const offOwn = clamp(over * v.passAimMPerDeg, -v.passMaxOffM, v.passMaxOffM);
    if (Math.abs(offOwn) > v.setDifficultyM && !this.note) this.note = 'wide-pass';
    return { kind: 'dig', ball: this.pass(side, at.p, sloppy ? v.passErrorM : 0.25, offOwn * sideSign(side)) };
  }

  /** A ball off the arms in a random awkward direction. */
  private shank(at: V3): Ball {
    const a = this.rng.next() * Math.PI * 2;
    return { p: { ...at }, v: v3(Math.cos(a) * 3.5, 3 + this.rng.next() * 3, Math.sin(a) * 3.5), w: v3() };
  }

  /** Human setter (same-team two-player): timing places the set along the net, early = toward your left. */
  private humanSet(side: Side, who: 0 | 1, offsetMs: number, windowMs: number, timing: TimingClass, at: Ball, difficulty: number): { kind: TouchKind; ball: Ball } {
    const sign = sideSign(side);
    const offN = clamp(offsetMs / windowMs, -1, 1);
    const err = (timing === 'borderline' ? this.v.passErrorM * 0.7 : 0) + difficulty * this.v.passErrorM;
    const a = this.rng.next() * Math.PI * 2;
    const x = sign * clamp(this.lane(who === 0 ? 1 : 0) + offN * 1.2, -this.v.halfW + 0.6, this.v.halfW - 0.6) + Math.cos(a) * err;
    const to = v3(x, this.v.attackHeight, sign * (this.v.attackGap + Math.abs(Math.sin(a) * err)));
    return { kind: 'set', ball: { p: { ...at.p }, v: lobTo(at.p, to, this.v.setApex, this.v, this.dt), w: v3() } };
  }

  /** Did `side` jump in time for a swing at `tSwing`? */
  private jumped(side: Side, tSwing: number): boolean {
    const dtMs = ((tSwing - this.jumpAt[side]) / this.v.gameSpeed) * 1000;
    return dtMs <= this.v.jumpLeadMaxMs && dtMs >= -this.v.jumpLagMaxMs;
  }

  private humanAttack(side: Side, f: SwingFeatures, offsetMs: number, windowMs: number, timing: TimingClass, at: Ball, tSwing: number): { kind: TouchKind; ball: Ball } {
    const v = this.v;
    // A light tap is a soft tip into the space behind the block (mouse: an upward brush, W held).
    const tip = f.sweep !== undefined ? f.peak < v.tipMaxDegPerSec : f.path > 250;
    // Phone: a straight-down swing goes down the line, a swing across the body goes cross-court. Mouse: timing decides.
    const cross = f.sweep === undefined || tip ? null : f.sweep >= v.crossSweep;
    this.note = cross === null ? undefined : cross ? 'cross' : 'line';
    // Jumping is optional: a jump just before the swing adds power (Easy assist always jumps).
    const standing = !tip && !this.autoJump() && !this.jumped(side, tSwing);
    this.standing = standing;
    const speed = tip ? v.tipSpeed : (v.spikeMin + this.power(f) * (v.spikeMax - v.spikeMin)) * (standing ? 1 : v.jumpBoost);
    const target = tip ? this.aim(side, f, offsetMs, windowMs, at.p.x, 2.2, 4.0) : this.aim(side, f, offsetMs, windowMs, at.p.x, v.depthNear, v.depthFar, cross);
    const ball = tip
      ? { p: { ...at.p }, v: lobTo(at.p, { x: target.x, y: v.ballR, z: target.z }, at.p.y + 1.2, v, this.dt), w: v3() }
      : this.drive(side, at.p, target, speed, timing === 'borderline' ? this.pickError() : 'none');
    return { kind: tip ? 'tip' : 'spike', ball };
  }

  private pickError(): 'net' | 'long' {
    return this.rng.next() < 0.5 ? 'net' : 'long';
  }

  /** Drive toward a target over the net; an injected error sends it into the net or long. */
  private drive(side: Side, from: V3, target: { x: number; z: number }, speed: number, error: 'none' | 'net' | 'long'): Ball {
    const t = error === 'long' ? { x: target.x, z: -sideSign(side) * (this.v.halfL + 1.3) } : target;
    const vel = driveTo(from, t, speed, this.v, this.dt);
    if (error === 'net') vel.y -= 3.5;
    return { p: { ...from }, v: vel, w: v3() };
  }

  /** First touch: pass to the setter's spot near the net (with some spray). */
  private pass(side: Side, from: V3, errM: number, offX = 0): Ball {
    const sign = sideSign(side);
    const a = this.rng.next() * Math.PI * 2;
    const r = errM * (0.4 + 0.6 * this.rng.next());
    const to = v3(offX + Math.cos(a) * r, this.v.setHeight, sign * (this.v.setterGap + Math.abs(Math.sin(a) * r)));
    return { p: { ...from }, v: lobTo(from, to, this.v.passApex, this.v, this.dt), w: v3() };
  }

  // ───────────────────────── Strikes and planning ─────────────────────────

  /** Apply a touch played at sim time `tHit` and re-simulate to now. */
  private strike(side: Side, who: 0 | 1, kind: TouchKind, launched: Ball, tHit: number, offsetMs?: number, timing?: TimingClass): void {
    const player = this.teams[side][who];
    player.action = kind;
    player.actionAt = tHit;
    if (this.contact) this.contact.done = true;
    this.phase = 'rally';
    this.rallyShots++;
    this.lastTouch = side;
    this.netBlocked = false;
    const speed = len(launched.v);
    this.events.push({ type: 'hit', side, speed, strength: clamp(speed / 20, 0, 1), serve: kind === 'serve', offsetMs, timing, touch: kind, who, standing: kind === 'spike' && this.standing, note: this.note });
    this.standing = false;
    this.note = undefined;

    // Online: every touch our team makes (including our AI setter's) goes to the other laptop.
    if (this.settings.net && side !== this.remoteSide) this.outbox.push({ k: 'hit', t: tHit, ball: cloneBall(launched), serve: kind === 'serve', touch: kind, who });

    this.ball = cloneBall(launched);
    this.ring = this.ring.filter((r) => r.t <= tHit);
    this.ring.push({ t: tHit, ball: cloneBall(this.ball) });
    this.trackAttack(side, kind, launched, tHit);
    this.plan(side, who, kind, tHit);
    this.replay(tHit);
  }

  /** Step the live ball from sim time `from` up to now (after a rewind), recording and refereeing. */
  private replay(from: number): void {
    let t = from;
    while (t + this.dt <= this.simTime + 1e-9 && (this.phase === 'rally' || this.phase === 'toss')) {
      t += this.dt;
      const e = stepVolley(this.ball, this.dt, this.v);
      this.record(t);
      if (e) this.onBallEvent(e);
    }
  }

  /**
   * After an attack, the hitting team's (human) main player stays at the net to block the return, and the
   * attack heading to a blocker is tracked to its net crossing.
   */
  private trackAttack(side: Side, kind: TouchKind, launched: Ball, tHit: number): void {
    if (kind === 'serve') this.blocker[side] = false;
    if (kind !== 'spike' && kind !== 'tip') {
      this.attackX = null;
      return;
    }
    this.blocker[side] = this.isHuman(side, 0);
    const b = other(side);
    const nc = this.blocker[b] && this.isHuman(b, 0) ? this.netCross(launched) : null;
    const early = this.blockAt[b];
    this.blockAt[b] = null;
    this.attackX = nc ? { side, tCross: tHit + nc.dt, x: nc.x, y: nc.y, blockAt: early !== null && tHit - early < 1.5 * this.v.gameSpeed ? early : null, resolved: false } : null;
  }

  /** Lateral attack lane (own frame) for `who`: the main player attacks on the right, the setter on the left. */
  private lane(who: 0 | 1): number {
    return who === 0 ? this.v.attackLane : -this.v.attackLane;
  }

  /** Who plays the ball next, after `side`'s player `who` played a `kind` touch launched at `tHit`. */
  private plan(side: Side, who: 0 | 1, kind: TouchKind, tHit: number): void {
    const mate = who === 0 ? 1 : 0;
    if (kind === 'dig') this.planOwn(side, mate, 'set', this.v.setHeight, tHit);
    else if (kind === 'block') {
      // A touch up onto our side is our first touch; a stuff back down on their side can't be played.
      if (this.ball.v.z * sideSign(side) > 0) this.planOwn(side, 1, 'set', this.v.setHeight, tHit);
      else this.contact = null;
    } else if (kind === 'set') this.planOwn(side, mate, 'attack', this.v.attackHeight, tHit);
    else this.planReceive(other(side), tHit);
  }

  /** Next touch on the same side (set after a pass, attack after a set), if the ball stays playable. */
  private planOwn(side: Side, who: 0 | 1, kind: 'set' | 'attack', height: number, tHit: number): void {
    const r = untilDescending(this.ball, height, this.v, this.dt);
    const sign = sideSign(side);
    const playable = !r.landed && r.p.z * sign > 0.2 && Math.abs(r.p.x) < this.v.halfW + 2 && Math.abs(r.p.z) < this.v.halfL + 2;
    const off = Math.hypot(r.p.x, r.p.z - sign * this.v.setterGap);
    const difficulty = kind === 'set' ? clamp((off - this.v.setDifficultyM) / 3, 0, 1) : undefined;
    this.contact = playable ? { side, who, kind, t: tHit + r.t, p: r.p, from: tHit, done: false, difficulty } : null;
  }

  /** The ball is heading to `side`: their main player digs it on the way down (unless the CPU sees it's out). */
  private planReceive(side: Side, tHit: number): void {
    const r = untilDescending(this.ball, this.v.digHeight, this.v, this.dt);
    const onSide = r.p.z * sideSign(side) > 0;
    if (r.landed || !onSide) {
      this.contact = null;
      return;
    }
    // Our main player is up at the net blocking: the teammate behind digs.
    const who: 0 | 1 = this.blocker[side] && this.isHuman(side, 0) ? 1 : 0;
    if (!this.isHuman(side, who) && this.settings.controllers[side] !== 'remote') {
      const land = flight(this.ball.p, this.ball.v, this.v, this.dt).land;
      if (!isIn(land, this.v)) {
        this.contact = null; // let it go: it's out
        return;
      }
    }
    this.contact = { side, who, kind: 'dig', t: tHit + r.t, p: r.p, from: tHit, done: false, reach: this.reachSide(side, who, r.p.x) };
  }

  /** Which side of the receiver's body the ball comes to: the side it's already on (own frame), else the outside. */
  private reachSide(side: Side, who: 0 | 1, ballX: number): -1 | 1 {
    const sign = sideSign(side);
    const dx = (ballX - this.teams[side][who].x) * sign;
    if (Math.abs(dx) > 0.25) return dx > 0 ? 1 : -1;
    return ballX * sign >= 0 ? 1 : -1;
  }

  // ───────────────────────── AI (setters and the CPU team) ─────────────────────────

  private runAi(): void {
    const c = this.contact;
    if (!c || c.done || (this.phase !== 'toss' && this.phase !== 'rally')) return;
    if (this.simTime + 1e-9 < c.t) return;
    // People and the remote team (online) play their own touches.
    if (this.isHuman(c.side, c.who) || c.side === this.remoteSide) return;
    c.done = true;
    // The CPU team plays at the chosen level; a person's AI teammate is a steady 'normal'.
    const lvl = this.v.cpu[this.settings.controllers[c.side] === 'cpu' ? this.settings.cpuLevel : 'normal'];
    const at = this.ball.p;
    if (c.kind === 'set') {
      const sign = sideSign(c.side);
      const err = (c.difficulty ?? 0) * this.v.passErrorM * 1.2;
      const a = this.rng.next() * Math.PI * 2;
      const to = v3(sign * this.lane(c.who === 0 ? 1 : 0) + Math.cos(a) * err, this.v.attackHeight, sign * (this.v.attackGap + Math.abs(Math.sin(a) * err)));
      this.strike(c.side, c.who, 'set', { p: { ...at }, v: lobTo(at, to, this.v.setApex, this.v, this.dt), w: v3() }, this.simTime);
      return;
    }
    if (c.kind === 'dig') {
      const incoming = len(this.ball.v);
      const chance = clamp(lvl.digRate - Math.max(0, incoming - 16) * 0.025, 0.15, 0.97);
      if (this.rng.next() < chance) {
        this.strike(c.side, c.who, 'dig', this.pass(c.side, at, (1 - lvl.digRate) * this.v.passErrorM), this.simTime);
      } else {
        // Shank: it pops off the arms somewhere awkward.
        this.strike(c.side, c.who, 'dig', this.shank(at), this.simTime);
      }
      return;
    }
    // CPU serve or attack: a random spot in the other court, with level-based aim error and faults.
    const sign = sideSign(c.side);
    const serve = c.kind === 'serve';
    const depth = serve ? 5 + this.rng.next() * 2.4 : 3 + this.rng.next() * 4.2;
    const target = {
      x: clamp((this.rng.next() * 2 - 1) * (this.v.halfW - 0.8) + this.rng.gauss() * lvl.aimErrorM * 0.5, -this.v.halfW - 0.5, this.v.halfW + 0.5),
      z: -sign * depth + this.rng.gauss() * lvl.aimErrorM * 0.4,
    };
    const speed = serve ? this.v.serveMin + this.rng.next() * (this.v.serveMax - this.v.serveMin) * 0.6 : lvl.attackSpeed * (0.8 + this.rng.next() * 0.35);
    const error = this.rng.next() < lvl.errorRate ? this.pickError() : 'none';
    this.strike(c.side, c.who, serve ? 'serve' : 'spike', this.drive(c.side, at, target, speed, error), this.simTime);
  }

  // ───────────────────────── Movement ─────────────────────────

  private movePlayers(dt: number): void {
    const c = this.contact;
    const v = this.v;
    for (const side of [0, 1] as const) {
      const g = sideSign(side);
      const [main, mate] = this.teams[side];
      if (this.phase === 'rally' || this.phase === 'toss') {
        if (c && c.side === side) {
          const actor = this.teams[side][c.who];
          const partner = this.teams[side][c.who === 0 ? 1 : 0];
          if (c.kind !== 'serve') {
            // Stand just behind the ball so it meets the arms (a dig arrives at one side of the body).
            actor.targetX = c.p.x - (c.kind === 'dig' ? (c.reach ?? 0) * g * v.reachOffsetM : 0);
            actor.targetZ = c.p.z + g * (c.kind === 'attack' ? 0.45 : 0.3);
          }
          if (c.kind === 'dig') {
            partner.targetX = 0;
            partner.targetZ = g * (v.setterGap + 0.4);
          } else if (c.kind === 'set') {
            partner.targetX = g * this.lane(c.who === 0 ? 1 : 0);
            partner.targetZ = g * 4.2; // approach start
          }
        } else if (c && c.side !== side) {
          if (this.blocker[side] && this.isHuman(side, 0)) {
            // At the net, lined up with where their attack will come from; the teammate defends behind.
            const from = c.kind === 'attack' ? c.p.x : c.kind === 'set' ? sideSign(c.side) * this.lane(c.who === 0 ? 1 : 0) : main.targetX;
            main.targetX = clamp(from, -v.halfW + 0.5, v.halfW - 0.5);
            main.targetZ = g * 0.6;
            mate.targetX = 0;
            mate.targetZ = g * 5.4;
          } else {
            // Ball going to the other team: back to defence.
            main.targetX = g * 1.8;
            main.targetZ = g * 5.4;
            mate.targetX = -g * 1.8;
            mate.targetZ = g * 5.2;
          }
        }
      }
      for (const [p, speed] of [
        [main, v.humanSpeed],
        [mate, v.mateSpeed],
      ] as const) {
        const step = speed * dt;
        p.x += clamp(p.targetX - p.x, -step, step);
        p.z += clamp(p.targetZ - p.z, -step, step);
      }
    }
  }
}
