use gtk::glib::{compute_checksum_for_data, shell_parse_argv, ChecksumType, KeyFile, KeyFileFlags};
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::Path,
};
use tauri::{
    utils::{config::BundleType, platform::bundle_type},
    AppHandle, Manager, Runtime,
};

const ICON: &[u8] = include_bytes!("../icons/icon.png");
// Original bundled ENTRA/Flutter icon through v1.2.1.
const LEGACY_ICON: &str = "15591f03f31313af6fd644ed0512106cc04365130b8b73244f1cfa6dddfb4400";
const ENTRY: &str = "Desktop Entry";

pub(crate) fn refresh<R: Runtime>(app: &AppHandle<R>) -> Result<(), Box<dyn std::error::Error>> {
    if bundle_type() != Some(BundleType::AppImage) {
        return Ok(());
    }
    if let Some(appimage) = std::env::var_os("APPIMAGE") {
        let path = app.path();
        migrate(
            Path::new(&appimage),
            &path.data_dir()?.join("applications"),
            &path.app_local_data_dir()?,
            LEGACY_ICON,
        )?;
    }
    Ok(())
}

fn checksum(data: &[u8]) -> String {
    compute_checksum_for_data(ChecksumType::Sha256, data)
        .expect("SHA-256 is supported by GLib")
        .to_string()
}

fn migrate(
    appimage: &Path,
    applications: &Path,
    app_data: &Path,
    legacy_hash: &str,
) -> io::Result<()> {
    let appimage = appimage.canonicalize()?;
    if !fs::symlink_metadata(applications).is_ok_and(|info| info.is_dir()) {
        return Ok(());
    }
    let icon = app_data.join(format!("launcher-icon-{}.png", &checksum(ICON)[..12]));
    let Some(icon_path) = icon.to_str() else {
        return Ok(());
    };
    for entry in fs::read_dir(applications)?.filter_map(Result::ok) {
        let path = entry.path();
        if path.extension().is_none_or(|ext| ext != "desktop") {
            continue;
        }
        let Some(contents) =
            read_file(&path, 64 * 1024).and_then(|data| String::from_utf8(data).ok())
        else {
            continue;
        };
        let key = KeyFile::new();
        if key
            .load_from_data(
                &contents,
                KeyFileFlags::KEEP_COMMENTS | KeyFileFlags::KEEP_TRANSLATIONS,
            )
            .is_err()
            || !key
                .string(ENTRY, "Type")
                .is_ok_and(|value| value == "Application")
            || !key
                .string(ENTRY, "Name")
                .is_ok_and(|value| value == "ENTRA")
        {
            continue;
        }
        let executable = key
            .string(ENTRY, "Exec")
            .ok()
            .and_then(|value| shell_parse_argv(value.as_str()).ok())
            .and_then(|args| {
                args.first()
                    .filter(|path| Path::new(path).is_absolute())
                    .and_then(|path| fs::canonicalize(path).ok())
            });
        if executable.as_ref() != Some(&appimage) {
            continue;
        }
        let Ok(old) = key.string(ENTRY, "Icon") else {
            continue;
        };
        let old = Path::new(old.as_str());
        if !old.is_absolute()
            || !read_file(old, 1024 * 1024).is_some_and(|data| checksum(&data) == legacy_hash)
        {
            continue;
        }

        fs::create_dir_all(app_data)?;
        if !read_file(&icon, 1024 * 1024).is_some_and(|data| data == ICON) {
            replace(&icon, ICON, None)?;
        }
        key.set_string(ENTRY, "Icon", icon_path);
        if read_file(&path, 64 * 1024).as_deref() == Some(contents.as_bytes()) {
            replace(
                &path,
                key.to_data().as_bytes(),
                Some(entry.metadata()?.permissions()),
            )?;
        }
    }
    Ok(())
}

fn read_file(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let info = fs::symlink_metadata(path).ok()?;
    if !info.is_file() || info.len() > limit {
        return None;
    }
    let mut bytes = Vec::with_capacity(info.len() as usize);
    File::open(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= limit).then_some(bytes)
}

fn replace(path: &Path, content: &[u8], permissions: Option<fs::Permissions>) -> io::Result<()> {
    let mut temporary =
        tempfile::NamedTempFile::new_in(path.parent().expect("launcher files have a parent"))?;
    if let Some(permissions) = permissions {
        temporary.as_file().set_permissions(permissions)?;
    }
    temporary.write_all(content)?;
    temporary.persist(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refreshes_only_the_matching_appimage_launcher_with_the_old_icon() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let applications = home.join("applications");
        let data = home.join("entra");
        fs::create_dir(&applications).unwrap();
        let appimage = home.join("ENTRA stable.AppImage");
        let old_icon = home.join("old.png");
        let custom_icon = home.join("custom.png");
        fs::write(&appimage, b"fixture").unwrap();
        fs::write(&old_icon, b"legacy icon").unwrap();
        fs::write(&custom_icon, b"custom icon").unwrap();
        let launcher = applications.join("entra.desktop");
        let expected = format!("[Desktop Entry]\nName=ENTRA\nName[zh_CN]=工作台\nType=Application\nExec=\"{}\" %U\nIcon={}\n[Desktop Action New]\nName=New\nIcon=other\n", appimage.display(), old_icon.display());
        let custom = expected.replace(old_icon.to_str().unwrap(), custom_icon.to_str().unwrap());
        let unrelated = expected.replace("Name=ENTRA", "Name=Other app");
        fs::write(&launcher, &expected).unwrap();
        fs::write(applications.join("custom.desktop"), &custom).unwrap();
        fs::write(applications.join("unrelated.desktop"), &unrelated).unwrap();
        let hash = checksum(b"legacy icon");
        migrate(&appimage, &applications, &data, &hash).unwrap();
        let updated = fs::read_to_string(&launcher).unwrap();
        let key = KeyFile::new();
        key.load_from_data(&updated, KeyFileFlags::KEEP_TRANSLATIONS)
            .unwrap();
        assert_eq!(
            fs::read(key.string(ENTRY, "Icon").unwrap().as_str()).unwrap(),
            ICON
        );
        assert!(updated.contains("Name[zh_CN]=工作台"));
        assert!(updated.contains(&format!("Exec=\"{}\" %U", appimage.display())));
        assert!(updated.contains("Icon=other"));
        assert_eq!(
            fs::read_to_string(applications.join("custom.desktop")).unwrap(),
            custom
        );
        assert_eq!(
            fs::read_to_string(applications.join("unrelated.desktop")).unwrap(),
            unrelated
        );
        migrate(&appimage, &applications, &data, &hash).unwrap();
        assert_eq!(fs::read_to_string(launcher).unwrap(), updated);
    }
}
