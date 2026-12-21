/**
 * The background tracker, seen from the app.
 *
 * `native/tracker` is a separate small program: it owns the tray icon and
 * does the looking, all day, in about a megabyte. The app starts it, tells it
 * the few settings it needs, and asks it to pause, resume or quit. They talk
 * through small files in `<data>/tracker/` (see the header of
 * native/tracker/src/main.rs), which keeps the tracker free of sockets and
 * the app free to not be running at all.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import type { Settings } from '../core/types'

export interface TrackerState {
  pid: number
  version: string
  /** The app version that started it. A different one means it is out of date. */
  appVersion?: string
  paused: boolean
  pausedUntil: number | null
  /** macOS only. */
  accessibility?: boolean
  screenRecording?: boolean
  /** Someone chose Quit in the tray. */
  quit: boolean
}

export interface TrackerControl {
  poll: number
  idle: number
  fast: boolean
  breakMinutes: number
  ignoredApps: string[]
  ignoredWords: string[]
}

export function controlFor(settings: Settings, fast: boolean): TrackerControl {
  return {
    poll: settings.pollIntervalSeconds,
    idle: settings.idleThresholdSeconds,
    fast,
    breakMinutes: settings.notificationsEnabled ? settings.focusBlockMinutes : 0,
    ignoredApps: settings.ignoredApps.map((a) => a.toLowerCase()),
    ignoredWords: (settings.ignoredTitleKeywords || []).map((w) => w.toLowerCase()).filter(Boolean),
  }
}

/**
 * Where the tracker program is, or null when this build has none (a source
 * checkout without Rust, or Linux). In the installed app it is unpacked
 * beside the asar archive, because a program cannot be run from inside one.
 */
export function trackerBinary(): string | null {
  const name = process.platform === 'win32' ? 'opentime-tracker.exe' : 'opentime-tracker'
  const file = path.join(__dirname, '..', 'native', name).replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')
  return existsSync(file) ? file : null
}

function alive(pid: number): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM means it exists but is not ours to signal.
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface BackgroundOptions {
  /** The tracker program. */
  binary: string
  /** OpenTime's data folder; the tracker keeps its files in `tracker/` inside. */
  dataDirectory: string
  /** How the tracker should start the app when asked to open it. */
  appPath: string
  appArgs: string[]
  appVersion: string
  /** No tray icon and no shortcuts: for automated runs. */
  headless: boolean
}

export class BackgroundTracker {
  readonly dir: string
  private commandId = Date.now()
  private lastControl = ''

  constructor(private readonly opts: BackgroundOptions) {
    this.dir = path.join(opts.dataDirectory, 'tracker')
    mkdirSync(this.dir, { recursive: true })
  }

  state(): TrackerState | null {
    try {
      return JSON.parse(readFileSync(path.join(this.dir, 'state.json'), 'utf8')) as TrackerState
    } catch {
      return null
    }
  }

  running(): boolean {
    const state = this.state()
    return !!state && !state.quit && alive(state.pid)
  }

  /** The program and what it is started with: here, and by Windows at sign-in. */
  get binary(): string {
    return this.opts.binary
  }

  launchArgs(): string[] {
    const args = ['--data-dir', this.opts.dataDirectory, '--app', this.opts.appPath, '--app-version', this.opts.appVersion]
    for (const arg of this.opts.appArgs) args.push('--app-arg', arg)
    if (this.opts.headless) args.push('--no-tray')
    return args
  }

  /**
   * Make sure the tracker is running, and that it is this version's.
   *
   * Starting a second one is harmless: the tracker holds a lock and a
   * duplicate exits at once. So the only case that needs care is a tracker
   * left over from before an update, which is asked to leave first.
   */
  async ensure(): Promise<void> {
    const state = this.state()
    if (state && alive(state.pid) && !state.quit && state.appVersion !== this.opts.appVersion) {
      await this.quit()
    }
    try {
      const child = spawn(this.opts.binary, this.launchArgs(), { detached: true, stdio: 'ignore', windowsHide: true })
      child.on('error', (err) => console.error('[tracker] could not start:', err))
      child.unref()
    } catch (err) {
      console.error('[tracker] could not start:', err)
    }
    // Give it a moment to write its state, so the first read is not empty.
    for (let i = 0; i < 20 && !this.running(); i += 1) await sleep(100)
  }

  private writeJson(name: string, value: unknown): void {
    const file = path.join(this.dir, name)
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify(value), 'utf8')
      renameSync(`${file}.tmp`, file)
    } catch (err) {
      console.error(`[tracker] could not write ${name}:`, err)
    }
  }

  /** Hand the tracker its settings. Written only when something changed. */
  control(control: TrackerControl): void {
    const text = JSON.stringify(control)
    if (text === this.lastControl) return
    this.lastControl = text
    this.writeJson('control.json', control)
  }

  /** Ask the tracker to do something. It looks for a new request every second. */
  command(cmd: 'pause' | 'resume' | 'quit' | 'state' | 'permissions', minutes = 0): void {
    this.commandId += 1
    this.writeJson('command.json', { id: this.commandId, cmd, minutes })
  }

  /** Ask it to leave and wait until it has. Used before an update replaces its file. */
  async quit(): Promise<void> {
    const state = this.state()
    if (!state || !alive(state.pid)) return
    this.command('quit')
    for (let i = 0; i < 50 && alive(state.pid); i += 1) await sleep(100)
    if (alive(state.pid)) {
      try {
        process.kill(state.pid)
      } catch {
        // Already gone.
      }
    }
  }
}
