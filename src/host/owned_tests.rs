//! Protocol/lifetime fixtures, not browser-provider acceptance.
use super::observation::Observation;
use super::*;

fn fixture() -> (Arc<Host>, mpsc::Receiver<Vec<u8>>, tempfile::TempDir) {
    let root = tempfile::tempdir().unwrap();
    let runtime = root.path().join("runtime");
    runtime::private_directory(&runtime).unwrap();
    runtime::private_directory(&runtime.join("sessions")).unwrap();
    let executor = root.path().join("inert.ts");
    std::fs::write(&executor, b"").unwrap();
    let (outbound, queue) = mpsc::channel(16);
    let host = Arc::new(Host {
        config: Config {
            lifecycle: nddev_browseruse_contract::LifecycleSettings {
                idle_timeout_ms: 300_000,
                sweep_interval_ms: 1000,
                orphan_grace_ms: 10_000,
                groups_limit: 32,
                session_tab_limit: 32,
                project_tab_limit: 32,
                total_tab_limit: 48,
                warning_tabs: 4,
                recording_heartbeat_ms: 10000,
                recording_lease_ms: 30000,
            },
            executor_settings: crate::configuration::ExecutorSettings {
                execution: nddev_browseruse_contract::ExecutionSettings {
                    pending_steps: 16,
                    recent_steps: 8,
                    snapshot_timeout_ms: 1000,
                },
                activity: crate::configuration::ActivitySettings {
                    batch_records: 4,
                    batch_bytes: 4096,
                    queue_records: 16,
                    queue_bytes: 8192,
                    send_delay_ms: 20,
                    body_bytes: 1024,
                    network_tasks: 2,
                },
                recorder: crate::configuration::RecorderSettings {
                    frame_interval_ms: 100,
                    frame_bytes: 4096,
                    max_bytes: 8192,
                    max_ms: 5000,
                    queued_frames: 2,
                    queued_bytes: 8192,
                    queued_events: 4,
                    secret_cache: 4,
                    secret_timeout_ms: 100,
                    jpeg_quality: 70,
                    max_edge: 1280,
                    frame_targets: 2,
                },
            },
            diagnostics: crate::diagnostics::Policy::default(),
            runtime: runtime.clone(),
            bun: std::env::current_exe().unwrap(),
            executor,
            host_config: None,
            activity: root.path().join("activity"),
            sessions: runtime.join("sessions"),
        },
        installed: None,
        cdp_socket: runtime.join("cdp.sock"),
        outbound,
        pending: Mutex::default(),
        next_request: AtomicU64::new(1),
        state: Mutex::new(State {
            connected: true,
            contract: Some(CONTRACT),
            ..State::default()
        }),
        binary: None,
        restart: tokio::sync::Notify::new(),
    });
    (host, queue, root)
}

async fn message(queue: &mut mpsc::Receiver<Vec<u8>>) -> Value {
    let frame = tokio::time::timeout(CONTROL_IO, queue.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        u32::from_ne_bytes(frame[..4].try_into().unwrap()) as usize,
        frame.len() - 4
    );
    serde_json::from_slice(&frame[4..]).unwrap()
}

fn answer(host: &Arc<Host>, request: &Value) {
    let result = if request["type"] == "release" {
        let mut released = json!({ "released": true });
        if let Some(recovery) = request.get("recovery") {
            released["recovery"] = recovery.clone();
        }
        if request["terminate"] == true {
            released["terminated"] = json!(true);
        }
        released
    } else {
        json!({ "tabs": [] })
    };
    host.on_extension(json!({ "type": "result", "id": request["id"], "result": result }));
}

#[tokio::test]
async fn discovery_reports_this_hosts_loaded_contract_without_creating_browser_work() {
    let (host, mut queue, _root) = fixture();
    let Reply::Capabilities(caps) = host.handle(Request::Capabilities).await else {
        panic!("capabilities were not returned");
    };
    assert_eq!(caps.protocol, crate::protocol::VERSION);
    assert_eq!(caps.host.version, env!("CARGO_PKG_VERSION"));
    assert_eq!(caps.idle_timeout_ms, host.config.lifecycle.idle_timeout_ms);
    assert!(caps.browser_ready && caps.owned_sessions && caps.cancellation && caps.drained_close);
    assert!(!caps.group_control && !caps.terminal_groups);
    assert!(!caps.durable_ownership && !caps.orphan_cleanup);
    assert!(matches!(
        host.handle(Request::Ownership).await,
        Reply::Refused {
            refusal: Refusal::ExtensionUnavailable
        }
    ));
    assert!(host.state().sessions.is_empty());
    assert!(host.pending().is_empty());
    assert!(queue.try_recv().is_err());
}

#[tokio::test]
async fn reload_and_session_admission_cannot_overlap() {
    let (mut host, mut queue, root) = fixture();
    let manifest = root.path().join("manifest.json");
    std::fs::write(&manifest, br#"{"version":"0.0.2"}"#).unwrap();
    Arc::get_mut(&mut host).unwrap().installed = Some(manifest);
    let owned = host.create_owned("work").unwrap();
    host.on_extension(json!({
        "type": "hello", "enabled": true, "version": "0.0.1", "contract": CONTRACT
    }));
    assert_eq!(message(&mut queue).await["type"], "features");
    assert!(
        queue.try_recv().is_err(),
        "hello queued reload with a live session"
    );
    assert!(matches!(
        host.handle(Request::Update).await,
        Reply::Updated {
            reload: false,
            restart: false
        }
    ));
    assert!(
        queue.try_recv().is_err(),
        "update queued reload with a live session"
    );

    assert!(matches!(
        host.handle(Request::CloseOwned {
            session: owned,
            close_tabs: false
        })
        .await,
        Reply::Closed
    ));
    assert!(matches!(
        host.handle(Request::Update).await,
        Reply::Updated {
            reload: true,
            restart: false
        }
    ));
    assert_eq!(
        message(&mut queue).await,
        json!({"type":"reload", "version":"0.0.2"})
    );
    assert!(matches!(host.create_owned("late"), Err(Refusal::Busy)));
    host.on_extension(json!({"type":"reloadSkipped", "version":"0.0.2"}));
    assert!(host.create_owned("late").is_ok());
}

#[tokio::test]
async fn browser_update_fences_new_sessions_and_waits_for_verified_release() {
    let (mut host, mut queue, root) = fixture();
    let manifest = root.path().join("manifest.json");
    std::fs::write(&manifest, br#"{"version":"0.0.2"}"#).unwrap();
    Arc::get_mut(&mut host).unwrap().installed = Some(manifest);
    host.on_extension(json!({
        "type": "hello", "enabled": true, "version": "0.0.1", "contract": CONTRACT,
        "fixedFolderReload": false
    }));
    assert_eq!(message(&mut queue).await["type"], "features");
    assert!(queue.try_recv().is_err());
    assert!(matches!(
        host.handle(Request::Update).await,
        Reply::Updated {
            reload: false,
            restart: false
        }
    ));

    let session = host.create_owned("existing").unwrap();
    let _client = opened_client(&host, &session, 1);
    host.on_extension(json!({"type":"browserUpdatePending", "version":"0.0.3"}));
    assert!(matches!(host.create_owned("new"), Err(Refusal::Busy)));
    let Ok(mut work) = host.session_work_kind("existing", 1, WorkKind::Cdp) else {
        panic!("the pending update interrupted admitted work");
    };
    work.settle();
    drop(work);
    assert!(queue.try_recv().is_err());

    let closing = {
        let host = host.clone();
        tokio::spawn(async move {
            host.handle(Request::CloseOwned {
                session,
                close_tabs: false,
            })
            .await
        })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["type"], "release");
    host.browser_update_ready(&mut host.state());
    assert!(queue.try_recv().is_err());
    answer(&host, &release);
    assert!(matches!(closing.await.unwrap(), Reply::Closed));
    host.browser_update_ready(&mut host.state());
    assert_eq!(
        message(&mut queue).await,
        json!({"type":"browserUpdateReady", "version":"0.0.3"})
    );

    host.on_extension(json!({"type":"reloadSkipped", "version":"0.0.3"}));
    host.on_extension(json!({"type":"browserUpdatePending", "version":"0.0.3"}));
    assert!(matches!(host.create_owned("new"), Err(Refusal::Busy)));
    assert!(queue.try_recv().is_err());
    host.on_extension(json!({"type":"browserUpdatePending", "version":"0.0.4"}));
    assert_eq!(
        message(&mut queue).await,
        json!({"type":"browserUpdateReady", "version":"0.0.4"})
    );
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn an_incumbent_worker_reloads_under_the_admission_gate() {
    let (mut host, mut queue, root) = fixture();
    let manifest = root.path().join("manifest.json");
    std::fs::write(&manifest, br#"{"version":"0.2.15"}"#).unwrap();
    Arc::get_mut(&mut host).unwrap().installed = Some(manifest);

    host.on_extension(json!({
        "type": "hello", "enabled": true, "version": "0.2.14", "contract": CONTRACT
    }));

    assert_eq!(message(&mut queue).await["type"], "features");
    assert_eq!(
        message(&mut queue).await,
        json!({"type":"reload", "version":"0.2.15"})
    );
    assert!(matches!(host.create_owned("late"), Err(Refusal::Busy)));
}

async fn assert_handoff_admission(host: &Host, pending: bool) {
    match host.create_owned("admission-probe") {
        Err(Refusal::Busy) if pending => {}
        Ok(session) if !pending => assert!(matches!(
            host.handle(Request::CloseOwned {
                session,
                close_tabs: false,
            })
            .await,
            Reply::Closed
        )),
        _ => panic!("admission did not match pending reload: {pending}"),
    }
}

async fn generated_reload_request(
    host: &Arc<Host>,
    queue: &mut mpsc::Receiver<Vec<u8>>,
    worker: &str,
    target: &str,
    hello: bool,
    reload: bool,
) {
    if hello {
        host.on_extension(json!({
            "type": "hello", "enabled": true, "version": worker, "contract": CONTRACT,
        }));
        assert_eq!(message(queue).await["type"], "features");
    } else {
        let Reply::Updated {
            reload: queued,
            restart: false,
        } = host.handle(Request::Update).await
        else {
            panic!("unexpected update reply");
        };
        assert_eq!(queued, reload);
    }
    if reload {
        assert_eq!(
            message(queue).await,
            json!({"type": "reload", "version": target})
        );
    }
    assert!(queue.try_recv().is_err(), "unexpected extra native frame");
}

#[tokio::test]
async fn generated_native_handoffs_gate_admission_only_while_the_reload_is_live() {
    for (worker, target) in [("0.2.14", "0.2.15"), ("0.2.15", "0.2.14")] {
        for hello in [false, true] {
            for owns_session in [false, true] {
                for terminal in ["skipped", "consumed", "lost"] {
                    let (mut host, mut queue, root) = fixture();
                    let manifest = root.path().join("manifest.json");
                    std::fs::write(&manifest, json!({"version": worker}).to_string()).unwrap();
                    Arc::get_mut(&mut host).unwrap().installed = Some(manifest.clone());
                    generated_reload_request(&host, &mut queue, worker, target, true, false).await;
                    assert_handoff_admission(&host, false).await;
                    let owned = owns_session.then(|| host.create_owned("work").unwrap());

                    std::fs::write(&manifest, json!({"version": target}).to_string()).unwrap();
                    generated_reload_request(
                        &host,
                        &mut queue,
                        worker,
                        target,
                        hello,
                        owned.is_none(),
                    )
                    .await;
                    assert_handoff_admission(&host, owned.is_none()).await;
                    if let Some(session) = owned {
                        assert_eq!(host.state().sessions.len(), 1);
                        assert!(matches!(
                            host.handle(Request::CloseOwned {
                                session,
                                close_tabs: false
                            })
                            .await,
                            Reply::Closed
                        ));
                        assert_handoff_admission(&host, false).await;
                        generated_reload_request(&host, &mut queue, worker, target, hello, true)
                            .await;
                    }
                    assert_handoff_admission(&host, true).await;
                    generated_reload_request(&host, &mut queue, worker, target, !hello, false)
                        .await;
                    host.on_extension(json!({"type":"reloadSkipped", "version":worker}));
                    assert_handoff_admission(&host, true).await;

                    if terminal == "skipped" {
                        host.on_extension(json!({"type":"reloadSkipped", "version":target}));
                        assert_handoff_admission(&host, false).await;
                    } else {
                        drop(host);
                        let (mut replacement, mut queue, _replacement_root) = fixture();
                        Arc::get_mut(&mut replacement).unwrap().installed = Some(manifest);
                        let settled = terminal == "consumed";
                        let loaded = if settled { target } else { worker };
                        generated_reload_request(
                            &replacement,
                            &mut queue,
                            loaded,
                            target,
                            true,
                            !settled,
                        )
                        .await;
                        assert_handoff_admission(&replacement, !settled).await;
                        if !settled {
                            replacement
                                .on_extension(json!({"type":"reloadSkipped", "version":target}));
                            assert_handoff_admission(&replacement, false).await;
                        }
                    }
                }
            }
        }
    }
}

fn opened_client(host: &Host, handle: &OwnedSession, id: u64) -> mpsc::Receiver<String> {
    let (send, receive) = mpsc::channel(16);
    let mut state = host.state();
    let session = state.sessions.get_mut(handle.project()).unwrap();
    runtime::private_directory(&session.artifacts).unwrap();
    session.opened = true;
    session.client = Some(relay::Client::new(id, send, CancellationToken::new()));
    receive
}

fn forwarded(host: &Host, project: &str, client: u64, expired: bool) -> relay::Forward {
    let work = host
        .session_cdp_work(project, client)
        .unwrap_or_else(|_| panic!("synthetic current client was not admitted"));
    let permit = Arc::new(Semaphore::new(1)).try_acquire_owned().unwrap();
    let mut forward = relay::Forward::new(
        work,
        project.into(),
        client,
        json!(1),
        tab_session(1),
        permit,
    );
    if expired {
        forward.deadline = Instant::now();
    }
    forward
}

fn command() -> Value {
    json!({ "type": "cdp", "tab": 1, "method": "Runtime.evaluate", "params": {} })
}

#[tokio::test]
async fn expired_cdp_is_released_only_by_strict_ack_for_its_exact_life() {
    let (host, mut queue, _root) = fixture();
    let old = host.create_owned("project").unwrap();
    let life = host
        .session_life(old.project(), Some(old.generation()))
        .unwrap();
    let mut client = opened_client(&host, &old, 1);
    let expired = host
        .submit_cdp(command(), forwarded(&host, "project", 1, true))
        .unwrap_or_else(|_| panic!("current CDP enqueue failed"));
    let _ = message(&mut queue).await;
    host.expire_pending(Instant::now());
    assert_eq!(life.cdp_state.load(Ordering::Acquire), CDP_UNCERTAIN);
    assert!(!life.uncertain.load(Ordering::Acquire));
    assert_eq!(*life.pending.borrow(), 0);
    assert!(client.try_recv().unwrap().contains("error"));

    // An unanswered command still in the map is retired by release too. Its
    // retirement is not delivered as a fabricated successful command result.
    let pending = host
        .submit_cdp(command(), forwarded(&host, "project", 1, false))
        .unwrap_or_else(|_| panic!("current CDP enqueue failed"));
    let _ = message(&mut queue).await;
    let other = host.create_owned("other").unwrap();
    let other_life = host
        .session_life(other.project(), Some(other.generation()))
        .unwrap();
    let _other_client = opened_client(&host, &other, 2);
    let other_id = host
        .submit_cdp(command(), forwarded(&host, "other", 2, false))
        .unwrap_or_else(|_| panic!("other CDP enqueue failed"));
    let _ = message(&mut queue).await;
    let closed = {
        let host = host.clone();
        let old = old.clone();
        tokio::spawn(async move {
            host.handle(Request::CloseOwned {
                session: old,
                close_tabs: false,
            })
            .await
        })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["type"], "release");
    assert_eq!(life.cdp_state.load(Ordering::Acquire), CDP_UNCERTAIN);
    assert!(matches!(host.create_owned("project"), Err(Refusal::Busy)));
    answer(&host, &release);
    assert!(matches!(closed.await.unwrap(), Reply::Closed));
    assert_eq!(life.cdp_state.load(Ordering::Acquire), CDP_RELEASED);
    assert_eq!(*life.cdp_pending.borrow(), 0);
    assert!(!host.pending().contains_key(&expired));
    assert!(!host.pending().contains_key(&pending));
    assert!(host.pending().contains_key(&other_id));
    assert_eq!(*other_life.cdp_pending.borrow(), 1);
    assert_ne!(other_life.cdp_state.load(Ordering::Acquire), CDP_RELEASED);
    assert!(client.try_recv().is_err());
    let replacement = host.create_owned("project").unwrap();
    assert_ne!(replacement, old);
    host.on_extension(json!({ "type": "result", "id": pending, "result": { "late": true } }));
    assert_eq!(
        host.session_life("project", None).unwrap().generation,
        replacement.generation()
    );
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn older_empty_release_ack_preserves_closed_admission_and_cdp_uncertainty() {
    let (host, mut queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let life = host.session_life("project", None).unwrap();
    let _client = opened_client(&host, &handle, 1);
    host.submit_cdp(command(), forwarded(&host, "project", 1, true))
        .unwrap_or_else(|_| panic!("current CDP enqueue failed"));
    let _ = message(&mut queue).await;
    host.expire_pending(Instant::now());
    let closed = {
        let host = host.clone();
        tokio::spawn(async move {
            host.handle(Request::CloseOwned {
                session: handle,
                close_tabs: false,
            })
            .await
        })
    };
    let release = message(&mut queue).await;
    host.on_extension(json!({ "type": "result", "id": release["id"], "result": {} }));
    assert!(matches!(
        closed.await.unwrap(),
        Reply::Refused {
            refusal: Refusal::ExtensionUnavailable
        }
    ));
    assert_eq!(life.cdp_state.load(Ordering::Acquire), CDP_UNCERTAIN);
    assert!(host.state().sessions["project"].closing);
    assert!(host.state().sessions["project"].artifacts.is_dir());
    assert!(matches!(host.create_owned("project"), Err(Refusal::Busy)));
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn unknown_lifecycle_mutation_cannot_be_discharged_as_cdp() {
    let (host, mut queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let life = host.session_life("project", None).unwrap();
    let _client = opened_client(&host, &handle, 1);
    host.submit_cdp(command(), forwarded(&host, "project", 1, true))
        .unwrap_or_else(|_| panic!("current CDP enqueue failed"));
    let _ = message(&mut queue).await;
    host.expire_pending(Instant::now());
    drop(PendingWork::new(life.clone()));
    assert!(matches!(
        host.handle(Request::CloseOwned {
            session: handle,
            close_tabs: false
        })
        .await,
        Reply::Refused {
            refusal: Refusal::Timeout
        }
    ));
    assert!(
        queue.try_recv().is_err(),
        "unresolved mutation reached release"
    );
    assert!(life.uncertain.load(Ordering::Acquire));
    assert_eq!(life.cdp_state.load(Ordering::Acquire), CDP_UNCERTAIN);
    assert!(matches!(host.create_owned("project"), Err(Refusal::Busy)));
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn lost_release_waiter_retains_lifecycle_uncertainty_after_expiry_and_late_result() {
    let (host, mut queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let life = host.session_life("project", None).unwrap();
    let _client = opened_client(&host, &handle, 1);
    host.submit_cdp(command(), forwarded(&host, "project", 1, true))
        .unwrap_or_else(|_| panic!("current CDP enqueue failed"));
    let _ = message(&mut queue).await;
    host.expire_pending(Instant::now());
    let closed = {
        let host = host.clone();
        let handle = handle.clone();
        tokio::spawn(async move {
            host.handle(Request::CloseOwned {
                session: handle,
                close_tabs: false,
            })
            .await
        })
    };
    let release = message(&mut queue).await;
    closed.abort();
    let _ = closed.await;
    assert_eq!(*life.pending.borrow(), 1);
    {
        let mut pending = host.pending();
        let Waiter::Reply { deadline, .. } =
            pending.get_mut(&release["id"].as_u64().unwrap()).unwrap()
        else {
            panic!("release was not lifecycle-owned");
        };
        *deadline = Instant::now();
    }
    host.expire_pending(Instant::now());
    assert_eq!(*life.pending.borrow(), 0);
    assert!(life.uncertain.load(Ordering::Acquire));
    answer(&host, &release); // This late, already-untracked reply cannot grant cleanup.
    assert!(matches!(
        host.handle(Request::CloseOwned {
            session: handle,
            close_tabs: false
        })
        .await,
        Reply::Refused {
            refusal: Refusal::Timeout
        }
    ));
    assert!(queue.try_recv().is_err());
    assert_eq!(life.cdp_state.load(Ordering::Acquire), CDP_UNCERTAIN);
    assert!(matches!(host.create_owned("project"), Err(Refusal::Busy)));
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn cdp_enqueue_refuses_full_queue_without_pending_or_uncertain_work() {
    let (host, mut queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let life = host.session_life("project", None).unwrap();
    let _client = opened_client(&host, &handle, 1);
    while host.outbound.try_send(Vec::new()).is_ok() {}
    assert!(matches!(
        host.submit_cdp(command(), forwarded(&host, "project", 1, false)),
        Err(Failure::Refused(Refusal::Busy))
    ));
    assert!(host.pending().is_empty());
    assert_eq!(*life.cdp_pending.borrow(), 0);
    assert_eq!(life.cdp_state.load(Ordering::Acquire), 0);
    while queue.try_recv().is_ok() {}
    let delayed = forwarded(&host, "project", 1, false);
    host.on_control(Some(Refusal::PermissionRequired), None, None);
    assert!(matches!(
        host.submit_cdp(command(), delayed),
        Err(Failure::Refused(Refusal::SessionNotFound))
    ));
    assert!(queue.try_recv().is_err());
    assert_eq!(*life.cdp_pending.borrow(), 0);
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn delayed_old_cdp_cannot_enqueue_into_a_replacement_even_with_the_same_client_id() {
    let (host, mut queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let life = host.session_life("project", None).unwrap();
    let _client = opened_client(&host, &handle, 1);
    let delayed = forwarded(&host, "project", 1, false);
    let closed = {
        let host = host.clone();
        tokio::spawn(async move {
            host.handle(Request::CloseOwned {
                session: handle,
                close_tabs: false,
            })
            .await
        })
    };
    let release = message(&mut queue).await;
    answer(&host, &release);
    assert!(matches!(closed.await.unwrap(), Reply::Closed));
    let replacement = host.create_owned("project").unwrap();
    let _replacement_client = opened_client(&host, &replacement, 1);
    assert!(matches!(
        host.submit_cdp(command(), delayed),
        Err(Failure::Refused(Refusal::SessionNotFound))
    ));
    assert!(queue.try_recv().is_err());
    assert_eq!(life.cdp_state.load(Ordering::Acquire), CDP_RELEASED);
    assert_eq!(*life.cdp_pending.borrow(), 0);
    assert_eq!(
        host.session_life("project", None).unwrap().generation,
        replacement.generation()
    );
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn reenabled_opened_generation_still_waits_for_its_strict_release_ack() {
    let (host, mut queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let life = host.session_life("project", None).unwrap();
    let _client = opened_client(&host, &handle, 1);
    host.on_control(Some(Refusal::PermissionRequired), None, None);
    host.on_control(None, None, None);
    let drained = {
        let host = host.clone();
        tokio::spawn(async move { host.drain_closing().await })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["type"], "release");
    assert!(life.stop.is_cancelled());
    assert!(matches!(host.create_owned("project"), Err(Refusal::Busy)));
    answer(&host, &release);
    drained.await.unwrap();
    let replacement = host.create_owned("project").unwrap();
    assert_ne!(replacement, handle);
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn disabled_then_enabled_before_sweep_still_finishes_the_canceled_generation() {
    let (host, mut queue, _root) = fixture();
    let old = host.reserve("legacy", false).unwrap();
    host.on_control(Some(Refusal::PermissionRequired), None, None);
    host.on_control(None, None, None);
    assert!(old.stop.is_cancelled());
    host.drain_closing().await;
    assert!(!host.state().sessions.contains_key("legacy"));
    let replacement = host.reserve("legacy", false).unwrap();
    assert!(!Arc::ptr_eq(&old, &replacement));
    assert!(queue.try_recv().is_err());
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn legacy_reopen_after_captured_drain_finishes_does_not_report_a_missing_session() {
    let (host, mut queue, _root) = fixture();
    let old = host.reserve("legacy", false).unwrap();
    let handle = OwnedSession::new("legacy", old.generation.clone());
    let _client = opened_client(&host, &handle, 1);
    host.on_control(Some(Refusal::PermissionRequired), None, None);
    host.on_control(None, None, None);
    let drained = {
        let host = host.clone();
        tokio::spawn(async move { host.drain_closing().await })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["type"], "release");
    let reopening = host.open("legacy");
    tokio::pin!(reopening);
    std::future::poll_fn(|cx| {
        assert!(std::future::Future::poll(reopening.as_mut(), cx).is_pending());
        std::task::Poll::Ready(())
    })
    .await;
    answer(&host, &release);
    drained.await.unwrap();
    let claim = tokio::select! {
        _result = reopening.as_mut() => panic!("a completed captured drain refused a fresh open"),
        claim = message(&mut queue) => claim,
    };
    assert_eq!(claim["type"], "claim");
    answer(&host, &claim);
    assert!(reopening.await.is_ok());
    assert!(!Arc::ptr_eq(
        &old,
        &host.session_life("legacy", None).unwrap()
    ));
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn legacy_reopen_after_captured_drain_never_adopts_another_replacement() {
    let (host, mut queue, _root) = fixture();
    let old = host.reserve("legacy", false).unwrap();
    let handle = OwnedSession::new("legacy", old.generation.clone());
    let _client = opened_client(&host, &handle, 1);
    host.on_control(Some(Refusal::PermissionRequired), None, None);
    host.on_control(None, None, None);
    let drained = {
        let host = host.clone();
        tokio::spawn(async move { host.drain_closing().await })
    };
    let release = message(&mut queue).await;
    let reopening = host.open("legacy");
    tokio::pin!(reopening);
    std::future::poll_fn(|cx| {
        assert!(std::future::Future::poll(reopening.as_mut(), cx).is_pending());
        std::task::Poll::Ready(())
    })
    .await;
    answer(&host, &release);
    drained.await.unwrap();
    let replacement = host.create_owned("legacy").unwrap();
    assert!(matches!(reopening.await, Err(Refusal::SessionNotFound)));
    assert_eq!(
        host.session_life("legacy", None).unwrap().generation,
        replacement.generation()
    );
    assert!(queue.try_recv().is_err());
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn legacy_open_drains_only_the_captured_closing_generation() {
    let (host, mut queue, _root) = fixture();
    let old = host.reserve("legacy", false).unwrap();
    host.on_control(Some(Refusal::PermissionRequired), None, None);
    host.on_control(None, None, None);
    let opened = {
        let host = host.clone();
        tokio::spawn(async move { host.open("legacy").await })
    };
    let claim = message(&mut queue).await;
    let replacement = host.session_life("legacy", None).unwrap();
    assert!(!Arc::ptr_eq(&old, &replacement));
    host.on_extension(json!({ "type": "result", "id": claim["id"],
        "error": { "code": "permission_required", "message": "permission_required" } }));
    assert!(matches!(
        opened.await.unwrap(),
        Err(Refusal::PermissionRequired)
    ));
    assert!(matches!(
        host.close_generation("legacy", &old, false, true).await,
        Err(Refusal::SessionNotFound)
    ));
    assert!(Arc::ptr_eq(
        &host.session_life("legacy", None).unwrap(),
        &replacement
    ));
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn legacy_open_reuses_its_pending_session_without_adopting_owned_reservations() {
    let (host, mut queue, _root) = fixture();
    host.reserve("legacy", false).unwrap();
    let legacy = host.open("legacy").await.unwrap();
    assert_eq!(legacy.project, "legacy");
    assert!(!legacy.executor);
    host.create_owned("owned").unwrap();
    assert!(matches!(host.open("owned").await, Err(Refusal::Busy)));
    assert!(queue.try_recv().is_err());
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn owned_handles_cannot_adopt_or_change_a_foreign_or_replaced_session() {
    let (host, mut queue, _root) = fixture();
    let original = host.create_owned("project").unwrap();
    assert!(matches!(host.create_owned("project"), Err(Refusal::Busy)));
    let foreign = OwnedSession::new(original.project(), "foreign");
    assert!(matches!(
        host.handle(Request::CloseOwned {
            session: foreign.clone(),
            close_tabs: true
        })
        .await,
        Reply::Refused {
            refusal: Refusal::SessionNotFound
        }
    ));
    assert!(matches!(
        host.handle(Request::OpenOwned { session: foreign }).await,
        Reply::Refused {
            refusal: Refusal::SessionNotFound
        }
    ));
    assert!(host.state().sessions.contains_key("project"));
    assert!(matches!(
        host.handle(Request::CloseOwned {
            session: original.clone(),
            close_tabs: false
        })
        .await,
        Reply::Closed
    ));
    let replacement = host.create_owned("project").unwrap();
    assert_ne!(original, replacement);
    for request in [
        Request::OpenOwned {
            session: original.clone(),
        },
        Request::CloseOwned {
            session: original.clone(),
            close_tabs: true,
        },
    ] {
        assert!(matches!(
            host.handle(request).await,
            Reply::Refused {
                refusal: Refusal::SessionNotFound
            }
        ));
    }
    assert!(matches!(
        host.session_life(original.project(), Some(original.generation())),
        Err(Refusal::SessionNotFound)
    ));
    assert_eq!(
        host.session_life(replacement.project(), Some(replacement.generation()))
            .unwrap()
            .generation,
        replacement.generation()
    );
    assert!(
        queue.try_recv().is_err(),
        "reservations and stale handles performed browser I/O"
    );
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn close_waits_for_late_open_and_prevents_new_generation_until_release_ack() {
    let (host, mut queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let opened = {
        let host = host.clone();
        let handle = handle.clone();
        tokio::spawn(async move { host.handle(Request::OpenOwned { session: handle }).await })
    };
    let claim = message(&mut queue).await;
    assert_eq!(claim["type"], "claim");
    let closed = {
        let host = host.clone();
        let handle = handle.clone();
        tokio::spawn(async move {
            host.handle(Request::CloseOwned {
                session: handle,
                close_tabs: false,
            })
            .await
        })
    };
    tokio::time::timeout(CONTROL_IO, async {
        while !host.state().sessions["project"].closing {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!closed.is_finished());
    assert!(matches!(host.create_owned("project"), Err(Refusal::Busy)));
    answer(&host, &claim);
    assert!(matches!(
        opened.await.unwrap(),
        Reply::Refused {
            refusal: Refusal::SessionNotFound
        }
    ));
    let release = message(&mut queue).await;
    assert_eq!(release["type"], "release");
    assert!(!closed.is_finished());
    assert!(matches!(host.create_owned("project"), Err(Refusal::Busy)));
    answer(&host, &release);
    assert!(matches!(closed.await.unwrap(), Reply::Closed));
    let replacement = host.create_owned("project").unwrap();
    assert_ne!(replacement, handle);
    assert!(matches!(
        host.handle(Request::OpenOwned { session: handle }).await,
        Reply::Refused {
            refusal: Refusal::SessionNotFound
        }
    ));
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn dropped_open_waiter_retains_pending_claim_until_actual_reply() {
    let (host, mut queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let life = host
        .session_life(handle.project(), Some(handle.generation()))
        .unwrap();
    let opened = {
        let host = host.clone();
        let handle = handle.clone();
        tokio::spawn(async move { host.handle(Request::OpenOwned { session: handle }).await })
    };
    let claim = message(&mut queue).await;
    opened.abort();
    let _ = opened.await;
    assert_eq!(*life.pending.borrow(), 1);
    let closed = {
        let host = host.clone();
        let handle = handle.clone();
        tokio::spawn(async move {
            host.handle(Request::CloseOwned {
                session: handle,
                close_tabs: false,
            })
            .await
        })
    };
    tokio::task::yield_now().await;
    assert!(!closed.is_finished());
    answer(&host, &claim);
    let release = message(&mut queue).await;
    answer(&host, &release);
    assert!(matches!(closed.await.unwrap(), Reply::Closed));
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn unacknowledged_action_holds_closed_admission_instead_of_claiming_cleanup() {
    let (host, _queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let life = host
        .session_life(handle.project(), Some(handle.generation()))
        .unwrap();
    drop(PendingWork::new(life));
    assert!(matches!(
        host.handle(Request::CloseOwned {
            session: handle,
            close_tabs: false
        })
        .await,
        Reply::Refused {
            refusal: Refusal::Timeout
        }
    ));
    assert!(host.state().sessions["project"].closing);
    assert!(matches!(host.create_owned("project"), Err(Refusal::Busy)));
    host.shutdown().await.unwrap();
}

#[cfg(target_os = "linux")]
async fn prepared_executor_fixture() -> (
    Arc<Host>,
    mpsc::Receiver<Vec<u8>>,
    tempfile::TempDir,
    OwnedSession,
    u32,
) {
    let (host, queue, root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let life = host
        .session_life(handle.project(), Some(handle.generation()))
        .unwrap();
    {
        let mut state = host.state();
        let session = state.sessions.get_mut("project").unwrap();
        runtime::private_directory(&session.artifacts).unwrap();
        session.opened = true;
    }
    let (child, pid) = executor::owned_test_child().await;
    *life.executor.lock().await = Some(child);
    (host, queue, root, handle, pid)
}

#[cfg(target_os = "linux")]
async fn executing_fixture() -> (
    Arc<Host>,
    mpsc::Receiver<Vec<u8>>,
    tempfile::TempDir,
    OwnedSession,
    u32,
    tokio::task::JoinHandle<Result<view::Outcome, Refusal>>,
) {
    let (host, queue, root, handle, pid) = prepared_executor_fixture().await;
    let life = host
        .session_life(handle.project(), Some(handle.generation()))
        .unwrap();
    let task = {
        let host = host.clone();
        let life = life.clone();
        tokio::spawn(async move { host.run("project", &life, "inert", 25_000, None).await })
    };
    tokio::time::timeout(CONTROL_IO, async {
        while !host.state().sessions["project"].running {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(PathBuf::from(format!("/proc/{pid}")).exists());
    (host, queue, root, handle, pid, task)
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn close_during_execute_reaps_actual_owned_child_before_release_and_ack() {
    let (host, mut queue, _root, handle, pid, task) = executing_fixture().await;
    let closed = {
        let host = host.clone();
        let handle = handle.clone();
        tokio::spawn(async move {
            host.handle(Request::CloseOwned {
                session: handle,
                close_tabs: false,
            })
            .await
        })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["type"], "release");
    assert!(
        !PathBuf::from(format!("/proc/{pid}")).exists(),
        "close reached release before child reap"
    );
    assert!(!closed.is_finished());
    answer(&host, &release);
    assert!(matches!(closed.await.unwrap(), Reply::Closed));
    assert!(matches!(task.await.unwrap(), Err(Refusal::SessionNotFound)));
    assert!(!host.state().sessions.contains_key("project"));
    host.shutdown().await.unwrap();
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn shutdown_attempts_later_reaps_after_the_first_artifact_failure() {
    let (host, _queue, root) = fixture();
    host.create_owned("one").unwrap();
    host.create_owned("two").unwrap();
    // Select the actual captured iteration order, never assume HashMap key order.
    // No keys are inserted/removed before shutdown takes that same snapshot.
    let captured: Vec<(String, Arc<SessionLife>)> = host
        .state()
        .sessions
        .iter()
        .map(|(project, session)| (project.clone(), session.life.clone()))
        .collect();
    assert_eq!(captured.len(), 2);
    let first = captured[0].0.clone();
    let later = captured[1].0.clone();
    let first_artifact = {
        let mut state = host.state();
        let session = state.sessions.get_mut(&first).unwrap();
        session.opened = true;
        session.artifacts.clone()
    };
    let owned_bytes = b"inert owned regular file at the expected artifact directory";
    std::fs::write(&first_artifact, owned_bytes).unwrap();
    {
        let mut state = host.state();
        let session = state.sessions.get_mut(&later).unwrap();
        runtime::private_directory(&session.artifacts).unwrap();
        session.opened = true;
    }
    let foreign = root.path().join("foreign-sentinel");
    std::fs::write(&foreign, b"preserve unrelated synthetic bytes").unwrap();
    let (child, pid) = executor::owned_test_child().await;
    *captured[1].1.executor.lock().await = Some(child);
    assert!(PathBuf::from(format!("/proc/{pid}")).exists());
    assert_eq!(
        host.state().sessions.keys().cloned().collect::<Vec<_>>(),
        captured
            .iter()
            .map(|(project, _)| project.clone())
            .collect::<Vec<_>>()
    );

    assert!(matches!(
        host.shutdown().await,
        Err(Refusal::ExecutorUnavailable)
    ));
    assert!(
        !PathBuf::from(format!("/proc/{pid}")).exists(),
        "later executor was skipped instead of reaped"
    );
    let state = host.state();
    assert!(!state.sessions.contains_key(&later));
    assert!(state.sessions[&first].closing);
    assert!(Arc::ptr_eq(&state.sessions[&first].life, &captured[0].1));
    assert_eq!(std::fs::read(first_artifact).unwrap(), owned_bytes);
    assert!(host.config.runtime.join("sessions").is_dir());
    assert_eq!(
        std::fs::read(foreign).unwrap(),
        b"preserve unrelated synthetic bytes"
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn shutdown_drains_actual_running_executor_without_a_detached_cleanup_task() {
    let (host, _queue, _root, _handle, pid, task) = executing_fixture().await;
    host.shutdown().await.unwrap();
    assert!(matches!(task.await.unwrap(), Err(Refusal::HostInterrupted)));
    assert!(!PathBuf::from(format!("/proc/{pid}")).exists());
    assert!(host.state().sessions.is_empty());
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn control_disconnect_reaps_its_executor_and_retains_the_owned_handle_for_drain() {
    let (host, _queue, _root, handle, pid) = prepared_executor_fixture().await;
    host.state().sessions.get_mut("project").unwrap().recording = Some(("interrupted".into(), 0));
    let (mut client, server) = tokio::net::UnixStream::pair().unwrap();
    let control = {
        let host = host.clone();
        tokio::spawn(async move { host.control(server).await })
    };
    let mut frame = serde_json::to_vec(&Request::ExecuteOwned {
        session: handle.clone(),
        code: "inert".into(),
        timeout_ms: 25_000,
        expect: None,
    })
    .unwrap();
    frame.push(b'\n');
    client.write_all(&frame).await.unwrap();
    tokio::time::timeout(CONTROL_IO, async {
        while !host.state().sessions["project"].running {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    drop(client);
    tokio::time::timeout(EXTENSION_REPLY, control)
        .await
        .unwrap()
        .unwrap();
    assert!(!PathBuf::from(format!("/proc/{pid}")).exists());
    assert!(host.state().sessions["project"].recording.is_none());
    assert!(host.state().sessions["project"].closing);
    assert!(
        host.session_life(handle.project(), Some(handle.generation()))
            .is_ok()
    );
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn an_abandoned_owned_generation_is_reclaimed_without_its_caller_closing_it() {
    let (host, mut queue, _root) = fixture();
    host.create_owned("abandoned").unwrap();
    {
        let mut state = host.state();
        let session = state.sessions.get_mut("abandoned").unwrap();
        runtime::private_directory(&session.artifacts).unwrap();
        session.opened = true;
        session.used = Instant::now()
            .checked_sub(
                Duration::from_millis(host.config.lifecycle.idle_timeout_ms)
                    + Duration::from_secs(1),
            )
            .unwrap();
    }
    let mut sweep = {
        let host = host.clone();
        tokio::spawn(async move { host.close_idle(Instant::now()).await })
    };
    let release = tokio::select! {
        release = message(&mut queue) => release,
        result = &mut sweep => {
            result.unwrap();
            panic!("an abandoned owned generation was left behind");
        }
    };
    assert_eq!(release["type"], "release");
    assert_eq!(release["group"], "abandoned");
    assert_eq!(release["close"], true);
    answer(&host, &release);
    sweep.await.unwrap();
    assert!(!host.state().sessions.contains_key("abandoned"));
}

#[tokio::test]
async fn an_idle_cli_session_closes_with_its_tabs_while_recent_generations_stay() {
    let (host, mut queue, _root) = fixture();
    host.reserve("idle", false).unwrap();
    host.reserve("recent", false).unwrap();
    host.create_owned("owned").unwrap();
    let long_ago = Instant::now()
        .checked_sub(
            Duration::from_millis(host.config.lifecycle.idle_timeout_ms) + Duration::from_secs(1),
        )
        .unwrap();
    {
        let mut state = host.state();
        for project in ["idle", "recent", "owned"] {
            let session = state.sessions.get_mut(project).unwrap();
            runtime::private_directory(&session.artifacts).unwrap();
            session.opened = true;
            if project == "idle" {
                session.used = long_ago;
            }
        }
    }
    let sweep = {
        let host = host.clone();
        tokio::spawn(async move { host.close_idle(Instant::now()).await })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["type"], "release");
    assert_eq!(release["group"], "idle");
    assert_eq!(release["close"], true);
    answer(&host, &release);
    sweep.await.unwrap();
    let state = host.state();
    assert!(!state.sessions.contains_key("idle"));
    assert!(state.sessions.contains_key("recent") && state.sessions.contains_key("owned"));
}

#[tokio::test]
async fn a_reservation_expires_but_execution_and_recording_protect_their_groups() {
    let (host, mut queue, _root) = fixture();
    let long_ago = Instant::now()
        .checked_sub(Duration::from_millis(
            host.config.lifecycle.idle_timeout_ms + 1,
        ))
        .unwrap();
    for project in ["reserved", "running"] {
        host.create_owned(project).unwrap();
        host.state().sessions.get_mut(project).unwrap().used = long_ago;
    }
    host.state().sessions.get_mut("running").unwrap().running = true;
    let recording = host.create_owned("recording").unwrap();
    let _client = opened_client(&host, &recording, 1);
    host.state().sessions.get_mut("recording").unwrap().used = long_ago;
    host.observe(Observation::Full);
    let granted = host
        .capture(
            "recording",
            1,
            &json!({"action": "begin", "id": "fixture", "epoch": host.observation()["epoch"]}),
        )
        .await;
    assert_eq!(granted["kept"], true);
    host.close_idle(Instant::now()).await;
    assert!(!host.state().sessions.contains_key("reserved"));
    assert!(host.state().sessions.contains_key("running"));
    assert!(host.state().sessions.contains_key("recording"));
    assert!(queue.try_recv().is_err());
    // The host enforces the capture ceiling even when its caller never sends another frame.
    let future =
        Instant::now() + Duration::from_millis(host.config.executor_settings.recorder.max_ms + 1);
    let cleanup = {
        let host = host.clone();
        tokio::spawn(async move { host.close_idle(future).await })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["group"], "recording");
    answer(&host, &release);
    cleanup.await.unwrap();
    assert!(!host.state().sessions.contains_key("recording"));
}

#[tokio::test]
async fn video_reservations_protect_only_their_live_owner_and_a_late_renew_cannot_revive_them() {
    let (host, mut queue, _root) = fixture();
    let handle = host.create_owned("video").unwrap();
    let _client = opened_client(&host, &handle, 1);
    let other = host.create_owned("other").unwrap();
    let _other_client = opened_client(&host, &other, 2);
    let granted = host.video_lease("video", 1, &json!({"action": "begin"}));
    assert!(granted.kept);
    assert_eq!(
        granted.heartbeat_ms,
        Some(host.config.lifecycle.recording_heartbeat_ms)
    );
    let lease = granted.lease.unwrap();
    assert!(
        !host
            .video_lease("other", 2, &json!({"action": "renew", "lease": lease}))
            .kept
    );
    assert!(
        !host
            .video_lease("video", 2, &json!({"action": "renew", "lease": lease}))
            .kept
    );
    host.state().sessions.get_mut("video").unwrap().used = Instant::now()
        .checked_sub(Duration::from_millis(
            host.config.lifecycle.idle_timeout_ms + 1,
        ))
        .unwrap();
    host.close_idle(Instant::now()).await;
    assert!(host.state().sessions.contains_key("video"));
    assert!(queue.try_recv().is_err());
    assert!(
        host.video_lease("video", 1, &json!({"action": "stop", "lease": lease}))
            .kept
    );
    assert!(
        !host
            .video_lease("video", 1, &json!({"action": "renew", "lease": lease}))
            .kept
    );
    assert!(host.state().sessions["video"].video_leases.is_empty());
    let cleanup = {
        let host = host.clone();
        tokio::spawn(async move { host.close_idle(Instant::now()).await })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["group"], "video");
    answer(&host, &release);
    cleanup.await.unwrap();
    assert!(!host.state().sessions.contains_key("video"));
}

#[tokio::test]
async fn recording_reservations_are_bounded_and_expired_ids_are_never_recreated() {
    let (host, _queue, _root) = fixture();
    let handle = host.create_owned("video").unwrap();
    let _client = opened_client(&host, &handle, 1);
    for _ in 0..crate::protocol::MAX_TABS {
        assert!(
            host.video_lease("video", 1, &json!({"action": "begin"}))
                .kept
        );
    }
    assert!(
        !host
            .video_lease("video", 1, &json!({"action": "begin"}))
            .kept
    );
    let lease = host.state().sessions["video"]
        .video_leases
        .keys()
        .next()
        .unwrap()
        .clone();
    *host
        .state()
        .sessions
        .get_mut("video")
        .unwrap()
        .video_leases
        .get_mut(&lease)
        .unwrap() = Instant::now();
    assert!(
        !host
            .video_lease("video", 1, &json!({"action": "renew", "lease": lease}))
            .kept
    );
    assert!(
        !host.state().sessions["video"]
            .video_leases
            .contains_key(&lease)
    );
    assert!(
        host.video_lease("video", 1, &json!({"action": "begin"}))
            .kept
    );
}

#[test]
fn an_abandoned_control_tab_is_journaled_in_full() {
    let (host, _queue, _root) = fixture();
    host.create_owned("project").unwrap();
    let group = "0123456789abcdef0123456789abcdef";
    host.state()
        .sessions
        .get_mut("project")
        .unwrap()
        .owner_group = Some(group.into());
    host.observe(observation::Observation::Full);
    host.on_extension(json!({
        "type": "ownership_event", "project": "project", "group": group, "event": "abandoned"
    }));
    let rows = crate::activity::read(
        &host.config.activity.join("project"),
        &crate::activity::Query::default(),
    )
    .unwrap();
    assert_eq!(rows.len(), 1);
    let row = serde_json::from_str::<Value>(&rows[0]).unwrap();
    assert_eq!(row["type"], "lifecycle");
    assert_eq!(row["event"], "abandoned");
    assert_eq!(row["group"], group);
    assert!(row["atMs"].as_u64().is_some());
}

#[tokio::test]
async fn extension_errors_keep_managed_policy_and_timeout_types() {
    let (host, mut queue, _root) = fixture();
    host.on_control(None, None, None);
    let opened = {
        let host = host.clone();
        tokio::spawn(async move { host.open("legacy").await })
    };
    let claim = message(&mut queue).await;
    host.on_extension(json!({ "type": "result", "id": claim["id"],
        "error": { "code": "managed_policy", "message": "managed_policy" } }));
    assert_eq!(opened.await.unwrap().err(), Some(Refusal::ManagedPolicy));

    let (host, mut queue, _root) = fixture();
    host.on_control(None, None, None);
    host.state().terminal_groups = true;
    let session = host.create_owned("project").unwrap();
    let _client = opened_client(&host, &session, 1);
    let closing = {
        let host = host.clone();
        tokio::spawn(async move { host.close("project", true).await })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["type"], "release");
    host.on_extension(json!({ "type": "result", "id": release["id"],
        "error": { "code": "timeout", "message": "timeout" } }));
    assert_eq!(closing.await.unwrap(), Err(Refusal::Timeout));
}

#[tokio::test]
async fn terminal_proof_ends_only_its_generation_and_preserves_unknown_action_outcomes() {
    let (host, mut queue, _root) = fixture();
    host.state().terminal_groups = true;
    let old = host.create_owned("project").unwrap();
    let life = host.session_life("project", None).unwrap();
    let _client = opened_client(&host, &old, 1);
    let action = {
        let host = host.clone();
        let life = life.clone();
        tokio::spawn(async move {
            host.refusable_work(
                json!({"type": "open", "group": "project"}),
                Some(PendingWork::new(life)),
            )
            .await
        })
    };
    let request = message(&mut queue).await;
    let other = host.create_owned("other").unwrap();
    let other_life = host.session_life("other", None).unwrap();
    let _other_client = opened_client(&host, &other, 2);
    let other_id = host
        .submit_cdp(command(), forwarded(&host, "other", 2, false))
        .unwrap_or_else(|_| panic!("other CDP enqueue failed"));
    let _ = message(&mut queue).await;
    let close = {
        let host = host.clone();
        tokio::spawn(async move { host.close("project", true).await })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["terminate"], true);
    // A terminal acknowledgement for a different generation cannot end this one's work.
    host.on_extension(json!({
        "type": "result", "id": release["id"],
        "result": { "released": true, "terminated": true, "recovery": "other" },
    }));
    assert_eq!(close.await.unwrap(), Err(Refusal::CleanupUnconfirmed));
    assert!(
        host.pending()
            .contains_key(&request["id"].as_u64().unwrap())
    );
    assert!(!action.is_finished());
    assert!(matches!(host.create_owned("project"), Err(Refusal::Busy)));
    let close = {
        let host = host.clone();
        tokio::spawn(async move { host.close("project", true).await })
    };
    let release = message(&mut queue).await;
    answer(&host, &release);
    assert_eq!(close.await.unwrap(), Ok(()));
    assert_eq!(action.await.unwrap(), Err(Refusal::TargetClosed));
    assert_eq!(*life.pending.borrow(), 0);
    assert!(host.pending().contains_key(&other_id));
    assert_eq!(*other_life.cdp_pending.borrow(), 1);
    let replacement = host.create_owned("project").unwrap();
    assert_ne!(replacement, old);
    // A late answer for a retired action changes neither the replacement nor its metrics.
    host.on_extension(json!({"type": "result", "id": request["id"], "result": {"tab": 9}}));
    assert_eq!(
        host.session_life("project", None).unwrap().generation,
        replacement.generation()
    );
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn group_analytics_respect_privacy_epochs_and_stale_control_tabs_have_no_authority() {
    let (host, _queue, _root) = fixture();
    host.create_owned("project").unwrap();
    let life = host.session_life("project", None).unwrap();
    host.state()
        .sessions
        .get_mut("project")
        .unwrap()
        .owner_group = Some("current".into());
    host.observe(Observation::Standard);
    let epoch = host.config.diagnostics.epoch_token();
    host.collect_group_metrics("project", &life, &epoch, Instant::now(), false);
    let status = host.group_status("project", "current").unwrap();
    assert_eq!(status.metrics.unwrap().completed, 1);
    host.observe(Observation::Off);
    assert!(
        host.group_status("project", "current")
            .unwrap()
            .metrics
            .is_none()
    );
    host.observe(Observation::Full);
    host.collect_group_metrics("project", &life, &epoch, Instant::now(), true);
    assert_eq!(
        host.group_status("project", "current")
            .unwrap()
            .metrics
            .unwrap()
            .completed,
        0
    );
    host.group_closed("project", "retired");
    assert!(!life.stop.is_cancelled());
    assert!(matches!(
        host.group_status("project", "retired"),
        Err(Refusal::SessionNotFound)
    ));
    host.group_closed("project", "current");
    assert!(life.stop.is_cancelled());
    assert!(host.state().sessions["project"].close_tabs);
}

#[tokio::test]
async fn reconnect_negotiates_policy_without_granting_admission() {
    let (host, mut queue, _root) = fixture();
    host.on_extension(json!({
        "type": "hello", "contract": CONTRACT, "enabled": false, "controlBlock": "host_unavailable"
    }));
    assert_eq!(message(&mut queue).await["type"], "features");
    assert_eq!(
        host.execution_life("work", None).err(),
        Some(Refusal::HostUnavailable)
    );
    assert!(matches!(
        host.create_owned("work"),
        Err(Refusal::HostUnavailable)
    ));

    host.on_extension(
        json!({"type":"control", "enabled":false, "controlBlock":"consent_required"}),
    );
    assert!(matches!(
        host.create_owned("work"),
        Err(Refusal::ConsentRequired)
    ));
    host.on_extension(json!({"type":"control", "enabled":true}));
    assert!(host.create_owned("work").is_ok());
    host.on_extension(json!({"type":"control", "enabled":false}));
    assert_eq!(
        host.execution_life("work", None).err(),
        Some(Refusal::PermissionRequired)
    );
}

#[tokio::test]
async fn a_host_refusal_after_the_open_claim_is_not_retryable() {
    let (host, mut queue, _root) = fixture();
    let session = host.create_owned("work").unwrap();
    let open = {
        let host = host.clone();
        tokio::spawn(async move { host.handle(Request::OpenOwned { session }).await })
    };
    let claim = message(&mut queue).await;
    assert_eq!(claim["type"], "claim");
    host.on_extension(json!({
        "type": "result", "id": claim["id"],
        "error": {"code": "host_unavailable", "message": "host_unavailable"}
    }));
    let result = open.await.unwrap();
    host.shutdown().await.unwrap();
    assert!(matches!(
        result,
        Reply::Refused {
            refusal: Refusal::HostInterrupted
        }
    ));
}

#[tokio::test]
async fn an_execution_after_the_switch_is_refused_for_the_switch_even_once_drained() {
    let (host, _queue, _root) = fixture();
    host.reserve("drained", false).unwrap();
    host.on_control(Some(Refusal::PermissionRequired), None, None);
    assert_eq!(
        host.execution_life("drained", None).err(),
        Some(Refusal::PermissionRequired)
    );
    host.state().sessions.remove("drained");
    assert_eq!(
        host.execution_life("drained", None).err(),
        Some(Refusal::PermissionRequired)
    );
    host.on_control(None, None, None);
    assert_eq!(
        host.execution_life("drained", None).err(),
        Some(Refusal::SessionNotFound)
    );
}

#[tokio::test]
async fn a_replacement_whose_life_closes_during_its_release_claims_and_starts_nothing() {
    let (host, mut queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let life = host
        .session_life(handle.project(), Some(handle.generation()))
        .unwrap();
    {
        let mut state = host.state();
        let session = state.sessions.get_mut("project").unwrap();
        runtime::private_directory(&session.artifacts).unwrap();
        session.opened = true;
    }
    // An earlier executor ran, so the next start is a replacement that first refreshes its tabs.
    life.started.store(true, Ordering::Release);
    let run = {
        let host = host.clone();
        let life = life.clone();
        tokio::spawn(async move { host.run("project", &life, "inert", 25_000, None).await })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["type"], "release");
    assert_eq!(release["close"], false);
    // The owner turns control off and on while that release is answered.
    host.on_control(Some(Refusal::PermissionRequired), None, None);
    host.on_control(None, None, None);
    answer(&host, &release);
    assert_eq!(run.await.unwrap().err(), Some(Refusal::PermissionRequired));
    // No claim reached the extension and no executor started.
    assert!(queue.try_recv().is_err());
    assert!(life.executor.lock().await.is_none());
    // The closed life is still drained by its own strict release.
    let drained = {
        let host = host.clone();
        tokio::spawn(async move { host.drain_closing().await })
    };
    let close = message(&mut queue).await;
    assert_eq!(close["type"], "release");
    answer(&host, &close);
    drained.await.unwrap();
    assert!(!host.state().sessions.contains_key("project"));
    host.shutdown().await.unwrap();
}

#[tokio::test]
async fn an_extension_of_another_contract_admits_nothing_and_confirms_no_close() {
    let (host, mut queue, _root) = fixture();
    let life = host.reserve("legacy", false).unwrap();
    {
        let mut state = host.state();
        let session = state.sessions.get_mut("legacy").unwrap();
        runtime::private_directory(&session.artifacts).unwrap();
        session.opened = true;
    }
    // An extension that announces another contract connects.
    host.on_extension(json!({
        "type": "hello",
        "enabled": true,
        "version": "0.0.4",
        "userAgent": "Chrome/157.0.0.0",
        "contract": 1,
    }));
    // It learns why nothing works, and the owner's status says so.
    assert_eq!(
        message(&mut queue).await,
        json!({ "type": "incompatible", "contract": 2 })
    );
    assert!(matches!(
        host.handle(Request::Status).await,
        Reply::Status(view::Status {
            compatible: Some(false),
            ..
        })
    ));
    assert!(matches!(
        host.reserve("other", false),
        Err(Refusal::ExtensionUnavailable)
    ));
    // Closing still attempts the release, but that extension's acknowledgement confirms nothing.
    let closing = {
        let host = host.clone();
        tokio::spawn(async move { host.close("legacy", false).await })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["type"], "release");
    answer(&host, &release);
    assert_eq!(closing.await.unwrap(), Err(Refusal::ExtensionUnavailable));
    assert!(host.state().sessions.contains_key("legacy"));
    assert!(life.stop.is_cancelled());
}

#[tokio::test]
async fn any_other_contract_seals_open_lives_and_a_later_supported_hello_revives_none() {
    for contract in [json!(1), json!(null), json!(3), json!("2"), json!(true)] {
        let (host, mut queue, _root) = fixture();
        let handle = host.create_owned("project").unwrap();
        let life = host
            .session_life("project", Some(handle.generation()))
            .unwrap();
        let _client = opened_client(&host, &handle, 1);
        let mut hello = json!({ "type": "hello", "enabled": true, "version": "0.0.5" });
        if !contract.is_null() {
            hello["contract"] = contract.clone();
        }
        host.on_extension(hello);
        assert_eq!(
            message(&mut queue).await["type"],
            "incompatible",
            "contract {contract}"
        );
        // The bound client's target creation is refused before anything reaches the extension.
        let opened = host
            .session_request(
                "project",
                1,
                json!({ "type": "open", "group": "project", "url": "about:blank" }),
            )
            .await;
        assert!(opened.is_err(), "contract {contract}");
        assert!(queue.try_recv().is_err(), "contract {contract}");
        assert!(life.stop.is_cancelled(), "contract {contract}");
        // The supported extension connects later; the sealed life stays closing and drains.
        host.on_extension(
            json!({ "type": "hello", "enabled": true, "version": "0.0.5", "contract": 2 }),
        );
        // A supported worker learns that it may send its events in batches.
        assert_eq!(
            message(&mut queue).await,
            json!({ "type": "features", "batches": true })
        );
        assert!(host.state().sessions["project"].closing);
        assert!(
            host.session_request(
                "project",
                1,
                json!({ "type": "open", "group": "project", "url": "about:blank" })
            )
            .await
            .is_err()
        );
        let drained = {
            let host = host.clone();
            tokio::spawn(async move { host.drain_closing().await })
        };
        let release = message(&mut queue).await;
        assert_eq!(release["type"], "release");
        answer(&host, &release);
        drained.await.unwrap();
        assert!(!host.state().sessions.contains_key("project"));
    }
}

// A finished agent download is copied into its session, handed to `NDDev.takeDownload` once, and
// only then is the browser's copy let go; a failed one answers its error.
#[tokio::test]
async fn an_agent_download_is_kept_in_its_session_before_the_browser_copy_goes() {
    let (host, mut queue, root) = fixture();
    host.state().downloads = true;
    host.reserve("files", false).unwrap();
    let browser = root.path().join("browser-folder");
    std::fs::create_dir_all(&browser).unwrap();
    let source = browser.join("report.pdf");
    std::fs::write(&source, b"%PDF report").unwrap();
    let urls = json!(["http://site/export", "http://cdn/report.pdf"]);
    let waiting = {
        let host = host.clone();
        tokio::spawn(async move {
            host.take_download(
                "files",
                &json!({ "url": "http://cdn/report.pdf", "waitMs": 5000 }),
            )
            .await
        })
    };
    tokio::time::sleep(Duration::from_millis(50)).await;
    host.on_extension(json!({
        "type": "download", "group": "files", "id": 7, "urls": urls, "state": "complete",
        "path": source.to_str().unwrap(),
    }));
    let Ok(kept) = waiting.await.unwrap() else {
        panic!("refused")
    };
    let file = PathBuf::from(kept["file"].as_str().unwrap());
    assert!(file.starts_with(root.path().join("runtime/sessions/files/.downloads")));
    assert_eq!(std::fs::read(&file).unwrap(), b"%PDF report");
    let forget = message(&mut queue).await;
    assert_eq!(forget["type"], "forget");
    assert_eq!(forget["download"], 7);
    // Taken once: the same URL now waits for another download.
    let again = host
        .take_download(
            "files",
            &json!({ "url": "http://site/export", "waitMs": 0 }),
        )
        .await
        .unwrap_or_else(|_| panic!("refused"));
    assert_eq!(again, json!({ "pending": true, "copying": false }));
    host.on_extension(json!({
        "type": "download", "group": "files", "id": 8, "urls": ["http://site/gone"],
        "state": "interrupted", "error": "NETWORK_FAILED",
    }));
    let failed = host
        .take_download("files", &json!({ "url": "http://site/gone", "waitMs": 0 }))
        .await
        .unwrap_or_else(|_| panic!("refused"));
    assert_eq!(failed, json!({ "error": "interrupted" }));
    // The kept file moved out of the browser's folder; another session's download, a new file
    // there, never reaches this one, and nothing is let go for it.
    assert!(!source.exists());
    std::fs::write(&source, b"%PDF other").unwrap();
    host.on_extension(json!({
        "type": "download", "group": "elsewhere", "id": 9, "urls": ["http://site/other"],
        "state": "complete", "path": source.to_str().unwrap(),
    }));
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(queue.try_recv().is_err());
    assert!(source.exists());
}

#[tokio::test]
async fn an_extension_that_cannot_name_download_files_answers_unsupported() {
    let (host, _queue, _root) = fixture();
    host.reserve("files", false).unwrap();
    let answer = host
        .take_download(
            "files",
            &json!({ "url": "http://site/export", "waitMs": 5000 }),
        )
        .await
        .unwrap_or_else(|_| panic!("refused"));
    assert_eq!(answer, json!({ "unsupported": true }));
}

#[test]
fn an_oversized_event_is_journaled_only_as_metadata_for_its_attached_tab_in_full() {
    let (host, _queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let mut client = opened_client(&host, &handle, 1);
    host.on_extension(json!({
        "type": "attached", "tab": 8, "group": "project",
        "target": { "targetId": "t8", "type": "page" }
    }));
    let marker = json!({
        "type": "event_omitted", "tab": 8, "method": "Network.webSocketFrameReceived",
        "sizeClass": "over_native_limit", "omitted": "too_large",
        "params": { "payloadData": "payload fixture must never appear in the journal" }
    });
    let directory = host.config.activity.join("project");
    let query = crate::activity::Query {
        last: 10,
        ..Default::default()
    };
    host.observe(observation::Observation::Standard);
    host.on_extension(marker.clone());
    assert!(
        crate::activity::read(&directory, &query)
            .unwrap()
            .is_empty()
    );
    host.observe(observation::Observation::Full);
    let mut unknown = marker.clone();
    unknown["tab"] = json!(99);
    host.on_extension(unknown);
    host.on_extension(marker);
    let rows = crate::activity::read(&directory, &query).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        serde_json::from_str::<Value>(&rows[0]).unwrap(),
        json!({
            "type": "event-omitted", "tab": 8, "method": "Network.webSocketFrameReceived",
            "sizeClass": "over_native_limit", "omitted": "too_large", "seq": 1
        })
    );
    assert!(client.try_recv().is_err());
}

#[tokio::test]
async fn journal_requires_the_current_full_epoch_and_never_revives_revoked_records() {
    let (host, _queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let _client = opened_client(&host, &handle, 1);
    host.observe(observation::Observation::Full);
    let old = host.observation()["epoch"].as_str().unwrap().to_owned();
    host.observe(observation::Observation::Off);
    host.observe(observation::Observation::Full);
    let epoch = host.observation()["epoch"].as_str().unwrap().to_owned();
    let records = json!([{ "type": "console", "level": "error", "text": "fixture" }]);
    assert_eq!(
        host.activity(
            "project",
            &json!({ "records": records, "epoch": old, "flush": true })
        )
        .await["kept"],
        false
    );
    assert_eq!(
        host.activity("project", &json!({ "records": records, "flush": true }))
            .await["kept"],
        false
    );
    assert_eq!(
        host.activity(
            "project",
            &json!({ "records": records, "epoch": epoch, "flush": true })
        )
        .await["kept"],
        true
    );
    host.set_private(vec!["private.test".into()]);
    assert_eq!(
        host.activity(
            "project",
            &json!({ "records": records, "epoch": epoch, "flush": true })
        )
        .await["kept"],
        false
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn off_drains_the_writer_and_rejects_activity_already_waiting_for_it() {
    let (host, _queue, _root) = fixture();
    let handle = host.create_owned("project").unwrap();
    let _client = opened_client(&host, &handle, 1);
    host.observe(observation::Observation::Full);
    let epoch = host.observation()["epoch"].as_str().unwrap().to_owned();
    let initial = json!({ "epoch": epoch, "records": [{ "type": "console", "level": "error", "text": "held fixture" }] });
    assert_eq!(host.activity("project", &initial).await["kept"], true);
    let journal = host.state().sessions["project"].journal.clone().unwrap();
    let life = host.state().sessions["project"].life.clone();
    let (locked, ready) = tokio::sync::oneshot::channel();
    let (release, wait) = std::sync::mpsc::channel();
    let holder = tokio::task::spawn_blocking(move || {
        let _guard = journal.lock().unwrap();
        locked.send(()).unwrap();
        wait.recv_timeout(Duration::from_secs(5)).unwrap();
    });
    ready.await.unwrap();
    let pending = {
        let host = host.clone();
        tokio::spawn(async move {
            host.activity(
                "project",
                &json!({ "epoch": epoch, "flush": true,
                "records": [{ "type": "console", "level": "error", "text": "queued fixture" }] }),
            )
            .await
        })
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        while *life.pending.borrow() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let off = {
        let host = host.clone();
        tokio::task::spawn_blocking(move || host.observe(observation::Observation::Off))
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        while host.config.diagnostics.profile() != observation::Observation::Off {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    release.send(()).unwrap();
    holder.await.unwrap();
    off.await.unwrap();
    assert_eq!(pending.await.unwrap()["kept"], false);
    host.observe(observation::Observation::Full);
    host.tick_journals();
    let query = crate::activity::Query::default();
    assert!(
        crate::activity::read(&host.config.activity.join("project"), &query)
            .unwrap()
            .is_empty()
    );
}

fn fixture_with_host_config(
    bun: PathBuf,
    executor: PathBuf,
) -> (
    Arc<Host>,
    mpsc::Receiver<Vec<u8>>,
    tempfile::TempDir,
    PathBuf,
) {
    let (base, queue, root) = fixture();
    let host_config = root.path().join("host.json");
    std::fs::write(
        &host_config,
        serde_json::to_vec(&json!({ "bun": bun, "executor": executor })).unwrap(),
    )
    .unwrap();
    let host = Arc::new(Host {
        config: Config {
            lifecycle: base.config.lifecycle.clone(),
            executor_settings: base.config.executor_settings.clone(),
            diagnostics: base.config.diagnostics.clone(),
            runtime: base.config.runtime.clone(),
            bun,
            executor,
            host_config: Some(host_config.clone()),
            activity: base.config.activity.clone(),
            sessions: base.config.sessions.clone(),
        },
        installed: None,
        cdp_socket: base.cdp_socket.clone(),
        outbound: base.outbound.clone(),
        pending: Mutex::default(),
        next_request: AtomicU64::new(1),
        state: Mutex::new(State {
            connected: true,
            contract: Some(CONTRACT),
            ..State::default()
        }),
        binary: None,
        restart: tokio::sync::Notify::new(),
    });
    (host, queue, root, host_config)
}

#[tokio::test]
async fn status_capabilities_and_open_reflect_live_host_config_and_fail_closed() {
    let root = tempfile::tempdir().unwrap();
    let valid_bun = std::env::current_exe().unwrap();
    let valid_executor = root.path().join("executor.ts");
    std::fs::write(&valid_executor, b"").unwrap();
    let (host, mut queue, _host_root, host_config) =
        fixture_with_host_config(valid_bun.clone(), valid_executor.clone());

    // Healthy runtime omits optional executor status fields and reports browser_ready.
    let Reply::Status(status) = host.handle(Request::Status).await else {
        panic!("status not returned");
    };
    assert!(status.enabled);
    assert_eq!(status.executor_ready, None);
    assert_eq!(status.executor_error, None);
    let Reply::Capabilities(caps) = host.handle(Request::Capabilities).await else {
        panic!("capabilities not returned");
    };
    assert!(caps.browser_ready);
    assert!(matches!(
        host.handle(Request::Update).await,
        Reply::Updated {
            reload: false,
            restart: false
        }
    ));

    // Missing bun: status reports bun_missing, capabilities.browser_ready is false, and open
    // refuses before claiming a browser group or leaking a session reservation.
    let missing_bun = root.path().join("missing-bun-path");
    std::fs::write(
        &host_config,
        serde_json::to_vec(&json!({ "bun": missing_bun, "executor": valid_executor })).unwrap(),
    )
    .unwrap();
    let Reply::Status(status) = host.handle(Request::Status).await else {
        panic!("status not returned");
    };
    assert!(status.enabled);
    assert_eq!(status.executor_ready, Some(false));
    assert_eq!(status.executor_error.as_deref(), Some("bun_missing"));
    let Reply::Capabilities(caps) = host.handle(Request::Capabilities).await else {
        panic!("capabilities not returned");
    };
    assert!(!caps.browser_ready);
    assert!(matches!(
        host.handle(Request::Open {
            project: "broken".into()
        })
        .await,
        Reply::Refused {
            refusal: Refusal::ExecutorUnavailable
        }
    ));
    assert!(host.state().sessions.is_empty());
    assert!(queue.try_recv().is_err());

    // Owned open also refuses before claiming a browser group.
    let owned = host.create_owned("owned-broken").unwrap();
    assert!(matches!(
        host.handle(Request::OpenOwned {
            session: owned.clone()
        })
        .await,
        Reply::Refused {
            refusal: Refusal::ExecutorUnavailable
        }
    ));
    assert!(!host.state().sessions["owned-broken"].opened);
    assert!(queue.try_recv().is_err());
    assert!(matches!(
        host.handle(Request::CloseOwned {
            session: owned,
            close_tabs: false
        })
        .await,
        Reply::Closed
    ));

    // Non-executable bun on Unix reports bun_not_executable.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let non_exec = root.path().join("non-exec-bun");
        std::fs::write(&non_exec, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&non_exec, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::write(
            &host_config,
            serde_json::to_vec(&json!({ "bun": non_exec, "executor": valid_executor })).unwrap(),
        )
        .unwrap();
        let Reply::Status(status) = host.handle(Request::Status).await else {
            panic!("status not returned");
        };
        assert_eq!(status.executor_ready, Some(false));
        assert_eq!(status.executor_error.as_deref(), Some("bun_not_executable"));
    }

    // Missing executor script reports executor_missing.
    std::fs::write(
        &host_config,
        serde_json::to_vec(&json!({
            "bun": valid_bun,
            "executor": root.path().join("missing-executor.ts")
        }))
        .unwrap(),
    )
    .unwrap();
    let Reply::Status(status) = host.handle(Request::Status).await else {
        panic!("status not returned");
    };
    assert_eq!(status.executor_ready, Some(false));
    assert_eq!(status.executor_error.as_deref(), Some("executor_missing"));

    // Malformed or deleted host.json fails closed (never falls back to startup paths) and never
    // asks an idle host to restart into an invalid configuration.
    for broken in [
        "{not-json".to_owned(),
        json!({ "bun": "relative/bun", "executor": valid_executor }).to_string(),
        json!({ "bun": valid_bun, "executor": valid_executor, "extra": 1 }).to_string(),
    ] {
        std::fs::write(&host_config, broken).unwrap();
        let Reply::Status(status) = host.handle(Request::Status).await else {
            panic!("status not returned");
        };
        assert_eq!(status.executor_ready, Some(false));
        assert_eq!(status.executor_error.as_deref(), Some("config_invalid"));
        assert!(matches!(
            host.handle(Request::Update).await,
            Reply::Updated {
                reload: false,
                restart: false
            }
        ));
    }
    std::fs::remove_file(&host_config).unwrap();
    let Reply::Status(status) = host.handle(Request::Status).await else {
        panic!("status not returned");
    };
    assert_eq!(status.executor_ready, Some(false));
    assert_eq!(status.executor_error.as_deref(), Some("config_invalid"));

    // Repairing host.json to a different valid executor restores health live and allows `update`
    // to restart an idle host (but not while a session is open).
    let repaired_executor = root.path().join("repaired-executor.ts");
    std::fs::write(&repaired_executor, b"").unwrap();
    std::fs::write(
        &host_config,
        serde_json::to_vec(&json!({ "bun": valid_bun, "executor": repaired_executor })).unwrap(),
    )
    .unwrap();
    let Reply::Status(status) = host.handle(Request::Status).await else {
        panic!("status not returned");
    };
    assert_eq!(status.executor_ready, None);
    assert_eq!(status.executor_error, None);
    let Reply::Capabilities(caps) = host.handle(Request::Capabilities).await else {
        panic!("capabilities not returned");
    };
    assert!(caps.browser_ready);

    let active = host.create_owned("active").unwrap();
    assert!(matches!(
        host.handle(Request::Update).await,
        Reply::Updated {
            reload: false,
            restart: false
        }
    ));
    assert!(matches!(
        host.handle(Request::CloseOwned {
            session: active,
            close_tabs: false
        })
        .await,
        Reply::Closed
    ));
    assert!(matches!(
        host.handle(Request::Update).await,
        Reply::Updated {
            reload: false,
            restart: true
        }
    ));
    host.shutdown().await.unwrap();
}

#[test]
fn executor_failure_diagnostics_emit_only_fixed_class_without_paths() {
    #[derive(Clone)]
    struct Buffer(Arc<std::sync::Mutex<Vec<u8>>>);
    impl std::io::Write for Buffer {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    let root = tempfile::tempdir().unwrap();
    let missing_bun = root.path().join("secret-runtime-dir/missing-bun");
    let valid_executor = root.path().join("executor.ts");
    std::fs::write(&valid_executor, b"").unwrap();
    let (host, _queue, _host_root, _host_config) =
        fixture_with_host_config(missing_bun, valid_executor);

    let policy = crate::diagnostics::Policy::default();
    policy.set(crate::diagnostics::Observation::Standard);
    let output = Buffer(Arc::new(std::sync::Mutex::new(Vec::new())));
    let (collector, guard) = crate::diagnostics::test_subscriber(policy, output.clone()).unwrap();

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    tracing::subscriber::with_default(collector, || {
        let reply = runtime.block_on(host.handle(Request::Open {
            project: "diag".into(),
        }));
        assert!(matches!(
            reply,
            Reply::Refused {
                refusal: Refusal::ExecutorUnavailable
            }
        ));
    });
    drop(guard);

    let raw = String::from_utf8(output.0.lock().unwrap().clone()).unwrap();
    assert!(!raw.contains("secret-runtime-dir"));
    assert!(!raw.contains("missing-bun"));
    let events: Vec<Value> = raw
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(events.iter().any(|event| {
        event["event.name"] == "browser.executor.failed"
            && event["outcome"] == "error"
            && event["error.type"] == "bun_missing"
    }));
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn stale_startup_failure_respawns_while_ready_exit_reports_state_loss_once() {
    use std::os::unix::fs::PermissionsExt;

    let root = tempfile::tempdir().unwrap();
    let script = root.path().join("executor.ts");
    std::fs::write(&script, b"").unwrap();
    let fake_bun = root.path().join("fake-bun.sh");
    std::fs::write(
        &fake_bun,
        "#!/bin/sh\nprintf '{\"ready\":true}\\n'\nIFS= read -r _line\nprintf '{\"id\":1,\"ok\":true,\"output\":\"[return value] 42\",\"truncated\":false}\\n'\n",
    )
    .unwrap();
    std::fs::set_permissions(&fake_bun, std::fs::Permissions::from_mode(0o700)).unwrap();

    let (host, mut queue, _host_root, host_config) =
        fixture_with_host_config(root.path().join("initially-missing-bun"), script.clone());
    let handle = host.create_owned("recovery").unwrap();
    let life = host
        .session_life(handle.project(), Some(handle.generation()))
        .unwrap();
    {
        let mut state = host.state();
        let session = state.sessions.get_mut("recovery").unwrap();
        runtime::private_directory(&session.artifacts).unwrap();
        session.opened = true;
    }

    // 1. Stale startup failure (never reached ready): once host.json is repaired, the next run
    // replaces the failed process cleanly without requiring a double execute.
    *life.executor.lock().await = Some(executor::owned_exiting_test_child().await);
    std::fs::write(
        &host_config,
        serde_json::to_vec(&json!({ "bun": fake_bun, "executor": script })).unwrap(),
    )
    .unwrap();
    let first = {
        let host = host.clone();
        let life = life.clone();
        tokio::spawn(async move { host.run("recovery", &life, "1 + 1", 5_000, None).await })
    };
    let tabs_req = message(&mut queue).await;
    assert_eq!(tabs_req["type"], "tabs");
    answer(&host, &tabs_req);
    let outcome = first.await.unwrap().unwrap();
    assert_eq!(outcome.output, "[return value] 42");
    assert!(outcome.failure.is_none());

    // 2. The fake executor exits immediately after answering one script. Once it has exited,
    // `session list` truthfully reports `executor: false`, the next execute signals
    // `executor_unavailable` once (indicating lost JS state), and the following execute refreshes
    // the group and spawns a fresh executor.
    tokio::time::timeout(CONTROL_IO, async {
        loop {
            let Reply::Sessions { sessions } = host.handle(Request::Sessions).await else {
                panic!("sessions not returned");
            };
            if sessions.len() == 1 && !sessions[0].executor {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();

    assert_eq!(
        host.run("recovery", &life, "1 + 1", 5_000, None)
            .await
            .err(),
        Some(Refusal::ExecutorUnavailable)
    );
    assert!(life.executor.lock().await.is_none());
    assert!(!host.state().sessions["recovery"].closing);

    let second = {
        let host = host.clone();
        let life = life.clone();
        tokio::spawn(async move { host.run("recovery", &life, "1 + 1", 5_000, None).await })
    };
    let release = message(&mut queue).await;
    assert_eq!(release["type"], "release");
    answer(&host, &release);
    let claim = message(&mut queue).await;
    assert_eq!(claim["type"], "claim");
    answer(&host, &claim);
    let tabs_req = message(&mut queue).await;
    assert_eq!(tabs_req["type"], "tabs");
    answer(&host, &tabs_req);
    let outcome = second.await.unwrap().unwrap();
    assert_eq!(outcome.output, "[return value] 42");
    host.shutdown().await.unwrap();
}
