//! Compare the Frame Map selections directly, without encoding Sample Items or touching video.

use super::{
    Audience, CancelToken, FileAnswer, FileBody, FileScopeInput, FileScopeUnavailable, Stop,
    project,
};
use api_types::playback::DifferencesWire;
use overlays::{FIRST_NON_SAMPLE, cell};
use scene::{
    Scene, SceneTime, TimeSlice,
    differences::{Matcher, Options},
};
use std::sync::Arc;

const SCAN_FRAMES: u64 = 8192;
const PLAYBACK_FRAMES: u64 = 128;
const MASK_ROWS: usize = 128 * 1024;

struct Cursor<'a> {
    input: &'a FileScopeInput,
    held: Option<(u32, Arc<Scene>)>,
}

impl<'a> Cursor<'a> {
    fn new(input: &'a FileScopeInput, audience: Audience) -> Result<Self, Stop> {
        if let scene_store::Ingest::Incomplete(error) = &input.snapshot.ingest {
            return Err(failed(error, audience));
        }
        Ok(Self { input, held: None })
    }

    fn sample(&self, frame: u64) -> Option<u32> {
        let input = self.input;
        let (id, _) = cell(
            input.track.as_ref(),
            &input.snapshot,
            &input.timeline,
            frame,
            &input.matching,
        );
        (id < FIRST_NON_SAMPLE).then_some(id)
    }

    fn read<'s>(
        &'s mut self,
        id: Option<u32>,
        empty: &'s Scene,
        audience: Audience,
    ) -> Result<&'s Scene, Stop> {
        let Some(id) = id else { return Ok(empty) };
        if self.held.as_ref().is_some_and(|(index, _)| *index != id) {
            self.held = None;
        }
        let scene = match &mut self.held {
            Some((_, scene)) => scene,
            slot => {
                let scene = self
                    .input
                    .track
                    .scene_in(&self.input.snapshot, id as usize)
                    .map_err(|error| failed(&error, audience))?;
                &slot.insert((id, scene)).1
            }
        };
        Ok(scene)
    }
}

fn failed(error: &foundation::UserError, audience: Audience) -> Stop {
    Stop::Unavailable(FileScopeUnavailable::Failed(project(error, audience)))
}

pub(super) fn page(
    left: &FileScopeInput,
    right: &FileScopeInput,
    ask: &DifferencesWire,
    cancel: &CancelToken,
    audience: Audience,
) -> Result<FileAnswer, Stop> {
    let mut a = Cursor::new(left, audience)?;
    let mut b = Cursor::new(right, audience)?;
    let options = &ask.options;
    let mut matcher = Matcher::new(Options {
        by_id: options.by_id,
        boxes: options.boxes,
        minimum_overlap: options.minimum_overlap,
        classification: options.classification,
        confidence: options.confidence,
        tolerance: options.tolerance,
        attributes: options.attributes.clone(),
    });
    let empty = Scene::new(TimeSlice::at(SceneTime::Frame(0)));
    let mut masks = Vec::new();
    let mut runs = Vec::new();
    let mut changed = None;
    let mut previous = None;
    let mut rows = 0;
    let limit = if ask.masks {
        PLAYBACK_FRAMES
    } else {
        SCAN_FRAMES
    };
    let mut end = left.timeline.len().min(ask.start.saturating_add(limit));
    for frame in ask.start..end {
        cancel.check()?;
        let pair = (a.sample(frame), b.sample(frame));
        if previous == Some(pair) {
            continue;
        }
        previous = Some(pair);
        if ask.masks && (pair.0.is_none() || pair.1.is_none()) {
            continue;
        }
        let x = a.read(pair.0, &empty, audience)?;
        let y = b.read(pair.1, &empty, audience)?;
        if ask.masks {
            if let (Some(i), Some(j)) = pair {
                let (l, r) = matcher.compare(x, y);
                rows += l.len() + r.len();
                if rows > MASK_ROWS && !masks.is_empty() {
                    end = frame;
                    break;
                }
                masks.push((i, j, l.to_vec(), r.to_vec()));
            }
        } else if matcher.differs(x, y) {
            changed.get_or_insert(frame);
        } else if let Some(start) = changed.take() {
            runs.push((start, frame));
        }
    }
    if let Some(start) = changed {
        runs.push((start, end));
    }
    Ok(FileAnswer::Found {
        data_revision: left.data_revision,
        policy_revision: left.policy_revision,
        body: FileBody::Differences {
            start: ask.start,
            end,
            peer_data: right.data_revision,
            peer_policy: right.policy_revision,
            runs,
            masks,
        },
    })
}
