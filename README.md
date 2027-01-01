<p align="center">
  <img src="assets/ax-devil-banner.png" alt="ax-devil" width="100%" />
</p>

**A desktop viewer for video analytics.** Compare detector runs, inspect tracked objects and review
live Axis cameras or recordings together. Extend it with [plugins](docs/plugins.md) for your own
data formats and review tools.

[**Download the beta**](https://github.com/RasmusRynell/ax-devil/releases) ·
[User guide](docs/usage.md) · [Changelog](CHANGELOG.md)

<p align="center">
  <img src="docs/media/demo-compare.webp" alt="The red car's box disappears at frame 195 and returns at frame 425. Both frames are bookmarked." width="100%" />
</p>

*Watch the red car. The simulated detector on the left loses it, but the ground truth on the right keeps it in view.*

## Install

[Installation instructions](docs/usage.md#install) for Linux, Windows and macOS (Apple Silicon).
[Coming from Python?](CHANGELOG.md#010-beta1)

## Review differences with AI

> Show me where these two runs differ, then bookmark those frames.

A [connected chat](docs/usage.md#connecting-a-chat) points out each difference in ax-devil and waits
for you to continue. In this example, it stops at three gaps and bookmarks all six affected frames.

<p align="center">
  <img src="docs/media/demo-ai.webp" alt="The AI pointer highlights missing detections on two cars, then adds six frames to Bookmarks" width="100%" />
</p>

## See the same scene differently

Watch the same intersection with two built-in styles. Chunky colors objects by class.
Tracking gives each track its own color so you can follow a car through traffic.

<p align="center">
  <img src="docs/media/demo-catalogs.webp" alt="At the intersection, cars share a color on the left and each has its own color on the right" width="100%" />
</p>

## Find what matters

Search the whole recording for `class:train`. Pin the train's x coordinate to follow its progress
across the bridge.

<p align="center">
  <img src="docs/media/demo-train.webp" alt="The search finds track 22 and its pinned position updates as the train moves" width="100%" />
</p>

## Review together

Guests can join in a browser and look back without interrupting the presenter. Here the guest
checks frame 194, rejoins and sees the presenter's bookmark at frame 425.

<p align="center">
  <img src="docs/media/demo-sharing.webp" alt="The guest goes back to the last detection before the gap while the presenter continues" width="100%" />
</p>

## Extend ax-devil with plugins

Read your own file formats, build playlists or run analysis on existing tracks. Plugins can also
add commands, panels and overlays that update as the video plays.

For example, build a traffic counter that lets you draw a line across a road and see how many
vehicles cross it in each direction as the video plays.

[Plugin guide](docs/plugins.md)

## Learn more

[Try the MOT Challenge example](docs/datasets/mot-challenge.md#open-it) ·
[Build and contribute](docs/building.md) ·
[Report a bug](https://github.com/RasmusRynell/ax-devil/issues)

---

[MIT](LICENSE) · [Lucide icons](assets/icons/LICENSE) (ISC)

Footage and annotations: [UVG-VCM](https://tie-ultravideo.rd.tuni.fi/UVG-VCM/index.html),
Ultra Video Group, Tampere University ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) ·
[paper](https://ieeexplore.ieee.org/document/11618360)). Resized for the demos and setup preview.
The comparison, AI and shared review demos omit selected boxes to simulate missed detections.
