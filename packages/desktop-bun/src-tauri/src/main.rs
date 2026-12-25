#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    webview::{PermissionKind, PermissionResponse},
    Manager, RunEvent, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_opener::OpenerExt;

fn stop_host(child: &Arc<Mutex<Option<Child>>>) {
    if let Some(mut process) = child.lock().expect("UI host lock").take() {
        let _ = process.kill();
        let _ = process.wait();
    }
}

#[cfg(target_os = "macos")]
fn resolve_macos_path() -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut push_unique = |entry: &str| {
        if !entry.is_empty() && !parts.iter().any(|existing| existing == entry) {
            parts.push(entry.to_owned());
        }
    };
    if let Ok(current) = std::env::var("PATH") {
        for entry in current.split(':') {
            push_unique(entry);
        }
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_owned());
    if let Ok(output) = Command::new(&shell)
        .args(["-lc", "printf '%s' \"$PATH\""])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
    {
        if output.status.success() {
            if let Ok(shell_path) = String::from_utf8(output.stdout) {
                for entry in shell_path.split(':') {
                    push_unique(entry);
                }
            }
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        for rel in [".local/bin", ".bun/bin", ".cargo/bin"] {
            push_unique(&format!("{home}/{rel}"));
        }
    }
    for entry in [
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ] {
        push_unique(entry);
    }
    parts.join(":")
}

/// WebKit runs the navigation handler for iframes too, so loopback pages must
/// pass for the browser pane to frame them. The pane's sandbox forbids top
/// navigation, and the app never navigates its own window to another origin.
fn is_loopback_http(url: &tauri::Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    match host.parse::<std::net::IpAddr>() {
        Ok(ip) => ip.is_loopback(),
        Err(_) => host == "localhost" || host.ends_with(".localhost"),
    }
}

/// WebKit also asks before loading an iframe. HTML previews use `data:text/html`
/// and interactive blocks use `srcdoc`.
fn is_embedded_document(url: &tauri::Url) -> bool {
    match url.scheme() {
        "about" => matches!(url.path(), "srcdoc" | "blank"),
        "data" => url
            .path()
            .split([';', ','])
            .next()
            .is_some_and(|mime| mime.eq_ignore_ascii_case("text/html")),
        _ => false,
    }
}

fn capture_permission(
    kind: PermissionKind,
    page: Option<&tauri::Url>,
    ui_origin: &tauri::Url,
) -> PermissionResponse {
    match kind {
        PermissionKind::Microphone
            if page.is_some_and(|url| url.origin() == ui_origin.origin()) =>
        {
            PermissionResponse::Allow
        }
        PermissionKind::Microphone | PermissionKind::Camera | PermissionKind::DisplayCapture => {
            PermissionResponse::Deny
        }
        _ => PermissionResponse::Default,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        capture_permission, is_embedded_document, is_loopback_http, PermissionKind,
        PermissionResponse,
    };

    #[test]
    fn allows_only_embedded_html_documents() {
        for url in [
            "about:srcdoc",
            "about:srcdoc#section",
            "about:blank",
            "data:text/html;charset=utf-8,%3Cp%3E",
            "data:text/html,%3Cp%3E",
        ] {
            assert!(is_embedded_document(&url.parse().unwrap()), "{url}");
        }
        for url in [
            "about:config",
            "data:,text",
            "data:text/html-other,x",
            "data:image/svg+xml,%3Csvg%3E",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://example.com/",
        ] {
            assert!(!is_embedded_document(&url.parse().unwrap()), "{url}");
        }
    }

    #[test]
    fn grants_only_microphone_capture_on_the_ui_origin() {
        let ui = "http://127.0.0.1:6769/".parse().unwrap();
        let page = "http://127.0.0.1:6769/settings".parse().unwrap();
        let other = "http://127.0.0.1:6770/".parse().unwrap();
        assert!(matches!(
            capture_permission(PermissionKind::Microphone, Some(&page), &ui),
            PermissionResponse::Allow
        ));
        assert!(matches!(
            capture_permission(PermissionKind::Microphone, Some(&other), &ui),
            PermissionResponse::Deny
        ));
        assert!(matches!(
            capture_permission(PermissionKind::Microphone, None, &ui),
            PermissionResponse::Deny
        ));
        for kind in [PermissionKind::Camera, PermissionKind::DisplayCapture] {
            assert!(matches!(
                capture_permission(kind, Some(&page), &ui),
                PermissionResponse::Deny
            ));
        }
    }

    fn check(url: &str) -> bool {
        is_loopback_http(&url.parse().expect("valid url"))
    }

    #[test]
    fn loopback_only() {
        for url in [
            "http://localhost:5173/",
            "https://LOCALHOST/",
            "http://app.localhost:3000/",
            "http://127.0.0.1:8080/",
            "http://127.9.9.9/",
            "http://[::1]:3000/",
        ] {
            assert!(check(url), "{url}");
        }
        for url in [
            "https://example.com/",
            "http://localhost.example.com/",
            "http://192.168.1.10:3000/",
            "file:///etc/passwd",
            "ws://localhost:3000/",
        ] {
            assert!(!check(url), "{url}");
        }
    }
}

fn main() {
    if std::env::args().any(|arg| arg == "--version") {
        println!("Paseo Bun Desktop {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    #[cfg(target_os = "linux")]
    {
        glib::set_prgname(Some("sh.paseo.bun"));
        glib::set_application_name("Paseo Bun");
    }
    let child: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));
    let setup_child = child.clone();
    let exit_child = child.clone();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .setup(move |app| {
            let result: Result<(), Box<dyn std::error::Error>> = (|| {
                let executable = std::env::current_exe()?;
                let engine_directory = executable
                    .parent()
                    .ok_or("Missing installation directory")?;
                #[cfg(target_os = "macos")]
                let engine_directory = engine_directory.join("../Resources/runtime");
                let engine =
                    engine_directory.join(format!("paseo-bun{}", std::env::consts::EXE_SUFFIX));
                let mut command = Command::new(engine);
                command
                    .arg("ui-host")
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::inherit());
                #[cfg(target_os = "macos")]
                {
                    command.env("PATH", resolve_macos_path());
                }
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    command.creation_flags(0x08000000);
                }
                #[cfg(target_os = "linux")]
                {
                    use std::os::unix::process::CommandExt;
                    let parent = std::process::id() as libc::pid_t;
                    // An abruptly terminated window must not leave its UI host running.
                    unsafe {
                        command.pre_exec(move || {
                            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                                return Err(std::io::Error::last_os_error());
                            }
                            if libc::getppid() != parent {
                                return Err(std::io::Error::other("Desktop parent exited"));
                            }
                            Ok(())
                        });
                    }
                }
                let mut process = command.spawn()?;
                let output = process.stdout.take().ok_or("Missing UI host output")?;
                *setup_child.lock().expect("UI host lock") = Some(process);
                let (sender, receiver) = std::sync::mpsc::channel();
                std::thread::spawn(move || {
                    let mut ready = false;
                    for line in BufReader::new(output).lines().map_while(Result::ok) {
                        if ready || !line.contains("paseo-ui-ready") {
                            continue;
                        }
                        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) {
                            if value["type"] == "paseo-ui-ready" {
                                if let Some(url) = value["url"].as_str() {
                                    let _ = sender.send(url.to_owned());
                                    ready = true;
                                }
                            }
                        }
                    }
                });
                let address = receiver.recv_timeout(Duration::from_secs(100))?;
                let url: tauri::Url = address.parse()?;
                if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") {
                    return Err("UI host returned an invalid local address".into());
                }
                let allowed_origin = url.origin();
                let capture_origin = url.clone();
                let opener = app.handle().clone();
                let popup_opener = opener.clone();
                WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                    .title("Paseo Bun — AOT + Elysia + Tauri v2")
                    .inner_size(1280.0, 860.0)
                    .min_inner_size(900.0, 600.0)
                    .on_navigation(move |target| {
                        if target.origin() == allowed_origin
                            || is_loopback_http(target)
                            || is_embedded_document(target)
                        {
                            return true;
                        }
                        if matches!(target.scheme(), "https" | "http") {
                            let _ = opener.opener().open_url(target.as_str(), None::<String>);
                        }
                        false
                    })
                    .on_permission_request(move |webview, kind| {
                        capture_permission(kind, webview.url().ok().as_ref(), &capture_origin)
                    })
                    .on_new_window(move |target, _| {
                        if matches!(target.scheme(), "https" | "http") {
                            if let Err(error) = popup_opener
                                .opener()
                                .open_url(target.as_str(), None::<String>)
                            {
                                eprintln!("Could not open external link: {error}");
                            }
                        }
                        tauri::webview::NewWindowResponse::Deny
                    })
                    .build()?;
                Ok(())
            })();
            if let Err(error) = result {
                stop_host(&setup_child);
                eprintln!("Paseo desktop startup failed: {error}");
                app.handle().exit(1);
            }
            Ok(())
        })
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(move |_, event| {
            if matches!(event, RunEvent::Exit) {
                stop_host(&exit_child);
            }
        }),
        Err(error) => {
            stop_host(&child);
            eprintln!("Paseo desktop startup failed: {error}");
            std::process::exit(1);
        }
    }
}
