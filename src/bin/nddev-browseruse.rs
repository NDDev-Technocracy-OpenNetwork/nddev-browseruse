//! `nddev-browseruse`: the agent CLI and, when Chrome starts it, the native host.
#![cfg_attr(not(any(unix, windows)), allow(unused))]

#[cfg(any(unix, windows))]
use nddev_browseruse::{
    BrowserUse, BrowserUseClient, CancellationToken, Error, activity, artifact, device, host,
    install, mobile,
    protocol::{self, Document},
};
use std::process::ExitCode;
#[cfg(any(unix, windows))]
use std::{path::PathBuf, time::Duration};

const USAGE: &str = "usage:
  nddev-browseruse --version
  nddev-browseruse config [--runtime-dir <absolute path>] [--default-device <name>] [--default-phone <serial>] [--adb-server <host:port>]
  nddev-browseruse skill
  nddev-browseruse devices
  nddev-browseruse [--device <name>] status [--explain]
  nddev-browseruse [--device <name>] doctor
  nddev-browseruse [--device <name>] capabilities
  nddev-browseruse [--device <name>] update
  nddev-browseruse [--device <name>] session new <project>
  nddev-browseruse [--device <name>] session list
  nddev-browseruse [--device <name>] session ownership
  nddev-browseruse [--device <name>] session new <project> --recoverable
  nddev-browseruse [--device <name>] session reclaim < <private-recovery-file>
  nddev-browseruse [--device <name>] session close <project> [--keep-tabs]
  nddev-browseruse [--device <name>] -s <project> (-e <code> | -f <file> | -f -) [--timeout <ms, at most 25000>] [--expect <target>:<document>] [--json]
  nddev-browseruse [--device <name>] -s <project> artifact (list | <path> [--output <file>])
  nddev-browseruse [--device <name>] -s <project> recorder (start | stop | status)
  nddev-browseruse [--device <name>] -s <project> recorder events [<id>...] [--recording <id>] [--type <type>] [--errors] [--exclude <regex>] [--full]
  nddev-browseruse [--device <name>] -s <project> recorder frame <id> [--offset <ms>] [--recording <id>]
  nddev-browseruse [--device <name>] -s <project> activity [--all] [--type <type>] [--errors] [--grep <text>] [--exec <id>] [--last <n, at most 10000>] [--full]
  nddev-browseruse [--device <name>] -s <project> activity body <sha256>
  nddev-browseruse install --bun <path> --executor <path> (--browser <chrome|chrome-beta|chrome-dev|chrome-canary|chrome-for-testing|chromium|edge|edge-beta|edge-dev|brave> | --host-dir <path>) [--runtime-dir <absolute path>] [--extension-id <managed or catalog ID>]
  nddev-browseruse phones
  nddev-browseruse phone serve <serial> [--socket <name>] [--observation <full|standard|off>] [--once]
  nddev-browseruse --phone <serial> <any session command above>
Defaults are declared in the installed common.toml/profile.toml; --local bypasses configured device/phone defaults. Device forwarding requires peer version 0.2.5 or later. Legacy browser and ADB environment settings must be migrated.";
/// How agents use the tool, printed by `nddev-browseruse skill`.
const AGENT_GUIDE: &str = include_str!("../../docs/agent-guide.md");
const ARGUMENT_LIMIT: usize = 32;
use nddev_browseruse::protocol::CODE_LIMIT;

#[cfg(not(any(unix, windows)))]
fn main() -> ExitCode {
    eprintln!("nddev-browseruse is not supported on this platform");
    ExitCode::from(2)
}

#[cfg(any(unix, windows))]
#[tokio::main]
async fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    if arguments.len() > ARGUMENT_LIMIT {
        return usage();
    }
    if arguments.as_slice() == ["--version"] {
        print(&nddev_browseruse::view::Build {
            version: env!("CARGO_PKG_VERSION").into(),
            commit: option_env!("BROWSERUSE_SOURCE_COMMIT")
                .unwrap_or("unknown")
                .into(),
        });
        return ExitCode::SUCCESS;
    }
    let mut words: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let (mut explicit_device, mut explicit_phone, mut local) = (None, None, false);
    loop {
        match words.as_slice() {
            ["--local", rest @ ..] if !local => {
                local = true;
                words = rest.to_vec();
            }
            ["--device", name, rest @ ..]
                if explicit_device.is_none() && explicit_phone.is_none() =>
            {
                explicit_device = Some((*name).to_owned());
                words = rest.to_vec();
            }
            ["--phone", serial, rest @ ..]
                if explicit_device.is_none() && explicit_phone.is_none() =>
            {
                explicit_phone = Some((*serial).to_owned());
                words = rest.to_vec();
            }
            _ => break,
        }
    }
    // Local bootstrap commands cannot inherit a remote destination or require installed settings.
    match words.as_slice() {
        ["install", rest @ ..] if explicit_device.is_none() && explicit_phone.is_none() => {
            return install_host(rest);
        }
        ["config", rest @ ..] if explicit_device.is_none() && explicit_phone.is_none() => {
            return configure_native(rest);
        }
        ["skill"] => {
            print!("{AGENT_GUIDE}");
            return ExitCode::SUCCESS;
        }
        _ => {}
    }
    let native = arguments
        .first()
        .is_some_and(|first| first.starts_with("chrome-extension://"));
    // A phone's host runs in the owner's terminal and reports like the one Chrome starts.
    let host_mode = native || words.get(..2) == Some(&["phone", "serve"]);
    let policy = nddev_browseruse::diagnostics::Policy::default();
    // Native messaging owns stdout; only the executable installs a local stderr subscriber.
    let _telemetry = if host_mode {
        match nddev_browseruse::diagnostics::install(policy.clone()) {
            Ok(guard) => Some(guard),
            Err(_) => {
                eprintln!("Error (diagnostics_unavailable): local diagnostics could not start");
                return ExitCode::from(2);
            }
        }
    } else {
        None
    };
    if native {
        // Only the bounded admission policy is read before the caller is admitted. Executor
        // paths, application values and runtime state are read after this decision.
        if !host::admitted(&arguments[0]) {
            tracing::error!(event.name = "browser.host.failed", outcome = "error", error.type = host_error(&host::HostError::Origin));
            return ExitCode::from(2);
        }
        let code = match install::load() {
            Ok(mut config) => {
                config.diagnostics = policy.clone();
                match host::run(&arguments[0], config).await {
                    Ok(()) => 0,
                    Err(error) => {
                        tracing::error!(event.name = "browser.host.failed", outcome = "error", error.type = host_error(&error));
                        2
                    }
                }
            }
            Err(error) => {
                tracing::error!(event.name = "browser.host.failed", outcome = "error", error.type = error.code());
                2
            }
        };
        // A host that ends to restart has not seen stdin close: its reader still waits in a
        // blocking thread, which the runtime would wait for forever. The process ends here, after
        // its telemetry is flushed.
        drop(_telemetry);
        std::process::exit(code);
    }
    if nddev_browseruse::configuration::reject_legacy_environment().is_err() {
        return refused(
            "invalid_configuration",
            "legacy browser/ADB environment settings are no longer used; migrate with the local config command and clear them before running an operation",
        );
    }
    let settings = match nddev_browseruse::configuration::effective() {
        Ok(settings) => settings,
        Err(error) => return failed(&Error::Io(error)),
    };
    // A device runs the command with its own CLI; the guide, the device list and installing stay
    // here.
    let device = explicit_device.or_else(|| {
        (!local && explicit_phone.is_none() && !settings.native.default_device.is_empty())
            .then(|| settings.native.default_device.clone())
    });
    let phone = if device.is_some() {
        None
    } else {
        explicit_phone.or_else(|| match words.as_slice() {
            ["phone", "serve", serial, ..] => Some((*serial).to_owned()),
            _ => (!local && !settings.native.default_phone.is_empty())
                .then(|| settings.native.default_phone.clone()),
        })
    };
    if let Some(serial) = &phone
        && nddev_browseruse::choose_phone(serial).is_err()
    {
        return refused("invalid_request", "the phone serial is invalid");
    }
    if phone.is_some() && nddev_browseruse::configuration::adb().is_err() {
        return refused(
            "invalid_configuration",
            "migrate ADB endpoint settings into common.toml before using a phone",
        );
    }
    match words.as_slice() {
        ["install", ..] if device.is_some() || phone.is_some() => usage(),
        ["phones"] if device.is_none() => phones().await,
        ["phone", "serve", serial, rest @ ..] if device.is_none() => {
            phone_serve(serial, rest, policy.clone()).await
        }
        ["install", rest @ ..] => install_host(rest),
        ["skill"] => {
            print!("{AGENT_GUIDE}");
            ExitCode::SUCCESS
        }
        ["devices"] => devices().await,
        [] => usage(),
        _ if device.is_some() => remote(device.as_deref().unwrap_or_default(), &words).await,
        ["-s", project, "artifact", rest @ ..] => artifact_command(project, rest),
        ["-s", project, "activity", rest @ ..] => activity_command(project, rest),
        [
            "-s",
            project,
            "recorder",
            which @ ("events" | "frame"),
            rest @ ..,
        ] => recorder_command(project, *which == "frame", rest),
        _ => client(&words).await,
    }
}

#[cfg(any(unix, windows))]
const DEVICE_VARIABLE: &str = "NDDEV_BROWSERUSE_DEVICE";

/// The phones the ADB server knows and the browsers each exposes DevTools for.
#[cfg(any(unix, windows))]
async fn phones() -> ExitCode {
    let settings = match nddev_browseruse::configuration::adb() {
        Ok(settings) => settings,
        Err(error) => return failed(&Error::Io(error)),
    };
    let server = match mobile::adb::Server::configured(settings) {
        Ok(server) => server,
        Err(_) => return refused("invalid_configuration", "invalid ADB settings"),
    };
    match mobile::phones(&server).await {
        Ok(phones) => {
            print(&serde_json::json!({ "phones": phones }));
            ExitCode::SUCCESS
        }
        Err(_) => refused(
            "unavailable",
            "no ADB server answers; start one with `adb start-server`",
        ),
    }
}

/// Runs the host for a phone's browser in the foreground, until the browser or the phone goes
/// away or the owner stops it.
#[cfg(any(unix, windows))]
async fn phone_serve(
    serial: &str,
    words: &[&str],
    policy: nddev_browseruse::diagnostics::Policy,
) -> ExitCode {
    let mut socket = None;
    let mut observation = "full";
    let mut once = false;
    let mut rest = words;
    loop {
        match rest {
            [] => break,
            ["--socket", name, tail @ ..] => {
                socket = Some((*name).to_owned());
                rest = tail;
            }
            [
                "--observation",
                profile @ ("full" | "standard" | "off"),
                tail @ ..,
            ] => {
                observation = profile;
                rest = tail;
            }
            ["--once", tail @ ..] => {
                once = true;
                rest = tail;
            }
            _ => return usage(),
        }
    }
    if let Err(error) = nddev_browseruse::configuration::load() {
        return failed(&Error::Io(error));
    }
    policy.set(nddev_browseruse::diagnostics::Observation::parse(
        &serde_json::json!(observation),
    ));
    let settings = match nddev_browseruse::configuration::adb() {
        Ok(settings) => settings,
        Err(error) => return failed(&Error::Io(error)),
    };
    let server = match mobile::adb::Server::configured(settings) {
        Ok(server) => server,
        Err(_) => return refused("invalid_configuration", "invalid ADB settings"),
    };
    // Ctrl-C ends the current link, and the host then closes its sessions as when Chrome ends; it
    // also ends the wait for the phone's browser to come back.
    let (stop, stopped) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        let _ = stop.send(true);
    });
    let owner_stop = || {
        let mut stopped = stopped.clone();
        async move {
            let _ = stopped.wait_for(|stop| *stop).await;
        }
    };
    let mut waiting = false;
    loop {
        if *stopped.borrow() {
            tracing::info!(event.name = "browser.phone.stopped", outcome = "stopped", error.type = "owner_stopped");
            return ExitCode::SUCCESS;
        }
        // The browser's socket is found again each time: Chrome may come back under another name.
        let chosen = match &socket {
            Some(socket) => Some(socket.clone()),
            None => phone_browser(&server, serial).await,
        };
        let Some(chosen) = chosen else {
            if once {
                return refused(
                    "unavailable",
                    "no browser on this phone exposes DevTools; see `nddev-browseruse phones`",
                );
            }
            if !waiting {
                tracing::info!(event.name = "browser.phone.waiting", outcome = "pending");
                waiting = true;
            }
            tokio::select! {
                () = tokio::time::sleep(PHONE_RETRY) => continue,
                () = owner_stop() => continue,
            }
        };
        waiting = false;
        let limits = match nddev_browseruse::configuration::load() {
            Ok(settings) => settings.phone_link,
            Err(error) => return failed(&Error::Io(error)),
        };
        let mut config = match install::load() {
            Ok(config) => config,
            Err(error) => {
                tracing::error!(event.name = "browser.host.failed", outcome = "error", error.type = error.code());
                return ExitCode::from(2);
            }
        };
        config.diagnostics = policy.clone();
        tracing::info!(event.name = "browser.phone.connecting", outcome = "pending");
        let served = mobile::serve(
            config,
            server.clone(),
            serial,
            &chosen,
            observation,
            limits.clone(),
            owner_stop(),
        )
        .await;
        match served {
            // The browser quit, Android stopped it, or the phone went away: its sessions ended
            // with it, and the link waits for the browser to come back.
            Ok(mobile::link::Ended::Browser) | Err(mobile::ServeError::Browser) if !once => {
                tracing::info!(event.name = "browser.phone.stopped", outcome = "stopped", error.type = "browser_closed");
                tokio::select! {
                    () = tokio::time::sleep(PHONE_RETRY) => {}
                    () = owner_stop() => {}
                }
            }
            Ok(ended) => {
                let (reason, status) = match ended {
                    mobile::link::Ended::Browser => ("browser_closed", 0),
                    mobile::link::Ended::Host => ("host_stopped", 0),
                    mobile::link::Ended::Stopped => ("owner_stopped", 0),
                    mobile::link::Ended::Capacity => ("capacity_exhausted", 2),
                    mobile::link::Ended::Transport => ("transport_error", 2),
                    mobile::link::Ended::Protocol => ("invalid_frame", 2),
                    mobile::link::Ended::InvalidConfiguration => ("invalid_configuration", 2),
                    mobile::link::Ended::BrowserWriteTimeout => ("browser_write_timeout", 2),
                    mobile::link::Ended::HostWriteTimeout => ("host_write_timeout", 2),
                };
                if status == 0 {
                    tracing::info!(event.name = "browser.phone.stopped", outcome = "stopped", error.type = reason);
                } else {
                    tracing::error!(event.name = "browser.phone.failed", outcome = "error", error.type = reason);
                    return refused(
                        reason,
                        "the phone link ended; an action already sent may have completed",
                    );
                }
                return ExitCode::from(status);
            }
            Err(mobile::ServeError::Browser) => {
                tracing::error!(event.name = "browser.phone.failed", outcome = "error", error.type = "browser_unreachable");
                return ExitCode::from(2);
            }
            Err(mobile::ServeError::Host(error)) => {
                tracing::error!(event.name = "browser.host.failed", outcome = "error", error.type = host_error(&error));
                return ExitCode::from(2);
            }
        }
    }
}

/// How often `phone serve` looks for the phone's browser while it is away.
#[cfg(any(unix, windows))]
const PHONE_RETRY: Duration = Duration::from_secs(2);

/// The socket of the phone's browser to serve when the owner names none.
#[cfg(any(unix, windows))]
async fn phone_browser(server: &mobile::adb::Server, serial: &str) -> Option<String> {
    let phones = mobile::phones(server).await.ok()?;
    let browsers = &phones.iter().find(|phone| phone.serial == serial)?.browsers;
    mobile::default_socket(browsers).map(str::to_owned)
}

/// How long `devices` waits for each device's status.
#[cfg(any(unix, windows))]
const DEVICE_STATUS_TIMEOUT: Duration = Duration::from_secs(20);

// A refusal of this CLI in the protocol's form: JSON on stdout and exit code 2.
#[cfg(any(unix, windows))]
fn refused(code: &str, message: &str) -> ExitCode {
    print(&serde_json::json!({ "error": code, "message": message }));
    ExitCode::from(2)
}

#[cfg(any(unix, windows))]
fn status_explanation(status: &nddev_browseruse::view::Status) -> Vec<&'static str> {
    let mut explanation = Vec::new();
    if status.connected == Some(false) {
        explanation.push("The browser extension is disconnected; start the browser with the admitted extension or reinstall the native registration.");
    }
    if status.compatible == Some(false) {
        explanation
            .push("The host and extension speak different contracts; update the older side.");
    }
    match status.control_block.as_deref() {
        Some("managed_policy") => explanation.push("Administrator extension policy disables browser control; change the managed policy or contact the administrator."),
        Some("permission_required") => explanation.push("The owner's extension switch is off; enable browser control in the extension popup."),
        Some("consent_required") => explanation.push("The owner has not accepted the current disclosure; open the extension popup and review consent."),
        _ => {}
    }
    if status.consent_required == Some(true)
        && status.control_block.as_deref() != Some("consent_required")
    {
        explanation.push("Consent is still required before collection or control starts.");
    }
    if status.executor_ready == Some(false) {
        explanation.push("The configured executor runtime cannot start; reinstall or repair the configured Bun runtime.");
    }
    if explanation.is_empty() && status.enabled {
        explanation.push("Browser control is enabled and the extension is connected.");
    }
    explanation
}

#[cfg(any(unix, windows))]
fn transport(name: &str) -> Result<device::Transport, ExitCode> {
    let devices = device::Devices::load().map_err(|error| {
        refused(
            error.code(),
            "devices.json in the nddev-browseruse configuration directory is not a valid private device list",
        )
    })?;
    devices
        .get(name)
        .cloned()
        .ok_or_else(|| refused("device_unknown", "no device of that name is configured"))
}

// The device's CLI with these arguments, without the default device, so it never sends the
// command on again.
#[cfg(any(unix, windows))]
fn spawn(transport: &device::Transport, args: &[&str]) -> tokio::process::Command {
    let (program, argv) = transport.invocation(args);
    let mut command = tokio::process::Command::new(program);
    command
        .args(argv)
        .env_remove(DEVICE_VARIABLE)
        .kill_on_drop(true);
    command
}

/// Runs a command with the CLI of a configured device. Code goes to it on stdin; output, errors
/// and the exit code come back as that CLI gives them. An artifact asked into a file is written
/// here.
#[cfg(any(unix, windows))]
async fn remote(name: &str, words: &[&str]) -> ExitCode {
    use std::process::Stdio;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let transport = match transport(name) {
        Ok(transport) => transport,
        Err(code) => return code,
    };
    let mut args: Vec<String> = words.iter().map(|word| (*word).to_owned()).collect();
    let mut input = None;
    let mut output = None;
    // An execution read as text refuses as one: `Error (code): message` on stderr.
    let mut text = false;
    match words {
        ["-s", project, "artifact", path, "--output", file] => {
            args = ["-s", project, "artifact", path].map(String::from).to_vec();
            output = Some(PathBuf::from(file));
        }
        ["-s", _, "artifact" | "recorder" | "activity", ..] => {}
        ["session", "reclaim"] => {
            let Some(bytes) = recovery_input() else {
                return usage();
            };
            let Ok(handle) = String::from_utf8(bytes) else {
                return usage();
            };
            input = Some(handle);
        }
        ["-s", project, rest @ ..] => {
            let Some(execution) = Execution::parse(rest) else {
                return usage();
            };
            args = execution.forwarded(project);
            text = !execution.json;
            input = Some(execution.code);
        }
        _ => {}
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut command = spawn(&transport, &refs);
    command
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(if output.is_some() {
            Stdio::piped()
        } else {
            Stdio::inherit()
        })
        .stderr(Stdio::inherit());
    let unreachable = |message: &str| {
        if text {
            eprintln!("Error (device_unreachable): {message}");
            ExitCode::from(2)
        } else {
            refused("device_unreachable", message)
        }
    };
    let Ok(mut child) = command.spawn() else {
        return unreachable("the device's transport did not start");
    };
    // The code is written whole and stdin closed, so the device's CLI reads it to its end.
    if let (Some(code), Some(mut stdin)) = (input, child.stdin.take())
        && stdin.write_all(code.as_bytes()).await.is_err()
    {
        return unreachable("the device did not take the code");
    }
    let mut bytes = Vec::new();
    if let Some(mut stdout) = child.stdout.take() {
        let limit = artifact::READ_LIMIT + 1;
        if (&mut stdout)
            .take(limit)
            .read_to_end(&mut bytes)
            .await
            .is_err()
        {
            return unreachable("the device's answer was cut off");
        }
    }
    let Ok(status) = child.wait().await else {
        return unreachable("the device's transport failed");
    };
    // ssh answers 255 for its own failures, never the CLI's.
    if transport.kind() == "ssh" && status.code() == Some(255) {
        return unreachable("ssh could not reach the device");
    }
    if let Some(file) = output {
        if !status.success() {
            std::io::Write::write_all(&mut std::io::stdout(), &bytes).ok();
        } else if bytes.len() as u64 > artifact::READ_LIMIT
            || std::fs::write(&file, &bytes).is_err()
        {
            return refused(
                "unavailable",
                "the artifact could not be written to the file",
            );
        } else {
            print(&serde_json::json!({ "written": file, "bytes": bytes.len() }));
        }
    }
    exit_code(status)
}

#[cfg(any(unix, windows))]
fn exit_code(status: std::process::ExitStatus) -> ExitCode {
    match status.code() {
        Some(code) => ExitCode::from(u8::try_from(code).unwrap_or(2)),
        None => ExitCode::from(2),
    }
}

/// Every configured device and its status, asked of all of them at once.
#[cfg(any(unix, windows))]
async fn devices() -> ExitCode {
    let devices = match device::Devices::load() {
        Ok(devices) => devices,
        Err(error) => {
            return refused(
                error.code(),
                "devices.json in the nddev-browseruse configuration directory is not a valid private device list",
            );
        }
    };
    let probes = devices.iter().map(|(name, transport)| {
        let (name, transport) = (name.clone(), transport.clone());
        async move {
            let mut command = spawn(&transport, &["status"]);
            command
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            let answer = tokio::time::timeout(DEVICE_STATUS_TIMEOUT, command.output()).await;
            // A device that answers reports its own state, such as `unavailable` when its browser
            // has no connected extension; only a device that does not answer is unreachable.
            let reply = match answer {
                Ok(Ok(output)) => serde_json::from_slice::<serde_json::Value>(&output.stdout)
                    .ok()
                    .filter(serde_json::Value::is_object)
                    .map(|reply| (output.status.success(), reply)),
                _ => None,
            };
            let kind = transport.kind();
            match reply {
                Some((true, status)) => {
                    serde_json::json!({ "name": name, "transport": kind, "status": status })
                }
                Some((false, refusal)) if refusal["error"].is_string() => {
                    serde_json::json!({ "name": name, "transport": kind, "error": refusal["error"] })
                }
                _ => serde_json::json!({ "name": name, "transport": kind, "error": "device_unreachable" }),
            }
        }
    });
    print(&concurrently(probes.collect()).await);
    ExitCode::SUCCESS
}

// Runs the probes concurrently and keeps their order.
#[cfg(any(unix, windows))]
async fn concurrently<F: std::future::Future<Output = serde_json::Value> + Send + 'static>(
    futures: Vec<F>,
) -> Vec<serde_json::Value> {
    let handles: Vec<_> = futures.into_iter().map(tokio::spawn).collect();
    let mut answers = Vec::with_capacity(handles.len());
    for handle in handles {
        answers.push(
            handle
                .await
                .unwrap_or_else(|_| serde_json::json!({ "error": "device_unreachable" })),
        );
    }
    answers
}

/// A session's artifacts on this device: their list, or one file's bytes on stdout or into a file.
#[cfg(any(unix, windows))]
/// The project's activity journal as JSON lines (docs/observability.md), read here without the
/// host, so it also answers while no browser runs.
#[cfg(any(unix, windows))]
fn activity_command(project: &str, words: &[&str]) -> ExitCode {
    let Some(query) = activity::Query::parse(words) else {
        return usage();
    };
    if !protocol::valid_project(project) {
        return refused("invalid_request", "the project name is not valid");
    }
    let directory = match install::state_dir() {
        Ok(state) => state.join("activity").join(project),
        Err(error) => return failed(&Error::Io(error)),
    };
    match activity::read(&directory, &query) {
        Ok(lines) => {
            let mut out = std::io::stdout().lock();
            for line in lines {
                if std::io::Write::write_all(&mut out, format!("{line}\n").as_bytes()).is_err() {
                    return ExitCode::from(2);
                }
            }
            ExitCode::SUCCESS
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            refused("not_found", "the activity journal holds no such body")
        }
        Err(_) => refused("unavailable", "the activity journal could not be read"),
    }
}

/// A recording's events as JSON lines, or the path of the frame closest to one event, read from
/// the activity journal here without the host.
#[cfg(any(unix, windows))]
fn recorder_command(project: &str, frame: bool, words: &[&str]) -> ExitCode {
    let Some(query) = activity::Recorder::parse(frame, words) else {
        return usage();
    };
    if !protocol::valid_project(project) {
        return refused("invalid_request", "the project name is not valid");
    }
    let directory = match install::state_dir() {
        Ok(state) => state.join("activity").join(project),
        Err(error) => return failed(&Error::Io(error)),
    };
    let lines = if frame {
        activity::recorder_frame(&directory, &query).map(|path| vec![path.display().to_string()])
    } else {
        activity::recorder_events(&directory, &query)
    };
    match lines {
        Ok(lines) => {
            let mut out = std::io::stdout().lock();
            for line in lines {
                if std::io::Write::write_all(&mut out, format!("{line}\n").as_bytes()).is_err() {
                    return ExitCode::from(2);
                }
            }
            ExitCode::SUCCESS
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => refused(
            "not_found",
            "the activity journal holds no such recording, event or frame",
        ),
        Err(_) => refused("unavailable", "the activity journal could not be read"),
    }
}

#[cfg(any(unix, windows))]
fn artifact_command(project: &str, words: &[&str]) -> ExitCode {
    match words {
        ["list"] => match artifact::list(project) {
            Ok(entries) => {
                print(&entries);
                ExitCode::SUCCESS
            }
            Err(error) => failed(&Error::Io(error)),
        },
        [path] | [path, "--output", _] => match artifact::read(project, path) {
            Ok(bytes) => match words {
                [_, "--output", file] => match std::fs::write(file, &bytes) {
                    Ok(()) => {
                        print(&serde_json::json!({ "written": file, "bytes": bytes.len() }));
                        ExitCode::SUCCESS
                    }
                    Err(_) => refused(
                        "unavailable",
                        "the artifact could not be written to the file",
                    ),
                },
                _ => match std::io::Write::write_all(&mut std::io::stdout(), &bytes) {
                    Ok(()) => ExitCode::SUCCESS,
                    Err(_) => ExitCode::from(2),
                },
            },
            Err(error) => failed(&Error::Io(error)),
        },
        _ => usage(),
    }
}

#[cfg(any(unix, windows))]
fn host_error(error: &host::HostError) -> &'static str {
    match error {
        host::HostError::Origin => "origin_rejected",
        host::HostError::Busy => "busy",
        host::HostError::Io(error) => error.code(),
    }
}

#[cfg(any(unix, windows))]
fn recovery_input() -> Option<Vec<u8>> {
    use std::io::Read;
    let mut bytes = Vec::new();
    std::io::stdin().take(4097).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= 4096).then_some(bytes)
}

#[cfg(any(unix, windows))]
async fn retry_host<T, F>(mut operation: impl FnMut() -> F) -> Result<T, Error>
where
    F: std::future::Future<Output = Result<T, Error>>,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut delay = Duration::from_millis(100);
    loop {
        let result = operation().await;
        // Both codes mean this request was refused before any effect. A lost reply is uncertain.
        if !matches!(
            result,
            Err(Error::Refused(protocol::Refusal::HostUnavailable)
                | Error::Io(nddev_browseruse::IoError::Unavailable))
        ) || tokio::time::Instant::now() + delay >= deadline
        {
            return result;
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(1));
    }
}

#[cfg(any(unix, windows))]
async fn client(words: &[&str]) -> ExitCode {
    let client = match BrowserUseClient::for_current_user() {
        Ok(client) => client,
        Err(error) => return failed(&error),
    };
    let cancellation = CancellationToken::new();
    let result = match words {
        ["capabilities"] => client
            .capabilities(cancellation)
            .await
            .map(|value| print(&value)),
        _ if matches!(words, ["status"] | ["status", "--explain"] | ["doctor"]) => {
            let explain = !matches!(words, ["status"]);
            match client.status(cancellation.clone()).await {
                Ok(mut status) => {
                    let capabilities = client.capabilities(cancellation).await.ok();
                    status.group_control =
                        Some(capabilities.as_ref().is_some_and(|c| c.group_control));
                    status.terminal_groups =
                        Some(capabilities.as_ref().is_some_and(|c| c.terminal_groups));
                    status.orphan_cleanup =
                        Some(capabilities.as_ref().is_some_and(|c| c.orphan_cleanup));
                    if explain {
                        let mut value = serde_json::to_value(&status).unwrap_or_default();
                        value["explanation"] = serde_json::json!(status_explanation(&status));
                        print(&value);
                    } else {
                        print(&status);
                    }
                    Ok(())
                }
                Err(error) => Err(error),
            }
        }
        ["update"] => client.update(cancellation).await.map(|(reload, restart)| {
            print(&serde_json::json!({ "reload": reload, "restart": restart }))
        }),
        ["session", "new", project] => retry_host(|| client.open(project, cancellation.clone()))
            .await
            .map(|session| print(&session)),
        ["session", "new", project, "--recoverable"] => {
            match retry_host(|| client.create_owned(project, cancellation.clone())).await {
                Ok(session) => retry_host(|| client.open_owned(&session, cancellation.clone()))
                    .await
                    .map(|_| print(&session)),
                Err(error) => Err(error),
            }
        }
        ["session", "reclaim"] => {
            let Some(bytes) = recovery_input() else {
                return usage();
            };
            let Ok(session) = serde_json::from_slice(&bytes) else {
                return usage();
            };
            client
                .reclaim(&session, cancellation)
                .await
                .map(|()| print(&serde_json::json!({ "reclaimed": true })))
        }
        ["session", "ownership"] => client.ownership(cancellation).await.map(|inventory| {
            if inventory.warning {
                eprintln!("Warning: browseruse tab count has reached the configured threshold.");
            }
            print(&inventory)
        }),
        ["session", "list"] => match client.sessions(cancellation.clone()).await {
            Ok(sessions) => {
                let mut rows: Vec<_> = sessions.iter().map(|row| serde_json::json!(row)).collect();
                match client.ownership(cancellation).await {
                    Ok(inventory) => {
                        if inventory.warning {
                            eprintln!(
                                "Warning: browseruse tab count has reached the configured threshold."
                            );
                        }
                        for group in inventory.groups {
                            if matches!(
                                group.state,
                                nddev_browseruse_contract::OwnershipState::Active
                                    | nddev_browseruse_contract::OwnershipState::Idle
                            ) {
                                continue;
                            }
                            let mut row = serde_json::json!({
                                "project": group.identity.project, "tabs": group.tabs,
                                "executor": false, "ownership": group,
                            });
                            if matches!(
                                group.state,
                                nddev_browseruse_contract::OwnershipState::Quarantined
                            ) {
                                row["notice"] = "Owner unknown; for the owner to review.".into();
                            }
                            rows.push(row);
                        }
                        for group in inventory.owner_review {
                            rows.push(serde_json::json!({
                                "project": group.project, "tabs": group.tabs, "executor": false,
                                "ownership": "owner_unknown",
                                "notice": "Owner unknown; for the owner to review.",
                            }));
                        }
                    }
                    Err(Error::Refused(
                        protocol::Refusal::ExtensionUnavailable | protocol::Refusal::InvalidRequest,
                    )) => {
                        eprintln!("Browser extension does not expose durable tab ownership.");
                    }
                    Err(error) => return failed(&error),
                }
                print(&rows);
                Ok(())
            }
            Err(error) => Err(error),
        },
        // Closing a session closes its tabs unless the agent keeps them for the owner;
        // `--close-tabs` stays accepted for scripts written before that was the default.
        ["session", "close", project] | ["session", "close", project, "--close-tabs"] => client
            .close(project, true, cancellation)
            .await
            .map(|()| print(&serde_json::json!({ "closed": project }))),
        ["session", "close", project, "--keep-tabs"] => client
            .close(project, false, cancellation)
            .await
            .map(|()| print(&serde_json::json!({ "closed": project }))),
        ["-s", project, rest @ ..] => {
            // The recorder commands are its helper's calls, run as the session's code.
            let execution = match rest {
                ["recorder", action @ ("start" | "stop" | "status")] => Some(Execution {
                    code: format!("return await recorder.{action}()"),
                    timeout: Duration::from_secs(20),
                    expect: None,
                    json: false,
                }),
                ["recorder", ..] => None,
                _ => Execution::parse(rest),
            };
            let Some(execution) = execution else {
                return usage();
            };
            return match retry_host(|| {
                client.execute(
                    project,
                    &execution.code,
                    execution.timeout,
                    execution.expect.clone(),
                    cancellation.clone(),
                )
            })
            .await
            {
                Ok(outcome) if execution.json => {
                    print(&outcome);
                    if outcome.failure.is_none() {
                        ExitCode::SUCCESS
                    } else {
                        ExitCode::from(1)
                    }
                }
                // Agents read plain text: the result on stdout, a failed script's on stderr.
                Ok(outcome) if outcome.failure.is_none() => {
                    println!("{}", outcome.output);
                    ExitCode::SUCCESS
                }
                Ok(outcome) => {
                    eprintln!("{}", outcome.output);
                    ExitCode::from(1)
                }
                Err(error) if execution.json => failed(&error),
                Err(error) => {
                    eprintln!("Error ({}): {error}", code(&error));
                    ExitCode::from(2)
                }
            };
        }
        _ => return usage(),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => failed(&error),
    }
}

#[cfg(any(unix, windows))]
struct Execution {
    code: String,
    timeout: Duration,
    expect: Option<Document>,
    /// The protocol answer as JSON, for scripts and embedding applications; agents read the text form.
    json: bool,
}

#[cfg(any(unix, windows))]
impl Execution {
    fn parse(mut words: &[&str]) -> Option<Self> {
        let configured = nddev_browseruse::configuration::effective()
            .ok()?
            .native
            .execution_timeout_ms;
        let (mut code, mut timeout, mut expect, mut json) =
            (None, Duration::from_millis(configured), None, false);
        loop {
            let (flag, value, rest) = match words {
                [] => break,
                ["--json", rest @ ..] => {
                    json = true;
                    words = rest;
                    continue;
                }
                [flag, value, rest @ ..] => (*flag, *value, rest),
                _ => return None,
            };
            match flag {
                "-e" => code = Some(value.to_owned()),
                "-f" if value == "-" => code = Some(read_stdin()?),
                "-f" => code = Some(read_code(value)?),
                // The host refuses a deadline outside its bound; the usage names it here.
                "--timeout" => {
                    let ms = value
                        .parse()
                        .ok()
                        .filter(|ms| protocol::valid_execution(*ms))?;
                    timeout = Duration::from_millis(ms);
                }
                "--expect" => {
                    let (target, document) = value.split_once(':')?;
                    expect = Some(Document {
                        target: target.into(),
                        document: document.into(),
                    });
                }
                _ => return None,
            }
            words = rest;
        }
        let code = code.filter(|code| code.len() <= CODE_LIMIT)?;
        Some(Self {
            code,
            timeout,
            expect,
            json,
        })
    }
}

#[cfg(any(unix, windows))]
impl Execution {
    /// The arguments that run this execution on a device, its code coming on stdin.
    fn forwarded(&self, project: &str) -> Vec<String> {
        let mut args: Vec<String> = ["-s", project, "-f", "-"].map(String::from).to_vec();
        args.extend(["--timeout".into(), self.timeout.as_millis().to_string()]);
        if let Some(expect) = &self.expect {
            args.extend([
                "--expect".into(),
                format!("{}:{}", expect.target, expect.document),
            ]);
        }
        if self.json {
            args.push("--json".into());
        }
        args
    }
}

// Code given on stdin, as a device's CLI receives it.
#[cfg(any(unix, windows))]
fn read_stdin() -> Option<String> {
    use std::io::Read;
    let mut code = String::new();
    std::io::stdin()
        .take(CODE_LIMIT as u64 + 1)
        .read_to_string(&mut code)
        .ok()?;
    (code.len() <= CODE_LIMIT).then_some(code)
}

#[cfg(any(unix, windows))]
fn read_code(path: &str) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    (metadata.len() <= CODE_LIMIT as u64)
        .then(|| std::fs::read_to_string(path).ok())
        .flatten()
}

#[cfg(any(unix, windows))]
fn configure_native(words: &[&str]) -> ExitCode {
    let mut values = nddev_browseruse::configuration::NativeOverrides::default();
    let mut rest = words;
    while let [flag, value, tail @ ..] = rest {
        match *flag {
            "--runtime-dir" => values.runtime_directory = Some((*value).into()),
            "--default-device" => values.default_device = Some((*value).into()),
            "--default-phone" => values.default_phone = Some((*value).into()),
            "--adb-server" => values.adb_server = Some((*value).into()),
            _ => return usage(),
        }
        rest = tail;
    }
    if !rest.is_empty() {
        return usage();
    }
    match nddev_browseruse::configuration::configure(&values) {
        Ok(()) => {
            print(&serde_json::json!({ "configured": true, "restart_required": true }));
            ExitCode::SUCCESS
        }
        Err(error) => failed(&Error::Io(error)),
    }
}

#[cfg(any(unix, windows))]
fn install_host(words: &[&str]) -> ExitCode {
    let (mut bun, mut executor, mut explicit_directory) = (None, None, None);
    let mut values = nddev_browseruse::configuration::NativeOverrides::default();
    let mut additional_ids = Vec::new();
    let mut browsers = Vec::new();
    let mut rest = words;
    while let [flag, value, tail @ ..] = rest {
        match *flag {
            "--bun" => bun = Some(PathBuf::from(value)),
            "--executor" => executor = Some(PathBuf::from(value)),
            "--runtime-dir" => values.runtime_directory = Some((*value).into()),
            "--adb-server" => values.adb_server = Some((*value).into()),
            "--extension-id" if additional_ids.len() < 8 => additional_ids.push((*value).into()),
            // Windows browsers find hosts only through the registry key of a named browser.
            "--host-dir" if cfg!(unix) => explicit_directory = Some(PathBuf::from(value)),
            "--browser" => match install::Browser::parse(value) {
                Some(chosen) => {
                    if !browsers.contains(&chosen) {
                        browsers.push(chosen);
                    }
                }
                None => return usage(),
            },
            _ => return usage(),
        }
        rest = tail;
    }
    let (Some(bun), Some(executor), []) = (bun, executor, rest) else {
        return usage();
    };
    if explicit_directory.is_some() && !browsers.is_empty() {
        return usage();
    }
    let directories: Vec<(
        Option<install::Browser>,
        Result<PathBuf, nddev_browseruse::IoError>,
    )> = if let Some(directory) = explicit_directory {
        vec![(None, Ok(directory))]
    } else if browsers.is_empty() {
        return usage();
    } else {
        browsers
            .iter()
            .map(|browser| (Some(*browser), install::host_directory(*browser)))
            .collect()
    };
    let installed = (|| {
        let host = std::env::current_exe().map_err(|_| nddev_browseruse::IoError::Unavailable)?;
        let mut installations = Vec::new();
        for (_browser, directory) in directories {
            let directory = directory?;
            let installation = install::install_with_options(
                &host,
                &directory,
                &bun,
                &executor,
                &values,
                &additional_ids,
            )?;
            #[cfg(windows)]
            install::register(
                _browser.ok_or(nddev_browseruse::IoError::InvalidConfiguration)?,
                &installation.manifest,
            )?;
            installations.push(installation);
        }
        Ok::<Vec<install::Installation>, nddev_browseruse::IoError>(installations)
    })();
    match installed {
        Ok(installations) => {
            if let [installation] = installations.as_slice() {
                print(&serde_json::json!({
                    "manifest": installation.manifest,
                    "config": installation.config,
                    "extension_ids": installation.extension_ids,
                }));
            } else {
                print(&serde_json::json!({
                    "installations": installations.iter().map(|installation| serde_json::json!({
                        "manifest": installation.manifest,
                        "config": installation.config,
                        "extension_ids": installation.extension_ids,
                    })).collect::<Vec<_>>(),
                }));
            }
            ExitCode::SUCCESS
        }
        Err(error) => failed(&Error::Io(error)),
    }
}

#[cfg(any(unix, windows))]
fn print<T: serde::Serialize>(value: &T) {
    if let Ok(text) = serde_json::to_string(value) {
        println!("{text}");
    }
}

#[cfg(any(unix, windows))]
fn failed(error: &Error) -> ExitCode {
    print(&serde_json::json!({ "error": code(error), "message": error.to_string() }));
    ExitCode::from(2)
}

#[cfg(any(unix, windows))]
fn code(error: &Error) -> &'static str {
    match error {
        Error::Io(error) => error.code(),
        Error::Refused(refusal) => refusal.code(),
        Error::InvalidResponse => "invalid_response",
        Error::UnsupportedPlatform => "unsupported_platform",
    }
}

#[cfg(all(test, any(unix, windows)))]
#[tokio::test]
async fn host_retry_stops_on_an_interrupted_request() {
    use std::future::ready;

    let mut attempts = 0;
    let result = retry_host(|| {
        attempts += 1;
        ready(Err::<(), _>(match attempts {
            1 => Error::Refused(protocol::Refusal::HostUnavailable),
            _ => Error::Io(nddev_browseruse::IoError::HostInterrupted),
        }))
    })
    .await;
    assert_eq!(attempts, 2);
    assert!(matches!(
        result,
        Err(Error::Io(nddev_browseruse::IoError::HostInterrupted))
    ));
}

fn usage() -> ExitCode {
    eprintln!("{USAGE}");
    ExitCode::from(2)
}
