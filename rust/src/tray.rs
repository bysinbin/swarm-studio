use crate::agy_pty::AgyManager;

#[cfg(windows)]
pub fn run_tray_loop(local_url: String, lan_urls: Vec<String>, agy: AgyManager) {
    use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
    use tray_icon::{Icon, TrayIconBuilder};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, GetMessageW, PostQuitMessage, TranslateMessage, MSG,
    };

    // Build a crisp 32x32 hexagonal Swarm Studio icon programmatically (zero external files needed)
    let size = 32usize;
    let mut rgba = vec![0u8; size * size * 4];
    for y in 0..size {
        for x in 0..size {
            let fx = (x as f32 - 15.5) / 13.5;
            let fy = (y as f32 - 15.5) / 13.5;
            let ax = fx.abs();
            let ay = fy.abs();
            let hex = ay.max(ax * 0.866 + ay * 0.5);
            let idx = (y * size + x) * 4;
            if hex <= 1.0 {
                if hex >= 0.78 {
                    // Teal -> Violet gradient rim
                    let t = (fx + 1.0) * 0.5;
                    rgba[idx] = (45.0 + t * 94.0) as u8;
                    rgba[idx + 1] = (212.0 - t * 120.0) as u8;
                    rgba[idx + 2] = (191.0 + t * 55.0) as u8;
                    rgba[idx + 3] = 255;
                } else {
                    // Dark glass center
                    rgba[idx] = 14;
                    rgba[idx + 1] = 19;
                    rgba[idx + 2] = 32;
                    rgba[idx + 3] = 255;
                }
            }
            // Center glowing node dot
            let dist = (fx * fx + fy * fy).sqrt();
            if dist <= 0.24 {
                rgba[idx] = 56;
                rgba[idx + 1] = 189;
                rgba[idx + 2] = 248;
                rgba[idx + 3] = 255;
            }
        }
    }

    let icon = match Icon::from_rgba(rgba, size as u32, size as u32) {
        Ok(i) => i,
        Err(e) => {
            eprintln!("[swarm-studio] tray icon failed: {}", e);
            loop {
                std::thread::sleep(std::time::Duration::from_secs(60));
            }
        }
    };

    let menu = Menu::new();
    let open_item = MenuItem::new("Open Swarm Studio", true, None);
    let copy_web = MenuItem::new("Copy Web URL", true, None);
    let copy_lan = if !lan_urls.is_empty() {
        Some(MenuItem::new("Copy LAN URL", true, None))
    } else {
        None
    };
    let sign_in = MenuItem::new("Sign in to agy CLI", true, None);
    let quit_item = MenuItem::new("Quit Swarm Studio", true, None);

    let _ = menu.append(&open_item);
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&copy_web);
    if let Some(ref li) = copy_lan {
        let _ = menu.append(li);
    }
    let _ = menu.append(&sign_in);
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&quit_item);

    let _tray = TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_tooltip("Swarm Studio — Live Antigravity & agy Dashboard")
        .with_icon(icon)
        .build();

    let open_id = open_item.id().clone();
    let copy_web_id = copy_web.id().clone();
    let copy_lan_id = copy_lan.as_ref().map(|x| x.id().clone());
    let sign_in_id = sign_in.id().clone();
    let quit_id = quit_item.id().clone();

    let first_lan = lan_urls.first().cloned().unwrap_or_default();
    let rx = MenuEvent::receiver().clone();

    std::thread::spawn(move || {
        while let Ok(ev) = rx.recv() {
            if ev.id == open_id {
                open_url(&local_url);
            } else if ev.id == copy_web_id {
                copy_clipboard(&local_url);
            } else if copy_lan_id.as_ref() == Some(&ev.id) && !first_lan.is_empty() {
                copy_clipboard(&first_lan);
            } else if ev.id == sign_in_id {
                let _ = crate::agy_pty::open_login_console();
            } else if ev.id == quit_id {
                agy.stop_all();
                std::process::exit(0);
            }
        }
    });

    unsafe {
        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        PostQuitMessage(0);
    }
}

#[cfg(not(windows))]
pub fn run_tray_loop(_local_url: String, _lan_urls: Vec<String>, agy: AgyManager) {
    loop {
        std::thread::sleep(std::time::Duration::from_secs(60));
    }
    #[allow(unreachable_code)]
    agy.stop_all();
}

pub fn open_url(url: &str) {
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("cmd.exe")
            .args(["/c", "start", "", url])
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(url).spawn();
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}

fn copy_clipboard(text: &str) {
    #[cfg(windows)]
    {
        use std::io::Write;
        use std::process::Stdio;
        if let Ok(mut child) = std::process::Command::new("clip.exe")
            .stdin(Stdio::piped())
            .spawn()
        {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
        }
    }
    #[cfg(not(windows))]
    {
        let _ = text;
    }
}
