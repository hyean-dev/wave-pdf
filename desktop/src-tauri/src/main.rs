#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

/// PDFs passed on the command line (double-click in Explorer, "Open with"), or printed while no window was open
struct Pending(Mutex<Vec<String>>);

fn pdf_args(args: &[String]) -> Vec<String> {
    args.iter().filter(|a| a.to_lowercase().ends_with(".pdf")).cloned().collect()
}

#[tauri::command]
fn take_opened(p: State<Pending>) -> Vec<String> {
    std::mem::take(&mut *p.0.lock().unwrap())
}

#[tauri::command]
fn read_file(path: String) -> Result<Response, String> {
    std::fs::read(&path).map(Response::new).map_err(|e| e.to_string())
}

/// raw body = file bytes, header "x-path" = hex of the UTF-8 path
#[tauri::command]
fn write_file(request: Request) -> Result<(), String> {
    let hex = request.headers().get("x-path").ok_or("no path")?.to_str().map_err(|e| e.to_string())?;
    let bytes: Result<Vec<u8>, _> = (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16)).collect();
    let path = String::from_utf8(bytes.map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    match request.body() {
        InvokeBody::Raw(b) => std::fs::write(&path, b).map_err(|e| e.to_string()),
        _ => Err("bad body".into()),
    }
}

// ---------------- windows ----------------
fn make_main(app: &AppHandle) {
    let _ = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
        .title("Wave PDF")
        .inner_size(1280.0, 860.0)
        .min_inner_size(480.0, 400.0)
        .disable_drag_drop_handler()
        .build();
}
fn any_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("main").or_else(|| app.webview_windows().into_values().next())
}
/// show the app; files go to the open window as new tabs, or wait for the new window to ask for them
fn open_files(app: &AppHandle, files: Vec<String>) {
    if let Some(w) = any_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        if !files.is_empty() {
            let _ = w.emit("files-opened", files);
        }
    } else {
        app.state::<Pending>().0.lock().unwrap().extend(files);
        let h = app.clone();
        let _ = app.run_on_main_thread(move || make_main(&h));
    }
}

// ---------------- "Wave PDF" printer ----------------
// A printer named "Wave PDF" uses Windows' own "Microsoft Print To PDF" driver with its output port set to a
// fixed file. The app waits in the tray, picks each finished print up, files it under Documents and opens it.
const PRINTER: &str = "Wave PDF";
const NO_WINDOW: u32 = 0x0800_0000;

fn local_dir() -> PathBuf {
    PathBuf::from(std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into())).join("WavePDF")
}
fn spool_file() -> PathBuf {
    local_dir().join("print").join("wave-print.pdf")
}
fn marker() -> PathBuf {
    local_dir().join("printer-on")
}
fn printer_on() -> bool {
    marker().exists()
}
fn out_dir() -> PathBuf {
    let home = PathBuf::from(std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into()));
    let docs = home.join("Documents");
    (if docs.exists() { docs } else { home }).join("Wave PDF 인쇄")
}

fn run_hidden(exe: &str, args: &[&str]) -> std::io::Result<std::process::Output> {
    let mut c = std::process::Command::new(exe);
    c.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(NO_WINDOW);
    }
    c.output()
}
fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}
/// run a PowerShell script as administrator (one Windows permission prompt) and wait for it
fn run_elevated(script: &str) -> Result<(), String> {
    let dir = local_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let ps1 = dir.join("printer-setup.ps1");
    // UTF-8 with BOM so Windows PowerShell reads non-ASCII paths correctly
    let mut body = vec![0xEF, 0xBB, 0xBF];
    body.extend_from_slice(script.as_bytes());
    std::fs::write(&ps1, body).map_err(|e| e.to_string())?;
    let inner = format!("-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{}\"", ps1.display());
    let outer = format!(
        "try {{ $p = Start-Process powershell -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList {}; exit $p.ExitCode }} catch {{ exit 1223 }}",
        ps_quote(&inner)
    );
    let out = run_hidden("powershell", &["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &outer]).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&ps1);
    match out.status.code() {
        Some(0) => Ok(()),
        Some(1223) => Err("관리자 권한 허용이 취소됐어요".into()),
        c => Err(format!("프린터 설정 실패 (코드 {:?})", c)),
    }
}
fn printer_exists() -> bool {
    run_hidden("powershell", &["-NoProfile", "-Command", &format!("if (Get-Printer -Name {} -ErrorAction SilentlyContinue) {{ exit 0 }} else {{ exit 3 }}", ps_quote(PRINTER))])
        .map(|o| o.status.success())
        .unwrap_or(false)
}
fn set_autostart(on: bool) {
    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
    if on {
        let exe = std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default();
        let _ = run_hidden("reg", &["add", key, "/v", PRINTER, "/t", "REG_SZ", "/d", &format!("\"{}\" --background", exe), "/f"]);
    } else {
        let _ = run_hidden("reg", &["delete", key, "/v", PRINTER, "/f"]);
    }
}

static WATCHING: AtomicBool = AtomicBool::new(false);
fn watch_prints(app: AppHandle) {
    if WATCHING.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let f = spool_file();
        let mut last: Option<(u64, SystemTime)> = None;
        let mut handled: Option<SystemTime> = None;
        loop {
            std::thread::sleep(Duration::from_millis(800));
            if !printer_on() {
                continue;
            }
            let now = std::fs::metadata(&f).ok().and_then(|m| Some((m.len(), m.modified().ok()?)));
            // take it once the size has stopped changing (the print job is finished)
            if let (Some(cur), Some(prev)) = (now, last) {
                if cur == prev && cur.0 > 0 && handled != Some(cur.1) {
                    let dir = out_dir();
                    let _ = std::fs::create_dir_all(&dir);
                    let mut dest = dir.join(chrono::Local::now().format("인쇄 %Y-%m-%d %H%M%S.pdf").to_string());
                    let mut i = 2;
                    while dest.exists() {
                        dest = dir.join(chrono::Local::now().format(&format!("인쇄 %Y-%m-%d %H%M%S ({}).pdf", i)).to_string());
                        i += 1;
                    }
                    let moved = std::fs::rename(&f, &dest).is_ok()
                        || (std::fs::copy(&f, &dest).is_ok() && {
                            let _ = std::fs::remove_file(&f);
                            true
                        });
                    if moved {
                        handled = Some(cur.1);
                        open_files(&app, vec![dest.display().to_string()]);
                    }
                }
            }
            last = now;
        }
    });
}

fn open_main(app: &AppHandle) {
    open_files(app, vec![]);
}
fn make_tray(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::TrayIconBuilder;
    if app.tray_by_id("wave").is_some() {
        return Ok(());
    }
    let open = MenuItem::with_id(app, "open", "Wave PDF 열기", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "종료 (다음 로그인 때 다시 대기)", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut b = TrayIconBuilder::with_id("wave").tooltip("Wave PDF — 프린터 대기 중").menu(&menu);
    if let Some(icon) = app.default_window_icon() {
        b = b.icon(icon.clone());
    }
    b.on_menu_event(|app, e| match e.id.as_ref() {
        "open" => open_main(app),
        "quit" => app.exit(0),
        _ => {}
    })
    .build(app)?;
    Ok(())
}

#[tauri::command]
fn printer_status() -> bool {
    printer_on()
}

#[tauri::command]
async fn install_printer(app: AppHandle) -> Result<(), String> {
    std::fs::create_dir_all(spool_file().parent().unwrap()).map_err(|e| e.to_string())?;
    let port = ps_quote(&spool_file().display().to_string());
    let name = ps_quote(PRINTER);
    let script = format!(
        "$ErrorActionPreference = 'Stop'\n\
         $port = {port}\n\
         if (-not (Get-PrinterPort -Name $port -ErrorAction SilentlyContinue)) {{ Add-PrinterPort -Name $port }}\n\
         if (Get-Printer -Name {name} -ErrorAction SilentlyContinue) {{ Remove-Printer -Name {name} }}\n\
         Add-Printer -Name {name} -DriverName 'Microsoft Print To PDF' -PortName $port\n"
    );
    run_elevated(&script)?;
    if !printer_exists() {
        return Err("프린터가 목록에 추가되지 않았어요".into());
    }
    std::fs::write(marker(), b"1").map_err(|e| e.to_string())?;
    set_autostart(true);
    watch_prints(app.clone());
    let h = app.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = make_tray(&h);
    });
    Ok(())
}

#[tauri::command]
async fn remove_printer(app: AppHandle) -> Result<(), String> {
    let port = ps_quote(&spool_file().display().to_string());
    let name = ps_quote(PRINTER);
    let script = format!(
        "Remove-Printer -Name {name} -ErrorAction SilentlyContinue\n\
         Start-Sleep -Milliseconds 500\n\
         Remove-PrinterPort -Name {port} -ErrorAction SilentlyContinue\n"
    );
    run_elevated(&script)?;
    let _ = std::fs::remove_file(marker());
    set_autostart(false);
    let h = app.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = h.remove_tray_by_id("wave");
    });
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let background = args.iter().any(|a| a == "--background");
    if background && !printer_on() {
        return; // started at login but the printer was removed since
    }
    let first = pdf_args(&args);
    let app = tauri::Builder::default()
        // a second launch hands its files to the running app → new tab (or opens a window if it only waits in the tray)
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if args.iter().any(|a| a == "--background") {
                return;
            }
            open_files(app, pdf_args(&args));
        }))
        .manage(Pending(Mutex::new(first)))
        .invoke_handler(tauri::generate_handler![take_opened, read_file, write_file, printer_status, install_printer, remove_printer])
        .setup(move |app| {
            let h = app.handle().clone();
            if !background {
                make_main(&h);
            }
            if printer_on() {
                let _ = make_tray(&h);
                watch_prints(h);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running Wave PDF");
    app.run(|_app, event| {
        // with the printer set up, closing the last window keeps Wave PDF waiting in the tray
        if let RunEvent::ExitRequested { code: None, api, .. } = event {
            if printer_on() {
                api.prevent_exit();
            }
        }
    });
}
