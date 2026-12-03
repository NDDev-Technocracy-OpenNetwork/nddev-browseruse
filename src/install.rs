//! Local registration of the native messaging host for one Chrome profile root.
//!
//! Installing writes two owner-only files, Chrome's host manifest and the host's executor
//! configuration, and on Windows the user's registry value that names the manifest. Loading
//! the unpacked extension into a browser remains the owner's explicit action.

use crate::{IoError, NATIVE_HOST, host::Config, runtime};
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::{
    io::Write,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Browser {
    Chrome,
    ChromeBeta,
    ChromeDev,
    ChromeCanary,
    ChromeForTesting,
    Chromium,
    Edge,
    EdgeBeta,
    EdgeDev,
    Brave,
}

impl Browser {
    /// Every browser `install --browser` names. Vivaldi and Opera are left out: stable Vivaldi
    /// gives extensions no tab groups, and Opera turns them into its own tab islands.
    pub const NAMES: [&str; 10] = [
        "chrome",
        "chrome-beta",
        "chrome-dev",
        "chrome-canary",
        "chrome-for-testing",
        "chromium",
        "edge",
        "edge-beta",
        "edge-dev",
        "brave",
    ];

    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "chrome" => Some(Self::Chrome),
            "chrome-beta" => Some(Self::ChromeBeta),
            "chrome-dev" => Some(Self::ChromeDev),
            "chrome-canary" => Some(Self::ChromeCanary),
            "chrome-for-testing" => Some(Self::ChromeForTesting),
            "chromium" => Some(Self::Chromium),
            "edge" => Some(Self::Edge),
            "edge-beta" => Some(Self::EdgeBeta),
            "edge-dev" => Some(Self::EdgeDev),
            "brave" => Some(Self::Brave),
            _ => None,
        }
    }

    /// The browser's default user data directory, relative to the platform's base.
    #[cfg(all(unix, not(target_os = "macos")))]
    fn profile_root(self) -> &'static str {
        match self {
            Self::Chrome => "google-chrome",
            Self::ChromeBeta => "google-chrome-beta",
            Self::ChromeDev => "google-chrome-unstable",
            Self::ChromeCanary => "google-chrome-canary",
            Self::ChromeForTesting => "google-chrome-for-testing",
            Self::Chromium => "chromium",
            Self::Edge => "microsoft-edge",
            Self::EdgeBeta => "microsoft-edge-beta",
            Self::EdgeDev => "microsoft-edge-dev",
            Self::Brave => "BraveSoftware/Brave-Browser",
        }
    }

    #[cfg(target_os = "macos")]
    fn profile_root(self) -> &'static str {
        match self {
            Self::Chrome => "Google/Chrome",
            Self::ChromeBeta => "Google/Chrome Beta",
            Self::ChromeDev => "Google/Chrome Dev",
            Self::ChromeCanary => "Google/Chrome Canary",
            Self::ChromeForTesting => "Google/Chrome for Testing",
            Self::Chromium => "Chromium",
            Self::Edge => "Microsoft Edge",
            Self::EdgeBeta => "Microsoft Edge Beta",
            Self::EdgeDev => "Microsoft Edge Dev",
            Self::Brave => "BraveSoftware/Brave-Browser",
        }
    }

    /// The user registry key under which the browser looks up native messaging hosts on
    /// Windows. It follows the build's branding: every Google Chrome channel reads the Google
    /// Chrome key, unbranded builds, Chromium and Chrome for Testing, read the Chromium key, and
    /// every Edge channel reads Edge's.
    #[cfg(windows)]
    fn registry_key(self) -> String {
        let product = match self {
            Self::Chrome | Self::ChromeBeta | Self::ChromeDev | Self::ChromeCanary => {
                r"Google\Chrome"
            }
            Self::ChromeForTesting | Self::Chromium => "Chromium",
            Self::Edge | Self::EdgeBeta | Self::EdgeDev => r"Microsoft\Edge",
            Self::Brave => r"BraveSoftware\Brave-Browser",
        };
        format!(r"Software\{product}\NativeMessagingHosts\{NATIVE_HOST}")
    }
}

/// Where Chrome looks up user-level hosts: `<user data dir>/NativeMessagingHosts`.
#[cfg(unix)]
pub fn host_directory(browser: Browser) -> Result<PathBuf, IoError> {
    Ok(user_data_base()?
        .join(browser.profile_root())
        .join("NativeMessagingHosts"))
}

/// Windows browsers find the manifest through the registry, so one manifest beside the host
/// configuration serves every browser.
#[cfg(windows)]
pub fn host_directory(_browser: Browser) -> Result<PathBuf, IoError> {
    Ok(config_home()?.join("nds-browser-use"))
}

/// Points the browser's registry value at the installed manifest.
#[cfg(windows)]
pub fn register(browser: Browser, manifest: &Path) -> Result<(), IoError> {
    let manifest = manifest.to_str().ok_or(IoError::InvalidConfiguration)?;
    windows_registry::CURRENT_USER
        .create(browser.registry_key())
        .and_then(|key| key.set_string("", manifest))
        .map_err(|_| IoError::Unavailable)
}

/// Linux keeps browser user data under the XDG configuration home.
#[cfg(all(unix, not(target_os = "macos")))]
fn user_data_base() -> Result<PathBuf, IoError> {
    config_home()
}

/// macOS keeps browser user data under `~/Library/Application Support`.
#[cfg(target_os = "macos")]
fn user_data_base() -> Result<PathBuf, IoError> {
    let home = PathBuf::from(std::env::var_os("HOME").ok_or(IoError::Unavailable)?);
    if !home.is_absolute() {
        return Err(IoError::InvalidConfiguration);
    }
    Ok(home.join("Library").join("Application Support"))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct HostConfig {
    bun: PathBuf,
    executor: PathBuf,
}

const HOST_CONFIG_LIMIT: u64 = 65_536;

/// Reads and validates a `host.json` file without falling back to defaults.
pub(crate) fn read_host_config(path: &Path) -> Result<(PathBuf, PathBuf), IoError> {
    let metadata = std::fs::metadata(path).map_err(|_| IoError::Unavailable)?;
    if !metadata.is_file() || metadata.len() > HOST_CONFIG_LIMIT {
        return Err(IoError::InvalidConfiguration);
    }
    let bytes = std::fs::read(path).map_err(|_| IoError::Unavailable)?;
    if bytes.len() as u64 > HOST_CONFIG_LIMIT {
        return Err(IoError::InvalidConfiguration);
    }
    let config: HostConfig =
        serde_json::from_slice(&bytes).map_err(|_| IoError::InvalidConfiguration)?;
    if !config.bun.is_absolute() || !config.executor.is_absolute() {
        return Err(IoError::InvalidConfiguration);
    }
    Ok((config.bun, config.executor))
}

#[derive(Serialize)]
struct HostManifest<'a> {
    name: &'a str,
    description: &'a str,
    path: &'a Path,
    r#type: &'a str,
    allowed_origins: Vec<String>,
}

pub struct Installation {
    pub manifest: PathBuf,
    pub config: PathBuf,
    pub extension_ids: Vec<String>,
}

pub fn install(
    host: &Path,
    directory: &Path,
    bun: &Path,
    executor: &Path,
) -> Result<Installation, IoError> {
    install_with_options(host, directory, bun, executor, &Default::default(), &[])
}

/// Validates the complete request before changing operator values or browser registration.
pub fn install_with_options(
    host: &Path,
    directory: &Path,
    bun: &Path,
    executor: &Path,
    values: &crate::configuration::NativeOverrides,
    additional_ids: &[String],
) -> Result<Installation, IoError> {
    for path in [host, directory, bun, executor] {
        if !path.is_absolute() {
            return Err(IoError::InvalidConfiguration);
        }
    }
    if !host.is_file() || !bun.is_file() || !executor.is_file() {
        return Err(IoError::Unavailable);
    }
    let (extension_ids, admission) = crate::configuration::admission(additional_ids)?;
    let manifest = HostManifest {
        name: NATIVE_HOST,
        description: "nddev-browseruse local host",
        path: host,
        r#type: "stdio",
        allowed_origins: extension_ids
            .iter()
            .map(|id| format!("chrome-extension://{id}/"))
            .collect(),
    };
    let config_path = config_path()?;
    let parent = config_path.parent().ok_or(IoError::InvalidConfiguration)?;
    std::fs::create_dir_all(config_home()?).map_err(|_| IoError::Unavailable)?;
    runtime::private_directory(parent)?;
    crate::configuration::configure(values)?;
    write_private(&parent.join("admission.json"), &admission)?;
    write_private(
        &config_path,
        &serde_json::to_vec_pretty(&HostConfig {
            bun: bun.into(),
            executor: executor.into(),
        })
        .map_err(|_| IoError::InvalidConfiguration)?,
    )?;
    std::fs::create_dir_all(directory).map_err(|_| IoError::Unavailable)?;
    let manifest_path = directory.join(format!("{NATIVE_HOST}.json"));
    write_private(
        &manifest_path,
        &serde_json::to_vec_pretty(&manifest).map_err(|_| IoError::InvalidConfiguration)?,
    )?;
    Ok(Installation {
        manifest: manifest_path,
        config: config_path,
        extension_ids,
    })
}

pub fn load() -> Result<Config, IoError> {
    let path = config_path()?;
    let (bun, executor) = read_host_config(&path)?;
    let settings = crate::configuration::load()?;
    Ok(Config {
        lifecycle: settings.public.lifecycle,
        executor_settings: settings.executor,
        diagnostics: crate::diagnostics::Policy::default(),
        runtime: runtime::directory()?,
        bun,
        executor,
        host_config: Some(path),
        activity: state_dir()?.join("activity"),
        sessions: runtime::sessions_directory()?,
    })
}

#[cfg(test)]
fn origins() -> Vec<String> {
    crate::EXTENSION_IDS
        .iter()
        .map(|id| format!("chrome-extension://{id}/"))
        .collect()
}

/// Windows keeps the configuration in the user's local application data.
#[cfg(windows)]
fn config_home() -> Result<PathBuf, IoError> {
    runtime::local_app_data()
}

#[cfg(unix)]
fn config_home() -> Result<PathBuf, IoError> {
    let path = match std::env::var_os("XDG_CONFIG_HOME") {
        Some(path) => PathBuf::from(path),
        None => {
            PathBuf::from(std::env::var_os("HOME").ok_or(IoError::Unavailable)?).join(".config")
        }
    };
    if !path.is_absolute() {
        return Err(IoError::InvalidConfiguration);
    }
    Ok(path)
}

/// Windows keeps state with the configuration, in the user's local application data.
#[cfg(windows)]
fn state_home() -> Result<PathBuf, IoError> {
    runtime::local_app_data()
}

#[cfg(unix)]
fn state_home() -> Result<PathBuf, IoError> {
    let path = match std::env::var_os("XDG_STATE_HOME") {
        Some(path) => PathBuf::from(path),
        None => PathBuf::from(std::env::var_os("HOME").ok_or(IoError::Unavailable)?)
            .join(".local")
            .join("state"),
    };
    if !path.is_absolute() {
        return Err(IoError::InvalidConfiguration);
    }
    Ok(path)
}

/// The per-user state directory: the activity journal (docs/observability.md).
pub fn state_dir() -> Result<PathBuf, IoError> {
    Ok(state_home()?.join("nds-browser-use"))
}

/// The per-user configuration directory: the host configuration and the agent's devices.
pub(crate) fn config_dir() -> Result<PathBuf, IoError> {
    Ok(config_home()?.join("nds-browser-use"))
}

fn config_path() -> Result<PathBuf, IoError> {
    Ok(config_dir()?.join("host.json"))
}

/// Atomic owner-only replacement.
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> Result<(), IoError> {
    let temporary = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    // On Windows the file inherits the private directory's access list.
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&temporary).map_err(|_| IoError::Unavailable)?;
    file.write_all(bytes)
        .and_then(|()| file.write_all(b"\n"))
        .and_then(|()| file.sync_all())
        .map_err(|_| IoError::Unavailable)?;
    std::fs::rename(&temporary, path).map_err(|_| IoError::Unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_manifest_admits_only_the_nds_extension_builds() {
        let manifest = HostManifest {
            name: NATIVE_HOST,
            description: "",
            path: Path::new("/opt/nddev/nddev-browseruse"),
            r#type: "stdio",
            allowed_origins: origins(),
        };
        let value = serde_json::to_value(&manifest).unwrap();
        assert_eq!(value["type"], "stdio");
        assert_eq!(
            value["allowed_origins"],
            serde_json::json!([
                "chrome-extension://lcdkocghcaakekcaeopjanfbohpfacbk/",
                "chrome-extension://lpnfnhkdjamhnoknoohhmjfhhjkeofio/"
            ])
        );
        assert!(
            NATIVE_HOST
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte == b'.' || byte == b'_')
        );
    }

    #[cfg(unix)]
    #[test]
    fn written_files_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("host.json");
        write_private(&path, b"{}").unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"{}\n");
    }

    #[test]
    fn host_config_rejects_malformed_relative_unknown_missing_and_oversized_files() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("host.json");
        let bun = root.path().join("bun");
        let executor = root.path().join("executor.ts");

        assert!(matches!(read_host_config(&path), Err(IoError::Unavailable)));

        std::fs::write(
            &path,
            serde_json::to_vec(&serde_json::json!({
                "bun": bun,
                "executor": executor,
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            read_host_config(&path).unwrap(),
            (bun.clone(), executor.clone())
        );

        // Relative paths, unknown fields, invalid JSON and oversized payloads are refused.
        for body in [
            serde_json::json!({ "bun": "relative/bun", "executor": executor }).to_string(),
            serde_json::json!({ "bun": bun, "executor": "executor.ts" }).to_string(),
            serde_json::json!({ "bun": bun, "executor": executor, "extra": true }).to_string(),
            "{not-json".to_owned(),
            " ".repeat(HOST_CONFIG_LIMIT as usize + 1),
        ] {
            std::fs::write(&path, body).unwrap();
            assert!(matches!(
                read_host_config(&path),
                Err(IoError::InvalidConfiguration)
            ));
        }
    }

    #[cfg(unix)]
    #[test]
    fn browsers_map_to_their_profile_roots() {
        let expected = if cfg!(target_os = "macos") {
            "Google/Chrome Beta"
        } else {
            "google-chrome-beta"
        };
        assert_eq!(
            Browser::parse("chrome-beta").map(Browser::profile_root),
            Some(expected)
        );
        assert_eq!(Browser::parse("firefox"), None);
        assert_eq!(Browser::parse("vivaldi"), None);
        // Every named browser parses, to its own profile root.
        let roots: std::collections::HashSet<&str> = Browser::NAMES
            .iter()
            .map(|name| Browser::parse(name).unwrap().profile_root())
            .collect();
        assert_eq!(roots.len(), Browser::NAMES.len());
        let (edge, brave) = if cfg!(target_os = "macos") {
            ("Microsoft Edge", "BraveSoftware/Brave-Browser")
        } else {
            ("microsoft-edge", "BraveSoftware/Brave-Browser")
        };
        assert_eq!(Browser::Edge.profile_root(), edge);
        assert_eq!(Browser::Brave.profile_root(), brave);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_hosts_live_under_application_support() {
        let directory = host_directory(Browser::Chrome).unwrap();
        assert!(
            directory.ends_with("Library/Application Support/Google/Chrome/NativeMessagingHosts"),
            "{directory:?}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_browsers_name_their_registry_keys() {
        assert_eq!(
            Browser::ChromeForTesting.registry_key(),
            r"Software\Chromium\NativeMessagingHosts\ai.nddev.nds.browser_use"
        );
        assert_eq!(
            Browser::ChromeBeta.registry_key(),
            r"Software\Google\Chrome\NativeMessagingHosts\ai.nddev.nds.browser_use"
        );
        assert_eq!(
            Browser::Chromium.registry_key(),
            r"Software\Chromium\NativeMessagingHosts\ai.nddev.nds.browser_use"
        );
        assert_eq!(
            Browser::EdgeDev.registry_key(),
            r"Software\Microsoft\Edge\NativeMessagingHosts\ai.nddev.nds.browser_use"
        );
        assert_eq!(
            Browser::Brave.registry_key(),
            r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\ai.nddev.nds.browser_use"
        );
        assert!(
            host_directory(Browser::Chrome)
                .unwrap()
                .starts_with(runtime::local_app_data().unwrap())
        );
    }
}
