//! A live plugin has no stored result. Only an Owner can start or retain its feed.

use super::*;

async fn until(ready: impl Fn() -> bool) {
    timeout(Duration::from_secs(5), async {
        while !ready() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the connection changed in time");
}

fn plugin_extra() -> LiveOverlay {
    LiveOverlay::DataHub {
        handler: TestDecoder::ID.into(),
        topic: "scene".into(),
        channel: 1,
    }
}

#[tokio::test]
async fn guests_keep_video_without_starting_or_retaining_primary_or_secondary_plugins() {
    let rig = rig();
    let mut stream = content("cam", rtsp());
    stream.extra_overlays.push(plugin_extra());
    let mut first = rig.guest(&stream).await;
    let video = rig.fake.videos()[0].clone();
    assert!(video.docs.is_none() && rig.fake.messages().is_empty());
    video.status.send(Status::Live { epoch: 1 }).unwrap();
    video.units.send(unit(1, Some(1_000), 20)).await.unwrap();
    assert_eq!(luma(&frame(&mut first).await), 20);
    assert_eq!(rig.hold.runs(), 0);

    let mut owner = rig.open(&stream).await;
    let owned = rig.fake.videos()[1].clone();
    let newest = || rig.sources.open_picture(&stream).flatten().unwrap().data()[0];
    assert_eq!(newest(), 20, "the newer connection still has no picture");
    owned.status.send(Status::Live { epoch: 1 }).unwrap();
    let docs = owned.docs.as_ref().unwrap();
    delivering(&mut owner, docs, doc(1, "1000")).await;
    docs.send(doc(1, "2000")).await.unwrap();
    owned.units.send(unit(1, Some(1_000), 20)).await.unwrap();
    assert_eq!(frame(&mut owner).await.out.unwrap().map.samples, [0]);
    assert!(rig.hold.runs() > 0);
    assert_eq!(rig.fake.messages().len(), 1);
    let mut follower = rig.guest(&stream).await;
    assert!(!follower.has_overlay());
    video.units.send(unit(1, Some(2_000), 25)).await.unwrap();
    assert_eq!(luma(&frame(&mut follower).await), 25);
    assert_eq!(newest(), 25, "use the newest picture across both feeds");
    drop(owner);
    until(|| owned.closed.load(Ordering::Acquire)).await;
    video.units.send(unit(1, Some(3_000), 30)).await.unwrap();
    assert_eq!(luma(&frame(&mut follower).await), 30);
}

#[tokio::test]
async fn mixed_streams_share_mqtt_but_only_owners_hold_the_plugin_extra_in_either_opening_order() {
    for guest_first in [true, false] {
        let rig = rig();
        let mut stream = content("cam", mqtt_with_handler("scene", "ONVIF_XML"));
        stream.extra_overlays.push(plugin_extra());
        let (mut viewer, owner) = if guest_first {
            let viewer = rig.guest(&stream).await;
            assert_eq!(rig.fake.messages().len(), 1);
            assert_eq!(rig.hold.runs(), 0);
            (viewer, rig.open(&stream).await)
        } else {
            let owner = rig.open(&stream).await;
            (rig.guest(&stream).await, owner)
        };
        assert_eq!(rig.fake.videos().len(), 1, "one shared video and MQTT feed");
        until(|| rig.fake.messages().len() == 2).await;
        let (mqtt, plugin) = (
            rig.fake.messages()[0].clone(),
            rig.fake.messages()[1].clone(),
        );
        mqtt.status.send(Status::Live { epoch: 1 }).unwrap();
        while !matches!(update(&mut viewer).await, Update::Status(status) if status.overlay == Some(LiveFeedStatus::Live))
        {
        }
        until(|| rig.hold.runs() == 1).await;

        let mut second_owner = rig.open(&stream).await;
        drop(owner);
        assert!(!rig.hold.last_run_cancelled());

        let failed_extra = |watcher: &LiveViewer| {
            watcher
                .status()
                .warnings
                .contains(&api_types::live::LiveWarning::ExtraOverlayFailed)
        };
        let failed = || Status::Failed(CameraError::fake(ErrorKind::Lost, ""));
        plugin.status.send(failed()).unwrap();
        until(|| failed_extra(&second_owner)).await;

        // A Guest may retry video. An Owner can still retry the plugin while the camera is closing.
        let video = rig.fake.videos()[0].clone();
        video.status.send(failed()).unwrap();
        while !matches!(update(&mut viewer).await, Update::Status(status) if matches!(status.video, LiveFeedStatus::Failed { .. }))
        {
        }
        rig.fake.hold_closing(true);
        viewer.retry();
        until(|| video.closing.load(Ordering::Acquire)).await;
        assert!(!plugin.closed.load(Ordering::Acquire));
        second_owner.retry();
        until(|| rig.fake.messages().len() == 3).await;
        assert!(plugin.closed.load(Ordering::Acquire));
        assert!(!failed_extra(&second_owner));
        let plugin = rig.fake.messages()[2].clone();
        plugin.status.send(failed()).unwrap();
        until(|| failed_extra(&second_owner)).await;
        rig.fake.hold_closing(false);
        rig.fake.wait_videos(2).await;
        assert!(mqtt.closed.load(Ordering::Acquire));
        assert!(!plugin.closed.load(Ordering::Acquire));
        assert!(
            failed_extra(&second_owner),
            "the Owner still needs to retry the plugin"
        );
        assert!(!failed_extra(&viewer), "a Guest cannot retry the plugin");
        let current_mqtt = rig.fake.messages()[3].clone();

        drop(second_owner);
        until(|| plugin.closed.load(Ordering::Acquire) && rig.hold.last_run_cancelled()).await;
        assert!(!current_mqtt.closed.load(Ordering::Acquire));
        assert_eq!(rig.fake.messages().len(), 4);
        drop(viewer);
        rig.sources.shutdown(Duration::from_secs(3)).await;
        assert!(current_mqtt.closed.load(Ordering::Acquire));
    }
}
