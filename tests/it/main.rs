//! The backend's integration tests, one binary: the routes, the sockets and the commands.
//! Tests that set process environment variables (`live_transport`, the export tests) are their own binaries.

mod access;
mod bookmarks;
mod catalog_cli;
mod common;
mod encoded_playback;
mod glance;
mod local_video;
mod mot_playlist;
mod playback_catalogs;
mod playback_export;
mod playback_inspect;
mod playback_lanes;
mod playback_ws;
mod plugin_tasks;
mod plugins;
mod prepare_next;
mod scale_250;
mod scale_bench;
mod session_client;
mod session_settings;
mod session_socket;
mod shutdown;
mod workspace_files;
mod workspace_metadata;
mod workspace_recovery;
mod workspace_session;
