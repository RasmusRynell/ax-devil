use super::*;
use serde_json::json;

const RESOLVE: Op<'static> = Op::Resolve("resolver");

fn entry(name: &str) -> String {
    let file = std::env::temp_dir().join(format!("{name}.mp4"));
    json!({"entry": {"key": name, "name": name, "video": {"file": file}}}).to_string()
}

fn feed(op: Op<'_>, line: &str, count: usize) -> Option<String> {
    let mut collected = Collected::new(op);
    (1..=count + 1).find_map(|number| match collected.line(number, line.as_bytes()) {
        Next::Stop(reason) => Some(reason),
        Next::Continue | Next::Done | Next::SinkFull => None,
    })
}

#[test]
fn a_line_needs_one_non_null_payload_for_its_operation() {
    let scan = |line| feed(Op::Scan, line, 0);
    assert_eq!(scan(r#"{"choice":{"value":"a"},"error":null}"#), None);
    assert!(
        scan(r#"{"choice":{"value":"a"},"extra":null}"#)
            .unwrap()
            .contains("unknown field")
    );
    assert!(
        scan(r#"{"choice":null,"choice":{"value":"a"}}"#)
            .unwrap()
            .contains("duplicate field")
    );
    for line in [
        r#"{"choice":null}"#,
        r#"{"choice":{"value":"a"},"error":{"reason":"bad"}}"#,
    ] {
        assert!(scan(line).unwrap().contains("needs exactly one"));
    }
    assert_eq!(
        scan(r#"{"choice":{"value":"a"},"watch":"/a"}"#).as_deref(),
        Some("line 1: 'watch' does not belong in a scan")
    );
}

#[test]
fn warnings_past_the_cap_are_summarized_but_choices_and_entries_stop_the_run() {
    let warning = r#"{"warning": {"problem": "p", "consequence": "c"}}"#;
    let choice = r#"{"choice": {"value": "a"}}"#;
    let entry = entry("e");
    let mut collected = Collected::new(RESOLVE);
    for number in 1..=MAX_WARNINGS + 10 {
        assert!(matches!(
            collected.line(number, warning.as_bytes()),
            Next::Continue
        ));
    }
    assert!(matches!(
        collected.line(MAX_WARNINGS + 11, entry.as_bytes()),
        Next::Continue
    ));
    let resolved = collected.into_playlists();
    assert_eq!(resolved.playlists[0].entries.len(), 1);
    assert_eq!(resolved.warnings.len(), MAX_WARNINGS + 1);
    assert_eq!(
        resolved.warnings[MAX_WARNINGS].problem,
        "10 more warnings suppressed"
    );

    assert_eq!(
        feed(Op::Scan, choice, MAX_CHOICES).as_deref(),
        Some("line 50001: more than 50000 choices")
    );
    assert_eq!(
        feed(RESOLVE, &entry, MAX_ENTRIES).as_deref(),
        Some("line 50001: more than 50000 entries and playlists")
    );
}

#[test]
fn metadata_of_a_playlist_an_entry_and_an_overlay_is_carried() {
    let root = std::env::temp_dir();
    let lines = [
        json!({"playlist": {"key": "p", "name": "p", "metadata": {"owner": "lab"}}}),
        json!({"entry": {"key": "e", "name": "e", "video": {"file": root.join("v.mp4")}, "metadata": {"split": "train"},
            "overlays": [{"label": "GT", "slot": "gt", "path": root.join("gt.txt"), "handler": "MOT_FILE",
            "metadata": {"detector": true}}]}}),
    ];
    let mut collected = Collected::new(RESOLVE);
    for (number, line) in lines.iter().enumerate() {
        assert!(matches!(
            collected.line(number + 1, line.to_string().as_bytes()),
            Next::Continue
        ));
    }
    let playlist = collected.into_playlists().playlists.remove(0);
    let entry = &playlist.entries[0];
    assert_eq!(playlist.metadata["owner"], "lab");
    assert_eq!(entry.metadata["split"], "train");
    assert_eq!(entry.overlays[0].metadata["detector"], true);
}

#[test]
fn metadata_is_kept_to_its_budget_and_a_plugin_over_it_is_stopped() {
    use crate::budget::{Budget, OBJECT_BYTES, RUN_BYTES};
    // `{"k":"xxx"}` is eight bytes longer than its text.
    let object =
        |bytes: usize| Settings::from_iter([("k".to_owned(), "x".repeat(bytes - 8).into())]);
    let mut budget = Budget::default();
    budget.take(&object(OBJECT_BYTES)).unwrap();
    assert!(
        budget.take(&object(OBJECT_BYTES + 1)).is_err(),
        "one byte over an object"
    );

    // Exactly the run's bytes fit, and one more does not; a refused object takes nothing.
    let mut budget = Budget::default();
    budget.take(&object(100)).unwrap();
    for _ in 0..127 {
        budget.take(&object(OBJECT_BYTES)).unwrap();
    }
    let rest = RUN_BYTES - 100 - 127 * OBJECT_BYTES;
    assert!(
        budget.take(&object(rest + 1)).is_err(),
        "one byte over the run"
    );
    budget.take(&object(rest)).unwrap();
    assert!(
        budget.take(&object(8)).is_err(),
        "nothing fits after the run is full"
    );

    // One value larger than the whole object budget stops the run at its line.
    let big = "x".repeat(OBJECT_BYTES);
    let line =
        format!(r#"{{"playlist": {{"key": "p", "name": "p", "metadata": {{"k": "{big}"}}}}}}"#);
    let mut collected = Collected::new(RESOLVE);
    let Next::Stop(reason) = collected.line(7, line.as_bytes()) else {
        panic!("an oversized metadata value is refused");
    };
    assert!(
        reason.starts_with("line 7: a metadata object is "),
        "{reason}"
    );
}

#[test]
fn the_watch_operation_takes_absolute_paths_within_its_byte_budget_and_no_other_lines() {
    let line = |path: &str| json!({"watch": path}).to_string();
    let path = std::env::temp_dir().join("runs/a/info.ini");
    let path = path.to_str().unwrap();
    let mut collected = Collected::new(Op::Watch);
    let Next::Continue = collected.line(1, line(path).as_bytes()) else {
        panic!("an absolute path is taken");
    };
    let Next::Stop(reason) = collected.line(2, line("info.ini").as_bytes()) else {
        panic!("a relative path is refused");
    };
    assert_eq!(
        reason,
        "line 2: the watched path 'info.ini' is not an absolute path"
    );
    assert_eq!(collected.into_watched().0, [Path::new(path)]);

    // Two paths whose bytes add up to exactly the budget are both kept; one byte more is refused.
    let fill = |bytes: usize| format!("{path}{}", "x".repeat(bytes - path.len()));
    let (first, exact, over) = (
        fill(WATCH_BYTES / 2),
        fill(WATCH_BYTES / 2),
        fill(WATCH_BYTES / 2 + 1),
    );
    let mut collected = Collected::new(Op::Watch);
    for (number, path) in [(1, &first), (2, &exact)] {
        let Next::Continue = collected.line(number, line(path).as_bytes()) else {
            panic!("{WATCH_BYTES} bytes in all fit");
        };
    }
    assert_eq!(
        collected.into_watched().0,
        [first.clone(), exact].map(PathBuf::from)
    );
    let mut collected = Collected::new(Op::Watch);
    let Next::Continue = collected.line(1, line(&first).as_bytes()) else {
        panic!("the first path fits");
    };
    let Next::Stop(reason) = collected.line(2, line(&over).as_bytes()) else {
        panic!("{} bytes in all are refused", WATCH_BYTES + 1);
    };
    assert_eq!(
        reason,
        "line 2: the watched paths are more than 2097152 bytes"
    );

    for (op, name) in [(Op::Scan, "scan"), (RESOLVE, "resolve")] {
        let Next::Stop(reason) = Collected::new(op).line(1, line(path).as_bytes()) else {
            panic!("a watch line is refused in a {name}");
        };
        assert_eq!(
            reason,
            format!("line 1: 'watch' does not belong in a {name}")
        );
    }
}

#[test]
fn playlist_lines_split_the_entries_and_entries_before_the_first_one_take_the_resolvers_name() {
    let playlist = |name: &str| format!(r#"{{"playlist": {{"key": "{name}", "name": "{name}"}}}}"#);
    let run = |lines: &[String]| {
        let mut collected = Collected::new(RESOLVE);
        for (number, line) in lines.iter().enumerate() {
            if let Next::Stop(reason) = collected.line(number + 1, line.as_bytes()) {
                return Err(reason);
            }
        }
        Ok(collected.into_playlists())
    };

    assert!(run(&[]).unwrap().playlists.is_empty());
    let resolved = run(&[
        entry("a"),
        playlist("p"),
        entry("a"),
        entry("b"),
        playlist("p"),
    ])
    .unwrap();
    let shape: Vec<_> = resolved
        .playlists
        .iter()
        .map(|playlist| {
            let names: Vec<_> = playlist.entries.iter().map(|e| e.name.as_str()).collect();
            (playlist.name.as_str(), names)
        })
        .collect();
    assert_eq!(
        shape,
        [
            ("resolver", vec!["a"]),
            ("p", vec!["a", "b"]),
            ("p", vec![])
        ]
    );

    assert_eq!(
        run(&[playlist("")]).err().as_deref(),
        Some("line 1: the playlist name is empty")
    );
}

#[test]
fn optional_counts_and_considered_flags_read_into_the_playlist_and_default_to_shown() {
    let root = std::env::temp_dir();
    let overlay = |label: &str| json!({"label": label, "slot": label, "path": root.join("o.txt"), "handler": "MOT_FILE"});
    let mut hidden = overlay("L1");
    hidden["considered"] = false.into();
    let lines = [
        r#"{"playlist": {"key": "p", "name": "p", "matches": 3, "sequence_groups": 2}}"#.to_owned(),
        json!({"entry": {"key": "a", "name": "a", "video": {"file": root.join("a.mp4")}, "considered": false,
            "overlays": [hidden, overlay("L2")]}})
        .to_string(),
        r#"{"playlist": {"key": "old", "name": "old"}}"#.to_owned(),
        entry("b"),
    ];
    let mut collected = Collected::new(RESOLVE);
    for (number, line) in lines.iter().enumerate() {
        assert!(matches!(
            collected.line(number + 1, line.as_bytes()),
            Next::Continue
        ));
    }
    let [p, old] = &collected.into_playlists().playlists[..] else {
        panic!("two playlists");
    };
    assert_eq!((p.matches, p.sequence_groups), (Some(3), Some(2)));
    assert_eq!((old.matches, old.sequence_groups), (None, None));
    let ([a], [b]) = (&p.entries[..], &old.entries[..]) else {
        panic!("one entry each");
    };
    assert!(a.starts_hidden && !b.starts_hidden);
    assert_eq!(a.lanes_starting_hidden, ["L1"]);
    assert!(b.lanes_starting_hidden.is_empty());

    let too_many = format!(
        r#"{{"playlist": {{"key": "p", "name": "p", "matches": {}}}}}"#,
        MAX_COUNT + 1
    );
    assert_eq!(
        feed(RESOLVE, &too_many, 0).as_deref(),
        Some("line 1: 'matches' is more than 9007199254740991")
    );
}
