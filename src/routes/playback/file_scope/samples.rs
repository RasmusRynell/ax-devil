//! Matched samples for the viewer's comparison, using the same frame map and bytes as playback.

use super::{
    Audience, CancelToken, FileAnswer, FileBody, FileScopeInput, FileScopeUnavailable, Stop,
    project,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use overlays::{FIRST_NON_SAMPLE, cell};

const PAGE_FRAMES: u64 = 512;
const RAW_PAGE_BYTES: usize = 256 * 1024;

pub(super) fn page(
    input: &FileScopeInput,
    start: u64,
    cancel: &CancelToken,
    audience: Audience,
) -> Result<FileAnswer, Stop> {
    let failed = |error: &foundation::UserError| {
        Stop::Unavailable(FileScopeUnavailable::Failed(project(error, audience)))
    };
    if let scene_store::Ingest::Incomplete(error) = &input.snapshot.ingest {
        return Err(failed(error));
    }
    let mut runs: Vec<(u32, Option<String>)> = Vec::new();
    let mut last = None;
    let mut bytes = 0;
    for frame in start..input.timeline.len().min(start.saturating_add(PAGE_FRAMES)) {
        cancel.check()?;
        let (index, _) = cell(
            input.track.as_ref(),
            &input.snapshot,
            &input.timeline,
            frame,
            &input.matching,
        );
        let sample = (index < FIRST_NON_SAMPLE).then_some(index);
        if sample == last
            && let Some(run) = runs.last_mut()
        {
            run.0 += 1;
            continue;
        }
        let item = if let Some(index) = sample {
            let item = input
                .track
                .item_in(&input.snapshot, index as usize)
                .map_err(|error| failed(&error))?;
            // One large item must still make progress. Otherwise keep each socket turn small.
            bytes += item.len();
            if bytes > RAW_PAGE_BYTES && !runs.is_empty() {
                break;
            }
            Some(STANDARD.encode(item))
        } else {
            None
        };
        runs.push((1, item));
        last = sample;
    }
    Ok(FileAnswer::Found {
        data_revision: input.data_revision,
        policy_revision: input.policy_revision,
        body: FileBody::SamplePage { start, runs },
    })
}
