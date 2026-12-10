use gtk::glib::{compute_checksum_for_data, shell_parse_argv, ChecksumType, KeyFile, KeyFileFlags};
use semver::Version;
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
        let Ok(old) = key.string(ENTRY, "Icon") else {
            continue;
        };
        let old = Path::new(old.as_str());
        if !old.is_absolute()
            || !read_file(old, 1024 * 1024).is_some_and(|data| checksum(&data) == legacy_hash)
        {
            continue;
        }
        let Ok(exec) = key.string(ENTRY, "Exec") else {
            continue;
        };
        let Ok(arguments) = shell_parse_argv(exec.as_str()) else {
            continue;
        };
        let Some(executable) = arguments.first().map(Path::new).filter(|p| p.is_absolute()) else {
            continue;
        };
        if !executable.canonicalize().is_ok_and(|path| path == appimage)
            && retarget_obsolete_release(&key, exec.as_str(), executable, &appimage).is_none()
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

fn release_version(path: &Path) -> Option<Version> {
    path.file_name()?
        .to_str()?
        .strip_prefix("ENTRA_")?
        .strip_suffix("_amd64.AppImage")?
        .parse()
        .ok()
}

fn retarget_obsolete_release(key: &KeyFile, exec: &str, old: &Path, current: &Path) -> Option<()> {
    // An existing target may be a deliberately retained older installation.
    if !matches!(old.symlink_metadata(), Err(error) if error.kind() == io::ErrorKind::NotFound)
        || release_version(old)? >= release_version(current)?
    {
        return None;
    }
    let replacement = old.with_file_name(current.file_name()?);
    if replacement.canonicalize().ok()? != current {
        return None;
    }
    key.set_string(ENTRY, "Exec", &retarget_command(exec, old, &replacement)?);
    if key
        .string(ENTRY, "TryExec")
        .is_ok_and(|path| Path::new(path.as_str()) == old)
    {
        key.set_string(ENTRY, "TryExec", replacement.to_str()?);
    }
    for group in key
        .groups()
        .iter()
        .filter(|group| group.starts_with("Desktop Action "))
    {
        if let Ok(action) = key.string(group.as_str(), "Exec") {
            if let Some(updated) = retarget_command(action.as_str(), old, &replacement) {
                key.set_string(group.as_str(), "Exec", &updated);
            }
        }
    }
    Some(())
}

fn retarget_command(command: &str, old: &Path, replacement: &Path) -> Option<String> {
    let arguments = shell_parse_argv(command).ok()?;
    let (program, options) = arguments.split_first()?;
    if Path::new(program) != old {
        return None;
    }
    let old_name = old.file_name()?.to_str()?;
    let replacement_name = replacement.file_name()?.to_str()?;
    // Replace only the filename and preserve the original quoting and field codes.
    command.match_indices(old_name).find_map(|(start, _)| {
        let updated = format!(
            "{}{replacement_name}{}",
            &command[..start],
            &command[start + old_name.len()..]
        );
        let arguments = shell_parse_argv(&updated).ok()?;
        let (program, updated_options) = arguments.split_first()?;
        (Path::new(program) == replacement && updated_options == options).then_some(updated)
    })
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

    #[test]
    fn upgrades_a_stale_versioned_launcher_in_place() {
        let temp = tempfile::tempdir().unwrap();
        let applications = temp.path().join("applications");
        let installation = temp.path().join("My AppImages");
        let data = temp.path().join("entra");
        fs::create_dir(&applications).unwrap();
        fs::create_dir(&installation).unwrap();
        let old = installation.join("ENTRA_1.2.1_amd64.AppImage");
        let current = installation.join("ENTRA_1.3.3_amd64.AppImage");
        let icon = temp.path().join("old.png");
        fs::write(&current, b"new AppImage").unwrap();
        fs::write(&icon, b"legacy icon").unwrap();
        let launcher = applications.join("entra.desktop");
        let entry = format!(
            "[Desktop Entry]\nName=ENTRA\nType=Application\nStartupWMClass=ENTRA\nExec=\"{old}\" --tag \"keep spaces\" %U\nTryExec={old}\nIcon={icon}\nActions=New;Custom;\n[Desktop Action New]\nName=New\nExec=\"{old}\" --new %U\n[Desktop Action Custom]\nName=Custom\nExec=notify-send \"{old}\"\n",
            old = old.display(),
            icon = icon.display()
        );
        fs::write(&launcher, &entry).unwrap();
        let retained = installation.join("ENTRA_1.2.0_amd64.AppImage");
        fs::write(&retained, b"intentionally retained AppImage").unwrap();
        let other_install = temp.path().join("Elsewhere/ENTRA_1.2.1_amd64.AppImage");
        for (name, target) in [
            ("retained.desktop", retained),
            ("other.desktop", other_install),
        ] {
            fs::write(
                applications.join(name),
                entry.replace(old.to_str().unwrap(), target.to_str().unwrap()),
            )
            .unwrap();
        }

        let hash = checksum(b"legacy icon");
        migrate(&current, &applications, &data, &hash).unwrap();
        let updated = fs::read_to_string(&launcher).unwrap();
        let key = KeyFile::new();
        key.load_from_data(&updated, KeyFileFlags::NONE).unwrap();
        assert_eq!(
            fs::read(key.string(ENTRY, "Icon").unwrap().as_str()).unwrap(),
            ICON
        );
        assert_eq!(
            key.string(ENTRY, "TryExec").unwrap(),
            current.to_str().unwrap()
        );
        assert!(updated.contains(&format!(
            "Exec=\"{}\" --tag \"keep spaces\" %U",
            current.display()
        )));
        assert!(updated.contains(&format!("Exec=\"{}\" --new %U", current.display())));
        assert!(updated.contains(&format!("Exec=notify-send \"{}\"", old.display())));
        assert!(updated.contains("StartupWMClass=ENTRA"));
        for (name, target) in [
            ("retained.desktop", "My AppImages/ENTRA_1.2.0"),
            ("other.desktop", "Elsewhere/ENTRA_1.2.1"),
        ] {
            let file = fs::read_to_string(applications.join(name)).unwrap();
            assert!(file.contains(target));
            assert!(file.contains(&format!("Icon={}", icon.display())));
        }
        migrate(&current, &applications, &data, &hash).unwrap();
        assert_eq!(fs::read_to_string(launcher).unwrap(), updated);
    }
}
