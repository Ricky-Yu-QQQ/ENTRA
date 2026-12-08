//! Private stdin driver for a disposable test bundle. No webview IPC permissions or network listener.
use base64::{engine::general_purpose::STANDARD, Engine};
use block2::RcBlock;
use objc2::{runtime::AnyObject, MainThreadMarker};
use objc2_app_kit::{
    NSApplication, NSBitmapImageFileType, NSBitmapImageRep, NSEvent, NSEventModifierFlags,
    NSEventType, NSImage, NSSavePanel, NSView, NSWindow,
};
use objc2_foundation::{NSDictionary, NSError, NSPoint, NSProcessInfo, NSString};
use objc2_web_kit::WKWebView;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{self, BufRead};
use std::path::Path;
use tauri::utils::config::AppDirectoriesOverride;
use tauri::{AppHandle, Context, Manager, Wry};

pub(crate) fn isolated_context(mut context: Context<Wry>) -> Context<Wry> {
    assert_eq!(
        context.config().identifier,
        "dev.entra.desktop.native-tests"
    );
    assert_eq!(
        std::env::var("ENTRA_NATIVE_UI_TESTS").as_deref(),
        Ok("1"),
        "Run the native test bundle through its test harness"
    );
    assert!(matches!(&context.config().app.app_directories_override,
        Some(AppDirectoriesOverride::Root(path)) if path == Path::new("app-data")
    ));
    context.config_mut().app.windows[0].incognito = true;
    context
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Action {
    Evaluate {
        expression: String,
    },
    Mouse {
        x: f64,
        y: f64,
        down: bool,
    },
    Key {
        characters: String,
        code: u16,
        #[serde(default)]
        command: bool,
        #[serde(default)]
        shift: bool,
    },
    Close,
    NativeDialog,
    CancelFilePanel,
    FocusWindow,
    Screenshot,
}

pub(crate) fn start(app: AppHandle) {
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            let Ok(Request { id, action }) = serde_json::from_str(&line) else {
                continue;
            };
            let Some(window) = app.get_webview_window("main") else {
                respond(id, Err("The main window has closed".into()));
                continue;
            };
            if let Err(error) = window.with_webview(move |native| {
                // with_webview runs on the main thread and holds these objects for the callback.
                let view = unsafe { &*native.inner().cast::<WKWebView>() };
                let window = unsafe { &*native.ns_window().cast::<NSWindow>() };
                match action {
                    Action::Evaluate { expression } => evaluate(id, view, &expression),
                    Action::Screenshot => screenshot(id, view),
                    Action::NativeDialog => respond(id, Ok(json!(dialog_window(window).is_some()))),
                    Action::CancelFilePanel => {
                        respond(id, cancel_file_panel(window).map(|()| Value::Null));
                    }
                    Action::FocusWindow => respond(id, focus_window(window).map(Value::Bool)),
                    Action::Close => {
                        respond(id, Ok(Value::Null));
                        window.performClose(None);
                    }
                    _ => respond(id, send_input(action, view, window).map(Value::Bool)),
                }
            }) {
                respond(id, Err(error.to_string()));
            }
        }
    });
}

fn respond(id: u64, result: Result<Value, String>) {
    let message = match result {
        Ok(value) => json!({ "id": id, "value": value }),
        Err(error) => json!({ "id": id, "error": error }),
    };
    println!("ENTRA_NATIVE_UI {message}");
}

fn evaluate(id: u64, view: &WKWebView, expression: &str) {
    let script = NSString::from_str(&format!("JSON.stringify(({expression}) ?? null)"));
    let callback = RcBlock::new(move |value: *mut AnyObject, error: *mut NSError| {
        let result = if let Some(error) = unsafe { error.as_ref() } {
            Err(error.localizedDescription().to_string())
        } else if let Some(value) = unsafe { value.cast::<NSString>().as_ref() } {
            serde_json::from_str(&value.to_string()).map_err(|error| error.to_string())
        } else {
            Err("WebKit did not return a JSON value".into())
        };
        respond(id, result);
    });
    // JSON.stringify returns NSString on success. WebKit copies the completion block.
    unsafe { view.evaluateJavaScript_completionHandler(&script, Some(&callback)) };
}

fn screenshot(id: u64, view: &WKWebView) {
    let callback = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
        let result = unsafe { image.as_ref() }
            .and_then(NSImage::TIFFRepresentation)
            .and_then(|data| NSBitmapImageRep::imageRepWithData(&data))
            .and_then(|rep| unsafe {
                rep.representationUsingType_properties(
                    NSBitmapImageFileType::PNG,
                    &NSDictionary::new(),
                )
            })
            .map(|png| Value::String(STANDARD.encode(png.to_vec())))
            .ok_or_else(|| {
                unsafe { error.as_ref() }
                    .map(|error| error.localizedDescription().to_string())
                    .unwrap_or_else(|| "WebKit did not return an image".into())
            });
        respond(id, result);
    });
    // WebKit copies the completion block and calls it back on the main thread.
    unsafe { view.takeSnapshotWithConfiguration_completionHandler(None, &callback) };
}

fn focus_window(window: &NSWindow) -> Result<bool, String> {
    let main_thread = MainThreadMarker::new().ok_or("AppKit must run on the main thread")?;
    let app = NSApplication::sharedApplication(main_thread);
    if !app.isActive() {
        // AppKit routes shortcuts and text through the active application.
        #[allow(deprecated)]
        app.activateIgnoringOtherApps(true);
    }
    if dialog_window(window).is_some() {
        return Ok(false);
    }
    if !window.isKeyWindow() {
        window.makeKeyAndOrderFront(None);
    }
    Ok(mouse_window_ready(&app, window))
}

fn mouse_window_ready(app: &NSApplication, window: &NSWindow) -> bool {
    app.isActive() && window.isKeyWindow() && window.isVisible() && dialog_window(window).is_none()
}

fn send_input(action: Action, view: &WKWebView, window: &NSWindow) -> Result<bool, String> {
    let main_thread = MainThreadMarker::new().ok_or("AppKit must run on the main thread")?;
    let app = NSApplication::sharedApplication(main_thread);
    let timestamp = NSProcessInfo::processInfo().systemUptime();
    match action {
        Action::Mouse { x, y, down } => {
            // Wry ignores the first mouse-down on an inactive window. Report the
            // skipped dispatch so the harness can reacquire the target safely.
            if down && !mouse_window_ready(&app, window) {
                return Ok(false);
            }
            let y = if view.isFlipped() {
                y
            } else {
                view.bounds().size.height - y
            };
            let point = NSPoint::new(x, y);
            let location = view.convertPoint_toView(point, None);
            let webview: &NSView = view;
            let hit = window
                .contentView()
                .and_then(|content| {
                    // The window and content view keep the ancestor alive during the hit test.
                    let container = unsafe { content.superview() };
                    content.hitTest(view.convertPoint_toView(point, container.as_deref()))
                })
                .filter(|target| {
                    target.isDescendantOf(webview) || std::ptr::eq(target.as_ref(), webview)
                });
            if down && hit.is_none() {
                return Ok(false);
            }
            let kind = if down {
                NSEventType::LeftMouseDown
            } else {
                NSEventType::LeftMouseUp
            };
            let pressure = if down { 1.0 } else { 0.0 };
            let event = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
                kind, location, NSEventModifierFlags::empty(), timestamp, window.windowNumber(), None, 0, 1, pressure,
            ).ok_or("Could not create AppKit mouse event")?;
            // Deliver to the actual AppKit hit view without NSWindow's global
            // pressed-button tracking, which expects a hardware event sequence.
            let responder = hit.as_deref().unwrap_or(webview);
            if down {
                responder.mouseDown(&event);
            } else {
                responder.mouseUp(&event);
            }
        }
        Action::Key {
            characters,
            code,
            command,
            shift,
        } => {
            let quitting = command && !shift && code == 12 && characters == "q";
            let modal = dialog_window(window);
            let number = modal.as_deref().unwrap_or(window).windowNumber();
            let characters = NSString::from_str(&characters);
            let mut flags = NSEventModifierFlags::empty();
            flags.set(NSEventModifierFlags::Command, command);
            flags.set(NSEventModifierFlags::Shift, shift);
            for kind in [NSEventType::KeyDown, NSEventType::KeyUp] {
                let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
                    kind, NSPoint::new(0.0, 0.0), flags, timestamp, number, None, &characters, &characters, false, code,
                ).ok_or("Could not create AppKit key event")?;
                if quitting {
                    // Route the shortcut through the AppKit menu in this dispatch.
                    app.sendEvent(&event);
                } else {
                    app.postEvent_atStart(&event, false);
                }
            }
        }
        _ => unreachable!(),
    }
    Ok(true)
}

fn dialog_window(window: &NSWindow) -> Option<objc2::rc::Retained<NSWindow>> {
    let main_thread = MainThreadMarker::new()?;
    let app = NSApplication::sharedApplication(main_thread);
    window.attachedSheet().or_else(|| app.modalWindow())
}

fn cancel_file_panel(window: &NSWindow) -> Result<(), String> {
    let panel = dialog_window(window)
        .and_then(|dialog| dialog.downcast::<NSSavePanel>().ok())
        .ok_or("No AppKit file panel is open")?;
    // Use the standard Cancel button's action on the actual AppKit panel.
    unsafe { panel.cancel(None) };
    Ok(())
}
