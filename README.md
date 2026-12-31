<p align="center">
  <img src="assets/ax-devil-banner.png" alt="ax-devil" width="100%" />
</p>

**A desktop viewer for video analytics.** Compare detector runs, inspect tracked objects and review
live Axis cameras or recordings together. Extend it with [plugins](docs/plugins.md) for your own
data formats and review tools.

[**Download the beta**](https://github.com/RasmusRynell/ax-devil/releases) ·
[User guide](docs/usage.md) · [Changelog](CHANGELOG.md)

<p align="center">
  <img src="docs/media/demo-compare.webp" alt="Compare a simulated detector with ground truth and mark the missed detection and recovery" width="100%" />
</p>

*Watch the red car. The simulated detector on the left loses it, but the ground truth on the right keeps it in view.*

## Install

[Installation instructions](docs/usage.md#install) for Linux, Windows and macOS (Apple Silicon).
[Coming from Python?](CHANGELOG.md#010-beta1)

## See the same scene differently

Watch the same intersection with two built-in styles. Chunky colors objects by class.
Tracking gives each track its own color so you can follow a car through traffic.

<p align="center">
  <img src="docs/media/demo-catalogs.webp" alt="Compare Chunky and Tracking at an intersection" width="100%" />
</p>

## Find what matters

Search an entire recording for a train, then follow its track across the bridge.

<p align="center">
  <img src="docs/media/demo-train.webp" alt="Search for a train and follow its track across the bridge" width="100%" />
</p>

## Review together

Share a session in the browser. Guests can follow along, check an earlier frame independently and
rejoin without interrupting the presenter.

<p align="center">
  <img src="docs/media/demo-sharing.webp" alt="A guest inspects an earlier frame and rejoins the presenter" width="100%" />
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
[paper](https://ieeexplore.ieee.org/document/11618360)). Resized for the demos and setup preview. The highway comparison
and shared review simulate a missed detection.
