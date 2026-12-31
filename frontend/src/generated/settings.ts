// Generated from crates/settings by make; do not edit.

/** Every setting, in the order the settings dialog shows them. */
export const SETTINGS = [
  {
    "key": "ui.theme",
    "kind": {
      "type": "choice",
      "options": [
        [
          "auto",
          "System"
        ],
        [
          "light",
          "Light"
        ],
        [
          "dark",
          "Dark"
        ]
      ],
      "toggle": false,
      "default": "auto"
    },
    "label": "Theme",
    "description": null,
    "page": "General",
    "section": "Appearance",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": true,
    "scope": "user"
  },
  {
    "key": "ui.text_size",
    "kind": {
      "type": "choice",
      "options": [
        [
          "system",
          "System"
        ],
        [
          "small",
          "Small"
        ],
        [
          "medium",
          "Medium"
        ],
        [
          "large",
          "Large"
        ],
        [
          "larger",
          "Larger"
        ]
      ],
      "toggle": false,
      "default": "system"
    },
    "label": "Text size",
    "description": null,
    "page": "General",
    "section": "Appearance",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": true,
    "scope": "user"
  },
  {
    "key": "ui.quick_setup_done",
    "kind": {
      "type": "bool",
      "default": false
    },
    "label": "Initial Setup done",
    "description": null,
    "page": null,
    "section": "",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "ui.main_plugin",
    "kind": {
      "type": "text",
      "default": ""
    },
    "label": "Open main plugin view",
    "description": null,
    "page": null,
    "section": "",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "overlays.object_details",
    "kind": {
      "type": "bool",
      "default": true
    },
    "label": "Show object details on hover and click",
    "description": "Name the object under the pointer; click to select it and open its page.",
    "page": "General",
    "section": "Video overlays",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "overlays.lane_names",
    "kind": {
      "type": "bool",
      "default": true
    },
    "label": "Show lane names",
    "description": "Name each video lane; names hide while frame info is shown.",
    "page": "General",
    "section": "Video overlays",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "overlays.default_catalog",
    "kind": {
      "type": "text",
      "default": ""
    },
    "label": "Default catalog",
    "description": null,
    "page": null,
    "section": "",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "overlays.default_sync",
    "kind": {
      "type": "sync",
      "default": {
        "tolerance_ms": 50
      }
    },
    "label": "Default overlay sync",
    "description": null,
    "page": null,
    "section": "",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "overlays.default_sticky",
    "kind": {
      "type": "sticky",
      "default": {
        "enabled": true,
        "timeout_ms": 2050,
        "opacity": 1.0
      }
    },
    "label": "Default sticky overlays",
    "description": null,
    "page": null,
    "section": "",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "overlays.default_object_filter",
    "kind": {
      "type": "object_filter",
      "default": {
        "expression": "",
        "filter": {},
        "ranges": {
          "confidence": {
            "max": null,
            "min": null
          },
          "score": {
            "max": null,
            "min": null
          }
        }
      }
    },
    "label": "Default object filter",
    "description": null,
    "page": null,
    "section": "",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "playback.video_cache",
    "kind": {
      "type": "auto_or_whole",
      "min": 256,
      "max": 1048576
    },
    "label": "Video cache",
    "description": null,
    "page": "Playback",
    "section": "",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "playback.prepare_next_video",
    "kind": {
      "type": "bool",
      "default": false
    },
    "label": "Prepare next video",
    "description": null,
    "page": "Playback",
    "section": "",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "camera.protocol",
    "kind": {
      "type": "choice",
      "options": [
        [
          "https",
          "HTTPS"
        ],
        [
          "http",
          "HTTP"
        ]
      ],
      "toggle": true,
      "default": "https"
    },
    "label": "Camera protocol",
    "description": null,
    "page": "Stream defaults",
    "section": "Device",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": true,
    "scope": "global"
  },
  {
    "key": "ui.agent_access",
    "kind": {
      "type": "bool",
      "default": true
    },
    "label": "AI agent access",
    "description": "Local AI chats can see this window, point, click and use plugins. Your AI provider may receive screenshots.",
    "page": "AI agent",
    "section": "This device",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": true,
    "scope": "user"
  },
  {
    "key": "ui.agent_video",
    "kind": {
      "type": "bool",
      "default": true
    },
    "label": "Include video in AI screenshots",
    "description": "When off, video and thumbnails go black. Overlays and data remain.",
    "page": "AI agent",
    "section": "This device",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": true,
    "scope": "user"
  },
  {
    "key": "ui.agent_speed",
    "kind": {
      "type": "whole",
      "min": 25,
      "max": 800,
      "default": 100
    },
    "label": "Agent speed",
    "description": "At 1× the pointer pauses half a second before and after each action. The slider scales movement, pauses and highlights together.",
    "page": "AI agent",
    "section": "This device",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "user"
  },
  {
    "key": "camera.host",
    "kind": {
      "type": "text",
      "default": "$AX_DEVIL_TARGET_ADDR"
    },
    "label": "Host",
    "description": null,
    "page": "Stream defaults",
    "section": "Device",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "camera.user",
    "kind": {
      "type": "text",
      "default": "$AX_DEVIL_TARGET_USER"
    },
    "label": "Username",
    "description": null,
    "page": "Stream defaults",
    "section": "Device",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "camera.password",
    "kind": {
      "type": "text",
      "default": "$AX_DEVIL_TARGET_PASS"
    },
    "label": "Password",
    "description": null,
    "page": "Stream defaults",
    "section": "Device",
    "live": true,
    "env": true,
    "secret": true,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "camera.rtsp_port",
    "kind": {
      "type": "whole",
      "min": 1,
      "max": 65535,
      "default": 554
    },
    "label": "RTSP port",
    "description": null,
    "page": "Stream defaults",
    "section": "Device",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "camera.rtsp_route",
    "kind": {
      "type": "choice",
      "options": [
        [
          "direct",
          "Direct"
        ],
        [
          "web_api",
          "Via web API"
        ]
      ],
      "toggle": true,
      "default": "direct"
    },
    "label": "RTSP route",
    "description": null,
    "page": "Stream defaults",
    "section": "Device",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "camera.timeout",
    "kind": {
      "type": "whole",
      "min": 1,
      "max": 600,
      "default": 10
    },
    "label": "Connection timeout (seconds)",
    "description": null,
    "page": "Stream defaults",
    "section": "Device",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "camera.head",
    "kind": {
      "type": "whole",
      "min": 1,
      "max": 9999,
      "default": 1
    },
    "label": "Camera head",
    "description": null,
    "page": "Stream defaults",
    "section": "Video and overlay",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "camera.resolution",
    "kind": {
      "type": "text",
      "default": ""
    },
    "label": "Resolution",
    "description": null,
    "page": null,
    "section": "",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "camera.overlay",
    "kind": {
      "type": "choice",
      "options": [
        [
          "none",
          "None"
        ],
        [
          "rtsp",
          "RTSP Embedded"
        ],
        [
          "mqtt",
          "MQTT"
        ],
        [
          "datahub",
          "DataHub WebSocket"
        ]
      ],
      "toggle": false,
      "default": "datahub"
    },
    "label": "Overlay mode",
    "description": null,
    "page": "Stream defaults",
    "section": "Video and overlay",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "camera.rtsp_handler",
    "kind": {
      "type": "decoder",
      "default": "ONVIF_XML"
    },
    "label": "RTSP decoder",
    "description": null,
    "page": "Stream defaults",
    "section": "Video and overlay",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "broker.host",
    "kind": {
      "type": "text",
      "default": "$AX_DEVIL_MQTT_BROKER_ADDR"
    },
    "label": "Broker host",
    "description": null,
    "page": "Analytics",
    "section": "MQTT analytics",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "broker.port",
    "kind": {
      "type": "whole",
      "min": 1,
      "max": 65535,
      "default": 1883
    },
    "label": "Broker port",
    "description": null,
    "page": "Analytics",
    "section": "MQTT analytics",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "broker.user",
    "kind": {
      "type": "text",
      "default": "$AX_DEVIL_MQTT_BROKER_USER"
    },
    "label": "Broker username",
    "description": null,
    "page": "Analytics",
    "section": "MQTT analytics",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "broker.password",
    "kind": {
      "type": "text",
      "default": "$AX_DEVIL_MQTT_BROKER_PASS"
    },
    "label": "Broker password",
    "description": null,
    "page": "Analytics",
    "section": "MQTT analytics",
    "live": true,
    "env": true,
    "secret": true,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "broker.source_key",
    "kind": {
      "type": "text",
      "default": "com.axis.scene.frame.v1#1"
    },
    "label": "Data source",
    "description": null,
    "page": "Analytics",
    "section": "MQTT analytics",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "broker.handler",
    "kind": {
      "type": "decoder",
      "default": "ADF_V1_FRAME"
    },
    "label": "Decoder",
    "description": null,
    "page": "Analytics",
    "section": "MQTT analytics",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "datahub.topic",
    "kind": {
      "type": "text",
      "default": "com.axis.scene.frame.v1"
    },
    "label": "Topic",
    "description": null,
    "page": "Analytics",
    "section": "DataHub WebSocket analytics",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "datahub.channel",
    "kind": {
      "type": "whole",
      "min": 1,
      "max": 4294967295,
      "default": 1
    },
    "label": "Topic channel",
    "description": null,
    "page": "Analytics",
    "section": "DataHub WebSocket analytics",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "datahub.handler",
    "kind": {
      "type": "decoder",
      "default": "ADF_V1_FRAME"
    },
    "label": "Decoder",
    "description": null,
    "page": "Analytics",
    "section": "DataHub WebSocket analytics",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "scan.on_startup",
    "kind": {
      "type": "bool",
      "default": true
    },
    "label": "Scan for cameras on startup",
    "description": null,
    "page": "Network scan",
    "section": "Discovery",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "scan.sign_in",
    "kind": {
      "type": "bool",
      "default": true
    },
    "label": "Try to sign in to found cameras by default",
    "description": null,
    "page": "Network scan",
    "section": "Discovery",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "scan.range",
    "kind": {
      "type": "text",
      "default": "192.168.1.0/24"
    },
    "label": "Default IP range",
    "description": null,
    "page": "Network scan",
    "section": "Network scan",
    "live": true,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "scan.logins",
    "kind": {
      "type": "records",
      "fields": [
        "user",
        "password"
      ],
      "default": [
        [
          "$AX_DEVIL_TARGET_USER",
          "$AX_DEVIL_TARGET_PASS"
        ]
      ]
    },
    "label": "Scan logins",
    "description": null,
    "page": "Network scan",
    "section": "Sign-in logins",
    "live": true,
    "env": true,
    "secret": true,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "storage.cache_dir",
    "kind": {
      "type": "folder"
    },
    "label": "Cache folder",
    "description": null,
    "page": "Storage",
    "section": "Folders",
    "live": false,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "storage.catalog_dir",
    "kind": {
      "type": "folder"
    },
    "label": "Render catalog folder",
    "description": null,
    "page": "Storage",
    "section": "Folders",
    "live": false,
    "env": true,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "remote.enabled",
    "kind": {
      "type": "bool",
      "default": false
    },
    "label": "Allow remote access on startup",
    "description": "Open the network listener automatically so another computer can connect as Owner with the configured password.",
    "page": "Remote access",
    "section": "",
    "live": true,
    "env": false,
    "secret": false,
    "initial_setup": false,
    "scope": "global"
  },
  {
    "key": "remote.password",
    "kind": {
      "type": "text",
      "default": ""
    },
    "label": "Owner password",
    "description": "Password for remote Owner access (printable ASCII without spaces, or a $NAME environment variable).",
    "page": "Remote access",
    "section": "",
    "live": true,
    "env": true,
    "secret": true,
    "initial_setup": false,
    "scope": "global"
  }
] as const;

/** Every command with its default key, in menu order. */
export const COMMANDS = [
  {
    "id": "new-workspace",
    "label": "New Workspace",
    "category": "Application",
    "scope": "host",
    "key": null,
    "repeats": false,
    "description": null
  },
  {
    "id": "open-workspace",
    "label": "Open Workspace",
    "category": "Application",
    "scope": "host",
    "key": "Ctrl+O",
    "repeats": false,
    "description": null
  },
  {
    "id": "save-workspace",
    "label": "Save Workspace",
    "category": "Application",
    "scope": "host",
    "key": "Ctrl+S",
    "repeats": false,
    "description": null
  },
  {
    "id": "save-workspace-as",
    "label": "Save Workspace As",
    "category": "Application",
    "scope": "host",
    "key": "Ctrl+Shift+S",
    "repeats": false,
    "description": null
  },
  {
    "id": "add-video",
    "label": "Add Video",
    "category": "Application",
    "scope": "host",
    "key": "Ctrl+N",
    "repeats": false,
    "description": null
  },
  {
    "id": "add-live-stream",
    "label": "Add Live Stream",
    "category": "Application",
    "scope": "content",
    "key": "Ctrl+L",
    "repeats": false,
    "description": null
  },
  {
    "id": "add-playlist",
    "label": "Add Playlist",
    "category": "Application",
    "scope": "host",
    "key": "Ctrl+Shift+N",
    "repeats": false,
    "description": null
  },
  {
    "id": "keyboard-shortcuts",
    "label": "Keyboard Shortcuts",
    "category": "Application",
    "scope": "app",
    "key": "Ctrl+K",
    "repeats": false,
    "description": null
  },
  {
    "id": "settings",
    "label": "Settings",
    "category": "Application",
    "scope": "app",
    "key": "Ctrl+,",
    "repeats": false,
    "description": null
  },
  {
    "id": "clear-cache",
    "label": "Clear Cache",
    "category": "Application",
    "scope": "app",
    "key": null,
    "repeats": false,
    "description": null
  },
  {
    "id": "exit",
    "label": "Exit",
    "category": "Application",
    "scope": "app",
    "key": "Ctrl+Q",
    "repeats": false,
    "description": null
  },
  {
    "id": "fullscreen",
    "label": "Fullscreen",
    "category": "View",
    "scope": "app",
    "key": "F11",
    "repeats": false,
    "description": null
  },
  {
    "id": "lane-fullscreen",
    "label": "Toggle Lane Fullscreen",
    "category": "View",
    "scope": "view",
    "key": "F",
    "repeats": false,
    "description": null
  },
  {
    "id": "zoom-in",
    "label": "Zoom In",
    "category": "View",
    "scope": "view",
    "key": "=",
    "repeats": true,
    "description": null
  },
  {
    "id": "zoom-out",
    "label": "Zoom Out",
    "category": "View",
    "scope": "view",
    "key": "-",
    "repeats": true,
    "description": null
  },
  {
    "id": "zoom-reset",
    "label": "Reset Zoom",
    "category": "View",
    "scope": "view",
    "key": "0",
    "repeats": false,
    "description": null
  },
  {
    "id": "media-tools",
    "label": "Toggle Media Tools Panel",
    "category": "View",
    "scope": "view",
    "key": "Ctrl+B",
    "repeats": false,
    "description": null
  },
  {
    "id": "sidebar",
    "label": "Sidebar",
    "category": "View",
    "scope": "view",
    "key": "Ctrl+\\",
    "repeats": false,
    "description": null
  },
  {
    "id": "play-pause",
    "label": "Play / Pause",
    "category": "Playback",
    "scope": "view",
    "key": "Space",
    "repeats": false,
    "description": null
  },
  {
    "id": "step-forward",
    "label": "Step Forward 1 Frame",
    "category": "Playback",
    "scope": "view",
    "key": ".",
    "repeats": true,
    "description": null
  },
  {
    "id": "step-back",
    "label": "Step Backward 1 Frame",
    "category": "Playback",
    "scope": "view",
    "key": ",",
    "repeats": true,
    "description": null
  },
  {
    "id": "step-forward-10",
    "label": "Step Forward 10 Frames",
    "category": "Playback",
    "scope": "view",
    "key": "Right",
    "repeats": true,
    "description": null
  },
  {
    "id": "step-back-10",
    "label": "Step Backward 10 Frames",
    "category": "Playback",
    "scope": "view",
    "key": "Left",
    "repeats": true,
    "description": null
  },
  {
    "id": "next-difference",
    "label": "Next Difference",
    "category": "Playback",
    "scope": "view",
    "key": "D",
    "repeats": false,
    "description": null
  },
  {
    "id": "previous-difference",
    "label": "Previous Difference",
    "category": "Playback",
    "scope": "view",
    "key": "Shift+D",
    "repeats": false,
    "description": null
  },
  {
    "id": "previous-entry",
    "label": "Previous Playlist Entry",
    "category": "Navigation",
    "scope": "view",
    "key": "Ctrl+Left",
    "repeats": false,
    "description": null
  },
  {
    "id": "next-entry",
    "label": "Next Playlist Entry",
    "category": "Navigation",
    "scope": "view",
    "key": "Ctrl+Right",
    "repeats": false,
    "description": null
  },
  {
    "id": "speed-up",
    "label": "Playback Speed Up",
    "category": "Playback",
    "scope": "view",
    "key": "]",
    "repeats": true,
    "description": null
  },
  {
    "id": "speed-down",
    "label": "Playback Speed Down",
    "category": "Playback",
    "scope": "view",
    "key": "[",
    "repeats": true,
    "description": null
  },
  {
    "id": "lane-names",
    "label": "Show Lane Names",
    "category": "View",
    "scope": "view",
    "key": null,
    "repeats": false,
    "description": "Name each video lane; names hide while frame info is shown."
  },
  {
    "id": "object-details",
    "label": "Object Hover and Click Details",
    "category": "View",
    "scope": "view",
    "key": null,
    "repeats": false,
    "description": "Name the object under the pointer; click to select it and open its page."
  },
  {
    "id": "info-overlay",
    "label": "Toggle Info Overlay",
    "category": "View",
    "scope": "view",
    "key": "I",
    "repeats": false,
    "description": null
  },
  {
    "id": "add-bookmark",
    "label": "Add Bookmark",
    "category": "View",
    "scope": "content",
    "key": "M",
    "repeats": false,
    "description": null
  },
  {
    "id": "export-video",
    "label": "Export Video",
    "category": "View",
    "scope": "host",
    "key": "Ctrl+E",
    "repeats": false,
    "description": null
  },
  {
    "id": "plugins",
    "label": "Plugins",
    "category": "Application",
    "scope": "view",
    "key": null,
    "repeats": false,
    "description": null
  },
  {
    "id": "quick-setup",
    "label": "Initial Setup",
    "category": "Application",
    "scope": "app",
    "key": null,
    "repeats": false,
    "description": null
  },
  {
    "id": "about",
    "label": "About",
    "category": "Application",
    "scope": "app",
    "key": null,
    "repeats": false,
    "description": null
  }
] as const;

/** Keys the desktop shell keeps for page zoom; no command may use them. */
export const RESERVED = [
  "Ctrl+=",
  "Ctrl++",
  "Ctrl+-",
  "Ctrl+0"
] as const;

/** The dotted key of a setting. */
export type SettingKey = (typeof SETTINGS)[number]["key"];

/** The id of a command. */
export type CommandId = (typeof COMMANDS)[number]["id"];
