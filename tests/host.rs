//! The native host as Chrome starts it: caller identity and the lifetime of its sockets.
#![cfg(any(unix, windows))]

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    time::{Duration, Instant},
};

const HOST: &str = env!("CARGO_BIN_EXE_nddev-browseruse");
const UNPACKED: &str = "chrome-extension://lcdkocghcaakekcaeopjanfbohpfacbk/";
const FOREIGN: &str = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/";

struct Fixture {
    root: tempfile::TempDir,
}

impl Fixture {
    /// Socket paths must fit `sun_path`, so the fixture lives under a short base directory. On
    /// Windows that is the temporary directory inside the user's local application data.
    fn new() -> Self {
        #[cfg(unix)]
        let base = std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/tmp"));
        #[cfg(windows)]
        let base = std::env::temp_dir();
        Self {
            root: tempfile::Builder::new()
                .prefix("nddev-bu-host-")
                .tempdir_in(base)
                .unwrap(),
        }
    }

    fn runtime(&self) -> PathBuf {
        self.root.path().join("runtime")
    }

    fn config(&self) -> PathBuf {
        let base = if cfg!(windows) {
            self.root.path().to_owned()
        } else {
            self.root.path().join("config")
        };
        base.join("nddev-browseruse")
    }

    /// This host's session areas: under the state directory, named by its runtime directory.
    fn sessions(&self) -> PathBuf {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(self.runtime().as_os_str().as_encoded_bytes());
        let key: String = digest[..8]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let state = if cfg!(windows) {
            self.root.path().to_owned()
        } else {
            self.root.path().join("state")
        };
        state.join("nddev-browseruse").join("sessions").join(key)
    }

    fn command(&self, arguments: &[&str]) -> Command {
        let mut command = Command::new(HOST);
        command
            .args(arguments)
            .env("HOME", self.root.path())
            .env("XDG_CONFIG_HOME", self.root.path().join("config"))
            .env("XDG_STATE_HOME", self.root.path().join("state"))
            .env("LOCALAPPDATA", self.root.path())
            .env("NDDEV_BROWSERUSE_RUNTIME_DIR", "")
            .env("NDDEV_BROWSERUSE_DEVICE", "")
            .env("NDDEV_BROWSERUSE_PHONE", "")
            .env("ADB_SERVER_SOCKET", "")
            .env("ANDROID_ADB_SERVER_PORT", "")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    /// Registers the host the way `just install` does, without a browser.
    #[cfg(unix)]
    fn install(&self) {
        let executor = self.root.path().join("executor.ts");
        std::fs::write(&executor, b"").unwrap();
        let hosts = self.root.path().join("hosts");
        let output = self
            .command(&[
                "install",
                "--runtime-dir",
                self.runtime().to_str().unwrap(),
                "--bun",
                HOST,
                "--executor",
                executor.to_str().unwrap(),
                "--host-dir",
                hosts.to_str().unwrap(),
            ])
            .output()
            .unwrap();
        assert!(output.status.success());
    }

    /// Writes the host configuration that installing leaves behind, without the registry value
    /// that would redirect the user's browsers to this fixture.
    #[cfg(windows)]
    fn install(&self) {
        let executor = self.root.path().join("executor.ts");
        std::fs::write(&executor, b"").unwrap();
        let config = self.root.path().join("nddev-browseruse");
        std::fs::create_dir_all(&config).unwrap();
        let host = serde_json::json!({ "bun": HOST, "executor": executor });
        std::fs::write(config.join("host.json"), host.to_string()).unwrap();
        std::fs::write(
            config.join("common.toml"),
            include_str!("../config/common.toml"),
        )
        .unwrap();
        std::fs::write(
            config.join("profile.toml"),
            include_str!("../config/production.toml"),
        )
        .unwrap();
        let configured = self
            .command(&["config", "--runtime-dir", self.runtime().to_str().unwrap()])
            .output()
            .unwrap();
        assert!(configured.status.success());
    }
}

/// Whether a path exists without following it; Windows socket files are reparse points.
fn present(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

fn wait(child: &mut Child, limit: Duration) -> ExitStatus {
    let started = Instant::now();
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status;
        }
        assert!(started.elapsed() < limit, "the host did not exit");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn stderr(child: &mut Child) -> String {
    let mut text = String::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut text)
        .unwrap();
    text
}

fn appears(path: &Path) {
    let started = Instant::now();
    while !present(path) {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{path:?} did not appear"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_foreign_origin_is_refused_before_any_local_state() {
    for installed in [false, true] {
        let fixture = Fixture::new();
        if installed {
            fixture.install();
        }
        // Chrome keeps the host's stdin open; the refusal must not wait for it.
        let mut host = fixture.command(&[FOREIGN]).spawn().unwrap();
        let status = wait(&mut host, Duration::from_secs(5));
        assert_eq!(status.code(), Some(2));
        assert!(
            stderr(&mut host).is_empty(),
            "unadmitted callers grant no observation profile"
        );
        assert!(
            !fixture.runtime().exists(),
            "a refused caller created the runtime directory"
        );
    }
}

#[cfg(unix)]
#[test]
fn browser_install_registers_managed_origin_in_both_admission_files() {
    let fixture = Fixture::new();
    let id = "jhoojacnnlnonojgfgkakkllmkcemcjh";
    let origin = format!("chrome-extension://{id}/");
    let executor = fixture.root.path().join("executor.ts");
    std::fs::write(&executor, b"").unwrap();
    let output = fixture
        .command(&[
            "install",
            "--browser",
            "chrome-beta",
            "--runtime-dir",
            fixture.runtime().to_str().unwrap(),
            "--bun",
            HOST,
            "--executor",
            executor.to_str().unwrap(),
            "--extension-id",
            id,
        ])
        .output()
        .unwrap();
    assert!(output.status.success());
    let install: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let manifest = Path::new(install["manifest"].as_str().unwrap());
    assert!(manifest.starts_with(fixture.root.path()));
    let manifest: serde_json::Value =
        serde_json::from_slice(&std::fs::read(manifest).unwrap()).unwrap();
    let admission: serde_json::Value =
        serde_json::from_slice(&std::fs::read(fixture.config().join("admission.json")).unwrap())
            .unwrap();
    assert_eq!(manifest["name"], "ai.nddev.browseruse");
    assert_eq!(admission["ids"].as_array().unwrap().len(), 3);
    for each in [
        nddev_browseruse::UNPACKED_EXTENSION_ID,
        nddev_browseruse::STORE_EXTENSION_ID,
        id,
    ] {
        assert!(
            admission["ids"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!(each))
        );
        assert!(
            manifest["allowed_origins"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!(format!("chrome-extension://{each}/")))
        );
    }
    let mut host = fixture.command(&[&origin]).spawn().unwrap();
    appears(&fixture.runtime().join("control.sock"));
    drop(host.stdin.take());
    assert!(wait(&mut host, Duration::from_secs(5)).success());
}

#[cfg(unix)]
#[test]
fn repeated_browser_installs_register_every_named_browser_once() {
    let fixture = Fixture::new();
    let executor = fixture.root.path().join("executor.ts");
    std::fs::write(&executor, b"").unwrap();
    let output = fixture
        .command(&[
            "install",
            "--browser",
            "chrome",
            "--browser",
            "chromium",
            "--browser",
            "chrome",
            "--runtime-dir",
            fixture.runtime().to_str().unwrap(),
            "--bun",
            HOST,
            "--executor",
            executor.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let install: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let installations = install["installations"].as_array().unwrap();
    assert_eq!(installations.len(), 2);
    let manifests: Vec<_> = installations
        .iter()
        .map(|installation| installation["manifest"].as_str().unwrap().to_owned())
        .collect();
    assert_ne!(manifests[0], manifests[1]);
    for installation in installations {
        let manifest = Path::new(installation["manifest"].as_str().unwrap());
        assert!(manifest.starts_with(fixture.root.path()));
        assert!(manifest.is_file());
        let parsed: serde_json::Value =
            serde_json::from_slice(&std::fs::read(manifest).unwrap()).unwrap();
        assert_eq!(parsed["name"], "ai.nddev.browseruse");
    }
}

#[test]
fn an_additional_catalog_origin_requires_exact_valid_installed_admission() {
    let fixture = Fixture::new();
    fixture.install();
    let admission = fixture.config().join("admission.json");
    let bytes = serde_json::to_vec(
        &serde_json::json!({ "schema": 1, "ids": ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] }),
    )
    .unwrap();
    std::fs::write(&admission, &bytes).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&admission, std::fs::Permissions::from_mode(0o600)).unwrap();
    // An ordinary reinstall retains admitted future Edge identities in the browser manifest.
    #[cfg(unix)]
    {
        fixture.install();
        let path = fixture
            .root
            .path()
            .join("hosts")
            .join(format!("{}.json", nddev_browseruse::NATIVE_HOST));
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert!(
            manifest["allowed_origins"]
                .as_array()
                .unwrap()
                .iter()
                .any(|id| id == FOREIGN)
        );
    }
    let mut host = fixture.command(&[FOREIGN]).spawn().unwrap();
    appears(&fixture.runtime().join("control.sock"));
    drop(host.stdin.take());
    assert!(wait(&mut host, Duration::from_secs(5)).success());
    for origin in [
        "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/extra",
        "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaq/",
    ] {
        let mut host = fixture.command(&[origin]).spawn().unwrap();
        assert_eq!(wait(&mut host, Duration::from_secs(5)).code(), Some(2));
        assert!(!present(&fixture.runtime().join("control.sock")));
    }
    std::fs::write(admission, b"{\"schema\":1,\"ids\":[\"*\"]}").unwrap();
    let mut host = fixture.command(&[FOREIGN]).spawn().unwrap();
    assert_eq!(wait(&mut host, Duration::from_secs(5)).code(), Some(2));
    assert!(!present(&fixture.runtime().join("control.sock")));
}

#[test]
fn legacy_routing_is_refused_and_invalid_config_keeps_the_previous_values() {
    let fixture = Fixture::new();
    fixture.install();
    let common = fixture.config().join("common.toml");
    let before = std::fs::read(&common).unwrap();
    let invalid = fixture
        .command(&["config", "--default-device", "-wrong"])
        .output()
        .unwrap();
    assert_eq!(invalid.status.code(), Some(2));
    assert_eq!(std::fs::read(common).unwrap(), before);
    for name in [
        "NDDEV_BROWSERUSE_DEVICE",
        "NDDEV_BROWSERUSE_PHONE",
        "NDDEV_BROWSERUSE_RUNTIME_DIR",
    ] {
        let output = fixture
            .command(&["status"])
            .env(name, "legacy-fixture")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        let body: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(body["error"], "invalid_configuration");
        assert!(!present(&fixture.runtime().join("control.sock")));
    }
}

#[test]
fn v0_2_19_configuration_supports_status_and_upgrade() {
    let fixture = Fixture::new();
    fixture.install();
    let common = fixture.config().join("common.toml");
    let mut legacy: toml::Value =
        toml::from_str(include_str!("fixtures/common-v0.2.19.toml")).unwrap();
    legacy["native"]["runtimeDirectory"] = fixture.runtime().to_str().unwrap().into();
    legacy["phone_link"]["queueMessages"] = 96.into();
    let legacy_text = toml::to_string(&legacy).unwrap();
    std::fs::write(&common, &legacy_text).unwrap();

    let mut host = fixture.command(&[UNPACKED]).spawn().unwrap();
    appears(&fixture.runtime().join("control.sock"));
    let status = fixture.command(&["--local", "status"]).output().unwrap();
    assert!(status.status.success());
    let body: nddev_browseruse::view::Status = serde_json::from_slice(&status.stdout).unwrap();
    assert!(!body.enabled);
    drop(host.stdin.take());
    assert!(wait(&mut host, Duration::from_secs(5)).success());
    assert_eq!(std::fs::read_to_string(&common).unwrap(), legacy_text);

    let configured = fixture.command(&["config"]).output().unwrap();
    assert!(configured.status.success());
    let mut expected = legacy.clone();
    expected["public"]
        .as_table_mut()
        .unwrap()
        .insert("commandTimeoutMs".into(), 30_000.into());
    let migrated = std::fs::read_to_string(&common).unwrap();
    assert_eq!(toml::from_str::<toml::Value>(&migrated).unwrap(), expected);

    // Windows registration would modify the real browser registry, so use the actual
    // install command only where it can be confined to the fixture's host directory.
    #[cfg(unix)]
    {
        std::fs::write(&common, &legacy_text).unwrap();
        fixture.install();
        let migrated = std::fs::read_to_string(&common).unwrap();
        assert_eq!(toml::from_str::<toml::Value>(&migrated).unwrap(), expected);
    }
}

#[test]
fn an_admitted_host_serves_owner_only_sockets_until_its_port_closes() {
    let fixture = Fixture::new();
    fixture.install();
    let runtime = fixture.runtime();
    // A host that died without its shutdown left a session area behind.
    let leftover = fixture.sessions().join("acceptance");
    std::fs::create_dir_all(&leftover).unwrap();
    std::fs::create_dir_all(&runtime).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&runtime, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::write(leftover.join("form.png"), b"earlier screenshot").unwrap();
    let mut host = fixture.command(&[UNPACKED]).spawn().unwrap();
    let control = runtime.join("control.sock");
    let cdp = runtime.join("cdp.sock");
    appears(&control);
    appears(&cdp);
    let started = Instant::now();
    while leftover.exists() {
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "a dead host's session area survived"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    #[cfg(unix)]
    {
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&runtime), 0o700);
        assert_eq!((mode(&control), mode(&cdp)), (0o600, 0o600));
    }

    // Without the extension's hello the host answers but grants nothing.
    let status = fixture.command(&["status"]).output().unwrap();
    assert!(status.status.success());
    let body: serde_json::Value = serde_json::from_slice(&status.stdout).unwrap();
    assert_eq!(body["enabled"], false);
    let opened = fixture
        .command(&["session", "new", "acceptance"])
        .output()
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&opened.stdout).unwrap();
    assert_eq!(body["error"], "extension_unavailable");

    // Chrome closing the port ends the host and its sockets.
    drop(host.stdin.take());
    let status = wait(&mut host, Duration::from_secs(5));
    assert!(status.success());
    assert!(
        stderr(&mut host).is_empty(),
        "a host without hello has no observation consent"
    );
    assert!(!present(&control) && !present(&cdp));
}

#[cfg(unix)]
#[test]
fn empty_default_keeps_the_local_browser_with_one_configured_remote() {
    let local = Fixture::new();
    let peer = Fixture::new();
    let mut hosts = Vec::new();
    for (fixture, browser) in [(&local, "Chrome/131.0.0.0"), (&peer, "Chrome/132.0.0.0")] {
        fixture.install();
        let mut host = fixture.command(&[UNPACKED]).spawn().unwrap();
        let agent = format!("Mozilla/5.0 {browser} Safari/537.36");
        let hello = serde_json::to_vec(&serde_json::json!({
            "type": "hello", "contract": 2, "enabled": true, "userAgent": agent,
        }))
        .unwrap();
        let input = host.stdin.as_mut().unwrap();
        input
            .write_all(&(hello.len() as u32).to_ne_bytes())
            .unwrap();
        input.write_all(&hello).unwrap();
        let output = host.stdout.as_mut().unwrap();
        let mut size = [0; 4];
        output.read_exact(&mut size).unwrap();
        let mut frame = vec![0; u32::from_ne_bytes(size) as usize];
        output.read_exact(&mut frame).unwrap();
        let message: serde_json::Value = serde_json::from_slice(&frame).unwrap();
        assert_eq!(message["type"], "features");
        hosts.push(host);
    }

    std::fs::write(
        local.config().join("devices.json"),
        serde_json::to_vec(&serde_json::json!({
            "schema": 1,
            "devices": {
                "pc": { "command": [
                    "/usr/bin/env",
                    format!("XDG_CONFIG_HOME={}", peer.root.path().join("config").display()),
                    format!("XDG_STATE_HOME={}", peer.root.path().join("state").display()),
                    HOST,
                ] },
            },
        }))
        .unwrap(),
    )
    .unwrap();

    let browser = |arguments: &[&str]| {
        let result = local.command(arguments).output().unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stdout)
        );
        let status: serde_json::Value = serde_json::from_slice(&result.stdout).unwrap();
        status["browser"].as_str().unwrap().to_owned()
    };
    assert_eq!(browser(&["status"]), "Chrome/131.0.0.0");
    assert_eq!(browser(&["--local", "status"]), "Chrome/131.0.0.0");
    assert_eq!(browser(&["--device", "pc", "status"]), "Chrome/132.0.0.0");

    for mut host in hosts {
        drop(host.stdin.take());
        assert!(wait(&mut host, Duration::from_secs(5)).success());
    }
}

#[test]
fn an_oversized_native_message_leaves_two_sessions_and_the_port_available() {
    use nddev_browseruse::{BrowserUse, BrowserUseClient, CancellationToken};

    let fixture = Fixture::new();
    fixture.install();
    let mut host = fixture.command(&[UNPACKED]).spawn().unwrap();
    let control = fixture.runtime().join("control.sock");
    appears(&control);
    let input = host.stdin.as_mut().unwrap();
    let mut output = host.stdout.take().unwrap();
    let mut length = [0; 4];

    let hello = br#"{"type":"hello","contract":2,"enabled":true,"observation":"full"}"#;
    input
        .write_all(&(hello.len() as u32).to_ne_bytes())
        .unwrap();
    input.write_all(hello).unwrap();
    output.read_exact(&mut length).unwrap();
    let mut features = vec![0; u32::from_ne_bytes(length) as usize];
    output.read_exact(&mut features).unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&features).unwrap()["type"],
        "features"
    );

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let client = BrowserUseClient::new(control).unwrap();
    let sessions = runtime.block_on(async {
        let mut sessions = Vec::new();
        for project in ["first", "second"] {
            sessions.push(
                client
                    .create_owned(project, CancellationToken::new())
                    .await
                    .unwrap(),
            );
        }
        sessions
    });

    const OVERSIZED: u32 = 32 * 1_048_576 + 1;
    let prefix = br#"{"type":"about","padding":""#;
    let suffix = b"\"}";
    input.write_all(&OVERSIZED.to_ne_bytes()).unwrap();
    input.write_all(prefix).unwrap();
    std::io::copy(
        &mut std::io::repeat(b'x')
            .take(u64::from(OVERSIZED) - (prefix.len() + suffix.len()) as u64),
        input,
    )
    .expect("the native host must keep reading an oversized frame");
    input.write_all(suffix).unwrap();
    let about = br#"{"type":"about"}"#;
    input
        .write_all(&(about.len() as u32).to_ne_bytes())
        .unwrap();
    input.write_all(about).unwrap();
    output.read_exact(&mut length).unwrap();
    let mut reply = vec![0; u32::from_ne_bytes(length) as usize];
    output.read_exact(&mut reply).unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&reply).unwrap()["type"],
        "frame_error"
    );
    output.read_exact(&mut length).unwrap();
    let mut reply = vec![0; u32::from_ne_bytes(length) as usize];
    output.read_exact(&mut reply).unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&reply).unwrap()["type"],
        "about"
    );

    runtime.block_on(async {
        for session in sessions {
            client
                .close_owned(&session, false, CancellationToken::new())
                .await
                .unwrap();
        }
        assert!(
            client
                .status(CancellationToken::new())
                .await
                .unwrap()
                .enabled
        );
    });
    drop(host.stdin.take());
    assert!(wait(&mut host, Duration::from_secs(5)).success());
    let logs = stderr(&mut host);
    assert_eq!(
        logs.lines()
            .filter(|line| line.contains("frame_too_large"))
            .count(),
        1
    );
    assert!(logs.contains("extension_closed"));
}

#[test]
fn native_lifecycle_diagnostics_follow_the_negotiated_profile() {
    for profile in ["off", "full"] {
        let fixture = Fixture::new();
        fixture.install();
        let mut host = fixture.command(&[UNPACKED]).spawn().unwrap();
        appears(&fixture.runtime().join("control.sock"));
        let body = serde_json::to_vec(&serde_json::json!({
            "type": "hello", "contract": 2, "enabled": true,
            "version": env!("CARGO_PKG_VERSION"), "observation": profile,
            "userAgent": "Chrome/158.0.0.0"
        }))
        .unwrap();
        let input = host.stdin.as_mut().unwrap();
        input.write_all(&(body.len() as u32).to_ne_bytes()).unwrap();
        input.write_all(&body).unwrap();
        input.flush().unwrap();
        let started = Instant::now();
        loop {
            let status = fixture.command(&["status"]).output().unwrap();
            let body: nddev_browseruse::view::Status =
                serde_json::from_slice(&status.stdout).unwrap();
            if body.enabled && body.observation.as_deref() == Some(profile) {
                break;
            }
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "hello was not applied"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        drop(host.stdin.take());
        assert!(wait(&mut host, Duration::from_secs(5)).success());
        let logs = stderr(&mut host);
        if profile == "off" {
            assert!(logs.is_empty());
        } else {
            assert!(logs.contains("browser.host.started") && logs.contains("browser.host.stopped"));
        }
    }
}

#[test]
fn version_reports_the_local_binary_without_reading_device_state_or_starting_a_host() {
    let fixture = Fixture::new();
    let output = fixture
        .command(&["--version"])
        .env("NDDEV_BROWSERUSE_DEVICE", "unconfigured-fixture")
        .output()
        .unwrap();
    assert!(output.status.success());
    let build: nddev_browseruse::view::Build = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(build.version, env!("CARGO_PKG_VERSION"));
    assert!(!build.commit.is_empty());
    assert!(!fixture.runtime().exists());
}

/// Many short control exchanges in a row. The host must not end a connection in a way that
/// makes the agent client fail to read a reply it already sent.
#[test]
fn repeated_control_exchanges_all_reach_their_client() {
    use nddev_browseruse::{BrowserUse, BrowserUseClient, CancellationToken};
    let fixture = Fixture::new();
    fixture.install();
    let mut host = fixture.command(&[UNPACKED]).spawn().unwrap();
    let control = fixture.runtime().join("control.sock");
    appears(&control);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let client = BrowserUseClient::new(control).unwrap();
    let failures = runtime.block_on(async {
        let mut failures = Vec::new();
        for _ in 0..500 {
            if let Err(error) = client.status(CancellationToken::new()).await {
                failures.push(error.to_string());
            }
        }
        failures
    });
    drop(host.stdin.take());
    wait(&mut host, Duration::from_secs(5));
    assert!(
        failures.is_empty(),
        "{} of 500 exchanges failed: {:?}",
        failures.len(),
        failures.first()
    );
}

#[tokio::test]
async fn recoverable_session_retries_open_after_reserving_the_same_generation() {
    use nddev_browseruse::{
        OwnedSession,
        protocol::{Header, Refusal, Reply, Request},
        view,
    };
    use nddev_browseruse_local_transport as socket;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    let fixture = Fixture::new();
    fixture.install();
    std::fs::create_dir_all(fixture.runtime()).unwrap();
    let listener = socket::bind(&fixture.runtime().join("control.sock")).unwrap();
    let session = OwnedSession::new("work", "fixture-generation");
    let serve = async {
        for reply in [
            Reply::OwnedSession(session.clone()),
            Reply::Refused {
                refusal: Refusal::HostUnavailable,
            },
            Reply::Session(view::Session {
                project: session.project().into(),
                tabs: 0,
                executor: true,
            }),
        ] {
            let mut stream = BufReader::new(socket::accept(&listener).await.unwrap());
            let mut line = Vec::new();
            stream.read_until(b'\n', &mut line).await.unwrap();
            let request = serde_json::from_slice::<Request>(&line).unwrap();
            match (&reply, request) {
                (Reply::OwnedSession(_), Request::CreateOwned { project }) => {
                    assert_eq!(project, session.project());
                }
                (
                    Reply::Refused { .. } | Reply::Session(_),
                    Request::OpenOwned { session: opened },
                ) => {
                    assert_eq!(opened, session);
                }
                _ => panic!("unexpected recoverable session operation"),
            }
            let payload = serde_json::to_vec(&reply).unwrap();
            let mut frame = serde_json::to_vec(&Header {
                bytes: payload.len(),
            })
            .unwrap();
            frame.push(b'\n');
            frame.extend(payload);
            stream.get_mut().write_all(&frame).await.unwrap();
            // Keep the connection open until the CLI has read its reply on every platform.
            assert_eq!(stream.read(&mut [0]).await.unwrap(), 0);
        }
        std::future::pending::<()>().await;
    };
    let mut command = tokio::process::Command::from(fixture.command(&[
        "session",
        "new",
        "work",
        "--recoverable",
    ]));
    command.kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::select! {
            output = command.output() => output.unwrap(),
            () = serve => unreachable!(),
        }
    })
    .await
    .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert_eq!(
        serde_json::from_slice::<OwnedSession>(&output.stdout).unwrap(),
        session
    );
}
