#![cfg(unix)]
use super::*;

// SIGINT is process-wide. Concurrent tests could provide each other's missing signal.
static SIGNALS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[test]
fn installing_the_printed_skill_leaves_local_edits_intact() {
    let root = tempfile::tempdir().unwrap();
    let install = || skill(Some(root.path()));
    assert!(install().ok);
    let file = root.path().join("ax-devil/SKILL.md");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), skill(None).text);
    std::fs::write(&file, "local edits").unwrap();
    assert!(!install().ok);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "local edits");
}

/// Sends SIGINT to this process, which every Ctrl+C listener of the test binary receives.
fn ctrl_c() {
    let sent = std::process::Command::new("kill")
        .args(["-INT", &std::process::id().to_string()])
        .status()
        .unwrap();
    assert!(sent.success());
}

/// How long a test waits for the runtime to hand over a signal before it fails.
const SIGNAL_WAIT: std::time::Duration = std::time::Duration::from_secs(10);

/// Ctrl+C with no task listening for it, then a startup error: the run still ends as interrupted, so the answer does
/// not wait for anything to be scheduled.
#[tokio::test]
async fn an_early_ctrl_c_wins_over_the_startup_error_that_follows() {
    use tokio::signal::unix::{SignalKind, signal};
    let _guard = SIGNALS.lock().await;
    let interrupt = Interrupt::listen();
    // The runtime hands a signal to all its listeners at once, so this one hearing it means `interrupt` holds it too.
    let mut heard = signal(SignalKind::interrupt()).unwrap();
    ctrl_c();
    tokio::time::timeout(SIGNAL_WAIT, heard.recv())
        .await
        .expect("the runtime never handed over the signal");

    let failed = Err("settings.json is not valid JSON".into());
    assert_eq!(
        finish(&interrupt, "Application failed to start: ", failed).await,
        ExitCode::from(130)
    );
}

/// The first Ctrl+C asks for the cleanup; a second one, while it is not done, ends the process.
#[tokio::test]
async fn a_second_ctrl_c_ends_a_stalled_run_at_once() {
    let _guard = SIGNALS.lock().await;
    let (ended, mut ending) = tokio::sync::oneshot::channel();
    let interrupt = Interrupt::watch_then(move || ended.send(()).unwrap());
    ctrl_c();
    // The first one is taken before the second comes, which would otherwise be the same event.
    let mut stopped = interrupt.stop.subscribe();
    tokio::time::timeout(SIGNAL_WAIT, stopped.wait_for(|stop| *stop))
        .await
        .expect("the first Ctrl+C never stopped the run")
        .unwrap();
    assert!(
        matches!(
            ending.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ),
        "the first Ctrl+C must leave time for cleanup"
    );
    ctrl_c();
    tokio::time::timeout(SIGNAL_WAIT, ending)
        .await
        .expect("the second Ctrl+C never ended the run")
        .unwrap();
}
