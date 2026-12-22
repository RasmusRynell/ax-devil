# Record the README demos

Use the current desktop app with [UVG-VCM](https://tie-ultravideo.rd.tuni.fi/UVG-VCM/index.html) footage and
matching tracking annotations. Use the original 4K sources at 60 fps. Annotation `1` describes video frame `0`.
Keep the originals outside Git. Use a clean profile with no private workspaces, cameras or plugins.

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

## Linked demos

- **TrafficLights:** show the same annotations in both lanes, with Chunky on the left and Tracking
  on the right. Use only built-in render catalogs for all demos.
- **HighwayView:** search the whole file for `class:train` after the first two seconds. Select track 22
  and pin its x coordinate as the train crosses the bridge.
- **HighwayDrive:** record a presenter and guest on a private loopback network. Show the guest checking
  frame 194 independently, rejoining and receiving the presenter's bookmark. Never capture the join link.

## Capture and publish

Follow [test isolation](testing.md#tests-never-touch-the-users-files-or-session) for automated recording.
Launch the packaged app under `scripts/isolated --display` with `PORT=0`. Capture only the app window.
Finish setup before recording. Dry-run each selection and seek against the displayed video.

Advance one source frame at a time while paused. Wait for the **displayed** frame number and, when open,
the inspector's frame number to match before capturing. Let the window paint before reading it. Encode
those pictures at 60 fps regardless of how long capture took. Hold the picture only for deliberate pauses,
selection and frame stepping. Raising the output rate of a slow screen recording only duplicates frames.

Encode only the four README clips as looping WebP animations. For example:

```bash
ffmpeg -i "$TAKE" -vf 'scale=1152:-2:flags=lanczos' -c:v libwebp \
  -quality 62 -cr_threshold 1 -cr_size 16 -loop 0 docs/media/demo-compare.webp
```

Check playback at README width. Keep the original recordings and local previews out of Git.
Keep the [README](../../README.md) captions, simulation disclosure, footage credit, license and paper citation
with the demos.
