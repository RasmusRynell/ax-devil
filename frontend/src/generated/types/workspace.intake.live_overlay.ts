// Generated from workspace::intake::live_overlay by make; do not edit.

import type { WireSecret } from "./workspace.credentials";

/**
 * The DataHub settings the user entered, for the overlay or kept while another mode is chosen; empty parts take the
 * defaults.
 */
export type KeptDataHubWire = { 
/**
 * The topic.
 */
topic?: string, 
/**
 * The topic's instance, from 1.
 */
channel?: number, };

/**
 * The MQTT settings the user entered, for the overlay or kept while another mode is chosen; empty parts take the
 * defaults.
 */
export type KeptMqttWire = { 
/**
 * The broker host.
 */
broker_host?: string, 
/**
 * The broker port, checked against 1 to 65535.
 */
broker_port?: number, 
/**
 * The broker user.
 */
broker_user?: string, 
/**
 * The broker password.
 */
broker_pass?: WireSecret, 
/**
 * The camera's analytics data source.
 */
source_key?: string, };

/**
 * The overlay the user chose for a new stream; a decoder id left out takes the default.
 */
export type NewLiveOverlayWire = { "mode": "none" } | { "mode": "rtsp", 
/**
 * The decoder id.
 */
handler?: string, } | { "mode": "mqtt", 
/**
 * The decoder id.
 */
handler?: string, 
/**
 * The broker host.
 */
broker_host?: string, 
/**
 * The broker port, checked against 1 to 65535.
 */
broker_port?: number, 
/**
 * The broker user.
 */
broker_user?: string, 
/**
 * The broker password.
 */
broker_pass?: WireSecret, 
/**
 * The camera's analytics data source.
 */
source_key?: string, } | { "mode": "datahub", 
/**
 * The decoder id.
 */
handler?: string, 
/**
 * The topic.
 */
topic?: string, 
/**
 * The topic's instance, from 1.
 */
channel?: number, };
