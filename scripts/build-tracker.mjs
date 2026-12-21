/**
 * Build the background tracker (native/tracker) into dist/native.
 *
 * It is a Rust program. A machine without Rust skips this step and gets an
 * app that does its own tracking the old way, so a contributor who only
 * touches the interface needs nothing extra. Release builds are made in CI,
 * where Rust is always present, and fail loudly if this step is skipped
 * (OPENTIME_REQUIRE_TRACKER=1).
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CRATE = path.join(ROOT, 'native', 'tracker')
const OUT = path.join(ROOT, 'dist', 'native')
const win = process.platform === 'win32'
const mac = process.platform === 'darwin'
const exe = win ? 'opentime-tracker.exe' : 'opentime-tracker'

function findCargo() {
  const local = path.join(os.homedir(), '.cargo', 'bin', win ? 'cargo.exe' : 'cargo')
  if (existsSync(local)) return local
  const probe = spawnSync(win ? 'where' : 'which', ['cargo'], { encoding: 'utf8' })
  return probe.status === 0 ? probe.stdout.split(/\r?\n/)[0].trim() : null
}

/**
 * On Windows Rust needs a linker. Visual Studio's is the default; without it,
 * the LLVM-MinGW toolkit and the matching Rust toolchain do the same job.
 * Returns the extra cargo argument and PATH entry for that case.
 */
function windowsWithoutVisualStudio(cargo) {
  if (!win) return null
  const toolchains = spawnSync(path.join(path.dirname(cargo), 'rustup.exe'), ['toolchain', 'list'], { encoding: 'utf8' })
  if (!/gnullvm/.test(toolchains.stdout || '')) return null
  const packages = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages')
  if (!existsSync(packages)) return null
  for (const pkg of readdirSync(packages).filter((d) => d.startsWith('MartinStorsjo.LLVM-MinGW'))) {
    for (const dir of readdirSync(path.join(packages, pkg))) {
      const bin = path.join(packages, pkg, dir, 'bin')
      if (existsSync(path.join(bin, 'x86_64-w64-mingw32-clang.exe'))) {
        return { toolchain: '+stable-x86_64-pc-windows-gnullvm', bin }
      }
    }
  }
  return null
}

const cargo = findCargo()
if (!cargo) {
  if (process.env.OPENTIME_REQUIRE_TRACKER) throw new Error('Rust is required to build the background tracker')
  console.log('  tracker: no Rust toolchain here, skipped (the app will track in-process)')
  process.exit(0)
}

const env = { ...process.env, PATH: `${path.dirname(cargo)}${path.delimiter}${process.env.PATH}` }
const alt = windowsWithoutVisualStudio(cargo)
if (alt) env.PATH = `${alt.bin}${path.delimiter}${env.PATH}`
const build = (extra = []) =>
  execFileSync(cargo, [...(alt ? [alt.toolchain] : []), 'build', '--release', '--locked', ...extra], {
    cwd: CRATE,
    env,
    stdio: ['ignore', 'inherit', 'inherit'],
  })

mkdirSync(OUT, { recursive: true })
if (mac && !process.env.OPENTIME_TRACKER_HOST_ONLY) {
  // One file for both kinds of Mac, since both disk images are packed from
  // the same dist folder.
  const targets = ['aarch64-apple-darwin', 'x86_64-apple-darwin']
  for (const target of targets) build(['--target', target])
  execFileSync('lipo', [
    '-create',
    ...targets.map((t) => path.join(CRATE, 'target', t, 'release', exe)),
    '-output',
    path.join(OUT, exe),
  ])
} else {
  build()
  copyFileSync(path.join(CRATE, 'target', 'release', exe), path.join(OUT, exe))
}
console.log(`  tracker: dist/native/${exe}`)
