// Hive Runner's sound. Every effect and the music loop are synthesised live with the Web Audio
// API: there are no audio files to download, so sound can never delay the first frame. The
// AudioContext is only created after the player's first tap or key press (browsers keep audio
// locked until then anyway), and the mute choice is remembered across reloads.
//
// The chain is part of the music: each new Hive block plays a soft tick pitched by its op count,
// a block coin's chime is pitched the same way (see scale.ts), and the busier the latest block,
// the busier the music's hi-hats.

import type { WorldDef } from "../types/spec.ts";
import { SCALE_HZ, blockChord } from "./scale.ts";

type Theme = NonNullable<WorldDef["audioTheme"]>;
interface Voice { lead: OscillatorType; bass: OscillatorType; bpm: number; volume: number; }

// One voice per spec audioTheme. "none" switches sound off for that game.
const VOICES: Record<Exclude<Theme, "none">, Voice> = {
  chiptune: { lead: "square", bass: "triangle", bpm: 120, volume: 1 },
  arcade: { lead: "sawtooth", bass: "square", bpm: 132, volume: 0.85 },
  calm: { lead: "sine", bass: "triangle", bpm: 84, volume: 0.7 },
};

const MUTE_KEY = "hiverunner_muted";
const LOOKAHEAD_S = 0.12;   // how far ahead the music scheduler books notes
const TICK_MS = 25;         // how often it wakes up to book them
const STEPS = 32;           // two bars of sixteenth notes

// Two-bar loop in A minor. Bass: one note per beat. Lead: SCALE_HZ indexes on eighth notes (-1 = rest).
const BASS_HZ = [110, 110, 82.41, 98, 110, 110, 130.81, 146.83];
const LEAD = [7, -1, 9, 10, -1, 9, 7, -1, 5, -1, 7, 9, -1, 10, 12, -1];

class Sound {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private music: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private unlocked = false;
  private voice: Voice | null = VOICES.chiptune;
  private isMuted = readMuted();

  private playing = false;     // music loop should be running (between start and stop)
  private paused = false;
  private step = 0;
  private nextNoteTime = 0;
  private timer = 0;
  private level = 1;
  private chainEnergy = 0;     // 0..1, how busy the latest block was

  /** Arms audio for the first user gesture and pauses it while the tab is hidden. Call once at boot. */
  install(): void {
    const unlock = () => {
      this.unlocked = true;
      this.context()?.resume();
      removeEventListener("pointerdown", unlock, true);
      removeEventListener("keydown", unlock, true);
    };
    addEventListener("pointerdown", unlock, true);
    addEventListener("keydown", unlock, true);
    document.addEventListener("visibilitychange", () => {
      if (!this.ctx) return;
      if (document.hidden) void this.ctx.suspend();
      else if (!this.paused) void this.ctx.resume();
    });
  }

  /** Picks the voice for the current game from its spec (`world.audioTheme`). */
  setTheme(theme: Theme | undefined): void {
    this.voice = theme === "none" ? null : VOICES[theme ?? "chiptune"];
    if (!this.voice) this.stopMusic();
  }

  get muted(): boolean { return this.isMuted; }

  /** Flips mute, remembers it, and returns the new state. */
  toggleMute(): boolean {
    this.isMuted = !this.isMuted;
    try { localStorage.setItem(MUTE_KEY, this.isMuted ? "1" : "0"); } catch { /* storage blocked: mute still works this session */ }
    if (this.master) this.master.gain.value = this.isMuted ? 0 : 1; // also silences notes already ringing
    return this.isMuted;
  }

  // --- sound effects ---------------------------------------------------------

  jump(): void { this.tone(330, 0.13, "square", 0.16, 660); }
  coin(): void { this.tone(988, 0.07, "square", 0.12); this.tone(1319, 0.12, "square", 0.12, undefined, 0.06); }
  post(): void { this.tone(784, 0.09, "triangle", 0.2, 1047); }
  heart(): void { [880, 1109, 1319].forEach((f, i) => this.tone(f, 0.1, "square", 0.11, undefined, i * 0.07)); }
  shield(): void { this.tone(1200, 0.12, "triangle", 0.18, 600); }

  /** A block coin chimes at the pitch of its block's op count (see scale.ts). */
  blockCoin(ops: number): void {
    const chord = blockChord(ops);
    chord.forEach((f) => this.tone(f, 0.35, "triangle", 0.22));
    this.tone(chord[0] * 2, 0.08, "square", 0.05); // a short bright attack on top
  }

  /** A big real transfer: a deep gong. */
  whale(): void {
    this.tone(110, 0.9, "triangle", 0.3);
    this.tone(55, 0.9, "sine", 0.3);
    this.hiss(0.25, 0.08, 6000);
  }

  /** Every new Hive block: a soft tick at the block's pitch, and the music's hi-hats follow its size. */
  blockArrived(ops: number): void {
    this.chainEnergy = Math.min(1, ops / 60);
    this.tone(blockChord(ops)[0] / 2, 0.05, "sine", 0.06);
  }

  hit(): void { this.hiss(0.14, 0.25, 1800); this.tone(220, 0.18, "square", 0.14, 90); }

  levelUp(level: number): void {
    this.level = level;
    [659, 831, 988, 1319].forEach((f, i) => this.tone(f, 0.11, "square", 0.12, undefined, i * 0.08));
  }

  gameOver(): void {
    this.stopMusic();
    [659, 523, 440].forEach((f, i) => this.tone(f, 0.2, "square", 0.13, undefined, i * 0.18));
    this.tone(220, 0.6, "triangle", 0.2, 110, 0.54);
  }

  // --- music -----------------------------------------------------------------

  startMusic(): void {
    this.stopMusic();
    this.level = 1;
    this.playing = true;
    this.paused = false;
    this.step = 0;
    this.nextNoteTime = 0;
    this.timer = window.setInterval(() => this.schedule(), TICK_MS);
  }

  pauseMusic(): void { this.paused = true; void this.ctx?.suspend(); }
  resumeMusic(): void { this.paused = false; void this.ctx?.resume(); }

  stopMusic(): void {
    this.playing = false;
    window.clearInterval(this.timer);
    this.timer = 0;
  }

  // Books every sixteenth note that falls inside the lookahead window, using the audio clock
  // rather than timers, so the beat stays steady even if the page stutters.
  private schedule(): void {
    const ctx = this.context();
    if (!ctx || !this.playing || this.paused || !this.voice || !this.music) return;
    if (this.nextNoteTime < ctx.currentTime) this.nextNoteTime = ctx.currentTime + 0.05;
    const bpm = this.voice.bpm * Math.min(1.4, 1 + (this.level - 1) * 0.04); // the beat speeds up with the level
    const sixteenth = 60 / bpm / 4;
    while (this.nextNoteTime < ctx.currentTime + LOOKAHEAD_S) {
      this.playStep(this.step, this.nextNoteTime, sixteenth);
      this.step = (this.step + 1) % STEPS;
      this.nextNoteTime += sixteenth;
    }
  }

  private playStep(step: number, at: number, sixteenth: number): void {
    const voice = this.voice!;
    if (step % 4 === 0) this.tone(BASS_HZ[step / 4], sixteenth * 3.5, voice.bass, 0.2, undefined, 0, at, this.music!);
    if (step % 2 === 0) {
      const lead = LEAD[(step / 2) % LEAD.length];
      if (lead >= 0) this.tone(SCALE_HZ[lead], sixteenth * 1.6, voice.lead, 0.05, undefined, 0, at, this.music!);
    }
    // Hi-hats on the off-beats, joined by sixteenths when the chain is busy.
    const offBeat = step % 4 === 2;
    const busyFill = this.chainEnergy > 0.6 && step % 2 === 1;
    if (offBeat || busyFill) this.hiss(0.03, 0.02 + this.chainEnergy * 0.05, 8000, at, this.music!);
  }

  // --- synth -----------------------------------------------------------------

  private context(): AudioContext | null {
    if (this.ctx) return this.ctx;
    if (!this.unlocked) return null;
    try {
      const ctx = new AudioContext();
      this.master = ctx.createGain();
      this.master.gain.value = this.isMuted ? 0 : 1;
      this.master.connect(ctx.destination);
      this.music = ctx.createGain();
      this.music.gain.value = 0.6;
      this.music.connect(this.master);
      this.noise = ctx.createBuffer(1, ctx.sampleRate * 0.5, ctx.sampleRate);
      const data = this.noise.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
      this.ctx = ctx;
    } catch { /* no Web Audio: the game simply stays silent */ }
    return this.ctx;
  }

  /** One enveloped note, optionally sliding to `slideTo` Hz. Silent when muted or soundless. */
  private tone(freq: number, dur: number, type: OscillatorType, vol: number, slideTo?: number, delay = 0, at?: number, out?: AudioNode): void {
    const ctx = this.context();
    if (!ctx || !this.voice || this.isMuted) return;
    const t = (at ?? ctx.currentTime) + delay;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.exponentialRampToValueAtTime(vol * this.voice.volume, t + 0.008);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(env).connect(out ?? this.master!);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  /** A burst of filtered noise: hits, cymbals, the whale coin's shimmer. */
  private hiss(dur: number, vol: number, cutoff: number, at?: number, out?: AudioNode): void {
    const ctx = this.context();
    if (!ctx || !this.voice || this.isMuted || !this.noise) return;
    const t = at ?? ctx.currentTime;
    const src = ctx.createBufferSource();
    const filter = ctx.createBiquadFilter();
    const env = ctx.createGain();
    src.buffer = this.noise;
    filter.type = "highpass";
    filter.frequency.value = cutoff;
    env.gain.setValueAtTime(vol * this.voice.volume, t);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(filter).connect(env).connect(out ?? this.master!);
    src.start(t);
    src.stop(t + dur + 0.02);
  }
}

function readMuted(): boolean {
  try { return localStorage.getItem(MUTE_KEY) === "1"; } catch { return false; }
}

/** The game's single sound system, shared by every engine and the page controls. */
export const sound = new Sound();
