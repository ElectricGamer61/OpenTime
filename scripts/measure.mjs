// Measure what the app itself costs: process count, memory (the figure Task
// Manager shows) and CPU over a quiet minute. Without --window this is the
// app tracking from the tray on its own, which is what a build without the
// background tracker does; with the tracker, see scripts/verify-tracker.mjs.
//
//   node scripts/measure.mjs [--window] [--seconds 60] [--exe <path>] [--budget <MB>] [-- extra electron args]
//
// With --budget the run fails when memory is over that many MB, which is how
// CI keeps the installed app from quietly putting weight back on.
//
// Runs against a throwaway data folder, off-screen, and stops only the
// processes it started.
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const value = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : fallback
}
const seconds = Number(value('--seconds', '60'))
const exe = value('--exe', '')
const budget = Number(value('--budget', '0'))
const extra = argv.includes('--') ? argv.slice(argv.indexOf('--') + 1) : []
const userData = mkdtempSync(path.join(os.tmpdir(), 'opentime-measure-'))

const bin = exe || path.join(ROOT, 'node_modules/electron/dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
const args = [
  ...(exe ? [] : ['.']),
  `--user-data-dir=${userData}`,
  '--test-offscreen',
  '--mute-audio',
  ...(flag('--window') ? [] : ['--hidden', '--in-process']),
  ...extra,
]
const child = spawn(bin, args, { cwd: ROOT, stdio: 'ignore' })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function tree() {
  if (process.platform === 'win32') {
    const out = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        'Get-CimInstance Win32_PerfRawData_PerfProc_Process | Select-Object IDProcess,CreatingProcessID,WorkingSetPrivate,PercentProcessorTime,Name | ConvertTo-Json -Compress',
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    )
    const all = JSON.parse(out)
    const mine = new Map()
    const add = (pid) => {
      for (const p of all) {
        if (p.CreatingProcessID === pid && !mine.has(p.IDProcess) && p.IDProcess !== 0) {
          mine.set(p.IDProcess, p)
          add(p.IDProcess)
        }
      }
    }
    const root = all.find((p) => p.IDProcess === child.pid)
    if (root) mine.set(root.IDProcess, root)
    add(child.pid)
    return [...mine.values()].map((p) => ({
      pid: p.IDProcess,
      name: p.Name,
      mb: p.WorkingSetPrivate / 1048576,
      // 100ns units of CPU time
      cpu: Number(p.PercentProcessorTime) / 1e7,
    }))
  }
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,time=,comm='], { encoding: 'utf8' })
  const rows = out.trim().split('\n').map((l) => l.trim().split(/\s+/))
  const mine = new Set([child.pid])
  let grew = true
  while (grew) {
    grew = false
    for (const r of rows) {
      if (mine.has(Number(r[1])) && !mine.has(Number(r[0]))) {
        mine.add(Number(r[0]))
        grew = true
      }
    }
  }
  return rows
    .filter((r) => mine.has(Number(r[0])))
    .map((r) => {
      const t = r[3].split(/[:.]/).map(Number)
      return { pid: Number(r[0]), name: r.slice(4).join(' '), mb: Number(r[2]) / 1024, cpu: t[0] * 60 + t[1] + (t[2] || 0) / 100 }
    })
}

try {
  await sleep(20_000)
  const before = tree()
  await sleep(seconds * 1000)
  const after = tree()
  const total = after.reduce((n, p) => n + p.mb, 0)
  const cpu = after.reduce((n, p) => n + p.cpu, 0) - before.reduce((n, p) => n + p.cpu, 0)
  for (const p of after) console.log(`  pid ${p.pid}  ${p.mb.toFixed(1).padStart(7)} MB  ${p.name}`)
  console.log(`processes: ${after.length}`)
  console.log(`memory:    ${total.toFixed(1)} MB`)
  console.log(`cpu:       ${cpu.toFixed(2)} s over ${seconds} s (${((cpu / seconds) * 100).toFixed(2)}% of one core)`)
  if (!after.length) {
    console.error('the app was not running at the end of the measurement')
    process.exitCode = 1
  } else if (budget && total > budget) {
    console.error(`over budget: ${total.toFixed(1)} MB used, ${budget} MB allowed`)
    process.exitCode = 1
  }
} finally {
  if (process.platform === 'win32') {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
  } else child.kill('SIGKILL')
  await sleep(1500)
  try { rmSync(userData, { recursive: true, force: true }) } catch {}
}
