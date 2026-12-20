/**
 * Render the two composed music loops and check them as signals: present,
 * not clipping, not silent anywhere for long, and seamless where the loop
 * wraps. It cannot say whether they sound good, only that nothing is broken.
 *
 *   npx electron scripts/check-music.cjs [outDir]
 *
 * With an outDir it also writes each loop as a .wav to listen to.
 */

const path = require('node:path')
const { promises: fs } = require('node:fs')

const { app, BrowserWindow } = require('electron')
const esbuild = require('esbuild')

const root = path.dirname(__dirname)
const outDir = process.argv[2]

function wav(channels, sampleRate) {
  const frames = channels[0].length
  const buffer = Buffer.alloc(44 + frames * channels.length * 2)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + frames * channels.length * 2, 4)
  buffer.write('WAVEfmt ', 8)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels.length, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * channels.length * 2, 28)
  buffer.writeUInt16LE(channels.length * 2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(frames * channels.length * 2, 40)
  let at = 44
  for (let i = 0; i < frames; i += 1) {
    for (const ch of channels) {
      buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, ch[i])) * 32767), at)
      at += 2
    }
  }
  return buffer
}

app.disableHardwareAcceleration()

async function main() {
  await app.whenReady()
  const bundle = await esbuild.build({
    entryPoints: [path.join(root, 'src/renderer/lib/loops.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'Loops',
    platform: 'browser',
  })
  const win = new BrowserWindow({ show: false })
  await win.loadURL('about:blank')
  await win.webContents.executeJavaScript(bundle.outputFiles[0].text + ';window.Loops = Loops; 0')

  let failed = false
  for (const name of ['renderLofiLoop', 'renderPianoLoop']) {
    const started = Date.now()
    const r = await win.webContents.executeJavaScript(`(async () => {
      const buffer = await window.Loops.${name}()
      const chans = [buffer.getChannelData(0), buffer.getChannelData(1)]
      const n = buffer.length, rate = buffer.sampleRate
      let peak = 0, sum = 0, bad = 0
      for (const d of chans) for (let i = 0; i < n; i++) { const v = d[i]; if (!Number.isFinite(v)) bad++; const a = Math.abs(v); if (a > peak) peak = a; sum += v * v }
      // Loudness per second, to catch a dead stretch.
      const perSecond = []
      for (let s = 0; s + rate <= n; s += rate) { let q = 0; for (let i = s; i < s + rate; i++) q += chans[0][i] ** 2; perSecond.push(Math.sqrt(q / rate)) }
      // The jump across the wrap, against the largest sample-to-sample step anywhere.
      let maxStep = 0
      for (let i = 1; i < n; i++) maxStep = Math.max(maxStep, Math.abs(chans[0][i] - chans[0][i - 1]))
      const wrapStep = Math.abs(chans[0][0] - chans[0][n - 1])
      return { seconds: n / rate, rate, peak, rms: Math.sqrt(sum / (2 * n)), bad, quietest: Math.min(...perSecond), maxStep, wrapStep,
               pcm: ${outDir ? 'chans.map((c) => Array.from(c))' : 'null'} }
    })()`)
    const ok = r.bad === 0 && r.peak > 0.15 && r.peak <= 1 && r.rms > 0.02 && r.quietest > 0.004 && r.wrapStep <= r.maxStep
    if (!ok) failed = true
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${name}: ${r.seconds.toFixed(1)}s at ${r.rate} Hz, peak ${r.peak.toFixed(2)}, rms ${r.rms.toFixed(3)}, ` +
        `quietest second ${r.quietest.toFixed(4)}, wrap step ${r.wrapStep.toFixed(4)} (largest step ${r.maxStep.toFixed(3)}), rendered in ${Date.now() - started} ms`
    )
    if (outDir && r.pcm) {
      await fs.mkdir(outDir, { recursive: true })
      await fs.writeFile(path.join(outDir, `${name}.wav`), wav(r.pcm.map((c) => Float32Array.from(c)), r.rate))
    }
  }
  app.exit(failed ? 1 : 0)
}

main().catch((err) => {
  console.error(err)
  app.exit(1)
})
