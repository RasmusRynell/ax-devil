use super::*;
use futures_util::stream;

#[tokio::test(start_paused = true)]
async fn unrelated_heartbeats_cannot_extend_the_search_deadline() {
    let mut frames = Box::pin(stream::unfold((), |()| async {
        tokio::time::sleep(WAIT / 4).await;
        Some((Ok(Message::Ping(Vec::new().into())), ()))
    }));
    let mut seen = 0;
    let search = search(&mut frames, |_| {
        seen += 1;
        None::<()>
    });
    let result = timeout(WAIT * 2, search)
        .await
        .expect("heartbeats extended the search");
    assert!(result.is_err(), "the search should time out");
    assert!(seen > 0, "the search received traffic");
}
