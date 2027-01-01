//! A plugin task run over the lanes of an entry, and a bounded read of one lane, over the real routes.

use crate::common::{Added, Backend, LOCAL_KEY, MOT_SIZE, WAIT, fixture, mot_options};
use crate::plugins::{install, python_available, started};
use ax_devil::plugins::Plugins;
use handlers::Handlers;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use workspace::intake::{NewOverlay, video};

async fn request(backend: &Backend, method: &str, path: &str, body: &str) -> Vec<Value> {
    let mut socket = tokio::net::TcpStream::connect(backend.address)
        .await
        .unwrap();
    // HTTP/1.0, so the body is not chunked.
    let request = format!(
        "{method} {path} HTTP/1.0\r\nHost: {}\r\nAuthorization: Bearer {LOCAL_KEY}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        backend.address,
        body.len()
    );
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut response = String::new();
    tokio::time::timeout(WAIT, socket.read_to_string(&mut response))
        .await
        .expect("the response ends")
        .unwrap();
    assert!(response.starts_with("HTTP/1.0 200"), "{response}");
    let (_, body) = response.split_once("\r\n\r\n").unwrap();
    body.lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

/// Two windows opened the same saved item, then one changed the overlay without changing its slot.
async fn windows(backend: &Backend) -> [Added; 2] {
    let item = |name: &str, frames: &[u32]| {
        let path = backend.folder.path().join(name);
        let rows: String = frames
            .iter()
            .map(|frame| format!("{frame},1,10,10,20,20,1,1,1\n"))
            .collect();
        std::fs::write(&path, rows).unwrap();
        video(
            &fixture("cfr_h264_gop10_bf2.mp4"),
            &[NewOverlay {
                path,
                label: Some("Objects".into()),
                slot: Some("tracks".into()),
                handler: None,
                options: mot_options(MOT_SIZE),
            }],
            &Handlers::built_in(),
        )
        .unwrap()
    };
    // MOT frame numbers start at one. Gaps distinguish a sample offset from a frame number.
    let first = item("one.txt", &[1, 3]);
    let mut second = item("two.txt", &[1, 2, 4, 5]);
    second.id = first.id;
    [
        backend.add_item(first).await,
        backend.add_item(second).await,
    ]
}

#[tokio::test]
async fn lane_reads_return_the_requested_slice_from_the_calling_session() {
    let backend = Backend::start().await;
    let windows = windows(&backend).await;
    for (window, expected) in windows.iter().zip([vec![2], vec![1, 3]]) {
        // MOT sends no early header, so the first read already sees the complete lane.
        let entry = &window.content.entries()[0];
        let session = window.owner.session();
        let item = window.content.id();
        let path = format!(
            "/api/lanes/scenes?session={session}&item={item}&entry={}&slot=tracks&from=1&count=2",
            entry.id
        );
        let lines = request(&backend, "GET", &path, "").await;
        assert_eq!(lines[0]["lane"]["basis"], "frame");
        let frames: Vec<_> = lines[1..]
            .iter()
            .map(|line| line["sample"]["time"]["start"]["frame"].as_u64().unwrap())
            .collect();
        assert_eq!(frames, expected);
    }
}

#[tokio::test]
async fn a_task_counts_samples_in_its_session_and_reports_plugin_errors() {
    if !python_available() {
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let registry = install(home.path(), "derived-demo");
    let backend = started(&Plugins::new(Ok(registry), Handlers::built_in())).await;
    let windows = windows(&backend).await;
    let run = async |window: &Added, out: &str| {
        let body = json!({
            "session": window.owner.session().to_string(),
            "item": window.content.id(), "entry": window.key.entry,
            "lanes": { "lane": "tracks" }, "options": { "out": home.path().join(out) },
        })
        .to_string();
        let path = "/api/tasks/derived-demo.derived-count/run";
        let mut lines = request(&backend, "POST", path, &body).await;
        for line in &lines {
            assert_eq!(line.as_object().unwrap().len(), 1, "{line}");
        }
        let result = lines.pop().expect("the task reports its outcome");
        assert!(
            lines.iter().all(|line| line["progress"].is_object()),
            "{lines:?}"
        );
        (lines, result)
    };
    for (window, total) in windows.iter().zip([2, 4]) {
        let (progress, result) = run(window, "out").await;
        let text = format!("demo|{}", home.path().join("out").display());
        let counted = json!({"progress": {"total": total, "done": total, "text": text}});
        assert!(progress.contains(&counted), "{progress:?}");
        assert_eq!(result, json!({ "done": {} }));
    }
    let (progress, result) = run(&windows[0], "fail").await;
    assert!(
        progress
            .iter()
            .any(|line| line["progress"]["text"] == "Counting")
    );
    assert_eq!(result["error"]["reason"], "Nothing can be saved there");
}
