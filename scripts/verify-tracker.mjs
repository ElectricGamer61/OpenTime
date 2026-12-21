// End-to-end check of background tracking with the real programs.
//
//   node scripts/verify-tracker.mjs [--exe <installed OpenTime>] [--budget <MB>]
//
// Starts the app against a throwaway data folder (off-screen, muted, no tray
// icon) and checks the whole arrangement: the app starts the tracker, the
// tracker writes its log, the app reads it, pause and resume travel both
// ways, closing the window ends the app but not the tracker, and the tracker
// stays inside its memory budget. Stops only what it started. Window titles
// are never printed.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const value = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback)
const exe = value('--exe', '')
const budget = Number(value('--budget', '0'))
const win = process.platform === 'win32'
const PORT = 9400 + Math.floor(Math.random() * 400)

const userData = mkdtempSync(path.join(os.tmpdir(), 'opentime-tracker-check-'))
const trackerDir = path.join(userData, 'opentime', 'tracker')
const bin = exe || path.join(ROOT, 'node_modules/electron/dist', win ? 'electron.exe' : 'electron')
const baseArgs = [...(exe ? [] : ['.']), `--user-data-dir=${userData}`, '--test-offscreen', '--mute-audio']

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const check = (name, ok, detail = '') => {
  results.push(ok)
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`)
}
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}
const state = () => {
  try {
    return JSON.parse(readFileSync(path.join(trackerDir, 'state.json'), 'utf8'))
  } catch {
    return null
  }
}
const spoolLines = () => {
  if (!existsSync(trackerDir)) return []
  return readdirSync(trackerDir)
    .filter((f) => f.startsWith('spool-'))
    .sort()
    .flatMap((f) => readFileSync(path.join(trackerDir, f), 'utf8').split('\n').filter(Boolean))
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}
async function until(test, ms, step = 150) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const got = await test()
    if (got) return got
    await sleep(step)
  }
  return null
}

/** Run an expression in the app's window and return its value. */
async function evaluate(expression) {
  const pages = await until(async () => {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
      return list.find((p) => p.type === 'page' && p.webSocketDebuggerUrl) || null
    } catch {
      return null
    }
  }, 20_000)
  if (!pages) throw new Error('the app window never appeared')
  const ws = new WebSocket(pages.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = () => reject(new Error('could not attach to the window'))
  })
  try {
    return await new Promise((resolve, reject) => {
      ws.onmessage = (event) => {
        const msg = JSON.parse(event.data)
        if (msg.id !== 1) return
        if (msg.result?.exceptionDetails) reject(new Error(msg.result.exceptionDetails.text))
        else resolve(msg.result?.result?.value)
      }
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true },
        })
      )
    })
  } finally {
    ws.close()
  }
}

function memoryMb(pid) {
  if (win) {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-Command', `(Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter "IDProcess=${pid}").WorkingSetPrivate`],
      { encoding: 'utf8' }
    )
    return Number(out.trim()) / 1048576
  }
  return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) / 1024
}

let app = null
let trackerPid = 0
try {
  app = spawn(bin, [...baseArgs, `--remote-debugging-port=${PORT}`], { cwd: ROOT, stdio: 'ignore' })

  const started = await until(() => {
    const s = state()
    return s && alive(s.pid) ? s : null
  }, 20_000)
  trackerPid = started?.pid || 0
  check('the app starts the tracker', !!started, started ? `pid ${started.pid}` : 'no state.json')
  if (!started) throw new Error('nothing more can be checked without a tracker')

  const boot = await evaluate(`
    for (let i = 0; i < 100 && !window.opentime; i++) await new Promise(r => setTimeout(r, 100))
    const b = await window.opentime.getBootstrap()
    return { adapter: b.capture.adapter, demo: b.capture.demo, running: b.status.running, mode: b.status.mode }
  `)
  check('the app reads from the tracker', boot.adapter === 'OpenTime tracker' && boot.demo === false, JSON.stringify(boot))

  const logged = await until(() => {
    const lines = spoolLines()
    return lines.some((l) => l.e === 'start') && lines.some((l) => !l.e) ? lines : null
  }, 20_000)
  check('the tracker logs what is in front', !!logged, logged ? `${logged.length} lines` : 'only a start line')

  const live = await until(async () => {
    const s = await evaluate(`const s = await window.opentime.getStatus(); return { running: s.running, mode: s.mode, open: !!s.current }`)
    return s.running ? s : null
  }, 10_000)
  check('the app shows tracking as running', !!live, JSON.stringify(live))

  const paused = await evaluate(`const s = await window.opentime.setTracking('pause'); return s.paused`)
  check('Pause in the app pauses the tracker', paused === true && state()?.paused === true)
  const resumed = await evaluate(`const s = await window.opentime.setTracking('resume'); return s.paused`)
  check('Resume in the app resumes it', resumed === false && state()?.paused === false)

  // The tray's own pause, made here the way the tray makes it: the tracker
  // pauses itself and the open window has to notice.
  writeFileSync(path.join(trackerDir, 'command.json'), JSON.stringify({ id: Date.now() * 2, cmd: 'pause', minutes: 15 }))
  const noticed = await until(async () => {
    const s = await evaluate(`const s = await window.opentime.getStatus(); return { paused: s.paused, until: s.pausedUntil || 0 }`)
    return s.paused && s.until > Date.now() ? s : null
  }, 8_000)
  check('a pause made outside the app shows up in it', !!noticed)
  await evaluate(`await window.opentime.setTracking('resume'); return true`)

  const mb = memoryMb(trackerPid)
  check('the tracker is small', !budget || mb <= budget, `${mb.toFixed(1)} MB${budget ? ` (budget ${budget} MB)` : ''}`)

  await evaluate(`setTimeout(() => window.close(), 50); return true`)
  const exited = await until(() => app.exitCode !== null, 15_000)
  check('closing the window ends the app', !!exited)
  check('the tracker keeps running without the app', alive(trackerPid))
  check('the app remembered its place in the log', existsSync(path.join(trackerDir, 'cursor.json')))

  // What a sign-in start does: make sure the tracker runs, then leave.
  const hidden = spawn(bin, [...baseArgs, '--hidden'], { cwd: ROOT, stdio: 'ignore' })
  const left = await until(() => hidden.exitCode !== null, 20_000)
  if (!left) hidden.kill()
  check('a sign-in start leaves again without a window', !!left && state()?.pid === trackerPid && alive(trackerPid))

  writeFileSync(path.join(trackerDir, 'command.json'), JSON.stringify({ id: Date.now() * 3, cmd: 'quit' }))
  const gone = await until(() => !alive(trackerPid), 8_000)
  check('the tracker quits when asked', !!gone && state()?.quit === true)
  check('it logged that it stopped', spoolLines().some((l) => l.e === 'stop'))
} catch (err) {
  check('the run completed', false, err.message)
} finally {
  if (app && app.exitCode === null) {
    if (win) {
      try {
        execFileSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' })
      } catch {}
    } else app.kill('SIGKILL')
  }
  if (trackerPid && alive(trackerPid)) {
    try {
      process.kill(trackerPid)
    } catch {}
  }
  await sleep(1500)
  try {
    rmSync(userData, { recursive: true, force: true })
  } catch {}
}

const failed = results.filter((ok) => !ok).length
console.log(`${results.length - failed}/${results.length} checks passed`)
process.exit(failed ? 1 : 0)
