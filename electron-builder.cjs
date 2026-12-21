/**
 * electron-builder config, as a file rather than package.json's `build` key
 * so `signAndEditExecutable` can be conditional (see below) without a second,
 * hand-maintained copy of this config for CI.
 *
 * Icon sources: build/icon.svg is the single hand-authored master; every
 * raster here (icon.ico, icon.icns, icon.png, tray/*.png) is generated from
 * it by `npm run icons` and committed — see build/icon.svg's header comment
 * and tests/icons.test.ts, which fails if the committed rasters drift from
 * the source.
 */

// rcedit (which stamps the .ico into OpenTime.exe and edits its version
// resources) needs Wine on a non-Windows host. Keep it on whenever the build
// is actually running on Windows — real hardware or the windows-latest CI
// runner — and only skip it for a local Linux/macOS dev build that lacks
// Wine, matching the README's "Building the NSIS installer on Linux needs
// Wine" note. Skipping it there still produces a correct win-unpacked build;
// it just leaves the raw .exe's embedded icon as Electron's default, which
// CI (where this matters for the installer, shortcuts, and Explorer/Alt-Tab)
// does not skip.
const canEditExecutable = process.platform === 'win32'

/**
 * Ad-hoc sign the Mac app before it goes into the .dmg.
 *
 * An Apple Silicon Mac refuses to start an app with no valid signature at
 * all. electron-builder's own ad-hoc mode (`identity: '-'`) left a signature
 * that `codesign --verify` rejects ("code has no resources but signature
 * indicates they must be present"), so the app is signed here with codesign
 * directly, after packing and before the disk image is made. Gatekeeper still
 * asks once on first open; this is what lets it run after that.
 */
async function adHocSignMac(context) {
  if (context.electronPlatformName !== 'darwin') return
  const { execFileSync } = require('node:child_process')
  const path = require('node:path')
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  // The background tracker sits outside the places --deep looks, and a Mac
  // will not run a program with a broken or missing signature. It is one
  // file for both chips (see scripts/build-tracker.mjs), so it is signed on
  // its own first.
  const tracker = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'dist', 'native', 'opentime-tracker')
  execFileSync('codesign', ['--force', '--sign', '-', tracker], { stdio: 'inherit' })
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' })
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
}

/**
 * Leave out the graphics libraries the Windows app never loads.
 *
 * OpenTime draws with the processor (src/main/main.ts turns the graphics
 * process off, which is what halves its memory), so the GPU drivers Electron
 * ships are dead weight: about 20 MB installed. Checked by running the app
 * and the screenshot script without them. If hardware acceleration is ever
 * turned back on, this list has to go.
 */
const UNUSED_ON_WINDOWS = [
  'd3dcompiler_47.dll',
  'libEGL.dll',
  'libGLESv2.dll',
  'vk_swiftshader.dll',
  'vk_swiftshader_icd.json',
  'vulkan-1.dll',
]

async function dropUnusedGraphics(context) {
  if (context.electronPlatformName !== 'win32') return
  const fs = require('node:fs')
  const path = require('node:path')
  for (const name of UNUSED_ON_WINDOWS) fs.rmSync(path.join(context.appOutDir, name), { force: true })
}

module.exports = {
  afterPack: async (context) => {
    await dropUnusedGraphics(context)
    await adHocSignMac(context)
  },
  appId: 'app.opentime.desktop',
  productName: 'OpenTime',
  // Source maps are for development; they are several times the size of the
  // code they describe and nothing in the installed app reads them.
  files: ['dist/**/*', '!dist/**/*.map', 'package.json'],
  // The interface is English only. Chromium ships about fifty other language
  // packs, tens of MB that would never be opened.
  electronLanguages: ['en-US'],
  compression: 'maximum',
  // The background tracker and the address-bar reader are programs the app
  // starts, and a program cannot be run from inside an asar archive.
  asarUnpack: ['dist/native/**'],
  directories: {
    output: 'release',
  },
  // Exposes the app icon to the running app itself (window/taskbar icon, the
  // tray glyph) at a stable path outside the asar — see src/main/icon.ts.
  extraResources: [
    { from: 'build/icon.png', to: 'icon.png' },
    { from: 'build/tray', to: 'tray' },
  ],
  win: {
    target: ['nsis'],
    icon: 'build/icon.ico',
    // What people see in their Downloads folder, so it says what it is.
    artifactName: 'OpenTime-Setup-${version}.${ext}',
    signAndEditExecutable: canEditExecutable,
    // Bundles the VC++ runtime DLLs @miniben90/x-win's native binary links
    // against — see AGENTS.md's x-win/VCRUNTIME140.dll note. Populated by
    // scripts/prepare-win-redist.mjs / the CI "Bundle the VC++ runtime DLLs"
    // step; Windows checks the exe's own directory before System32.
    extraFiles: [
      {
        from: 'build/win-redist',
        to: '.',
        filter: ['*.dll'],
      },
    ],
  },
  // One click: double-click the installer and OpenTime is installed for this
  // user (no admin prompt), with Start menu and desktop shortcuts, and opens.
  nsis: {
    oneClick: true,
    perMachine: false,
    runAfterFinish: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    // The data folder lives in the user's app-data directory, apart from the
    // program. Installing, updating and uninstalling never touch it.
    deleteAppDataOnUninstall: false,
    // Stops the background tracker before its file is replaced or removed.
    include: 'build/installer.nsh',
    installerIcon: 'build/icon.ico',
    uninstallerIcon: 'build/icon.ico',
  },
  // Where the in-app updater looks. electron-builder embeds this as
  // resources/app-update.yml and writes latest.yml next to the installer;
  // both must be attached to the GitHub release (the release workflow does).
  publish: {
    provider: 'github',
    owner: 'ElectricGamer61',
    repo: 'OpenTime',
    releaseType: 'release',
  },
  mac: {
    // One .dmg per chip: Apple Silicon (arm64) and Intel (x64).
    target: [{ target: 'dmg', arch: ['arm64', 'x64'] }],
    artifactName: 'OpenTime-${version}-mac-${arch}.${ext}',
    category: 'public.app-category.productivity',
    icon: 'build/icon.icns',
    // No Apple developer certificate, so electron-builder signs nothing; the
    // afterPack hook below ad-hoc signs the app instead.
    identity: null,
    // What macOS shows when it asks for the permission that lets OpenTime
    // read the address of the page in front (it asks once per browser).
    extendInfo: {
      NSAppleEventsUsageDescription:
        'OpenTime reads the address of the page you are on, so it knows which site your time went to. Only the site name is kept.',
    },
  },
}
