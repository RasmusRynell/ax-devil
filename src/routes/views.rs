//! A plugin's frontend extension files: served from the plugin's folder to the Owner's app on the same origin.
//!
//! The token in the address names one loaded plugin; the files come from nothing outside that plugin's folder:
//! a path that resolves outside it, by `..` or a link, is refused.

use crate::AppState;
use axum::{
    body::Body,
    extract::{Path, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use std::{
    fs::{self, File},
    io::Read,
    path::Path as FsPath,
};

/// The largest file served.
const MOST_BYTES: u64 = 32 << 20;

/// The bytes of the regular file `path` names below `root`, if it resolves inside `root` (so no `..` or link leads
/// out) and is not larger than [`MOST_BYTES`].
fn read_file(root: &FsPath, path: &str) -> Option<Vec<u8>> {
    // The plugin's own folder may be reached through links: it was installed there.
    let base = root.canonicalize().ok()?;
    let file = root.join(path).canonicalize().ok()?;
    // A pipe or a device is refused before it is opened, so nothing waits on it.
    if !file.starts_with(&base) || !fs::metadata(&file).ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(file)
        .ok()?
        .take(MOST_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= MOST_BYTES).then_some(bytes)
}

/// What a browser needs to import or load a plugin frontend file; JS/CSS/text are UTF-8.
fn content_type(path: &str) -> String {
    if path.ends_with(".js") || path.ends_with(".mjs") {
        return "text/javascript; charset=utf-8".to_owned();
    }
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    if mime.type_() == mime_guess::mime::TEXT {
        format!("{mime}; charset=utf-8")
    } else {
        mime.to_string()
    }
}

/// One file of a plugin's frontend extension, or 404 for an unknown token, an escaping path, or a non-file.
pub(super) async fn get(
    State(state): State<AppState>,
    Path((token, path)): Path<(String, String)>,
) -> Response {
    let Some(root) = state.plugins.frontend_root(&token) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let served = tokio::task::spawn_blocking(move || {
        read_file(&root, &path).map(|bytes| (content_type(&path), bytes))
    })
    .await
    .ok()
    .flatten();
    match served {
        Some((kind, bytes)) => (
            [(header::CONTENT_TYPE, kind)],
            [(header::CACHE_CONTROL, "no-store")],
            Body::from(bytes),
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use crate::{
        plugins::Plugins,
        test_support::{TestApp, json},
    };
    use axum::{
        body::Body,
        http::{Request, StatusCode, header},
    };
    use handlers::Handlers;
    use serde_json::json;

    fn get(uri: &str) -> Request<Body> {
        Request::builder()
            .uri(uri)
            .header("host", "127.0.0.1:1")
            .body(Body::empty())
            .unwrap()
    }

    #[tokio::test]
    async fn a_plugin_frontend_is_served_same_origin_from_its_folder_only() {
        let test = TestApp::over(|folder| {
            Plugins::new(Ok(folder.join("plugins.json")), Handlers::built_in())
        });
        let plugin = concat!(env!("CARGO_MANIFEST_DIR"), "/fixtures/plugins/derived-demo");
        let install = Request::builder()
            .method("POST")
            .uri("/api/plugins/install")
            .header("content-type", "application/json")
            .body(Body::from(json!({ "path": plugin }).to_string()))
            .unwrap();
        let (status, body) = test.send(install).await;
        assert_eq!(status, StatusCode::OK);
        let listed = json(&body)["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["source"]["kind"] == "installed")
            .unwrap()["status"]
            .clone();
        let url = listed["frontend"].as_str().unwrap().to_owned();
        let token = url.split('/').nth(2).unwrap().to_owned();

        let served = test.open(get(&url)).await;
        assert_eq!(served.status(), StatusCode::OK);
        assert_eq!(
            served.headers()[header::CONTENT_TYPE],
            "text/javascript; charset=utf-8"
        );
        assert!(
            served.headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap()
                .starts_with("frame-ancestors 'none'")
        );
        assert_eq!(served.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(served.headers()["x-frame-options"], "DENY");

        let refused = [
            format!("/plugins/{token}/missing.js"),
            format!("/plugins/{token}/../ax-devil-plugin.json"),
            format!("/plugins/{token}/../derived.py"),
            format!("/plugins/{token}/../../../Cargo.toml"),
            format!("/plugins/{token}/frontend"),
            "/plugins/not-a-token/entry.js".to_owned(),
        ];
        for uri in &refused {
            let response = test.open(get(uri)).await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{uri}");
        }

        // Updating rotates the token so the browser imports fresh ES modules.
        let reread = Request::builder()
            .method("POST")
            .uri("/api/plugins/update")
            .header("content-type", "application/json")
            .body(Body::from(json!({ "target": "derived-demo" }).to_string()))
            .unwrap();
        let (status, body) = test.send(reread).await;
        assert_eq!(status, StatusCode::OK);
        let after_url = json(&body)["plugins"]
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["source"]["kind"] == "installed")
            .unwrap()["status"]["frontend"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_ne!(after_url, url, "reread rotates the frontend asset token");
        assert_eq!(test.open(get(&after_url)).await.status(), StatusCode::OK);
        assert_eq!(test.open(get(&url)).await.status(), StatusCode::NOT_FOUND);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_or_a_dot_dot_never_leads_out_of_the_plugin_folder() {
        let outer = tempfile::tempdir().unwrap();
        let plugin = outer.path().join("plugin");
        let inner = plugin.join("inner");
        std::fs::create_dir_all(&inner).unwrap();
        std::fs::write(outer.path().join("secret.txt"), "secret").unwrap();
        std::fs::write(inner.join("entry.js"), "export {}").unwrap();
        std::os::unix::fs::symlink("../../secret.txt", inner.join("file")).unwrap();
        std::os::unix::fs::symlink("../..", inner.join("up")).unwrap();
        let read = |path: &str| super::read_file(&plugin, path);
        assert_eq!(read("inner/entry.js").as_deref(), Some(&b"export {}"[..]));
        for path in [
            "inner/file",
            "inner/up/secret.txt",
            "../secret.txt",
            "inner",
        ] {
            assert_eq!(read(path), None, "{path}");
        }
    }
}
