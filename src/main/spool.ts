/**
 * Reading the background tracker's log.
 *
 * The tracker (native/tracker) is the only part of OpenTime that runs all
 * day, and all it does is look at the front window and append a line to a
 * log, the "spool". Everything that makes those lines into history happens
 * here, whenever the app is open: each line is replayed through the same
 * `Tracker` engine that would otherwise be doing the looking itself, with the
 * clock, the window and the idle time taken from the line.
 *
 * Two halves:
 *  - `SpoolEngine` is pure: lines in, engine calls out. No files.
 *  - `SpoolFollower` owns the files: it reads what is new, remembers how far
 *    it got (the cursor), and deletes log files it has finished with.
 *
 * The cursor holds the engine's state as well as a position, so the app can
 * close mid-session and the next run carries on in the same session instead
 * of starting a new one. If the app dies between saving sessions and saving
 * the cursor, the same lines are replayed and produce the same sessions with
 * the same ids, which the store ignores (see `foldRecord`).
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import { readAddress } from '../core/categorize'
import { dayKey } from '../core/day'
import type { JournalRecord } from '../core/journal'
import type { CategoryRule, IdleBlock, Project, Session, Settings, WindowSample } from '../core/types'
import type { Capture } from './capture'
import type { Storage } from './storage/Storage'
import { Tracker, type TrackerDeps, type TrackerSnapshot } from './tracker'

/** One line of the spool, as written by native/tracker/src/main.rs. */
export interface SpoolLine {
  /** When, in ms since 1970. */
  t: number
  /** App name, window title, page address, program path. */
  a?: string
  w?: string
  u?: string
  p?: string
  /** The page's address was still being read. */
  n?: number
  /** Window position in fast mode: x, y, width, height. */
  b?: [number, number, number, number]
  /** Same window as the line before. */
  s?: number
  /** Away: seconds since the last input. */
  i?: number
  /** start, stop, pause or resume. */
  e?: string
  /** For pause: when it ends on its own. */
  until?: number
}

export const TRACKER_ADAPTER = 'OpenTime tracker'

/** A sample older than this is not "the window in front right now". */
const FRESH_MS = 4_000

export function parseSpoolLine(text: string): SpoolLine | null {
  if (!text.trim()) return null
  try {
    const line = JSON.parse(text) as SpoolLine
    return line && typeof line.t === 'number' && Number.isFinite(line.t) ? line : null
  } catch {
    // A torn last line: the tracker was stopped mid-write.
    return null
  }
}

function toSample(line: SpoolLine): WindowSample | null {
  if (!line.a) return null
  const read = readAddress(line.u)
  const b = line.b
  return {
    app: line.a,
    title: line.w || '',
    url: read?.host || '',
    address: read?.address,
    urlPending: line.n ? true : undefined,
    execPath: line.p || '',
    bounds: b && b[2] > 0 && b[3] > 0 ? { x: b[0], y: b[1], width: b[2], height: b[3] } : undefined,
  }
}

/** What the engine needs from storage: where finished pieces go. */
type Sink = Pick<Storage, 'appendSessions' | 'appendIdle'>

export interface SpoolEngineState {
  last: WindowSample | null
  lastTime: number
  tracker: TrackerSnapshot
}

export class SpoolEngine {
  readonly tracker: Tracker
  /** Sessions and away blocks handed to storage so far. */
  commits = 0
  private clock = 0
  private replaying = false
  private sample: WindowSample | null = null
  private idle = 0
  private last: WindowSample | null = null
  private lastTime = 0
  private seenAt = 0
  /**
   * While the follower is replaying, finished sessions wait here and go to
   * storage together (see `settle`). Catching up on a day the window was
   * shut finishes several hundred sessions; one write each made the window
   * slow to open.
   */
  private batching = false
  private heldSessions: Session[] = []
  private heldIdle: Array<{ key: string; block: IdleBlock }> = []

  constructor(
    private readonly sink: Sink,
    settings: Settings,
    projects: Project[],
    rules: CategoryRule[],
    onChange?: TrackerDeps['onChange']
  ) {
    const counted = {
      appendSessions: async (sessions: Session[]) => {
        if (this.batching) this.heldSessions.push(...sessions)
        else await sink.appendSessions(sessions)
        this.commits += 1
      },
      appendIdle: async (key: string, block: IdleBlock) => {
        if (this.batching) this.heldIdle.push({ key, block })
        else await sink.appendIdle(key, block)
        this.commits += 1
      },
    }
    this.tracker = new Tracker(
      {
        // The engine sees exactly the line being replayed, however old.
        capture: { name: TRACKER_ADAPTER, demo: false, sample: () => this.sample, dispose: () => {} },
        storage: counted as unknown as Storage,
        getIdleSeconds: () => this.idle,
        now: () => (this.replaying ? this.clock : Date.now()),
        onChange,
        manual: true,
      },
      settings,
      projects,
      rules
    )
  }

  /**
   * The window the tracker last saw, for the distraction blocker. Only while
   * it is still news: a stale line says nothing about what is in front now.
   */
  readonly capture: Capture = {
    name: TRACKER_ADAPTER,
    demo: false,
    sample: () => (Date.now() - this.seenAt <= FRESH_MS ? this.sample : null),
    dispose: () => {},
  }

  apply(line: SpoolLine): void {
    this.replaying = true
    this.clock = line.t
    try {
      if (line.e) this.event(line)
      else if (line.i !== undefined) {
        // Away. Whatever the threshold is now, the tracker judged it crossed.
        this.sample = null
        this.idle = Number.POSITIVE_INFINITY
        this.tracker.advance()
        this.idle = 0
        this.last = null
      } else {
        const sample = line.s ? this.last : toSample(line)
        this.last = sample
        this.sample = sample
        this.idle = 0
        this.tracker.advance()
      }
    } finally {
      this.lastTime = line.t
      this.seenAt = Date.now()
      this.replaying = false
    }
  }

  private event(line: SpoolLine): void {
    const tracker = this.tracker
    this.last = null
    this.sample = null
    switch (line.e) {
      case 'start':
        // No "stop" before this start means the tracker was killed. What it
        // had open ended at its last line, not now.
        if (tracker.status.running) {
          this.clock = this.lastTime || line.t
          tracker.stop()
          this.clock = line.t
        }
        tracker.start()
        break
      case 'stop':
        tracker.stop()
        break
      case 'pause':
        tracker.pause(undefined, line.until)
        break
      case 'resume':
        tracker.resume()
        break
    }
  }

  /** Start holding finished pieces back; `settle` writes them. */
  hold(): void {
    this.batching = true
  }

  /**
   * Wait until everything finished so far is in storage. The cursor is only
   * ever saved after this, so a crash before it replays the same lines and
   * the ids keep that from doubling anything.
   */
  async settle(release = false): Promise<void> {
    await this.tracker.drain()
    const sessions = this.heldSessions
    const idle = this.heldIdle
    this.heldSessions = []
    this.heldIdle = []
    if (release) this.batching = false
    if (sessions.length) await this.sink.appendSessions(sessions)
    for (const { key, block } of idle) await this.sink.appendIdle(key, block)
  }

  state(): SpoolEngineState {
    return { last: this.last, lastTime: this.lastTime, tracker: this.tracker.snapshot() }
  }

  restore(state: SpoolEngineState): void {
    this.last = state.last
    this.lastTime = state.lastTime
    this.tracker.restore(state.tracker)
  }
}

interface Cursor extends SpoolEngineState {
  file: string
  offset: number
}

const SPOOL_RE = /^spool-\d+\.jsonl$/
/** How many finished logs are cleared away per cursor save while catching up. */
const CLEAR_EVERY = 24
/** With nothing finished to record, the cursor is still saved this often. */
const SAVE_EVERY_MS = 30_000

export function trackerDirectory(dataDirectory: string): string {
  return path.join(dataDirectory, 'tracker')
}

export class SpoolFollower {
  private file = ''
  private offset = 0
  private savedCommits = 0
  private savedAt = 0
  private dirty = false
  private busy: Promise<number> = Promise.resolve(0)

  constructor(
    private readonly dir: string,
    private readonly engine: SpoolEngine,
    /** Look without touching: no cursor saved, no finished log deleted. */
    private readonly readOnly = false
  ) {}

  private get cursorPath(): string {
    return path.join(this.dir, 'cursor.json')
  }

  /** Pick up where the last run stopped. Without a cursor, from the oldest log. */
  async load(): Promise<void> {
    try {
      const cursor = JSON.parse(await fs.readFile(this.cursorPath, 'utf8')) as Cursor
      if (typeof cursor.file !== 'string' || typeof cursor.offset !== 'number' || !cursor.tracker) return
      this.file = cursor.file
      this.offset = cursor.offset
      this.engine.restore(cursor)
    } catch {
      // First run, or an unreadable cursor: start over. Ids make that safe.
    }
  }

  private async files(): Promise<string[]> {
    try {
      return (await fs.readdir(this.dir)).filter((f) => SPOOL_RE.test(f)).sort()
    } catch {
      return []
    }
  }

  /**
   * Replay everything new. Calls are queued, so a slow catch-up and the next
   * timer tick never read the same bytes twice. Resolves to the number of
   * lines applied.
   */
  poll(): Promise<number> {
    this.busy = this.busy.then(
      () => this.read(),
      () => this.read()
    )
    return this.busy
  }

  private async read(): Promise<number> {
    this.engine.hold()
    try {
      return await this.replay()
    } finally {
      await this.engine.settle(true)
    }
  }

  private async replay(): Promise<number> {
    let applied = 0
    // Logs read to their end. They are deleted a batch at a time, and only
    // once a cursor that is past them has been saved: catching up on a week
    // is several hundred files, and a save for each was most of the wait.
    const finished = new Set<string>()
    const clear = async () => {
      if (!finished.size) return
      await this.save()
      await Promise.all([...finished].map((name) => fs.rm(path.join(this.dir, name), { force: true }).catch(() => {})))
      finished.clear()
    }
    for (;;) {
      const files = await this.files()
      if (!files.length) break
      if (!files.includes(this.file)) {
        // The log this cursor pointed into is gone (or there was no cursor):
        // carry on from the oldest one that is not behind it.
        this.file = files.find((f) => f > this.file) ?? files[0]
        this.offset = 0
      }

      const chunk = await this.readFrom(path.join(this.dir, this.file), this.offset)
      const end = chunk.lastIndexOf(0x0a)
      if (end >= 0) {
        for (const text of chunk.subarray(0, end).toString('utf8').split('\n')) {
          const line = parseSpoolLine(text)
          if (!line) continue
          this.engine.apply(line)
          applied += 1
        }
        this.offset += end + 1
        this.dirty = true
      }

      const newer = files.filter((f) => f > this.file)
      if (!newer.length) break
      // The tracker has moved on to a newer log, so this one is complete.
      const done = files.filter((f) => f <= this.file)
      this.file = newer[0]
      this.offset = 0
      if (this.readOnly) continue
      for (const name of done) finished.add(name)
      if (finished.size >= CLEAR_EVERY) await clear()
    }
    await clear()

    // Save once what was finished is on disk, and now and then regardless so
    // a long open session is not replayed from its very beginning.
    await this.engine.settle()
    if (!this.readOnly && this.dirty && (this.engine.commits !== this.savedCommits || Date.now() - this.savedAt >= SAVE_EVERY_MS)) {
      await this.save()
    }
    return applied
  }

  private async readFrom(file: string, offset: number): Promise<Buffer> {
    let handle: fs.FileHandle | null = null
    try {
      handle = await fs.open(file, 'r')
      const { size } = await handle.stat()
      if (size <= offset) return Buffer.alloc(0)
      const buffer = Buffer.alloc(size - offset)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset)
      return buffer.subarray(0, bytesRead)
    } catch {
      return Buffer.alloc(0)
    } finally {
      await handle?.close().catch(() => {})
    }
  }

  /** Write the cursor. Also called on quit, so the open session survives it. */
  async save(): Promise<void> {
    await this.engine.settle()
    const cursor: Cursor = { file: this.file, offset: this.offset, ...this.engine.state() }
    const tmp = `${this.cursorPath}.tmp`
    try {
      await fs.mkdir(this.dir, { recursive: true })
      await fs.writeFile(tmp, JSON.stringify(cursor), 'utf8')
      await fs.rename(tmp, this.cursorPath)
      this.savedCommits = this.engine.commits
      this.savedAt = Date.now()
      this.dirty = false
    } catch (err) {
      console.error('[spool] could not save the cursor:', err)
    }
  }
}

/**
 * What the tracker has logged that the app has not yet made into history,
 * as records that fold into a day like any other write.
 *
 * For a reader that is not the app (the assistant connector): the app only
 * reads the log while its window is open, so without this an assistant asked
 * about "today" would answer as of the last time the window was closed.
 * Nothing is written, and the session still open is included up to its last
 * line.
 */
export async function pendingRecords(
  dataDirectory: string,
  config: { settings: Settings; projects: Project[]; rules: CategoryRule[] }
): Promise<JournalRecord[]> {
  const records: JournalRecord[] = []
  // Past anything the store has numbered, so these always fold in last.
  let seq = Number.MAX_SAFE_INTEGER - 1_000_000
  const hour = config.settings.dayStartHour
  const sink: Sink = {
    appendSessions: async (sessions) => {
      const days: Record<string, Session[]> = {}
      for (const s of sessions) (days[dayKey(s.startTime, hour)] ||= []).push(s)
      records.push({ seq: (seq += 1), op: 'appendSessions', days })
    },
    appendIdle: async (key, block) => {
      records.push({ seq: (seq += 1), op: 'appendIdle', key, block })
    },
  }
  const engine = new SpoolEngine(sink, config.settings, config.projects, config.rules)
  const follower = new SpoolFollower(trackerDirectory(dataDirectory), engine, true)
  await follower.load()
  await follower.poll()
  await engine.tracker.flushOpenSession()
  return records
}
