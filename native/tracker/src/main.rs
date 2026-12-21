//! OpenTime's background tracker.
//!
//! The only part of OpenTime that runs all day. It sits in the tray, notes
//! which window is in front every few seconds, and appends that to a log in
//! the data folder. It does not sort, total or store history: the app does
//! that when its window is open, by reading the log (src/main/spool.ts).
//! Keeping this program to "look, write a line" is what lets tracking cost a
//! few MB instead of a browser engine.
//!
//! Files, all in `<data-dir>/tracker/`:
//!   spool-<ms>.jsonl  what was seen, one JSON object per line (see `Line`)
//!   state.json        this program's state, for the app to read
//!   control.json      settings the app writes for this program
//!   command.json      a request from the app: pause, resume or quit
//!   lock              held while running, so there is only ever one tracker
//!
//! Nothing here opens a network connection.

#![cfg_attr(windows, windows_subsystem = "windows")]

mod urls;

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tao::event::{Event, StartCause};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};

const VERSION: &str = env!("CARGO_PKG_VERSION");
/// How often commands and timers are checked. Sampling has its own, slower pace.
const HEARTBEAT: Duration = Duration::from_secs(1);
/// A spool file past this size is closed and a new one started.
const SPOOL_LIMIT: u64 = 8 * 1024 * 1024;
/// A spool file is also closed after this long. The app deletes a file once
/// it has read it and a newer one exists, so this is how long what was seen
/// can stay on disk after the app has taken it in.
const SPOOL_AGE: Duration = Duration::from_secs(15 * 60);

/// What the app asks of the tracker. Every field has a default, so a missing
/// or half-written file changes nothing.
#[derive(Deserialize, Clone)]
#[serde(default, rename_all = "camelCase")]
struct Control {
    /// Seconds between looks at the front window.
    poll: u64,
    /// Seconds without input before the person counts as away.
    idle: u64,
    /// Look every second and include the window's position: the app is
    /// running a focus session and needs to cover distractions quickly.
    fast: bool,
    /// Minutes of unbroken work before suggesting a break. 0 turns it off.
    break_minutes: u64,
    /// Apps never recorded, lower-cased.
    ignored_apps: Vec<String>,
    /// Words that make a window private, lower-cased.
    ignored_words: Vec<String>,
}

impl Default for Control {
    fn default() -> Self {
        Control { poll: 5, idle: 120, fast: false, break_minutes: 0, ignored_apps: vec![], ignored_words: vec![] }
    }
}

#[derive(Deserialize)]
struct Command {
    id: u64,
    cmd: String,
    #[serde(default)]
    minutes: u64,
}

/// One line of the spool. Short keys, because there is one every few seconds.
#[derive(Serialize, Default)]
struct Line<'a> {
    /// When, in ms since 1970.
    t: u64,
    /// App name, window title, page address (host and path only), program path.
    #[serde(skip_serializing_if = "Option::is_none")]
    a: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    w: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    u: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    p: Option<&'a str>,
    /// The page's address is still being read.
    #[serde(skip_serializing_if = "Option::is_none")]
    n: Option<u8>,
    /// Window position, only in fast mode: x, y, width, height.
    #[serde(skip_serializing_if = "Option::is_none")]
    b: Option<[i32; 4]>,
    /// Same window as the line before.
    #[serde(skip_serializing_if = "Option::is_none")]
    s: Option<u8>,
    /// Away: seconds since the last input.
    #[serde(skip_serializing_if = "Option::is_none")]
    i: Option<u64>,
    /// An event: start, stop, pause, resume.
    #[serde(skip_serializing_if = "Option::is_none")]
    e: Option<&'a str>,
    /// For pause: when it ends on its own, in ms. Absent means until resumed.
    #[serde(skip_serializing_if = "Option::is_none")]
    until: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct State<'a> {
    pid: u32,
    version: &'a str,
    /// The app version that started this tracker, so the app can spot a stale one.
    app_version: &'a str,
    paused: bool,
    paused_until: Option<u64>,
    /// macOS only: whether the permissions that reveal window titles are granted.
    #[serde(skip_serializing_if = "Option::is_none")]
    accessibility: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    screen_recording: Option<bool>,
    /// Set just before exiting because someone chose Quit.
    quit: bool,
}

#[derive(PartialEq, Clone, Default)]
struct Seen {
    app: String,
    title: String,
    url: String,
    path: String,
    pending: bool,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn modified(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// The page address without its query or fragment: those carry tokens and
/// search terms, and nothing downstream needs them.
fn clean_url(raw: &str) -> String {
    let end = raw.find(|c| c == '?' || c == '#').unwrap_or(raw.len());
    raw[..end].trim().to_string()
}

fn is_browser(app: &str) -> bool {
    let name = app.to_lowercase();
    ["chrome", "chromium", "edge", "msedge", "firefox", "brave", "arc", "opera", "vivaldi", "safari", "zen"]
        .iter()
        .any(|b| name.split(|c: char| !c.is_alphanumeric()).any(|word| word == *b))
}

struct Tracker {
    dir: PathBuf,
    app: Option<PathBuf>,
    /// Arguments the app needs before any of ours (a source checkout's folder).
    app_args: Vec<String>,
    app_version: String,
    spool: Option<File>,
    spool_bytes: u64,
    spool_opened: Instant,
    control: Control,
    control_seen: Option<SystemTime>,
    command_seen: Option<SystemTime>,
    command_id: u64,
    paused: bool,
    paused_until: Option<u64>,
    away: bool,
    /// The last window written, to shorten repeats. None after anything else.
    last: Option<Seen>,
    /// Whether the last line said "no window", so it is not said again.
    blank: bool,
    next_look: Instant,
    stretch_start: Option<u64>,
    break_sent: bool,
    urls: urls::Reader,
}

impl Tracker {
    fn new(dir: PathBuf, app: Option<PathBuf>, app_args: Vec<String>, app_version: String) -> Self {
        let mut tracker = Tracker {
            dir,
            app,
            app_args,
            app_version,
            spool: None,
            spool_bytes: 0,
            spool_opened: Instant::now(),
            control: Control::default(),
            control_seen: None,
            command_seen: None,
            command_id: 0,
            paused: false,
            paused_until: None,
            away: false,
            last: None,
            blank: false,
            next_look: Instant::now(),
            stretch_start: None,
            break_sent: false,
            urls: urls::Reader::new(),
        };
        // A command left over from before this start has been dealt with.
        tracker.command_id = tracker.read_command().map(|c| c.id).unwrap_or(0);
        tracker.load_control();
        // On a Mac the first start is when the system asks for its permissions.
        if permissions::accessibility() == Some(false) || permissions::screen_recording() == Some(false) {
            permissions::request();
        }
        tracker.event("start", None);
        tracker.write_state(false);
        tracker
    }

    fn file(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    /// Close a spool file that is big or old enough. Done before deciding
    /// what to write, so a new file never opens on a "same as before" line.
    fn roll(&mut self) {
        if self.spool.is_some() && (self.spool_bytes > SPOOL_LIMIT || self.spool_opened.elapsed() >= SPOOL_AGE) {
            self.spool = None;
            self.last = None;
            self.blank = false;
        }
    }

    fn write(&mut self, line: &Line) {
        if self.spool.is_none() {
            let path = self.file(&format!("spool-{:013}.jsonl", now_ms()));
            self.spool = OpenOptions::new().create(true).append(true).open(path).ok();
            self.spool_bytes = 0;
            self.spool_opened = Instant::now();
            // A reader starting on a new file has no "line before".
            self.last = None;
            self.blank = false;
        }
        let Some(file) = self.spool.as_mut() else { return };
        if let Ok(mut text) = serde_json::to_string(line) {
            text.push('\n');
            if file.write_all(text.as_bytes()).is_ok() {
                self.spool_bytes += text.len() as u64;
            }
        }
    }

    fn event(&mut self, name: &str, until: Option<u64>) {
        self.write(&Line { t: now_ms(), e: Some(name), until, ..Default::default() });
        self.last = None;
        self.blank = false;
    }

    fn write_state(&self, quit: bool) {
        let state = State {
            pid: std::process::id(),
            version: VERSION,
            app_version: &self.app_version,
            paused: self.paused,
            paused_until: self.paused_until,
            accessibility: permissions::accessibility(),
            screen_recording: permissions::screen_recording(),
            quit,
        };
        let Ok(text) = serde_json::to_string(&state) else { return };
        let tmp = self.file("state.json.tmp");
        if fs::write(&tmp, text).is_ok() {
            let _ = fs::rename(&tmp, self.file("state.json"));
        }
    }

    fn load_control(&mut self) {
        let path = self.file("control.json");
        let seen = modified(&path);
        if seen == self.control_seen {
            return;
        }
        self.control_seen = seen;
        if let Some(control) = fs::read(&path).ok().and_then(|b| serde_json::from_slice::<Control>(&b).ok()) {
            self.control = control;
            self.control.poll = self.control.poll.clamp(1, 60);
            self.control.idle = self.control.idle.max(15);
            // A new pace starts now, not after the old one runs out.
            self.next_look = Instant::now();
        }
    }

    /// The app's request, if the file changed since the last look. This runs
    /// every second all day, so an unchanged file costs one glance at its
    /// date rather than a read.
    fn read_command(&mut self) -> Option<Command> {
        let path = self.file("command.json");
        let seen = modified(&path);
        if seen == self.command_seen {
            return None;
        }
        self.command_seen = seen;
        fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok())
    }

    fn pause(&mut self, minutes: u64) {
        self.paused = true;
        self.paused_until = if minutes > 0 { Some(now_ms() + minutes * 60_000) } else { None };
        self.stretch_start = None;
        self.event("pause", self.paused_until);
        self.write_state(false);
    }

    fn resume(&mut self) {
        if !self.paused {
            return;
        }
        self.paused = false;
        self.paused_until = None;
        self.next_look = Instant::now();
        self.event("resume", None);
        self.write_state(false);
    }

    fn toggle_pause(&mut self) {
        if self.paused {
            self.resume()
        } else {
            self.pause(0)
        }
    }

    fn stop(&mut self) {
        self.event("stop", None);
        self.urls.stop();
        self.write_state(true);
    }

    fn open_app(&self, extra: &[&str]) {
        let Some(app) = self.app.as_ref() else { return };
        let _ = std::process::Command::new(app).args(&self.app_args).args(extra).spawn();
    }

    /// Once a second. Returns false when asked to quit; `changed` reports
    /// that the tray needs redrawing.
    fn heartbeat(&mut self, changed: &mut bool) -> bool {
        let was_paused = self.paused;
        self.load_control();

        if let Some(command) = self.read_command() {
            if command.id != self.command_id {
                self.command_id = command.id;
                match command.cmd.as_str() {
                    "pause" => self.pause(command.minutes),
                    "resume" => self.resume(),
                    "quit" => return false,
                    // Asked for by the app while its permissions step is open.
                    "permissions" => {
                        permissions::request();
                        self.write_state(false);
                    }
                    // The app wants a fresh state.json (permissions may have changed).
                    "state" => self.write_state(false),
                    _ => {}
                }
            }
        }
        if let Some(until) = self.paused_until {
            if now_ms() >= until {
                self.resume();
            }
        }
        if !self.paused && Instant::now() >= self.next_look {
            let pace = if self.control.fast { 1 } else { self.control.poll };
            self.next_look = Instant::now() + Duration::from_secs(pace) - Duration::from_millis(50);
            self.look();
        }
        self.urls.rest();
        *changed = was_paused != self.paused;
        true
    }

    fn look(&mut self) {
        self.roll();
        let t = now_ms();
        let idle = user_idle::UserIdle::get_time().map(|i| i.as_seconds()).unwrap_or(0);
        if idle >= self.control.idle {
            if !self.away {
                self.away = true;
                self.stretch_start = None;
                self.break_sent = false;
                self.write(&Line { t, i: Some(idle), ..Default::default() });
                self.last = None;
                self.blank = false;
            }
            return;
        }
        self.away = false;

        // The libraries underneath talk to whatever program is in front, and
        // a fault in one of them is treated as "nothing seen this time".
        let front = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.front_window())).unwrap_or(None);
        let Some((seen, bounds)) = front else {
            if !self.blank {
                self.write(&Line { t, ..Default::default() });
                self.last = None;
                self.blank = true;
            }
            return;
        };
        self.blank = false;

        if self.stretch_start.is_none() {
            self.stretch_start = Some(t);
            self.break_sent = false;
        }
        if self.control.break_minutes > 0 && !self.break_sent {
            let minutes = t.saturating_sub(self.stretch_start.unwrap_or(t)) / 60_000;
            if minutes >= self.control.break_minutes {
                self.break_sent = true;
                self.open_app(&[&format!("--break-notice={minutes}")]);
            }
        }

        if !self.control.fast && self.last.as_ref() == Some(&seen) {
            self.write(&Line { t, s: Some(1), ..Default::default() });
            return;
        }
        self.write(&Line {
            t,
            a: Some(&seen.app),
            w: Some(&seen.title),
            u: if seen.url.is_empty() { None } else { Some(&seen.url) },
            p: if seen.path.is_empty() { None } else { Some(&seen.path) },
            n: if seen.pending { Some(1) } else { None },
            b: if self.control.fast { bounds } else { None },
            ..Default::default()
        });
        self.last = Some(seen);
    }

    /// The window in front, or None when there is nothing to record: no
    /// window, OpenTime itself, or something the person marked private.
    fn front_window(&mut self) -> Option<(Seen, Option<[i32; 4]>)> {
        let window = x_win::get_active_window().ok()?;
        if window.title.is_empty() {
            return None;
        }
        let app = window.info.name.clone();
        let path = window.info.path.clone();
        if let Some(own) = self.app.as_ref() {
            if path.to_lowercase() == own.to_string_lossy().to_lowercase() {
                return None;
            }
        }
        let app_key = app.to_lowercase();
        if app_key.is_empty() || self.control.ignored_apps.iter().any(|a| *a == app_key) {
            return None;
        }

        let mut url = String::new();
        let mut pending = false;
        if is_browser(&app) {
            match self.urls.read(&window) {
                urls::Read::Found(found) => url = clean_url(&found),
                urls::Read::Pending => pending = true,
                urls::Read::Nothing => {}
            }
        }

        if !self.control.ignored_words.is_empty() {
            let hay = format!("{} {}", window.title, url).to_lowercase();
            if self.control.ignored_words.iter().any(|w| !w.is_empty() && hay.contains(w.as_str())) {
                return None;
            }
        }

        let p = &window.position;
        let bounds = if p.width > 0 && p.height > 0 { Some([p.x, p.y, p.width, p.height]) } else { None };
        Some((Seen { app, title: window.title.clone(), url, path, pending }, bounds))
    }
}

/// macOS hides window titles and page addresses behind two permissions.
/// Elsewhere there is nothing to ask for.
mod permissions {
    #[cfg(target_os = "macos")]
    mod mac {
        use std::ffi::c_void;
        #[link(name = "ApplicationServices", kind = "framework")]
        extern "C" {
            pub fn AXIsProcessTrusted() -> bool;
            pub fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
            pub static kAXTrustedCheckOptionPrompt: *const c_void;
        }
        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            pub static kCFBooleanTrue: *const c_void;
            pub static kCFTypeDictionaryKeyCallBacks: c_void;
            pub static kCFTypeDictionaryValueCallBacks: c_void;
            pub fn CFDictionaryCreate(
                allocator: *const c_void,
                keys: *const *const c_void,
                values: *const *const c_void,
                count: isize,
                key_callbacks: *const c_void,
                value_callbacks: *const c_void,
            ) -> *const c_void;
            pub fn CFRelease(value: *const c_void);
        }
    }

    #[cfg(target_os = "macos")]
    pub fn accessibility() -> Option<bool> {
        Some(unsafe { mac::AXIsProcessTrusted() })
    }
    #[cfg(target_os = "macos")]
    pub fn screen_recording() -> Option<bool> {
        Some(x_win::permission::check_screen_record_permission())
    }
    /// Show the system's own prompts for whatever is still missing.
    #[cfg(target_os = "macos")]
    pub fn request() {
        unsafe {
            let keys = [mac::kAXTrustedCheckOptionPrompt];
            let values = [mac::kCFBooleanTrue];
            let options = mac::CFDictionaryCreate(
                std::ptr::null(),
                keys.as_ptr(),
                values.as_ptr(),
                1,
                &mac::kCFTypeDictionaryKeyCallBacks,
                &mac::kCFTypeDictionaryValueCallBacks,
            );
            mac::AXIsProcessTrustedWithOptions(options);
            mac::CFRelease(options);
        }
        if !x_win::permission::check_screen_record_permission() {
            x_win::permission::request_screen_record_permission();
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub fn accessibility() -> Option<bool> {
        None
    }
    #[cfg(not(target_os = "macos"))]
    pub fn screen_recording() -> Option<bool> {
        None
    }
    #[cfg(not(target_os = "macos"))]
    pub fn request() {}
}

// ── Tray ─────────────────────────────────────────────────────────────────────

enum Wake {
    Menu(MenuEvent),
    Tray(TrayIconEvent),
    Hotkey(global_hotkey::GlobalHotKeyEvent),
}

struct TrayUi {
    icon: TrayIcon,
    open: MenuItem,
    resume: MenuItem,
    pause_for: Vec<(MenuItem, u64)>,
    quit: MenuItem,
}

fn tray_image() -> Option<Icon> {
    let decoder = png::Decoder::new(std::io::Cursor::new(include_bytes!("../../../build/tray/32.png").as_slice()));
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buf).ok()?;
    buf.truncate(info.buffer_size());
    let rgba = match info.color_type {
        png::ColorType::Rgba => buf,
        png::ColorType::Rgb => buf.chunks(3).flat_map(|p| [p[0], p[1], p[2], 255]).collect(),
        png::ColorType::GrayscaleAlpha => buf.chunks(2).flat_map(|p| [p[0], p[0], p[0], p[1]]).collect(),
        _ => return None,
    };
    Icon::from_rgba(rgba, info.width, info.height).ok()
}

type MenuParts = (Menu, MenuItem, MenuItem, Vec<(MenuItem, u64)>, MenuItem);

fn build_menu(paused: bool) -> MenuParts {
    let menu = Menu::new();
    let open = MenuItem::new("Open OpenTime", true, None);
    let resume = MenuItem::new("Resume tracking", true, None);
    let quit = MenuItem::new("Quit", true, None);
    let mut pause_for = Vec::new();
    let _ = menu.append(&open);
    let _ = menu.append(&PredefinedMenuItem::separator());
    if paused {
        let _ = menu.append(&resume);
    } else {
        let sub = Submenu::new("Pause tracking", true);
        for minutes in [15u64, 30, 60] {
            let item = MenuItem::new(format!("{minutes} minutes"), true, None);
            let _ = sub.append(&item);
            pause_for.push((item, minutes));
        }
        let _ = sub.append(&PredefinedMenuItem::separator());
        let forever = MenuItem::new("Until I resume", true, None);
        let _ = sub.append(&forever);
        pause_for.push((forever, 0));
        let _ = menu.append(&sub);
    }
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&quit);
    (menu, open, resume, pause_for, quit)
}

fn tooltip(paused: bool) -> &'static str {
    if paused {
        "OpenTime: paused"
    } else {
        "OpenTime: tracking"
    }
}

impl TrayUi {
    fn new(paused: bool) -> Option<Self> {
        let (menu, open, resume, pause_for, quit) = build_menu(paused);
        let mut builder = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_tooltip(tooltip(paused))
            // On Windows a click opens the app and the menu is on the right
            // button; on a Mac the menu bar convention is menu on click.
            .with_menu_on_left_click(cfg!(target_os = "macos"));
        if let Some(image) = tray_image() {
            // A template image on a Mac, so the menu bar tints it light or dark.
            #[cfg(target_os = "macos")]
            {
                builder = builder.with_icon_templated(image);
            }
            #[cfg(not(target_os = "macos"))]
            {
                builder = builder.with_icon(image);
            }
        }
        let icon = builder.build().ok()?;
        Some(TrayUi { icon, open, resume, pause_for, quit })
    }

    fn redraw(&mut self, paused: bool) {
        let (menu, open, resume, pause_for, quit) = build_menu(paused);
        self.icon.set_menu(Some(Box::new(menu)));
        let _ = self.icon.set_tooltip(Some(tooltip(paused)));
        self.open = open;
        self.resume = resume;
        self.pause_for = pause_for;
        self.quit = quit;
    }
}

fn args_named(name: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        if a == name {
            if let Some(value) = args.next() {
                found.push(value);
            }
        }
    }
    found
}

fn arg(name: &str) -> Option<String> {
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        if a == name {
            return args.next();
        }
    }
    None
}

/// A self-test for the address reader: three seconds after starting, report
/// whether the front window gave up an address box, as lengths only (what
/// the box says is nobody's business here).
#[cfg(windows)]
fn probe_address() {
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
    use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation};
    std::thread::sleep(Duration::from_secs(3));
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let automation: windows::core::Result<IUIAutomation> = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER);
        match automation {
            Ok(automation) => {
                let started = Instant::now();
                let (title, value) = urls::read_front(&automation);
                println!("title={} value={} ms={}", title.chars().count(), value.chars().count(), started.elapsed().as_millis());
            }
            Err(_) => println!("unavailable"),
        }
        // Long enough for the memory it costs to be measured from outside.
        if std::env::args().any(|a| a == "--hold") {
            std::thread::sleep(Duration::from_secs(8));
        }
    }
}

fn main() {
    #[cfg(windows)]
    if std::env::args().any(|a| a == "--probe-address") {
        probe_address();
        return;
    }
    let Some(data) = arg("--data-dir") else {
        eprintln!("usage: opentime-tracker --data-dir <folder> [--app <OpenTime program>] [--no-tray]");
        std::process::exit(2);
    };
    let dir = PathBuf::from(data).join("tracker");
    if fs::create_dir_all(&dir).is_err() {
        std::process::exit(1);
    }

    // One tracker per data folder. A second start just leaves.
    let Ok(lock_file) = OpenOptions::new().create(true).write(true).truncate(false).open(dir.join("lock")) else {
        std::process::exit(1);
    };
    let mut lock = fd_lock::RwLock::new(lock_file);
    let Ok(_held) = lock.try_write() else {
        std::process::exit(0);
    };

    let no_tray = std::env::args().any(|a| a == "--no-tray");
    let mut tracker = Tracker::new(
        dir,
        arg("--app").map(PathBuf::from),
        args_named("--app-arg"),
        arg("--app-version").unwrap_or_default(),
    );

    #[allow(unused_mut)]
    let mut event_loop = EventLoopBuilder::<Wake>::with_user_event().build();
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
        // A menu bar item only: no Dock icon, no app menu.
        event_loop.set_activation_policy(ActivationPolicy::Accessory);
    }

    let proxy = event_loop.create_proxy();
    MenuEvent::set_event_handler(Some({
        let proxy = proxy.clone();
        std::sync::Arc::new(move |e| {
            let _ = proxy.send_event(Wake::Menu(e));
        })
    }));
    TrayIconEvent::set_event_handler(Some({
        let proxy = proxy.clone();
        move |e| {
            let _ = proxy.send_event(Wake::Tray(e));
        }
    }));
    global_hotkey::GlobalHotKeyEvent::set_event_handler(Some(move |e| {
        let _ = proxy.send_event(Wake::Hotkey(e));
    }));

    // Ctrl+Alt+O opens the app, Ctrl+Alt+P pauses or resumes (Cmd on a Mac).
    // Another program may already hold either; then it simply does nothing.
    use global_hotkey::hotkey::{Code, HotKey, Modifiers};
    let primary = if cfg!(target_os = "macos") { Modifiers::META } else { Modifiers::CONTROL };
    let open_key = HotKey::new(Some(primary | Modifiers::ALT), Code::KeyO);
    let pause_key = HotKey::new(Some(primary | Modifiers::ALT), Code::KeyP);
    let hotkeys = if no_tray { None } else { global_hotkey::GlobalHotKeyManager::new().ok() };
    if let Some(manager) = hotkeys.as_ref() {
        let _ = manager.register(open_key);
        let _ = manager.register(pause_key);
    }

    let mut tray: Option<TrayUi> = None;

    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::WaitUntil(Instant::now() + HEARTBEAT);
        // The shortcuts last as long as their manager does.
        let _ = &hotkeys;
        let mut redraw = false;
        let mut quit = false;
        match event {
            // The tray has to be made once the loop is running (macOS).
            Event::NewEvents(StartCause::Init) => {
                if !no_tray {
                    tray = TrayUi::new(tracker.paused);
                }
            }
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) => {
                // Started by the system at sign-in, the tracker can be up
                // before the taskbar is. Tracking does not wait for the
                // icon; the icon is tried again until it is there.
                if !no_tray && tray.is_none() {
                    tray = TrayUi::new(tracker.paused);
                }
                quit = !tracker.heartbeat(&mut redraw);
            }
            Event::UserEvent(Wake::Menu(e)) => {
                if let Some(ui) = tray.as_ref() {
                    if e.id == ui.open.id() {
                        tracker.open_app(&[]);
                    } else if e.id == ui.resume.id() {
                        tracker.resume();
                        redraw = true;
                    } else if e.id == ui.quit.id() {
                        quit = true;
                    } else if let Some((_, minutes)) = ui.pause_for.iter().find(|(item, _)| e.id == item.id()) {
                        tracker.pause(*minutes);
                        redraw = true;
                    }
                }
            }
            Event::UserEvent(Wake::Tray(TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            })) => {
                if !cfg!(target_os = "macos") {
                    tracker.open_app(&[]);
                }
            }
            Event::UserEvent(Wake::Hotkey(e)) => {
                if e.state == global_hotkey::HotKeyState::Pressed {
                    if e.id == open_key.id() {
                        tracker.open_app(&["--toggle"]);
                    } else if e.id == pause_key.id() {
                        tracker.toggle_pause();
                        redraw = true;
                    }
                }
            }
            _ => {}
        }
        if redraw {
            if let Some(ui) = tray.as_mut() {
                ui.redraw(tracker.paused);
            }
        }
        if quit {
            tracker.stop();
            tray = None;
            *flow = ControlFlow::Exit;
        }
    });
}
