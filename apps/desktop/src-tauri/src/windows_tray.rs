use std::sync::{
    atomic::{AtomicBool, Ordering},
    OnceLock,
};

static AVAILABLE: AtomicBool = AtomicBool::new(false);

pub fn available() -> bool {
    AVAILABLE.load(Ordering::Acquire)
}
use tauri::{AppHandle, Manager};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
        UI::{Shell::*, WindowsAndMessaging::*},
    },
};

const CALLBACK: u32 = WM_APP + 391;
static APP: OnceLock<AppHandle> = OnceLock::new();
static TASKBAR_CREATED: OnceLock<u32> = OnceLock::new();

fn icon(hwnd: HWND) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: 1,
        ..Default::default()
    }
}

fn label(buffer: &mut [u16], text: &str) {
    for (slot, unit) in buffer.iter_mut().zip(text.encode_utf16()) {
        *slot = unit;
    }
}

// The window owns the icon and the callback. All shell operations run on its UI thread.
unsafe fn add(hwnd: HWND) -> bool {
    let mut data = icon(hwnd);
    data.uCallbackMessage = CALLBACK;
    data.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    data.hIcon = SendMessageW(hwnd, WM_GETICON, ICON_SMALL as usize, 0) as HICON;
    if data.hIcon.is_null() {
        data.hIcon = LoadIconW(std::ptr::null_mut(), IDI_APPLICATION);
    }
    label(&mut data.szTip, "ENTRA");
    let added = Shell_NotifyIconW(NIM_ADD, &data) != 0;
    AVAILABLE.store(added, Ordering::Release);
    added
}

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let hwnd = app.get_webview_window("main").unwrap().hwnd()?.0;
    let _ = APP.set(app.clone());
    unsafe {
        let _ = TASKBAR_CREATED.set(RegisterWindowMessageW(w!("TaskbarCreated")));
        if SetWindowSubclass(hwnd, Some(handle), 1, 0) != 0 {
            add(hwnd);
        }
    }
    Ok(())
}

unsafe extern "system" fn handle(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    _: usize,
    _: usize,
) -> LRESULT {
    if msg != 0 && TASKBAR_CREATED.get() == Some(&msg) {
        if !add(hwnd) {
            ShowWindow(hwnd, SW_SHOW);
        }
    } else if msg == WM_NCDESTROY {
        Shell_NotifyIconW(NIM_DELETE, &icon(hwnd));
        RemoveWindowSubclass(hwnd, Some(handle), 1);
    } else if msg == CALLBACK && wp == 1 {
        let action = match lp as u32 {
            WM_LBUTTONUP | NIN_BALLOONUSERCLICK => 1,
            WM_RBUTTONUP => {
                let menu = CreatePopupMenu();
                if menu.is_null() {
                    return 0;
                }
                AppendMenuW(menu, MF_STRING, 1, w!("打开 ENTRA"));
                AppendMenuW(menu, MF_STRING, 2, w!("退出 ENTRA"));
                let mut point = POINT::default();
                GetCursorPos(&mut point);
                SetForegroundWindow(hwnd);
                let choice = TrackPopupMenu(
                    menu,
                    TPM_RETURNCMD | TPM_RIGHTBUTTON,
                    point.x,
                    point.y,
                    0,
                    hwnd,
                    std::ptr::null(),
                );
                DestroyMenu(menu);
                PostMessageW(hwnd, WM_NULL, 0, 0);
                choice
            }
            _ => 0,
        };
        if action != 0 {
            ShowWindow(hwnd, SW_RESTORE);
            SetForegroundWindow(hwnd);
            if action == 2 {
                if let Some(app) = APP.get() {
                    super::quit_desktop(app);
                }
            }
        }
        return 0;
    }
    DefSubclassProc(hwnd, msg, wp, lp)
}

pub fn notify(message: &'static str) {
    let Some(app) = APP.get() else { return };
    let _ = app.run_on_main_thread(move || {
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        let Ok(hwnd) = window.hwnd() else { return };
        unsafe {
            if GetForegroundWindow() == hwnd.0 {
                return;
            }
            let mut data = icon(hwnd.0);
            data.uFlags = NIF_INFO;
            data.dwInfoFlags = NIIF_INFO;
            label(&mut data.szInfoTitle, "ENTRA");
            label(&mut data.szInfo, message);
            Shell_NotifyIconW(NIM_MODIFY, &data);
        }
    });
}
