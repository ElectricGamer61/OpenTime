/**
 * The app's half of background tracking: turning the tracker's log into
 * history. Real files and the real store, no Electron and no tracker program:
 * the log lines are written here the way native/tracker writes them.
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { dayKey } from '../src/core/day'
import { DEFAULT_PROJECTS, DEFAULT_RULES, DEFAULT_SETTINGS } from '../src/core/defaults'
import type { Session } from '../src/core/types'
import { SpoolEngine, SpoolFollower, parseSpoolLine, trackerDirectory, type SpoolLine } from '../src/main/spool'
import { FileStorage } from '../src/main/storage/FileStorage'
import { ReadOnlyStore } from '../src/mcp/store'

const T0 = new Date(2026, 5, 10, 10, 0, 0).getTime()
const KEY = dayKey(T0, DEFAULT_SETTINGS.dayStartHour)
const at = (seconds: number) => T0 + seconds * 1000

let root: string
let storage: FileStorage
let spoolDir: string

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'opentime-spool-'))
  storage = new FileStorage(root)
  await storage.init()
  spoolDir = trackerDirectory(storage.dataDirectory)
  await fs.mkdir(spoolDir, { recursive: true })
})

afterEach(async () => {
  await storage.flush()
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function engine() {
  return new SpoolEngine(storage, DEFAULT_SETTINGS, DEFAULT_PROJECTS, DEFAULT_RULES)
}

async function write(file: string, lines: SpoolLine[], append = false): Promise<void> {
  const text = lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
  await (append ? fs.appendFile : fs.writeFile)(path.join(spoolDir, file), text, 'utf8')
}

/** `count` looks at one window, five seconds apart, the repeats shortened as the tracker does. */
function stretch(startSeconds: number, count: number, app: string, title: string): SpoolLine[] {
  const lines: SpoolLine[] = [{ t: at(startSeconds), a: app, w: title, p: `C:\\${app}.exe` }]
  for (let i = 1; i < count; i += 1) lines.push({ t: at(startSeconds + i * 5), s: 1 })
  return lines
}

const sessions = async (): Promise<Session[]> => storage.getSessions(KEY)

describe('reading the tracker log', () => {
  it('skips torn and foreign lines', () => {
    expect(parseSpoolLine('{"t":1,"a":"Code"}')).toEqual({ t: 1, a: 'Code' })
    expect(parseSpoolLine('{"t":1,"a":"Co')).toBeNull()
    expect(parseSpoolLine('')).toBeNull()
    expect(parseSpoolLine('{"a":"Code"}')).toBeNull()
  })

  it('turns looks at windows into sessions, one per change of activity', async () => {
    await write('spool-0000000000001.jsonl', [
      { t: at(0), e: 'start' },
      ...stretch(0, 13, 'Code', 'main.ts - opentime'),
      ...stretch(65, 13, 'Slack', 'general'),
      { t: at(130), e: 'stop' },
    ])
    const e = engine()
    const follower = new SpoolFollower(spoolDir, e)
    await follower.load()
    expect(await follower.poll()).toBe(28)

    const got = await sessions()
    expect(got.map((s) => [s.app, s.durationSeconds])).toEqual([
      ['Code', 60],
      ['Slack', 60],
    ])
    expect(got[0].startTime).toBe(at(0))
    expect(e.tracker.status.running).toBe(false)
  })

  it('reads a page address for sorting but stores only the site', async () => {
    await write('spool-0000000000001.jsonl', [
      { t: at(0), e: 'start' },
      { t: at(0), a: 'Google Chrome', w: 'Pull request - Google Chrome', u: 'https://github.com/acme/app/pull/12' },
      { t: at(5), s: 1 },
      { t: at(10), s: 1 },
      { t: at(15), e: 'stop' },
    ])
    const follower = new SpoolFollower(spoolDir, engine())
    await follower.poll()
    const [only] = await sessions()
    expect(only.url).toBe('github.com')
    expect(JSON.stringify(only)).not.toContain('pull/12')
  })

  it('ends the session when the person walks away and records the gap as away', async () => {
    await write('spool-0000000000001.jsonl', [
      { t: at(0), e: 'start' },
      ...stretch(0, 7, 'Code', 'main.ts'),
      // Two minutes without input, noticed at 150 s.
      { t: at(150), i: 120 },
      ...stretch(600, 3, 'Code', 'main.ts'),
      { t: at(615), e: 'stop' },
    ])
    const follower = new SpoolFollower(spoolDir, engine())
    await follower.poll()

    const got = await sessions()
    expect(got.map((s) => s.durationSeconds)).toEqual([30, 10])
    const idle = await storage.getIdle(KEY)
    expect(idle).toHaveLength(1)
    expect(idle[0].endTime).toBe(at(600))
  })

  it('records nothing while paused', async () => {
    await write('spool-0000000000001.jsonl', [
      { t: at(0), e: 'start' },
      ...stretch(0, 5, 'Code', 'main.ts'),
      { t: at(22), e: 'pause', until: at(922) },
    ])
    const e = engine()
    const follower = new SpoolFollower(spoolDir, e)
    await follower.poll()
    expect(e.tracker.status.paused).toBe(true)
    expect(e.tracker.status.pausedUntil).toBe(at(922))
    expect((await sessions()).map((s) => s.durationSeconds)).toEqual([20])

    await write('spool-0000000000001.jsonl', [{ t: at(922), e: 'resume' }, ...stretch(925, 3, 'Code', 'main.ts')], true)
    await follower.poll()
    expect(e.tracker.status.paused).toBe(false)
    expect(e.tracker.status.current?.app).toBe('Code')
  })

  it('carries one session across the app closing and opening again', async () => {
    const file = 'spool-0000000000001.jsonl'
    await write(file, [{ t: at(0), e: 'start' }, ...stretch(0, 6, 'Code', 'main.ts')])
    const first = new SpoolFollower(spoolDir, engine())
    await first.load()
    await first.poll()
    // The app is closed mid-session: nothing is finished yet, only remembered.
    await first.save()
    expect(await sessions()).toHaveLength(0)

    // The tracker keeps going while the app is shut.
    await write(file, [...stretch(30, 6, 'Code', 'main.ts').map((l) => ({ t: l.t, s: 1 })), { t: at(60), e: 'stop' }], true)
    const second = new SpoolFollower(spoolDir, engine())
    await second.load()
    await second.poll()

    const got = await sessions()
    expect(got).toHaveLength(1)
    expect(got[0].startTime).toBe(at(0))
    expect(got[0].durationSeconds).toBe(55)
  })

  it('replaying the same log twice does not double the history', async () => {
    await write('spool-0000000000001.jsonl', [
      { t: at(0), e: 'start' },
      ...stretch(0, 13, 'Code', 'main.ts'),
      { t: at(100), i: 120 },
      ...stretch(400, 13, 'Slack', 'general'),
      { t: at(465), e: 'stop' },
    ])
    const first = new SpoolFollower(spoolDir, engine())
    await first.poll()
    const once = await sessions()
    const idleOnce = await storage.getIdle(KEY)

    // The cursor is lost (the app died before saving it): everything is read again.
    await fs.rm(path.join(spoolDir, 'cursor.json'), { force: true })
    const again = new SpoolFollower(spoolDir, engine())
    await again.load()
    await again.poll()

    expect(await sessions()).toEqual(once)
    expect(await storage.getIdle(KEY)).toEqual(idleOnce)
    expect(once).toHaveLength(2)
  })

  it('ends what was open at the last line when the tracker was killed', async () => {
    await write('spool-0000000000001.jsonl', [{ t: at(0), e: 'start' }, ...stretch(0, 7, 'Code', 'main.ts')])
    // No "stop": the computer lost power. Hours later the tracker starts again.
    await write('spool-0000000000002.jsonl', [{ t: at(7200), e: 'start' }, ...stretch(7200, 3, 'Code', 'main.ts')])
    const e = engine()
    const follower = new SpoolFollower(spoolDir, e)
    await follower.poll()

    const got = await sessions()
    expect(got).toHaveLength(1)
    expect(got[0].endTime).toBe(at(30))
    expect(e.tracker.status.current?.startTime).toBe(at(7200))
  })

  it('deletes a log once the tracker has moved on to a newer one', async () => {
    await write('spool-0000000000001.jsonl', [{ t: at(0), e: 'start' }, ...stretch(0, 4, 'Code', 'a'), { t: at(20), e: 'stop' }])
    await write('spool-0000000000002.jsonl', [{ t: at(100), e: 'start' }, ...stretch(100, 4, 'Code', 'a')])
    const follower = new SpoolFollower(spoolDir, engine())
    await follower.poll()
    const left = (await fs.readdir(spoolDir)).filter((f) => f.startsWith('spool-'))
    expect(left).toEqual(['spool-0000000000002.jsonl'])
  })

  it('lets the assistant see time the app has not read yet, without touching anything', async () => {
    await write('spool-0000000000001.jsonl', [
      { t: at(0), e: 'start' },
      ...stretch(0, 13, 'Code', 'main.ts'),
      // Still in Slack: no line has closed this session yet.
      ...stretch(65, 7, 'Slack', 'general'),
    ])
    const before = await fs.readdir(spoolDir)
    const store = new ReadOnlyStore(storage.dataDirectory)

    expect(await store.dayKeys()).toContain(KEY)
    const [day] = await store.days([KEY])
    expect(day.record.sessions.map((x) => [x.app, x.durationSeconds])).toEqual([
      ['Code', 60],
      ['Slack', 30],
    ])
    // Asking twice gives the same answer, and nothing on disk has changed.
    expect((await store.days([KEY]))[0].record.sessions).toHaveLength(2)
    expect(await fs.readdir(spoolDir)).toEqual(before)
    expect(await sessions()).toHaveLength(0)
  })

  it('waits for a line to be complete before reading it', async () => {
    const file = path.join(spoolDir, 'spool-0000000000001.jsonl')
    await fs.writeFile(file, `${JSON.stringify({ t: at(0), e: 'start' })}\n{"t":${at(0)},"a":"Co`, 'utf8')
    const e = engine()
    const follower = new SpoolFollower(spoolDir, e)
    expect(await follower.poll()).toBe(1)
    await fs.appendFile(file, 'de","w":"main.ts"}\n', 'utf8')
    expect(await follower.poll()).toBe(1)
    expect(e.tracker.status.current?.app).toBe('Code')
  })

  it('catches up on many logs with few writes, and loses nothing doing it', async () => {
    // Sixty logs, each a minute in two apps: what a long stretch with the
    // window shut leaves behind.
    const files = 60
    for (let f = 0; f < files; f += 1) {
      const base = f * 60
      await write(`spool-${String(f + 1).padStart(13, '0')}.jsonl`, [
        ...(f === 0 ? [{ t: at(0), e: 'start' } as SpoolLine] : []),
        ...stretch(base, 6, 'Code', `file ${f} - opentime`),
        ...stretch(base + 30, 6, 'Slack', `channel ${f}`),
      ])
    }
    let writes = 0
    const counting = {
      appendSessions: async (s: Session[]) => {
        writes += 1
        await storage.appendSessions(s)
      },
      appendIdle: storage.appendIdle.bind(storage),
    }
    const e = new SpoolEngine(counting, DEFAULT_SETTINGS, DEFAULT_PROJECTS, DEFAULT_RULES)
    const follower = new SpoolFollower(spoolDir, e)
    await follower.load()
    expect(await follower.poll()).toBe(files * 12 + 1)

    // Every change of app closed a session; the last one is still open.
    const got = await sessions()
    expect(got).toHaveLength(files * 2 - 1)
    expect(new Set(got.map((s) => s.id)).size).toBe(got.length)
    expect(writes).toBeLessThan(10)

    // Only the log still being written is left, and the cursor is in it.
    const left = (await fs.readdir(spoolDir)).filter((n) => n.startsWith('spool-'))
    expect(left).toEqual([`spool-${String(files).padStart(13, '0')}.jsonl`])
    const cursor = JSON.parse(await fs.readFile(path.join(spoolDir, 'cursor.json'), 'utf8'))
    expect(cursor.file).toBe(left[0])

    // A second reader picking up from that cursor adds nothing.
    const again = new SpoolFollower(spoolDir, engine())
    await again.load()
    expect(await again.poll()).toBe(0)
    expect(await sessions()).toHaveLength(files * 2 - 1)
  })

  it('writes straight through once it has caught up', async () => {
    await write('spool-0000000000001.jsonl', [{ t: at(0), e: 'start' }, ...stretch(0, 13, 'Code', 'main.ts - opentime')])
    const e = engine()
    const follower = new SpoolFollower(spoolDir, e)
    await follower.poll()
    expect(await sessions()).toHaveLength(0)
    // Outside a read, a finished session is not held back for the next one.
    await e.tracker.flushOpenSession()
    expect(await sessions()).toHaveLength(1)
  })
})
