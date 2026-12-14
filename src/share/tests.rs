use super::*;
use crate::test_support::TestApp;

#[tokio::test]
async fn a_listener_that_cannot_open_says_why_there_is_no_link() {
    let app = TestApp::new();
    let taken = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let hosting = Hosting::Lan(ShareListener::new(taken.local_addr().unwrap(), &app.state));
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
    let listener = ShareListener::new("127.0.0.1:0".parse().unwrap(), &app.state);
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
    let listener = ShareListener::new("127.0.0.1:0".parse().unwrap(), &app.state);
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
