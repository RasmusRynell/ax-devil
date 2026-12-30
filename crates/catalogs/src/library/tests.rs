use super::*;
use crate::MAX_USER_CATALOGS;
use std::{fs, path::Path};

fn served(library: &Library, file: &str) -> Served {
    library.document(&CatalogId::User(file.into()))
}

/// A catalog document of `name`, padded so that two versions of one file differ in size.
fn document(name: &str, padding: usize) -> String {
    format!(
        r#"{{"schema":4,"name":"{name}","description":"About {name}","layers":[]}}{}"#,
        " ".repeat(padding)
    )
}

fn user_info(library: &Library, file: &str) -> CatalogInfo {
    let id = CatalogId::User(file.into());
    library
        .documents()
        .into_iter()
        .find(|info| info.id == id)
        .unwrap()
}

fn user_ids(library: &Library) -> Vec<String> {
    library
        .documents()
        .into_iter()
        .skip_while(|info| matches!(info.id, CatalogId::BuiltIn(_)))
        .map(|info| info.id.to_string())
        .collect()
}

fn entries(folder: &Path) -> Vec<(String, Vec<u8>)> {
    let mut found: Vec<_> = fs::read_dir(folder)
        .unwrap()
        .map(|entry| {
            let entry = entry.unwrap();
            (
                entry.file_name().into_string().unwrap(),
                fs::read(entry.path()).unwrap_or_default(),
            )
        })
        .collect();
    found.sort();
    found
}

#[test]
fn the_built_ins_are_listed_by_their_own_names_and_served_at_revision_one() {
    let library = Library::built_in();

    let listed = library.documents();

    let ids: Vec<String> = listed.iter().map(|info| info.id.to_string()).collect();
    assert_eq!(
        ids,
        [
            "built-in:standard",
            "built-in:minimal",
            "built-in:chunky",
            "built-in:glass",
            "built-in:tracking",
            "built-in:classic"
        ]
    );
    assert_eq!(listed[0].name, "Standard");
    assert_eq!(library.default_id(), listed[0].id);
    for info in &listed {
        assert!(!info.description.is_empty());
        let Served::Document { revision, text } = library.document(&info.id) else {
            panic!("a listed id is served");
        };
        assert_eq!(revision, 1);
        assert!(text.contains("\"schema\""));
    }
    for unserved in [
        CatalogId::BuiltIn("nope"),
        CatalogId::User("night.json".into()),
    ] {
        assert_eq!(library.document(&unserved), Served::Missing { revision: 0 });
    }
    assert!(!library.rescan(), "no folder, nothing to poll");
}

#[test]
fn the_folder_lists_and_serves_catalogs_up_to_one_mib_without_writing() {
    const LIMIT: usize = 1 << 20;
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let mut night = document("Night", 0);
    night.extend(std::iter::repeat_n(' ', LIMIT - night.len()));
    fs::write(root.join("night.json"), &night).unwrap();
    fs::write(root.join("plain.json"), "{}").unwrap();
    fs::write(root.join("broken.json"), "{ not json").unwrap();
    fs::write(root.join("notes.txt"), "not a catalog").unwrap();
    fs::create_dir(root.join("folder.json")).unwrap();
    fs::write(root.join("big.json"), vec![b' '; LIMIT + 1]).unwrap();
    fs::write(root.join("binary.json"), [0xff, 0xfe, 0x00]).unwrap();
    let before = entries(root);

    let library = Library::with_folder(root.to_path_buf());

    assert_eq!(
        user_ids(&library),
        [
            "user:night.json",
            "user:big.json",
            "user:binary.json",
            "user:broken.json",
            "user:plain.json"
        ]
    );
    assert_eq!(library.documents()[0].id, CatalogId::BuiltIn("standard"));
    let info = |file| user_info(&library, file);
    assert_eq!(
        (info("night.json").name, info("night.json").description),
        ("Night".to_owned(), "About Night".to_owned())
    );
    // A document that does not say its name is named by its file; the compiler tells the user why it is no catalog.
    assert_eq!(info("plain.json").name, "plain.json");
    assert_eq!(info("broken.json").name, "broken.json");
    assert!(info("broken.json").description.is_empty());
    assert!(
        info("broken.json")
            .problem
            .unwrap()
            .starts_with("Not a catalog")
    );
    assert_eq!(
        info("plain.json").problem.as_deref(),
        Some("The catalog has no name")
    );
    assert_eq!(info("night.json").problem, None);
    assert!(matches!(served(&library, "night.json"),
        Served::Document { text, .. } if text.as_ref() == night));
    assert!(matches!(served(&library, "broken.json"),
        Served::Document { text, .. } if text.as_ref() == "{ not json"));
    let problem = info("big.json").problem.unwrap();
    assert!(
        problem.contains("1048577") && problem.contains("1048576"),
        "{problem}"
    );
    for unreadable in ["big.json", "binary.json"] {
        let Served::Unreadable { problem, .. } = served(&library, unreadable) else {
            panic!("{unreadable} cannot be served");
        };
        assert!(!problem.contains(unreadable), "{problem}");
        assert_eq!(info(unreadable).problem, Some(problem));
    }
    assert_eq!(
        served(&library, "notes.txt"),
        Served::Missing { revision: 0 }
    );
    assert_eq!(entries(root), before, "the folder is never written");
}

#[test]
fn a_changed_file_is_served_only_after_it_stayed_the_same_for_a_poll_and_revisions_never_go_down() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("night.json");
    fs::write(&file, document("Night", 0)).unwrap();
    let library = Library::with_folder(folder.path().to_path_buf());
    let mut changes = library.changes();
    let first = served(&library, "night.json").revision();
    assert!(first > 1);

    // The same bytes, touched, are no change.
    fs::write(&file, document("Night", 0)).unwrap();
    assert!(!library.rescan());
    assert!(!library.rescan());
    assert_eq!(served(&library, "night.json").revision(), first);
    assert!(!changes.has_changed().unwrap());

    // A save that is still going on: each poll sees another size, and the old document stays served.
    // The name occurs twice, so two spaces would give Dusk the size of Night on the same clock tick.
    fs::write(&file, document("Dusk", 3)).unwrap();
    assert!(!library.rescan());
    fs::write(&file, document("Dusk", 4)).unwrap();
    assert!(!library.rescan());
    assert_eq!(user_info(&library, "night.json").name, "Night");
    assert!(matches!(served(&library, "night.json"),
        Served::Document { text, .. } if text.contains("Night")));
    assert!(!changes.has_changed().unwrap());

    // It stayed as it was for one poll: now it is read.
    assert!(library.rescan());
    let second = served(&library, "night.json").revision();
    assert!(second > first);
    assert_eq!(user_info(&library, "night.json").name, "Dusk");
    assert!(changes.has_changed().unwrap());
    changes.mark_unchanged();

    // A file that appears is listed after it stayed as it was for one poll.
    fs::write(folder.path().join("dawn.json"), document("Dawn", 0)).unwrap();
    assert!(!library.rescan());
    assert_eq!(user_ids(&library), ["user:night.json"]);
    assert!(library.rescan());
    assert_eq!(user_ids(&library), ["user:dawn.json", "user:night.json"]);
    assert!(served(&library, "dawn.json").revision() > second);
    assert!(changes.has_changed().unwrap());

    // A file that is missing for one poll, as while an editor swaps it, is still served.
    fs::remove_file(&file).unwrap();
    assert!(!library.rescan());
    assert!(matches!(
        served(&library, "night.json"),
        Served::Document { .. }
    ));
    fs::write(&file, document("Night again", 3)).unwrap();
    assert!(!library.rescan());
    assert!(library.rescan());
    let swapped = served(&library, "night.json").revision();
    assert!(swapped > second);

    // One that stays missing is gone, at a revision above any it had, and a file of the same name starts above that.
    fs::remove_file(&file).unwrap();
    assert!(!library.rescan());
    assert!(library.rescan());
    let Served::Missing { revision: deleted } = served(&library, "night.json") else {
        panic!("a deleted file is missing");
    };
    assert!(deleted > swapped);
    assert_eq!(user_ids(&library), ["user:dawn.json"]);
    fs::write(&file, document("Night", 0)).unwrap();
    assert!(!library.rescan());
    assert!(library.rescan());
    assert!(served(&library, "night.json").revision() > deleted);

    // Another library over the same folder, as after a restart of the poller, starts above every revision given.
    let later = Library::with_folder(folder.path().to_path_buf());
    assert!(served(&later, "dawn.json").revision() > served(&library, "dawn.json").revision());
}

#[test]
fn only_the_first_256_files_by_name_are_listed() {
    let folder = tempfile::tempdir().unwrap();
    for number in 0..=MAX_USER_CATALOGS {
        fs::write(folder.path().join(format!("{number:03}.json")), "{}").unwrap();
    }

    let library = Library::with_folder(folder.path().to_path_buf());

    let ids = user_ids(&library);
    assert_eq!(ids.len(), MAX_USER_CATALOGS);
    assert_eq!(ids.last().unwrap(), "user:255.json");
    assert_eq!(
        served(&library, "256.json"),
        Served::Missing { revision: 0 }
    );
}

#[test]
fn a_folder_that_does_not_exist_yet_lists_nothing_and_fills_when_it_appears() {
    let parent = tempfile::tempdir().unwrap();
    let folder = parent.path().join("catalogs");
    let library = Library::with_folder(folder.clone());
    assert!(user_ids(&library).is_empty());
    assert!(!library.rescan());

    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("night.json"), document("Night", 0)).unwrap();
    assert!(!library.rescan());
    assert!(library.rescan());

    assert_eq!(user_ids(&library), ["user:night.json"]);
}

#[test]
fn slugs_are_file_name_stems() {
    for (name, slug) in [
        ("Night Shift", "night-shift"),
        ("  Night   Shift  ", "night-shift"),
        ("a.b_c-d", "a.b_c-d"),
        ("--..__x__..--", "x"),
        ("Å/ö: 3", "3"),
        ("a\u{1b}\\b/../c", "a-b-..-c"),
        ("", "catalog"),
        (" !!! ", "catalog"),
        (
            format!("{} {}", "a".repeat(99), "b".repeat(200)).as_str(),
            "a".repeat(99).as_str(),
        ),
    ] {
        assert_eq!(crate::copy::slug(name), slug, "{name:?}");
    }
}

#[test]
fn a_copy_keeps_the_text_of_the_source_is_listed_at_once_and_never_replaces_a_file() {
    let parent = tempfile::tempdir().unwrap();
    let root = parent.path().join("catalogs");
    let library = Library::with_folder(root.clone());
    let standard = CatalogId::BuiltIn("standard");

    let first = library.copy(&standard, "  Night Shift ").unwrap();

    assert_eq!(first, CatalogId::User("night-shift.json".into()));
    let Served::Document { revision, text } = library.document(&first) else {
        panic!("a copy is served at once");
    };
    assert_eq!(
        fs::read_to_string(root.join("night-shift.json")).unwrap(),
        *text
    );
    let origin = serde_json::from_str::<serde_json::Value>(&text).unwrap()["origin"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(origin.starts_with("built-in:standard@"), "{origin}");
    let info = user_info(&library, "night-shift.json");
    assert_eq!((info.name.as_str(), info.problem), ("Night Shift", None));
    assert_eq!(info.description, "Based on Standard.");
    assert!(!library.rescan());
    assert!(!library.rescan());
    assert_eq!(library.document(&first).revision(), revision);

    // Even an unpolled file must survive a name collision.
    let collision = root.join("night-shift-2.json");
    fs::write(&collision, "unsaved work").unwrap();
    let third = library.copy(&first, "Night Shift").unwrap();
    assert_eq!(third, CatalogId::User("night-shift-3.json".into()));
    assert_eq!(fs::read_to_string(collision).unwrap(), "unsaved work");
    let Served::Document {
        text: third_text, ..
    } = library.document(&third)
    else {
        panic!("served");
    };
    assert!(third_text.contains("Based on Night Shift."));
    assert_eq!(third_text.matches("\"origin\"").count(), 1);
    assert!(third_text.contains(&origin));
    assert_eq!(
        fs::read_dir(&root).unwrap().count(),
        3,
        "no temporary file stays"
    );

    // Raw nested values and the original field order survive a copy.
    let source = r#"{"name":"Day","layers":[{"z": 0.2500, "a": []}],"description":"","schema":4}"#;
    let id = library.copy_document(source, "Dawn").unwrap();
    let Served::Document { text, .. } = library.document(&id) else {
        panic!("imported document is served");
    };
    assert!(text.contains(r#"[{"z": 0.2500, "a": []}]"#));
    let fields = ["name", "layers", "description", "schema"];
    assert!(
        fields
            .map(|key| text.find(&format!(r#""{key}""#)).unwrap())
            .is_sorted()
    );

    for refused in ["  ", ""] {
        assert!(library.copy(&standard, refused).is_err());
    }
    assert!(
        library
            .copy(&CatalogId::User("nope.json".into()), "x")
            .is_err()
    );
    assert!(Library::built_in().copy(&standard, "x").is_err());
}

/// Writes `text` over `path` in place and gives it back the modification time it had, as a save that no poll can tell
/// from the old file (same name, size, time and inode).
fn overwrite_unnoticed(path: &Path, text: &str) {
    let modified = fs::metadata(path).unwrap().modified().unwrap();
    let file = fs::OpenOptions::new().write(true).open(path).unwrap();
    std::io::Write::write_all(&mut &file, text.as_bytes()).unwrap();
    file.set_modified(modified).unwrap();
}

#[test]
fn a_reread_picks_up_an_unnoticed_edit_or_deletion_immediately() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("a.json"), document("Alpha", 0)).unwrap();
    fs::write(root.join("b.json"), document("Beta", 0)).unwrap();
    let library = Library::with_folder(root.to_path_buf());
    let id = CatalogId::User("a.json".into());
    let first = served(&library, "a.json").revision();

    overwrite_unnoticed(&root.join("a.json"), &document("Omega", 0));

    assert!(!library.rescan());
    assert!(!library.rescan());
    assert_eq!(served(&library, "a.json").revision(), first);
    assert!(library.reread(&id));
    let Served::Document { revision, text } = served(&library, "a.json") else {
        panic!("served");
    };
    assert!(revision > first && text.contains("Omega"));
    assert!(!library.reread(&id), "nothing changed since");

    fs::remove_file(root.join("a.json")).unwrap();
    fs::remove_file(root.join("b.json")).unwrap();
    assert!(library.reread(&id));
    assert!(matches!(library.document(&id), Served::Missing { revision: gone } if gone > revision));
    assert_eq!(
        user_ids(&library),
        ["user:b.json"],
        "only the requested file was reloaded"
    );
}

#[test]
fn a_copy_judged_at_one_revision_is_refused_once_the_source_has_another() {
    let parent = tempfile::tempdir().unwrap();
    let root = parent.path().join("catalogs");
    let library = Library::with_folder(root.clone());
    let standard = CatalogId::BuiltIn("standard");
    let first = library.copy_at(&standard, 1, "Mine").unwrap();
    let revision = library.document(&first).revision();

    assert!(library.copy_at(&standard, 2, "Late").is_err());
    // The source is replaced on disk: the copy judged at the old revision is refused, one judged at the new is made.
    let edited = fs::read_to_string(root.join("mine.json"))
        .unwrap()
        .replacen("Mine", "Mind", 1);
    fs::write(root.join("mine.json"), edited).unwrap();
    assert!(library.reread(&first));
    assert!(library.copy_at(&first, revision, "Late").is_err());
    let revision = library.document(&first).revision();
    assert_eq!(
        fs::read_dir(&root).unwrap().count(),
        1,
        "nothing was written"
    );
    assert!(library.copy_at(&first, revision, "Fresh").is_ok());
}

#[test]
fn a_copy_is_refused_for_a_document_that_is_no_object_or_repeats_a_key() {
    let folder = tempfile::tempdir().unwrap();
    let library = Library::with_folder(folder.path().to_path_buf());
    for (text, why) in [
        ("[]", "object"),
        (r#"{"name":"a","name":"b","description":""}"#, "twice"),
        (r#"{"name":"a"}"#, "description"),
        (r#"{"description":"a"}"#, "name"),
    ] {
        let error = library.copy_document(text, "B").unwrap_err();
        assert!(error.reason.contains(why), "{text}: {}", error.reason);
    }
    assert!(entries(folder.path()).is_empty());
}

#[test]
fn a_deleted_catalog_is_missing_at_once_and_a_built_in_cannot_be_deleted() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("night.json"), document("Night", 0)).unwrap();
    #[cfg(unix)]
    fs::write(root.join("odd\u{1}.json"), document("Odd", 0)).unwrap();
    let library = Library::with_folder(root.to_path_buf());
    let night = CatalogId::User("night.json".into());
    let before = library.document(&night).revision();

    library.delete(&night).unwrap();

    let Served::Missing { revision: deleted } = library.document(&night) else {
        panic!("a deleted catalog is missing");
    };
    assert!(deleted > before);
    assert!(!root.join("night.json").exists());
    assert!(!user_ids(&library).contains(&"user:night.json".to_owned()));
    assert!(!library.rescan());
    assert!(!library.rescan());
    assert!(library.delete(&night).is_err(), "already gone");
    let error = library.delete(&CatalogId::BuiltIn("standard")).unwrap_err();
    assert_eq!(error.reason, "Built-in catalogs cannot be deleted");

    // A file whose name cannot be an id is listed with a problem and has to be renamed first.
    #[cfg(unix)]
    {
        let odd = CatalogId::User("odd\u{fffd}.json".into());
        assert!(
            library
                .documents()
                .iter()
                .any(|info| info.id == odd && info.problem.is_some())
        );
        assert!(library.delete(&odd).unwrap_err().reason.contains("rename"));
        assert!(root.join("odd\u{1}.json").exists());
    }
}

#[test]
fn user_catalogs_follow_the_built_ins_sorted_by_case_folded_name_and_invalid_ones_come_last() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    for (file, text) in [
        ("1.json", document("beta", 0)),
        ("2.json", document("Alpha", 0)),
        ("3.json", document("alpha", 0)),
        // `ß` folds to `ss`, so "Straße" ties with "STRASSE" (by file name) and sorts before "strasse x"; lowercasing
        // alone would put "strasse x" first.
        ("4.json", document("strasse x", 0)),
        ("5.json", document("Straße", 0)),
        ("6.json", document("STRASSE", 0)),
        ("a-broken.json", "{ nope".into()),
        ("empty.json", "{}".into()),
        ("standard.json", document("Zed", 0)),
    ] {
        fs::write(root.join(file), text).unwrap();
    }

    let library = Library::with_folder(root.to_path_buf());

    assert_eq!(
        user_ids(&library),
        [
            "user:2.json",
            "user:3.json",
            "user:1.json",
            "user:5.json",
            "user:6.json",
            "user:4.json",
            "user:standard.json",
            "user:a-broken.json",
            "user:empty.json"
        ]
    );
    let problems: Vec<_> = library
        .documents()
        .into_iter()
        .filter(|info| info.problem.is_some())
        .map(|info| info.id.to_string())
        .collect();
    assert_eq!(problems, ["user:a-broken.json", "user:empty.json"]);
}
