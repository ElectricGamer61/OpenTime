//! The address of the page in front.
//!
//! On macOS the window library asks the browser directly. On Windows the
//! address bar is read the way a screen reader reads it, through UI
//! Automation: the first edit box in the front window, which is the address
//! bar in every major browser. That call can take a while and can hang on a
//! browser that is busy, so it runs on its own thread. A look never waits for
//! it: an address not read yet is `Pending`, and the answer is there by the
//! next look. The thread and its UI Automation objects are let go after a
//! few minutes with no browser in front.

pub enum Read {
    Found(String),
    Pending,
    Nothing,
}

#[cfg(not(windows))]
pub struct Reader;

#[cfg(not(windows))]
impl Reader {
    pub fn new() -> Self {
        Reader
    }
    pub fn read(&mut self, window: &x_win::WindowInfo) -> Read {
        match x_win::get_browser_url(window) {
            Ok(url) if !url.is_empty() => Read::Found(url),
            _ => Read::Nothing,
        }
    }
    pub fn rest(&mut self) {}
    pub fn stop(&mut self) {}
}

#[cfg(windows)]
pub use windows_reader::{read_front, Reader};

#[cfg(windows)]
mod windows_reader {
    use super::Read;
    use std::collections::HashMap;
    use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
    use std::time::{Duration, Instant};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Variant::{VariantToStringAlloc, VARIANT};
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, TreeScope_Descendants, UIA_ControlTypePropertyId, UIA_EditControlTypeId,
        UIA_ValueValuePropertyId,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowTextW};
    use x_win::WindowInfo;

    const FOUND_TTL: Duration = Duration::from_secs(60);
    const MISSING_TTL: Duration = Duration::from_secs(10);
    /// An answer slower than this means the browser is not answering.
    const TIMEOUT: Duration = Duration::from_secs(6);
    const IDLE_STOP: Duration = Duration::from_secs(180);
    const MAX_CACHE: usize = 64;
    const MAX_FAILURES: u32 = 3;

    /// The front window's title and the text of its first edit box.
    pub fn read_front(automation: &IUIAutomation) -> (String, String) {
        unsafe {
            let hwnd = GetForegroundWindow();
            let mut text = [0u16; 1024];
            let length = GetWindowTextW(hwnd, &mut text).max(0) as usize;
            let title = String::from_utf16_lossy(&text[..length]);
            let value = (|| -> windows::core::Result<String> {
                let root = automation.ElementFromHandle(hwnd)?;
                let edit_box = VARIANT::from(UIA_EditControlTypeId.0);
                let condition = automation.CreatePropertyCondition(UIA_ControlTypePropertyId, &edit_box)?;
                let found = root.FindFirst(TreeScope_Descendants, &condition)?;
                let value = found.GetCurrentPropertyValue(UIA_ValueValuePropertyId)?;
                let raw = VariantToStringAlloc(&value)?;
                let text = raw.to_string().unwrap_or_default();
                CoTaskMemFree(Some(raw.0 as *const _));
                Ok(text)
            })()
            // A window that refuses UI Automation simply has no address.
            .unwrap_or_default();
            (title, value)
        }
    }

    /// The thread: one read per request, until nobody has asked for a while.
    fn serve(requests: Receiver<()>, answers: Sender<(String, String)>) {
        unsafe {
            if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                return;
            }
            let automation: windows::core::Result<IUIAutomation> =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER);
            if let Ok(automation) = automation {
                loop {
                    match requests.recv_timeout(IDLE_STOP) {
                        Ok(()) => {
                            if answers.send(read_front(&automation)).is_err() {
                                break;
                            }
                        }
                        Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => break,
                    }
                }
            }
            CoUninitialize();
        }
    }

    struct Worker {
        requests: Sender<()>,
        answers: Receiver<(String, String)>,
    }

    pub struct Reader {
        worker: Option<Worker>,
        cache: HashMap<String, (Option<String>, Instant)>,
        asked: Option<(String, Instant)>,
        failures: u32,
    }

    impl Reader {
        pub fn new() -> Self {
            Reader { worker: None, cache: HashMap::new(), asked: None, failures: 0 }
        }

        pub fn read(&mut self, window: &WindowInfo) -> Read {
            if self.failures > MAX_FAILURES {
                return Read::Nothing;
            }
            self.collect();
            let title = window.title.clone();
            match self.cache.get(&title).cloned() {
                Some((value, at)) => {
                    let ttl = if value.is_some() { FOUND_TTL } else { MISSING_TTL };
                    if at.elapsed() >= ttl {
                        // Stale: refresh behind the scenes, answer with what we had.
                        self.ask(&title);
                    }
                    value.map(Read::Found).unwrap_or(Read::Nothing)
                }
                None => {
                    self.ask(&title);
                    if self.failures > MAX_FAILURES {
                        Read::Nothing
                    } else {
                        Read::Pending
                    }
                }
            }
        }

        /// Called every heartbeat, so an answer is taken in even between looks.
        pub fn rest(&mut self) {
            if self.worker.is_some() {
                self.collect();
            }
        }

        pub fn stop(&mut self) {
            self.asked = None;
            // Dropping the channel ends the thread once it is free.
            self.worker = None;
        }

        fn remember(&mut self, title: String, value: Option<String>) {
            if self.cache.len() >= MAX_CACHE {
                if let Some(oldest) = self.cache.iter().min_by_key(|(_, (_, at))| *at).map(|(k, _)| k.clone()) {
                    self.cache.remove(&oldest);
                }
            }
            self.cache.insert(title, (value, Instant::now()));
        }

        fn collect(&mut self) {
            let mut answers = Vec::new();
            if let Some(worker) = self.worker.as_ref() {
                while let Ok(answer) = worker.answers.try_recv() {
                    answers.push(answer);
                }
            }
            for (title, value) in answers {
                self.asked = None;
                // Filed under the title the thread saw: if the window changed
                // while it was reading, the answer belongs to the new one.
                let value = value.trim().to_string();
                let usable = !value.is_empty() && !value.contains(' ') && value.contains('.');
                self.remember(title, if usable { Some(value) } else { None });
            }
            // An answer that never came: that thread is stuck in a browser
            // that is not answering. Leave it and use a fresh one next time.
            if let Some((title, at)) = self.asked.clone() {
                if at.elapsed() >= TIMEOUT {
                    self.remember(title, None);
                    self.stop();
                    self.failures += 1;
                }
            }
        }

        fn ask(&mut self, title: &str) {
            if self.asked.is_some() {
                return;
            }
            // The thread leaves on its own after a quiet spell; a send that
            // fails is how that is noticed, and a new one is started.
            for _ in 0..2 {
                if self.worker.is_none() {
                    let (requests, for_thread) = channel();
                    let (from_thread, answers) = channel();
                    if std::thread::Builder::new()
                        .name("address".into())
                        .stack_size(256 * 1024)
                        .spawn(move || serve(for_thread, from_thread))
                        .is_err()
                    {
                        self.failures = MAX_FAILURES + 1;
                        return;
                    }
                    self.worker = Some(Worker { requests, answers });
                }
                if self.worker.as_ref().map(|w| w.requests.send(()).is_ok()).unwrap_or(false) {
                    self.asked = Some((title.to_string(), Instant::now()));
                    return;
                }
                self.worker = None;
            }
        }
    }
}
