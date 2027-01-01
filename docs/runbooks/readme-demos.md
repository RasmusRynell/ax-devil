# Record the README demos

Use the current desktop app with [UVG-VCM](https://tie-ultravideo.rd.tuni.fi/UVG-VCM/index.html) footage and
matching tracking annotations. Use the original 4K sources at 60 fps. Annotation `1` describes video frame `0`.
Keep the originals outside Git. Use only built-in render catalogs and a clean profile with no private
workspaces, cameras or plugins.

## HighwayDrive: when does the box come back?

The supplied tracking JSON is v1.1, not the v1.0 accepted by `UVG_VCM`. Do not relabel it. Write two
temporary CVAT XML files with the video dimensions. Group boxes by `track_id`, use `class_name` as the
track label and subtract one from each frame number. Multiply normalized x coordinates by the width and
y coordinates by the height. Use boxes, not the segmentation polygons.

Keep all boxes in `GT.xml`. In `DET (simulated).xml`, omit track 1 at **video frames 195 through 424**
only. Set `SOURCE` to the video and `OVERLAYS` to the folder containing both XML files.

```bash
ax-devil local --video "$SOURCE" \
  --overlay "$OVERLAYS/DET (simulated).xml" --handler-type CVAT \
  --overlay "$OVERLAYS/GT.xml" --handler-type CVAT
```

Use a 1920 × 720 window with Bookmarks open, Tracking in both lanes and no ID labels. Select the red car
in ground truth. Mark frame 195 as an issue and bookmark the recovery at 425. Keep playback moving.

## HighwayDrive with a connected chat

Use the same conversion with all boxes in `Reference.xml`. For `Candidate.xml`, omit track 2 on frames
90–91 and track 1 on frames 195 and 422–424. Open Candidate first and Reference second on one recording.

Start before frame 90. Through a [connected chat](../usage.md#connecting-a-chat), run `compare` in
`review` mode and advance through the three stops. Run `compare` in `bookmark` mode and leave all six
frames visible in Bookmarks. Use `perform` with `say` for the opening and closing captions. Capture
the window as it paints so the pointer moves even when the video is paused.

## Other demos

- For **TrafficLights**, show the same annotations in both lanes, with Chunky on the left and Tracking
  on the right. Keep the middle six seconds as the cars approach the intersection.
- For **HighwayView**, search the whole file for `class:train` after the first two seconds. Select track 22
  and pin its x coordinate as the train crosses the bridge.
- For **HighwayDrive**, record a presenter and guest on a private loopback network. Show the guest checking
  frame 194 independently, rejoining and receiving the bookmark at 425. Never capture the join link.

## Capture and publish

Follow [test isolation](testing.md#tests-never-touch-the-users-files-or-session) for automated recording.
Launch the packaged app under `scripts/isolated --display` with `PORT=0`. Capture only the app window.
Finish setup before recording. Dry-run each selection and seek against the displayed video.

For continuous playback, advance one source frame at a time while paused. Wait for the **displayed**
frame number and, when open, the inspector's frame number to match. Let the window paint before
capturing. Encode those pictures at 60 fps regardless of how long capture took.

Publish looping WebP animations. For the comparison and shared review, trim a second from each end
of the ten-second take to keep the files small while showing the loss and recovery.

```bash
ffmpeg -ss 1 -i "$TAKE" -t 8 -vf 'scale=1152:-2:flags=lanczos' -c:v libwebp \
  -quality 62 -compression_level 5 -cr_threshold 1 -cr_size 16 -loop 0 docs/media/demo-compare.webp
```

Check playback at README width. Keep the original recordings and local previews out of Git.
Keep the [README](../../README.md) captions, simulation disclosure, footage credit, license and paper citation
with the demos.
