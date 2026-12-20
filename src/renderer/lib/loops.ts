/**
 * The two composed music loops: a lo-fi beat and a piano piece.
 *
 * Both are original and rendered once, offline, into a buffer that then
 * loops, so there is no file to ship or license and no live scheduler to keep
 * alive in a hidden window. They replace an 8-second chord pad and a
 * 6-second sine arpeggio, which looped so soon they read as a test tone
 * rather than as music.
 *
 * Rendered at 32 kHz on purpose: nothing here has content above 12 kHz, and
 * the lower rate cuts the memory of a 26-second stereo loop by a third.
 * Every random choice comes from a seeded generator, so the loop is the same
 * piece each time rather than a new accident.
 */

const RATE = 32_000

/** Small deterministic generator (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12)

/** A one-shot buffer of seeded white noise, for drums and room tails. */
function noiseBuffer(audio: BaseAudioContext, seconds: number, rand: () => number): AudioBuffer {
  const buffer = audio.createBuffer(1, Math.ceil(audio.sampleRate * seconds), audio.sampleRate)
  const data = buffer.getChannelData(0)
  for (let i = 0; i < data.length; i += 1) data[i] = rand() * 2 - 1
  return buffer
}

/** A stereo impulse of decaying noise: a small, soft room. */
function roomImpulse(audio: BaseAudioContext, seconds: number, rand: () => number): AudioBuffer {
  const length = Math.ceil(audio.sampleRate * seconds)
  const impulse = audio.createBuffer(2, length, audio.sampleRate)
  for (let ch = 0; ch < 2; ch += 1) {
    const data = impulse.getChannelData(ch)
    for (let i = 0; i < length; i += 1) {
      data[i] = (rand() * 2 - 1) * (1 - i / length) ** 3
    }
  }
  return impulse
}

/**
 * Render `loopSeconds` of music plus a tail, then fold the tail back onto the
 * start. Notes and reverb that ring past the end of the loop therefore ring
 * into its beginning, and the wrap has no cut-off or click.
 */
async function renderSeamless(
  loopSeconds: number,
  tailSeconds: number,
  build: (audio: OfflineAudioContext, out: AudioNode) => void
): Promise<AudioBuffer> {
  const loopFrames = Math.round(RATE * loopSeconds)
  const offline = new OfflineAudioContext(2, loopFrames + Math.round(RATE * tailSeconds), RATE)
  // A gentle limiter so a busy bar cannot clip.
  const limiter = offline.createDynamicsCompressor()
  limiter.threshold.value = -10
  limiter.ratio.value = 6
  limiter.attack.value = 0.005
  limiter.release.value = 0.2
  limiter.connect(offline.destination)
  build(offline, limiter)
  const rendered = await offline.startRendering()

  const loop = new AudioBuffer({ numberOfChannels: 2, length: loopFrames, sampleRate: RATE })
  for (let ch = 0; ch < 2; ch += 1) {
    const from = rendered.getChannelData(ch)
    const to = loop.getChannelData(ch)
    to.set(from.subarray(0, loopFrames))
    for (let i = loopFrames; i < from.length; i += 1) to[i - loopFrames] += from[i]
  }
  return loop
}

/**
 * Lo-fi: eight bars at 75 bpm. Warm seventh chords on an electric-piano
 * voice, a round bass, a soft kick/snare/hat pattern with a little swing, a
 * sparse pentatonic melody, and vinyl crackle.
 */
export function renderLofiLoop(): Promise<AudioBuffer> {
  const beat = 60 / 75
  const bar = beat * 4
  const bars = 8
  // Dm7 G7 Cmaj7 Am7 | Fmaj7 Em7 Dm7 G7
  const chords = [
    [50, 57, 60, 65],
    [43, 59, 62, 65],
    [48, 55, 59, 64],
    [45, 55, 60, 64],
    [41, 57, 60, 64],
    [40, 55, 59, 62],
    [50, 57, 60, 65],
    [43, 59, 62, 65],
  ]
  const pentatonic = [72, 74, 76, 79, 81, 84]

  return renderSeamless(bar * bars, 2.5, (audio, out) => {
    const rand = seeded(7)

    // Everything but the drums goes through a low-pass: the "tape" sound.
    const tape = audio.createBiquadFilter()
    tape.type = 'lowpass'
    tape.frequency.value = 3200
    tape.connect(out)
    const room = audio.createConvolver()
    room.buffer = roomImpulse(audio, 1.6, rand)
    const roomGain = audio.createGain()
    roomGain.gain.value = 0.18
    tape.connect(room).connect(roomGain).connect(out)

    const tone = (midi: number, at: number, length: number, level: number, type: OscillatorType, dest: AudioNode) => {
      const osc = audio.createOscillator()
      osc.type = type
      osc.frequency.value = hz(midi)
      // A hair of detune per note keeps stacked chords from sounding synthetic.
      osc.detune.value = (rand() - 0.5) * 14
      const env = audio.createGain()
      env.gain.setValueAtTime(0, at)
      env.gain.linearRampToValueAtTime(level, at + 0.015)
      env.gain.exponentialRampToValueAtTime(level * 0.45, at + length * 0.5)
      env.gain.exponentialRampToValueAtTime(0.0001, at + length)
      osc.connect(env).connect(dest)
      osc.start(at)
      osc.stop(at + length + 0.02)
    }

    for (let b = 0; b < bars; b += 1) {
      const start = b * bar
      const [root, ...upper] = chords[b]

      // Chords: struck on the one, and again softly on the "and" of two.
      for (const hit of [0, beat * 2.5]) {
        for (const note of upper) {
          tone(note, start + hit, hit ? beat * 1.4 : beat * 2.4, hit ? 0.045 : 0.07, 'triangle', tape)
          tone(note + 12, start + hit, beat * 0.9, 0.012, 'sine', tape)
        }
      }

      // Bass: root on one, a pickup before three.
      tone(root - 12, start, beat * 1.8, 0.22, 'sine', tape)
      tone(root - 12, start + beat * 2.5, beat * 1.2, 0.16, 'sine', tape)

      // Melody: a few notes a bar, never on the downbeat.
      for (let step = 1; step < 8; step += 1) {
        if (rand() > 0.34) continue
        const swing = step % 2 ? beat * 0.08 : 0
        const note = pentatonic[Math.floor(rand() * pentatonic.length)]
        tone(note, start + step * (beat / 2) + swing, beat * 1.1, 0.05, 'sine', tape)
      }

      for (let q = 0; q < 4; q += 1) {
        const at = start + q * beat

        // Kick on one and three (and a ghost before three on even bars).
        if (q === 0 || q === 2) kick(audio, out, at, 0.5)
        if (q === 1 && b % 2 === 1) kick(audio, out, at + beat * 0.75, 0.28)

        // Snare on two and four.
        if (q === 1 || q === 3) snare(audio, out, at, rand)

        // Hats on swung eighths.
        hat(audio, out, at, 0.035, rand)
        hat(audio, out, at + beat / 2 + beat * 0.08, 0.02, rand)
      }
    }

    // Vinyl: sparse clicks and a faint hiss under the whole loop.
    const total = bar * bars
    const crackle = audio.createBuffer(1, Math.ceil(RATE * total), RATE)
    const data = crackle.getChannelData(0)
    for (let i = 0; i < total * 5; i += 1) {
      const at = Math.floor(rand() * (data.length - 40))
      const amp = 0.1 + rand() * 0.35
      const len = 6 + Math.floor(rand() * 20)
      for (let j = 0; j < len; j += 1) data[at + j] += (rand() * 2 - 1) * amp * (1 - j / len)
    }
    for (let i = 0; i < data.length; i += 1) data[i] += (rand() * 2 - 1) * 0.012
    const vinyl = audio.createBufferSource()
    vinyl.buffer = crackle
    const vinylGain = audio.createGain()
    vinylGain.gain.value = 0.16
    vinyl.connect(vinylGain).connect(out)
    vinyl.start(0)
  })
}

function kick(audio: BaseAudioContext, out: AudioNode, at: number, level: number): void {
  const osc = audio.createOscillator()
  osc.type = 'sine'
  osc.frequency.setValueAtTime(130, at)
  osc.frequency.exponentialRampToValueAtTime(45, at + 0.11)
  const env = audio.createGain()
  env.gain.setValueAtTime(level, at)
  env.gain.exponentialRampToValueAtTime(0.0001, at + 0.28)
  osc.connect(env).connect(out)
  osc.start(at)
  osc.stop(at + 0.3)
}

function snare(audio: BaseAudioContext, out: AudioNode, at: number, rand: () => number): void {
  const source = audio.createBufferSource()
  source.buffer = noiseBuffer(audio, 0.2, rand)
  const band = audio.createBiquadFilter()
  band.type = 'bandpass'
  band.frequency.value = 1700
  band.Q.value = 0.8
  const env = audio.createGain()
  env.gain.setValueAtTime(0.16, at)
  env.gain.exponentialRampToValueAtTime(0.0001, at + 0.16)
  source.connect(band).connect(env).connect(out)
  source.start(at)
}

function hat(audio: BaseAudioContext, out: AudioNode, at: number, level: number, rand: () => number): void {
  const source = audio.createBufferSource()
  source.buffer = noiseBuffer(audio, 0.06, rand)
  const high = audio.createBiquadFilter()
  high.type = 'highpass'
  high.frequency.value = 7000
  const env = audio.createGain()
  env.gain.setValueAtTime(level, at)
  env.gain.exponentialRampToValueAtTime(0.0001, at + 0.045)
  source.connect(high).connect(env).connect(out)
  source.start(at)
}

/**
 * Piano: eight slow bars of broken chords in C, each note a struck string
 * (a fundamental and three fading partials) in a soft room.
 */
export function renderPianoLoop(): Promise<AudioBuffer> {
  const beat = 60 / 66
  const bar = beat * 4
  // C  Am  F  G | Em  Am  Dm  G
  const chords = [
    [48, 60, 64, 67, 72],
    [45, 57, 60, 64, 69],
    [41, 57, 60, 65, 69],
    [43, 55, 59, 62, 67],
    [40, 55, 59, 64, 67],
    [45, 57, 60, 64, 69],
    [38, 57, 62, 65, 69],
    [43, 55, 59, 62, 67],
  ]
  // The order the upper notes are played in, by eighth note.
  const pattern = [1, 2, 3, 4, 3, 2, 3, 2]

  return renderSeamless(bar * chords.length, 4, (audio, out) => {
    const rand = seeded(11)
    const dry = audio.createGain()
    dry.gain.value = 0.8
    dry.connect(out)
    const room = audio.createConvolver()
    room.buffer = roomImpulse(audio, 3, rand)
    const wet = audio.createGain()
    wet.gain.value = 0.3
    dry.connect(room).connect(wet).connect(out)

    const strike = (midi: number, at: number, level: number, ring: number) => {
      // Higher notes die away sooner, as on a real string.
      const length = ring * (midi > 64 ? 0.75 : 1)
      const partials = [
        { ratio: 1, gain: 1, decay: 1 },
        { ratio: 2, gain: 0.32, decay: 0.6 },
        { ratio: 3, gain: 0.12, decay: 0.4 },
        { ratio: 4.02, gain: 0.05, decay: 0.25 },
      ]
      for (const p of partials) {
        const osc = audio.createOscillator()
        osc.type = 'sine'
        osc.frequency.value = hz(midi) * p.ratio
        const env = audio.createGain()
        env.gain.setValueAtTime(0, at)
        env.gain.linearRampToValueAtTime(level * p.gain, at + 0.006)
        env.gain.exponentialRampToValueAtTime(0.0001, at + length * p.decay)
        osc.connect(env).connect(dry)
        osc.start(at)
        osc.stop(at + length * p.decay + 0.02)
      }
    }

    chords.forEach((chord, b) => {
      const start = b * bar
      strike(chord[0], start, 0.27, bar * 1.2)
      pattern.forEach((index, step) => {
        // Slightly uneven timing and touch, so it reads as played.
        const at = Math.max(0, start + step * (beat / 2) + (rand() - 0.5) * 0.012)
        const level = (step === 0 ? 0.19 : 0.13) * (0.85 + rand() * 0.3)
        strike(chord[index], at, level, beat * 3)
      })
    })
  })
}
