use reqwest::Url;
use serde_json::Value;
use std::collections::HashMap;

fn parse_csp(policy: &str) -> HashMap<String, Vec<String>> {
    policy
        .split(';')
        .filter_map(|part| {
            let mut tokens = part.split_whitespace();
            let directive = tokens.next()?.to_ascii_lowercase();
            Some((directive, tokens.map(str::to_owned).collect()))
        })
        .collect()
}

fn matches_host(pattern: &str, hostname: &str, port: Option<u16>) -> bool {
    let (expected_host, expected_port) = match pattern.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (pattern, None),
    };
    if !expected_host.eq_ignore_ascii_case(hostname) {
        return false;
    }
    match expected_port {
        None | Some("*") => true,
        Some(expected) => port.is_some_and(|p| p.to_string() == expected),
    }
}

fn allows_source(directives: &HashMap<String, Vec<String>>, directive: &str, target: &str) -> bool {
    let sources = directives
        .get(directive)
        .or_else(|| directives.get("default-src"))
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if sources.iter().any(|token| token == "'none'") {
        return false;
    }
    let Ok(parsed) = Url::parse(target) else {
        return false;
    };
    let scheme = format!("{}:", parsed.scheme().to_ascii_lowercase());
    for token in sources {
        if token == "'self'" {
            if target.starts_with("tauri://localhost/")
                || target == "tauri://localhost"
                || target.starts_with("http://tauri.localhost/")
                || target == "http://tauri.localhost"
            {
                return true;
            }
            continue;
        }
        if token == "*" {
            return scheme == "http:" || scheme == "https:";
        }
        if token.ends_with(':') && !token.contains("//") {
            if scheme == token.to_ascii_lowercase() {
                return true;
            }
            continue;
        }
        if let Some((allowed_scheme, host_port)) = token.split_once("://") {
            if parsed.scheme().eq_ignore_ascii_case(allowed_scheme)
                && parsed
                    .host_str()
                    .is_some_and(|host| matches_host(host_port, host, parsed.port()))
            {
                return true;
            }
        }
    }
    false
}

#[test]
fn tauri_csp_allows_minimal_local_preview_and_denies_external_sources() {
    let conf: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
    let csp = parse_csp(conf["app"]["security"]["csp"].as_str().unwrap());

    for allowed in [
        "tauri://localhost/clip.mp4",
        "data:audio/mpeg;base64,AAAA",
        "blob:tauri://localhost/media-1",
        "entra-media://localhost/api/artifacts/00000000-0000-0000-0000-000000000000",
        "http://entra-media.localhost/api/artifacts/00000000-0000-0000-0000-000000000000",
        "http://127.0.0.1:3192/api/message-files/streams/00000000-0000-0000-0000-000000000000",
        "http://localhost:3192/api/artifacts/00000000-0000-0000-0000-000000000000",
    ] {
        assert!(
            allows_source(&csp, "media-src", allowed),
            "media-src should allow {allowed}"
        );
    }
    for denied in [
        "https://evil.example.com/video.mp4",
        "http://evil.example.com/audio.mp3",
        "https://127.0.0.1:3192/api/artifacts/test",
        "file:///etc/passwd",
    ] {
        assert!(
            !allows_source(&csp, "media-src", denied),
            "media-src should deny {denied}"
        );
    }

    for allowed in [
        "blob:tauri://localhost/preview",
        "http://127.0.0.1:8080/index.html",
        "http://localhost:5173/",
    ] {
        assert!(
            allows_source(&csp, "frame-src", allowed),
            "frame-src should allow {allowed}"
        );
    }
    for denied in [
        "https://evil.example.com/",
        "http://evil.example.com/",
        "data:text/html,<script>alert(1)</script>",
        "file:///etc/passwd",
    ] {
        assert!(
            !allows_source(&csp, "frame-src", denied),
            "frame-src should deny {denied}"
        );
    }

    assert!(allows_source(&csp, "img-src", "blob:tauri://localhost/img"));
    assert!(!allows_source(&csp, "img-src", "https://tracker.example.com/a.png"));
    assert!(!allows_source(&csp, "script-src", "https://cdn.example.com/a.js"));
    assert!(!allows_source(&csp, "connect-src", "https://evil.example.com/"));
    assert_eq!(csp.get("object-src").unwrap(), &vec!["'none'".to_owned()]);
    assert_eq!(csp.get("base-uri").unwrap(), &vec!["'none'".to_owned()]);
}

#[test]
fn main_capability_grants_only_controlled_file_commands_to_main_window() {
    let main_cap: Value = serde_json::from_str(include_str!("../../capabilities/main.json")).unwrap();
    let windows = main_cap["windows"].as_array().unwrap();
    assert_eq!(windows, &vec![Value::String("main".to_owned())]);
    let perms = main_cap["permissions"].as_array().unwrap();
    let ids: Vec<&str> = perms
        .iter()
        .filter_map(|entry| {
            entry
                .as_str()
                .or_else(|| entry.get("identifier").and_then(Value::as_str))
        })
        .collect();
    assert!(ids.contains(&"allow-open-file-with-system"));
    assert!(ids.contains(&"allow-reveal-file-in-manager"));
    assert!(!ids.contains(&"opener:allow-open-path"));
    assert!(!ids.contains(&"opener:allow-reveal-item-in-dir"));
}
