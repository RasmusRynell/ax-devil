use super::*;
use crate::test_support::TestApp;

fn test_listener(addr: SocketAddr, app: &TestApp) -> (tempfile::TempDir, Arc<ShareListener>) {
    let dir = tempfile::tempdir().expect("tempdir");
    let listener = ShareListener::new(addr, &app.state, dir.path().join("tls"));
    (dir, listener)
}

#[tokio::test]
async fn a_listener_that_cannot_open_says_why_there_is_no_link() {
    let app = TestApp::new();
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let (_tls_dir, listener) = test_listener(taken.local_addr().unwrap(), &app);
    let hosting = Hosting::Lan(listener);
    assert_eq!(hosting.link_problem(), None);
    let listed = app.state.sessions.listing_revisions();

    hosting.open().await;
    assert!(
        listed.has_changed().unwrap(),
        "the list says why there is no link"
    );

    // A development build refuses before it binds, with its own reason.
    let wanted = if cfg!(feature = "embed-assets") {
        "cannot listen on"
    } else {
        "development build"
    };
    let problem = hosting.link_problem().unwrap();
    assert!(problem.contains(wanted), "{problem}");
}

#[tokio::test]
async fn the_session_list_is_told_when_the_listener_opens_and_when_it_closes() {
    let app = TestApp::new();
    let (_tls_dir, listener) = test_listener("127.0.0.1:0".parse().unwrap(), &app);
    let mut listed = app.state.sessions.listing_revisions();
    let open = Open {
        base: LinkBase::parse_public("http://share.test").unwrap(),
        serving: tokio::spawn(async {}),
    };

    listener.replace_open(Some(open));
    assert!(listed.has_changed().unwrap(), "opened");
    listed.borrow_and_update();
    listener.replace_open(None);
    assert!(listed.has_changed().unwrap(), "closed");
}

#[tokio::test]
async fn remote_access_enable_regenerate_and_disable_manage_the_owner_password_and_listener() {
    let app = TestApp::new();
    let (_tls_dir, listener) = test_listener("127.0.0.1:0".parse().unwrap(), &app);
    listener.replace_open(Some(Open {
        base: LinkBase::parse_public("http://share.test").unwrap(),
        serving: tokio::spawn(async {}),
    }));

    let initial = listener.remote_access_state();
    assert!(!initial.enabled);
    assert!(initial.controllable);
    assert_eq!(initial.link, None);

    let enabled = listener.enable().await;
    assert!(enabled.enabled);
    let first_link = enabled.link.expect("owner link");
    let first_pw = first_link
        .strip_prefix("http://share.test/#password=")
        .expect("password fragment");
    assert!(
        listener
            .state
            .policy
            .principal_for(Some(first_pw))
            .is_owner()
    );

    let rotated = listener.regenerate().await;
    assert!(rotated.enabled);
    let second_link = rotated.link.expect("rotated link");
    let second_pw = second_link
        .strip_prefix("http://share.test/#password=")
        .expect("password fragment");
    assert_ne!(first_pw, second_pw);
    assert!(
        !listener
            .state
            .policy
            .principal_for(Some(first_pw))
            .is_owner()
    );
    assert!(
        listener
            .state
            .policy
            .principal_for(Some(second_pw))
            .is_owner()
    );

    let disabled = listener.disable().await;
    assert!(!disabled.enabled);
    assert_eq!(disabled.link, None);
    assert!(
        !listener
            .state
            .policy
            .principal_for(Some(second_pw))
            .is_owner()
    );
    assert!(
        listener.base().is_none(),
        "listener closed when no session is shared"
    );
}

#[tokio::test]
async fn disabling_or_regenerating_remote_access_revokes_remote_owners_but_keeps_local_and_guests()
{
    use ::sessions::CursorOptions;
    use ::sessions::session::{Access, Command, Control, Overlays};

    let app = TestApp::new();
    let (_tls_dir, listener) = test_listener("127.0.0.1:0".parse().unwrap(), &app);
    listener.replace_open(Some(Open {
        base: LinkBase::parse_public("http://share.test").unwrap(),
        serving: tokio::spawn(async {}),
    }));
    listener.enable().await;

    let local = app
        .state
        .sessions
        .create(CursorOptions::default(), Overlays::default())
        .unwrap();
    local
        .command(Command::Control(Control::Share {
            access: Access::Watch,
        }))
        .unwrap();
    let join_link = local.state().sharing.as_ref().unwrap().link.clone();
    let guest = app
        .state
        .sessions
        .join(&join_link, CursorOptions::default())
        .unwrap();
    let remote = app
        .state
        .sessions
        .attach_remote(local.session(), CursorOptions::default())
        .unwrap();
    let remote_token = remote.resume_token().clone();

    listener.regenerate().await;
    assert!(
        !remote.state().seats.contains_key(&remote.seat()),
        "regenerate evicts remote Owner seat"
    );
    assert!(
        app.state.sessions.resume(&remote_token).is_err(),
        "evicted remote Owner cannot resume"
    );
    assert!(
        local.state().seats.contains_key(&local.seat()),
        "local Owner seat stays seated"
    );
    assert!(
        guest.state().seats.contains_key(&guest.seat()),
        "Guest seat stays seated"
    );

    let remote2 = app
        .state
        .sessions
        .attach_remote(local.session(), CursorOptions::default())
        .unwrap();
    let remote2_token = remote2.resume_token().clone();

    listener.disable().await;
    assert!(
        !remote2.state().seats.contains_key(&remote2.seat()),
        "disable evicts remote Owner seat"
    );
    assert!(
        app.state.sessions.resume(&remote2_token).is_err(),
        "evicted remote Owner cannot resume after disable"
    );
    assert!(local.state().seats.contains_key(&local.seat()));
    assert!(guest.state().seats.contains_key(&guest.seat()));
    assert!(
        listener.base().is_some(),
        "listener stays open while the session is still shared"
    );
}

#[test]
fn configured_password_is_percent_encoded_in_owner_link() {
    let base = LinkBase::parse_public("http://share.test").unwrap();
    let secret = Secret::chosen("pw%41#&?+".to_string()).unwrap();
    let hosting = Hosting::Server {
        base,
        password: Arc::new(RwLock::new(Some(OwnerPassword {
            secret,
            configured: false,
        }))),
        controller: None,
    };
    assert_eq!(
        hosting.remote_access().link.as_deref(),
        Some("http://share.test/#password=pw%2541%23%26%3F%2B"),
    );
}

#[tokio::test]
async fn configured_remote_access_uses_settings_password_without_exposing_it() {
    let app = TestApp::new();
    let (_tls_dir, listener) = test_listener("127.0.0.1:0".parse().unwrap(), &app);
    listener.replace_open(Some(Open {
        base: LinkBase::parse_public("http://share.test").unwrap(),
        serving: tokio::spawn(async {}),
    }));

    let patch = settings::Patch {
        set: [
            (REMOTE_ENABLED_SETTING.to_owned(), serde_json::json!(true)),
            (
                REMOTE_PASSWORD_SETTING.to_owned(),
                serde_json::json!("my-secret-pw"),
            ),
        ]
        .into_iter()
        .collect(),
        ..Default::default()
    };
    app.state.settings.patch(&patch).unwrap();
    listener.reconcile_settings(true).await;

    let state = listener.remote_access_state();
    assert!(state.enabled);
    assert!(state.configured);
    assert_eq!(
        state.link.as_deref(),
        Some("http://share.test"),
        "configured secret must never appear in the returned link"
    );
    assert!(
        listener
            .state
            .policy
            .principal_for(Some("my-secret-pw"))
            .is_owner()
    );

    // Regenerate does not replace a password configured in Settings.
    let after_regen = listener.regenerate().await;
    assert!(after_regen.configured);
    assert_eq!(after_regen.link.as_deref(), Some("http://share.test"));
    assert!(
        listener
            .state
            .policy
            .principal_for(Some("my-secret-pw"))
            .is_owner()
    );

    // Turning off through the shared listener's Hosting::Server forwards to the controlling ShareListener.
    let remote_hosting = Hosting::Server {
        base: LinkBase::parse_public("http://share.test").unwrap(),
        password: Arc::new(RwLock::new(None)),
        controller: Some(Arc::downgrade(&listener)),
    };
    let off = settings::Patch {
        set: [(REMOTE_ENABLED_SETTING.to_owned(), serde_json::json!(false))]
            .into_iter()
            .collect(),
        ..Default::default()
    };
    app.state.settings.patch(&off).unwrap();
    remote_hosting.reconcile_settings(true).await;
    let disabled = listener.remote_access_state();
    assert!(!disabled.enabled);
    assert!(!disabled.configured);
    assert!(
        !listener
            .state
            .policy
            .principal_for(Some("my-secret-pw"))
            .is_owner()
    );

    // Setting a password while remote.enabled stays false still updates an active ad-hoc listener live.
    let reset_pw = settings::Patch {
        reset: [REMOTE_PASSWORD_SETTING.to_owned()].into_iter().collect(),
        ..Default::default()
    };
    app.state.settings.patch(&reset_pw).unwrap();
    listener.replace_open(Some(Open {
        base: LinkBase::parse_public("http://share.test").unwrap(),
        serving: tokio::spawn(async {}),
    }));
    let ad_hoc = listener.enable().await;
    assert!(ad_hoc.enabled && !ad_hoc.configured);
    let old_secret = ad_hoc
        .link
        .as_deref()
        .unwrap()
        .strip_prefix("http://share.test/#password=")
        .unwrap()
        .to_owned();
    let set_pw_only = settings::Patch {
        set: [(
            REMOTE_PASSWORD_SETTING.to_owned(),
            serde_json::json!("switched-pw"),
        )]
        .into_iter()
        .collect(),
        ..Default::default()
    };
    app.state.settings.patch(&set_pw_only).unwrap();
    listener.reconcile_settings(false).await;
    let updated = listener.remote_access_state();
    assert!(updated.enabled && updated.configured);
    assert_eq!(updated.link.as_deref(), Some("http://share.test"));
    assert!(
        listener
            .state
            .policy
            .principal_for(Some("switched-pw"))
            .is_owner()
    );
    assert!(
        !listener
            .state
            .policy
            .principal_for(Some(&old_secret))
            .is_owner()
    );
}

#[tokio::test]
async fn settings_patch_validation_requires_valid_owner_password_when_enabling_remote_access() {
    let app = TestApp::new();
    let current = app.state.settings.state();

    // Enabling without a password is refused.
    let enable_empty = settings::Patch {
        set: [(REMOTE_ENABLED_SETTING.to_owned(), serde_json::json!(true))]
            .into_iter()
            .collect(),
        ..Default::default()
    };
    let err = validate_settings_patch(&current, &enable_empty).unwrap_err();
    assert_eq!(err.location, REMOTE_PASSWORD_SETTING);

    // A password with spaces is refused even when disabled.
    let bad_pw = settings::Patch {
        set: [(
            REMOTE_PASSWORD_SETTING.to_owned(),
            serde_json::json!("has space"),
        )]
        .into_iter()
        .collect(),
        ..Default::default()
    };
    let err = validate_settings_patch(&current, &bad_pw).unwrap_err();
    assert_eq!(err.location, REMOTE_PASSWORD_SETTING);

    // Enabling with a valid password succeeds.
    let ok = settings::Patch {
        set: [
            (REMOTE_ENABLED_SETTING.to_owned(), serde_json::json!(true)),
            (
                REMOTE_PASSWORD_SETTING.to_owned(),
                serde_json::json!("valid-pw!"),
            ),
        ]
        .into_iter()
        .collect(),
        ..Default::default()
    };
    assert!(validate_settings_patch(&current, &ok).is_ok());

    // Unrelated settings patches are not blocked even if remote.enabled is true with an unset $ENV_VAR password.
    let unset_ref = settings::Patch {
        set: [
            (REMOTE_ENABLED_SETTING.to_owned(), serde_json::json!(true)),
            (
                REMOTE_PASSWORD_SETTING.to_owned(),
                serde_json::json!("$AX_DEVIL_TEST_UNSET_REMOTE_PW"),
            ),
        ]
        .into_iter()
        .collect(),
        ..Default::default()
    };
    let saved_with_unset = app.state.settings.patch(&unset_ref).unwrap();
    let unrelated = settings::Patch {
        set: [("theme".to_owned(), serde_json::json!("dark"))]
            .into_iter()
            .collect(),
        ..Default::default()
    };
    assert!(validate_settings_patch(&saved_with_unset, &unrelated).is_ok());
}

#[tokio::test]
async fn full_shared_session_still_counts_as_shared_for_listener_liveness() {
    use ::sessions::session::{Access, Command, Control, Overlays};
    use ::sessions::{CursorOptions, MAX_SEATS};

    let app = TestApp::new();
    let (_tls_dir, listener) = test_listener("127.0.0.1:0".parse().unwrap(), &app);
    let local = app
        .state
        .sessions
        .create(CursorOptions::default(), Overlays::default())
        .unwrap();
    local
        .command(Command::Control(Control::Share {
            access: Access::Watch,
        }))
        .unwrap();
    let join_link = local.state().sharing.as_ref().unwrap().link.clone();
    let _guests: Vec<_> = (1..MAX_SEATS)
        .map(|_| {
            app.state
                .sessions
                .join(&join_link, CursorOptions::default())
                .unwrap()
        })
        .collect();
    assert!(
        app.state.sessions.list().is_empty(),
        "full session is omitted from attachable list"
    );
    assert!(
        listener.any_session_shared(),
        "listener liveness still sees the full shared session"
    );
}
