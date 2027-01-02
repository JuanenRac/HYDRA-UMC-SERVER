// =============================================================================
// HYDRA-UMC-SERVER - src/securityConfig.ts
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// =============================================================================
// The three access options an administrator can change from the Server Admin screen of the
// control app instead of an environment variable: who may use the local AI relay, whether the
// read-only host information asks for a signed-in client, and TLS (with the fingerprint of the
// certificate in use). The order is always: the environment of the deployment wins, then what
// the administrator saved in data/server-config.json, then the built-in default (the behaviour
// the server always had: AI relay open to any signed-in user, host information open, plain HTTP, no
// Bluetooth).
import { DEFAULT_LIVE_ACTIVITY_LEVEL, LIVE_ACTIVITY_LEVELS, MAX_LIVE_ACTIVITY_LEVEL, isLevel as isLiveLevel, raisesExposure, type LiveActivityLevel } from "./liveActivity";
import { GLOBAL_STOP_KEY_PATTERN, globalStopKeyUsable, removeGlobalStopKey, storeGlobalStopKey } from "./globalStopSigning";
import { readOnlyEnabled } from "./readOnlyMode";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { OrchestratorConfigError, readRetryServer, writeRetryServer } from "./orchestratorConfigFile";
import { DispatcherConfigError, readReplanOptions, validTimeout, writeReplanOptions, DEFAULT_STOP_ACK_TIMEOUT_SECONDS } from "./dispatcherConfigFile";
import { applyBridgesPatch, resolveBridgeSettings, type BridgesFile, type BridgesSnapshot } from "./bridgeSettings";
import { DEFAULT_KEY_OVERLAP_SECONDS, JWT_ALGORITHMS, MAX_KEY_OVERLAP_SECONDS, MIN_KEY_OVERLAP_SECONDS, type JwtAlgorithm } from "./jwtKeys";
import { MQTT_MODES, mqttEnvFrom, resolveMqttMode, resolveMqttSettings, validMqttPrefix, validMqttUrl, type MqttEnv, type MqttFile, type MqttMode, type MqttSettings } from "./mqttBridge";

export type AiAccess = "open" | "admin";
export type Source = "env" | "config" | "default";
/** What the Bluetooth LE service of the server does: nothing, only publish the state, or also take commands. */
export type BleMode = "off" | "state" | "commands";

export interface BleFile {
  mode?: BleMode;
  /** The COMMAND characteristic is written, and the state read, only over an encrypted link (default: yes). */
  requireEncryption?: boolean;
  /** The name the device advertises. */
  name?: string;
  /** The least time between two state notifications, the pause between two frames and the commands per second one phone may send. */
  minStateIntervalMs?: number;
  frameDelayMs?: number;
  commandsPerSecond?: number;
  /** The D-Bus path of the adapter (the first one that can advertise when empty) and the program that speaks to BlueZ. */
  adapter?: string;
  helperCommand?: string;
}

export interface TlsFile {
  enabled?: boolean;
  certPath?: string;
  keyPath?: string;
}

/** What the voice relay asks of the voice service on every turn (src/routes/assistantRoutes.ts). */
export interface VoiceFile {
  /** Whether a reply carries the transcript it was made from (default: no; it is personal data). */
  includeHeardText?: boolean;
  /** How sure the speech recognizer must be (0 to 1) before a request that starts a movement is accepted; 0 switches the check off (default 0.6). */
  minConfidence?: number;
  /** Whether a confirmed spoken request must carry a verified signature; with no key shared with the voice service it is then refused (default: no). */
  requireSignature?: boolean;
}

/** What the MAVLink bridge to the vehicle reads from this same file when it starts (HYDRA-UMC-BRIDGE-UAV). */
export interface MavlinkFile {
  /** The file holding the 32-byte MAVLink 2 signing key (never the key itself); empty or absent: no signing. */
  signingKeyFile?: string;
  /** With a key, still accept messages that are not signed (default: no). */
  signingAllowUnsigned?: boolean;
}

/** What the robots may be asked to do from a client. */
export interface RobotsFile {
  /** Whether a disabled robot may be enabled again by the `enable` command (default: no; only the administrator can then do it from the settings). */
  allowEnable?: boolean;
  /** Whether this server is read-only: it shows everything and changes nothing except STOP and the safe-mode disable (default: no). The variable HYDRA_UMC_READ_ONLY wins. */
  readOnly?: boolean;
}

/** The settings of a production flash (the controller boards of HYDRA-UMC). */
export interface ProductionFile {
  /** The read-out protection level a production flash sets: 0 = off (the default; nothing is protected), 1 = on. Level 2 is permanent and never offered. */
  rdpLevel?: number;
  /** Whether a firmware flash of a controller board is refused unless it carries a signature, the board it is for and the oldest bootloader that may take it (default: no, as before). HYDRA_UMC_PRODUCTION_REQUIRE_SIGNED_FLASH wins. */
  requireSignedFlash?: boolean;
  /** Whether a firmware flash is refused unless it carries the Ed25519 signature of its image, so nothing that is only protected by the old shared-key check goes through (default: no, while the move to asymmetric signatures is made). HYDRA_UMC_PRODUCTION_REQUIRE_ASYMMETRIC_SIGNATURE wins. */
  requireAsymmetricSignature?: boolean;
}

/**
 * The switches of what the sibling services hand to this server and what it keeps of it. Every one is OFF by default; an environment
 * variable of the same name as before (INGEST_SWITCH_VARIABLES) still decides and locks it.
 */
export const INGEST_SWITCH_KEYS = ["faultFeed", "scenario", "developerNode", "anomalyFeed", "anomalyVoiceRelay", "voiceChain", "proposalVerify"] as const;
export type IngestSwitchKey = (typeof INGEST_SWITCH_KEYS)[number];
export const INGEST_SWITCH_VARIABLES: Record<IngestSwitchKey, string> = {
  faultFeed: "HYDRA_UMC_FAULT_FEED",
  scenario: "HYDRA_UMC_INGEST_SCENARIO",
  developerNode: "HYDRA_UMC_INGEST_DEVELOPER_NODE",
  anomalyFeed: "HYDRA_UMC_ANOMALY_FEED",
  anomalyVoiceRelay: "HYDRA_UMC_ANOMALY_VOICE_RELAY",
  voiceChain: "HYDRA_UMC_VOICE_CHAIN",
  proposalVerify: "HYDRA_UMC_PROPOSAL_VERIFY",
};
export const PROPOSAL_KEYS_VARIABLE = "HYDRA_UMC_PROPOSAL_KEYS_FILE";
/** A file name inside the data folder (no folder, no dots in front); the environment variable takes any path. */
export const PROPOSAL_KEYS_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface IngestFile {
  faultFeed?: boolean;
  scenario?: boolean;
  developerNode?: boolean;
  anomalyFeed?: boolean;
  anomalyVoiceRelay?: boolean;
  voiceChain?: boolean;
  proposalVerify?: boolean;
  /** The file, in the data folder, that lists the public keys of the operators that sign trajectory proposals. */
  proposalKeysFile?: string;
}

/** What the history of connections keeps about a client (src/connections.ts). */
export interface ConnectionsFile {
  /** Whether the address and user agent of a client are written in the history (default: no; they are personal data, and only an administrator is ever shown them). */
  recordAddress?: boolean;
}

/** The unauthenticated health route of the server (GET /health, src/routes/infoRoutes.ts). */
export interface HealthFile {
  /** Whether GET /health answers without a sign-in (default: no; the route then looks as if it did not exist). */
  open?: boolean;
}

/**
 * Push notifications to the phones that registered a device token (src/pushNotifications.ts). No credential is ever
 * written in this file: the Apple ones come from the environment (HYDRA_UMC_APNS_*) and Firebase takes only the PATH of
 * its service account file, from HYDRA_UMC_FCM_SERVICE_ACCOUNT or from fcmServiceAccountFile below.
 */
export interface PushFile {
  /** Whether the server sends push notifications at all (default: no). */
  enabled?: boolean;
  /** Use the sandbox host of the Apple push service (default: no). Not a security switch: read from the file only. */
  sandbox?: boolean;
  /** Tell the phones that a job finished (default: yes once push is on). Read from the file only. */
  notifyJobFinished?: boolean;
  /** Tell the phones that a global stop was issued (default: yes once push is on). Read from the file only. */
  notifyGlobalStop?: boolean;
  /** Tell the phones that the heartbeat of an operator was lost (default: yes once push is on). Read from the file only. */
  notifyPresenceLost?: boolean;
  /** How many device tokens the server keeps (1 to 10000; 500 by default). Read from the file only. */
  maxDevices?: number;
  /** Name the robot in the sentence of a notification (default: no, the sentence is generic). Read from the file only. */
  includeRobotName?: boolean;
  /** Path of the Firebase service account file, outside the directory of the server. Read from the file only; HYDRA_UMC_FCM_SERVICE_ACCOUNT wins. */
  fcmServiceAccountFile?: string;
  /** The Live Activity (the card of a robot on the lock screen, src/liveActivity.ts): off by default, and its level is the most it may show. */
  liveActivity?: LiveActivityFile;
}

/** What the card of a robot on the lock screen may show: only the state (the default), the state and the progress, or everything of the panel. */
export interface LiveActivityFile {
  /** Whether the server sends Live Activities at all (default: no; push.enabled has to be on as well). */
  enabled?: boolean;
  /** "status", "progress" or "full" (default: "status"). "full" is the most there is. */
  level?: string;
}

/** The relay of the live state of the twin (WebSocket /api/twin/ws, src/twinRelay.ts). */
export interface TwinRelayFile {
  /** Whether the relay accepts panels (default: no). It also needs the address of the twin (HYDRA_UMC_TWIN_WS_URL). */
  enabled?: boolean;
}

/** The last health frame of a controller board as the brain heard it (GET /api/ecosystem/node-health, src/nodeHealth.ts). */
export interface NodeHealthFile {
  /** Whether the route answers (default: no; a signed-in client then gets 404). */
  enabled?: boolean;
}

/** The health of the ecosystem in one answer (GET /api/ecosystem/health, src/ecosystemHealth.ts). */
export interface EcosystemHealthFile {
  /** Whether the route answers (default: no; a signed-in client then gets 404). */
  enabled?: boolean;
  /** Days before the expiry of the TLS certificate from which it is reported as expiring (1 to 365; 30 by default). Not a security switch: read from the file only. */
  certWarnDays?: number;
  /** How long to wait for each service, in milliseconds (100 to 10000; 1500 by default). Read from the file only. */
  probeTimeoutMs?: number;
  /** How many services the stored last-contact times may hold (1 to 1024; 256 by default). Read from the file only. */
  lastSeenMaxEntries?: number;
  /** At most one write of the stored last-contact times per this many seconds (1 to 3600; 30 by default). Read from the file only. */
  lastSeenSaveIntervalS?: number;
}

/** The gateway to the machine bridges (GET /api/bridges, POST /api/bridges/:name/cmd/:verb, src/bridgeGateway.ts). */
import type { BridgeGatewayFile } from "./bridgeGateway";
import { resolveTrustedNetworks, type TrustedNetworksFile, type TrustedNetworksSettings } from "./trustedNetworks";
import { GUARD_MAX_SECONDS, GUARD_MIN_SECONDS, updateGuardSettings } from "./updateGuard";
export type { TrustedNetworksFile };
export type { BridgeGatewayFile };

/** The remaining-useful-life relay (POST /api/ai/anomaly-detector/rul, src/routes/localAiRoutes.ts). */
export interface RulFile {
  /** Whether an operator may ask the anomaly detector for a remaining-useful-life estimate through the relay (default: no; only an administrator may then). */
  enabled?: boolean;
  /** Largest request body in bytes (1024 to 1048576; 262144 by default). Read from the file only. */
  maxBodyBytes?: number;
  /** Largest number of points in one request (8 to 100000; 5000 by default). Read from the file only. */
  maxPoints?: number;
  /** How long to wait for the detector, in milliseconds (500 to 60000; 8000 by default). Read from the file only. */
  timeoutMs?: number;
}

/** How the sign-in tokens are signed (src/jwtKeys.ts). */
export interface AuthFile {
  /** "HS256" (default: the shared JWT_SECRET) or "EdDSA" (Ed25519; the public keys are published at GET /.well-known/jwks.json). */
  jwtAlgorithm?: JwtAlgorithm;
  /** While signing with EdDSA, whether HS256 tokens still around are accepted (default: yes, so nobody is signed out; turn it off when the transition is over). */
  acceptHs256?: boolean;
  /** Seconds a retired signing key stays published and accepted after a rotation (60 to 31622400; 2592000 by default). Read from the file only. */
  keyOverlapSeconds?: number;
  /** The identity the server presents to the services it calls (src/serviceIdentity.ts). Off by default. */
  serviceIdentity?: { enabled?: boolean };
}

/** The signed tickets that let a client without a bearer token read the information routes (POST /api/info/ticket, src/infoTickets.ts). */
export interface InfoTicketsFile {
  /** Whether the tickets are issued and accepted (default: no; the route then answers 404 and a ticket in an address is ignored). */
  enabled?: boolean;
  /** Life of a ticket in seconds when the client does not ask for another (30 to 2592000; 300 by default). Not a security switch: read from the file only. */
  ttlSeconds?: number;
  /** The longest life a ticket may be asked for, in seconds (30 to 2592000; 300 by default). Read from the file only. */
  maxTtlSeconds?: number;
}

/** The signed tokens of one device (POST /api/admin/device-tokens and POST /api/device/login, src/deviceTokens.ts). */
export interface DeviceTokensFile {
  /** Whether device tokens can be issued and used (default: no; the routes then answer 404 and a device session cannot be renewed). */
  enabled?: boolean;
  /** Life of a token in days when the request does not ask for another (1 to maxTtlDays; 30 by default). Read from the file only. */
  ttlDays?: number;
  /** The longest life a token may be asked for, in days (1 to 365; 90 by default). Read from the file only. */
  maxTtlDays?: number;
  /** How many tokens may be active at once (1 to 500; 20 by default). Read from the file only. */
  maxDevices?: number;
  /** Life of the sign-in a device gets, in minutes (5 to 1440; 15 by default): the longest a revoked device keeps working. Read from the file only. */
  accessMinutes?: number;
}

/** The look at the newest published version of each program of the ecosystem (GET /api/admin/updates, src/updateCheck.ts). */
export interface UpdateCheckFile {
  /** Whether the server asks GitHub for the newest release of each program (default: no; the route then answers 404 and nothing leaves the server). */
  enabled?: boolean;
  /** The GitHub account the programs are looked up under (letters, digits and dashes; JuanenRac by default). Read from the file only. */
  owner?: string;
  /** How long an answer is kept before the next look, in minutes (10 to 10080; 360 by default). Read from the file only. */
  cacheMinutes?: number;
}

/** The maintenance routes that install, go back, prune and list the releases of the programs installed here (/api/admin/maintenance, src/maintenance.ts). */
export interface MaintenanceFile {
  /** Whether the maintenance routes answer (default: no; they then answer 404 and nothing is run). */
  enabled?: boolean;
  /** The folder that holds the components, as the deploy tool wants it (/opt/hydra-umc by default). Read from the file only. */
  root?: string;
  /** The only folder a package may be read from (data/packages by default); a package is named, never given as a path. Read from the file only. */
  packagesDir?: string;
  /** The deploy tool of the operating system image (tools/deploy_release.py under the root by default). Read from the file only. */
  tool?: string;
  /** The interpreter that runs the tool (python3 by default). Read from the file only. */
  python?: string;
  /** How long one run may take, in seconds (10 to 1800; 300 by default). Read from the file only. */
  timeoutSeconds?: number;
  /** Updating from Studio asks for a recent sign-in with the password (default: yes, see src/updateGuard.ts). */
  requireReauth?: boolean;
  /** ...and for a second-factor code in that sign-in (default: yes; the account must have the second factor on). */
  requireTotp?: boolean;
  /** How recent that sign-in must be, in seconds (30 to 3600; 300 by default). */
  reauthSeconds?: number;
}

/** The settings file of the loaded-model reports of HYDRA-UMC-DETECTION-HEF, which this server writes and that service re-reads while it runs. */
export interface DetectionHefFile {
  /** Whether the service accepts the reports of loaded models (default: no). Writing it here also writes `settingsFile`. */
  acceptLoadedReports?: boolean;
  /** Where the settings file is written (data/detection-hef-settings.json by default): the same path goes to the service as HYDRA_UMC_DETECTION_HEF_SETTINGS_FILE. Read from the file only. */
  settingsFile?: string;
}

/** The reset of the arm state of one URTC tool changer (POST /api/tool-arms/reset, src/atcReset.ts). */
export interface AtcFile {
  /** Whether the reset route answers (default: no; it then answers 404 and nothing is forwarded). */
  resetEnabled?: boolean;
}

/** The firmware flash that carries a signed update manifest (POST /api/hardware/canota/flash, src/manifestFlash.ts). */
export interface UpdateManifestFile {
  /** Whether a flash may be vouched for by a signed update manifest (default: no; the flash then refuses a manifest with 403). */
  flashEnabled?: boolean;
  /** The file with the trusted public keys of the manifests. Read from the file only: GET /api/admin/server-config tells whether it is set, never where it is. */
  trustedKeysFile?: string;
}

/** The order that resets the operator PIN of the display (src/operatorPin.ts, POST /api/admin/operator-pin/reset). */
export interface OperatorPinFile {
  /** Whether the routes answer (default: no; they then answer 404 and nothing is signed). */
  enabled?: boolean;
  /** The file with the 32-byte key that signs the order, as 64 hexadecimal digits. Read from the file only: GET /api/admin/server-config tells whether it is set, never where it is. */
  keyFile?: string;
  /** The folder the order is left in for the Jetson and the result is read from (default: data/pin-order). */
  spoolDir?: string;
}

/** What GET /api/hydra-info tells a client that is not signed in. */
export interface DiscoveryFile {
  /** Whether the answer lists the addresses of this server on the local network (default: no; it then carries no address). */
  advertiseAddress?: boolean;
}

/** The dead-man of the presence of the operator (POST /api/operator/presence, src/operatorPresence.ts). */
export interface PresenceFile {
  /** Whether the heartbeat route answers and a lost heartbeat acts on the robots of the operator (default: no; the route then answers 404). */
  enabled?: boolean;
  /** What a lost heartbeat does to the robots that operator holds: "slow" (default), "pause", "notify" or "stop". */
  action?: "slow" | "pause" | "notify" | "stop";
  /** Seconds without a heartbeat before it counts as lost (3 to 600; 15 by default). Read from the file only. */
  timeoutSeconds?: number;
  /** The share of the speed kept while the heartbeat is lost (0.05 to 0.9; 0.3 by default). Read from the file only. */
  slowFactor?: number;
  /** How many heartbeats in a row bring the operator back (1 to 20; 3 by default). Read from the file only. */
  recoverBeats?: number;
  /** Seconds the speed takes to return to what it was (0 to 120; 5 by default). Read from the file only. */
  rampSeconds?: number;
  /** Whether a heartbeat that says the operator LEFT on purpose acts at once instead of after the timeout (default: yes). Read from the file only. */
  leftImmediate?: boolean;
}

/** The live pictures and saved photos and recordings of the cameras (src/mediaTickets.ts). */
export interface CameraFile {
  /** Whether the pictures answer without a ticket or a signed-in client (default: no; they then need one). */
  open?: boolean;
  /** Whether the password of an IP camera is handed to its stream process through the environment instead of its command line (default: yes; with "no" it shows in the process table). */
  credentialsViaEnv?: boolean;
  /** Whether a recording stops by itself at its limits and the saved pictures keep to a quota (default: yes). */
  limitRecordings?: boolean;
  /** The limits, as whole numbers: seconds of one recording, bytes of one recording, bytes of everything saved (defaults 600, 500000000, 5000000000). */
  recordingMaxSeconds?: number;
  recordingMaxBytes?: number;
  recordingQuotaBytes?: number;
}

/** What a first start of a new installation does by itself (src/newInstallTls.ts). */
export interface InstallFile {
  /** Whether a new installation that has the certificates of its own authority starts with TLS on (default: yes). It is only read at the very first start. */
  newInstallTls?: boolean;
}

/** The live WebSocket of the control apps (src/ws.ts). */
export interface WebsocketFile {
  /** Whether a token in the address (/ws?token=) is accepted; it is then written in the logs of proxies and servers (default: no). */
  allowQueryToken?: boolean;
  /** Whether a message from a socket that is not an administrator's is limited to 1 MiB (an administrator's to 16 MiB); default: yes. */
  limitPayload?: boolean;
  /** Whether a socket is closed at its next heartbeat once the token it connected with has expired; default: yes. */
  closeOnExpiry?: boolean;
}

/** The log of the server (src/runtime.ts). */
export interface LoggingFile {
  /** Whether secrets are blanked out of every log line (default: yes). Turning it off is for a bench only. */
  redactSecrets?: boolean;
}

/** What the global stop does beyond stopping the robots of this server. */
export interface SafetyFile {
  /** Whether a global stop is also announced on the MQTT bridge as a retained SafetyState (default: yes). */
  publishGlobalStop?: boolean;
  /** The file of the key that signs the announcement of the global stop (one line, at least 32 characters, mode 600): the same key the bridges are given, so that only a signed READY ends their stop. Not set (the default): unsigned, as before. Read from this file or HYDRA_UMC_GLOBAL_STOP_KEY_FILE only; no route sets it. */
  globalStopKeyFile?: string;
  /** Whether the announcement is signed with the key an administrator stored through Server Admin (default: no). Ignored while a key file is named above or in the environment. */
  signGlobalStop?: boolean;
  /** Whether, while the global stop is on, the server refuses every motion command with 423 (stop and disable still pass) until an administrator releases the stop (default: yes). */
  latchGlobalStop?: boolean;
  /** Whether the erase and the self-test of the F-RAM of the kinematic brain are offered (default: no). Also needs the bridge started with --enable-fram-erase and a firmware built for it. */
  framErase?: boolean;
  /** Every how many milliseconds the physical emergency stop is read from the SPI bridge: 0 (off, the default) or 500 to 60000. */
  estopWatchMs?: number;
}

/** The job dispatcher: the delivery of its stop requests (src/jobStopRelay.ts) and the options of its replanning (src/dispatcherConfigFile.ts). */
export interface JobDispatcherFile {
  /** The JSON configuration file the dispatcher reads when it starts. Set by the deployment; no request can change it. */
  configFile?: string;
  stopRelay?: {
    enabled?: boolean;
    /** The robot id the dispatcher uses -> the numeric id of the robot in this server. Other keys of this section (times, address) are kept as they are. */
    robotMap?: Record<string, number>;
    /** What to do with the stop of a robot this server has not heard from: "withhold" (the default) or "server-state". */
    silentRobot?: string;
    [other: string]: unknown;
  };
  replan?: {
    allowUnconfirmed?: boolean;
    stopAckTimeoutSeconds?: number;
  };
  /** The execution of the jobs the dispatcher assigns (src/dispatcherExecutor.ts): off, and a dry run when on (`dryRun` is true unless it says false). Other keys (times, tools) are kept as they are. */
  executor?: {
    enabled?: boolean;
    dryRun?: boolean;
    [other: string]: unknown;
  };
}

/** The orchestrator: where its configuration file is (set by the deployment) and whether it keeps asking to confirm a global stop. */
export interface OrchestratorOptionsFile {
  /** The JSON file given to the orchestrator with `--config`. Set by the deployment; no request can change it. */
  configFile?: string;
  retryServer?: boolean;
}

/** The request limits per address (src/auth.ts). The switch and every number can be changed from Server Admin; each number keeps the range of RATE_LIMIT_BOUNDS. */
export interface RateLimitsFile {
  /** Whether the limiters answer 429 when a budget is used up (default: yes; with "no" none of them limits, which only a bench should want). */
  enabled?: boolean;
  /** Failed sign-ins allowed per address in the sign-in window. */
  loginMax?: number;
  /** The sign-in window, in seconds (the refresh route shares it). */
  loginWindowSeconds?: number;
  /** Token renewals allowed per address in the sign-in window. */
  refreshMax?: number;
  /** Requests of the read and write API routes allowed per address in the API window. */
  apiMax?: number;
  /** Requests of the code and service routes allowed per address in the API window. */
  sensitiveMax?: number;
  /** The API window, in seconds. */
  apiWindowSeconds?: number;
}

export const RATE_LIMIT_KEYS = ["loginMax", "loginWindowSeconds", "refreshMax", "apiMax", "sensitiveMax", "apiWindowSeconds"] as const;
/** The two numbers of the old limiter of the global stop. The global stop is never limited now; a saved value or a client that still sends them is dropped without an error. */
export const RETIRED_RATE_LIMIT_KEYS = ["stopAllMax", "stopAllWindowSeconds"] as const;
export type RateLimitKey = (typeof RATE_LIMIT_KEYS)[number];
/** Default and whole-number range of every number: the lowest values cannot lock an administrator out for good, the highest cannot turn a limiter into a formality. */
export const RATE_LIMIT_BOUNDS: Record<RateLimitKey, { def: number; min: number; max: number }> = {
  loginMax: { def: 5, min: 3, max: 100 },
  loginWindowSeconds: { def: 900, min: 60, max: 86400 },
  refreshMax: { def: 120, min: 10, max: 10000 },
  apiMax: { def: 600, min: 60, max: 100000 },
  sensitiveMax: { def: 30, min: 5, max: 10000 },
  apiWindowSeconds: { def: 60, min: 10, max: 3600 },
};
/** The environment variable that still fixes each number (the names the server has always read) and the switch. */
export const RATE_LIMIT_ENV_NAMES: Record<RateLimitKey, string> = {
  loginMax: "LOGIN_RATE_LIMIT_MAX",
  loginWindowSeconds: "LOGIN_RATE_LIMIT_WINDOW_MS",
  refreshMax: "REFRESH_RATE_LIMIT_MAX",
  apiMax: "API_RATE_LIMIT_MAX",
  sensitiveMax: "SENSITIVE_RATE_LIMIT_MAX",
  apiWindowSeconds: "API_RATE_LIMIT_WINDOW_MS",
};
export const RATE_LIMITS_ENV_SWITCH = "HYDRA_UMC_RATE_LIMITS";

export const MAX_ROBOT_MAP_ENTRIES = 1000;
const ROBOT_MAP_KEY = /^[A-Za-z0-9._:-]{1,64}$/;

export const DEFAULT_VOICE_MIN_CONFIDENCE = 0.6;
export const MAVLINK_SIGNING_KEY_BYTES = 32;

export interface SecurityFile {
  aiAccess?: AiAccess;
  infoAuth?: boolean;
  tls?: TlsFile;
  ble?: BleFile;
  /** The bridge to the MQTT broker (src/mqttBridge.ts). */
  mqtt?: MqttFile;
  voice?: VoiceFile;
  mavlink?: MavlinkFile;
  robots?: RobotsFile;
  connections?: ConnectionsFile;
  production?: ProductionFile;
  ingest?: IngestFile;
  health?: HealthFile;
  ecosystemHealth?: EcosystemHealthFile;
  nodeHealth?: NodeHealthFile;
  twinRelay?: TwinRelayFile;
  infoTickets?: InfoTicketsFile;
  deviceTokens?: DeviceTokensFile;
  updateCheck?: UpdateCheckFile;
  discovery?: DiscoveryFile;
  maintenance?: MaintenanceFile;
  atc?: AtcFile;
  updateManifest?: UpdateManifestFile;
  operatorPin?: OperatorPinFile;
  detectionHef?: DetectionHefFile;
  auth?: AuthFile;
  presence?: PresenceFile;
  bridgeGateway?: BridgeGatewayFile;
  push?: PushFile;
  /** Where a request comes from and what is asked of it (src/trustedNetworks.ts). */
  trustedNetworks?: TrustedNetworksFile;
  rul?: RulFile;
  safety?: SafetyFile;
  jobDispatcher?: JobDispatcherFile;
  orchestrator?: OrchestratorOptionsFile;
  camera?: CameraFile;
  install?: InstallFile;
  websocket?: WebsocketFile;
  logging?: LoggingFile;
  rateLimits?: RateLimitsFile;
  /** The switches of the machine bridges (src/bridgeSettings.ts); announced to the bridges while the gateway is on. */
  bridges?: BridgesFile;
}

export interface SecurityEnv {
  aiAccess?: string;
  infoAuth?: string;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  bleGatt?: string;
  bleEncryption?: string;
  mqtt?: MqttEnv;
  voiceHeardText?: string;
  voiceMinConfidence?: string;
  mavlinkKeyFile?: string;
  mavlinkAllowUnsigned?: string;
  robotAllowEnable?: string;
  readOnly?: string;
  connectionRecordAddress?: string;
  healthOpen?: string;
  productionRdpLevel?: string;
  productionRequireSignedFlash?: string;
  productionRequireAsymmetricSignature?: string;
  /** The ingest switches (INGEST_SWITCH_VARIABLES) and the keys file of the proposals, as written. */
  ingest?: Partial<Record<IngestSwitchKey | "proposalKeysFile", string>>;
  ecosystemHealth?: string;
  nodeHealth?: string;
  twinRelay?: string;
  infoTickets?: string;
  deviceTokens?: string;
  updateCheck?: string;
  advertiseAddress?: string;
  maintenance?: string;
  atcReset?: string;
  manifestFlash?: string;
  operatorPin?: string;
  jwtAlgorithm?: string;
  jwtAcceptHs256?: string;
  /** HYDRA_UMC_SERVICE_IDENTITY: "1" on, "0" off, as written. */
  serviceIdentity?: string;
  presence?: string;
  presenceAction?: string;
  bridgeGateway?: string;
  push?: string;
  trustedNetworks?: string;
  rul?: string;
  safetyPublishStop?: string;
  globalStopKeyFile?: string;
  safetyLatchStop?: string;
  framErase?: string;
  estopWatch?: string;
  cameraAuth?: string;
  wsQueryToken?: string;
  wsLimitPayload?: string;
  wsCloseOnExpiry?: string;
  logRedaction?: string;
  voiceRequireSignature?: string;
  cameraCredentialsViaEnv?: string;
  cameraLimitRecordings?: string;
  newInstallTls?: string;
  /** HYDRA_UMC_RATE_LIMITS ("off" switches the limiters off) and the variables of the numbers (RATE_LIMIT_ENV_NAMES), as written. */
  rateLimits?: string;
  rateLimitNumbers?: Partial<Record<RateLimitKey, string>>;
  jobStopRelay?: string;
  jobExecutor?: string;
  jobExecutorLive?: string;
  jobDispatcherConfig?: string;
  orchestratorConfig?: string;
}

export function securityEnvFrom(env: NodeJS.ProcessEnv): SecurityEnv {
  return {
    aiAccess: env.HYDRA_UMC_AI_ACCESS,
    infoAuth: env.HYDRA_UMC_INFO_AUTH,
    tlsCertPath: env.TLS_CERT_PATH,
    tlsKeyPath: env.TLS_KEY_PATH,
    bleGatt: env.HYDRA_UMC_BLE_GATT,
    bleEncryption: env.HYDRA_UMC_BLE_ENCRYPTION,
    mqtt: mqttEnvFrom(env),
    voiceHeardText: env.HYDRA_UMC_VOICE_UI_INCLUDE_HEARD_TEXT,
    voiceMinConfidence: env.HYDRA_UMC_VOICE_UI_MIN_CONFIDENCE,
    mavlinkKeyFile: env.HYDRA_UMC_BRIDGE_UAV_SIGNING_KEY_FILE,
    mavlinkAllowUnsigned: env.HYDRA_UMC_BRIDGE_UAV_SIGNING_ALLOW_UNSIGNED,
    robotAllowEnable: env.HYDRA_UMC_ROBOT_ALLOW_ENABLE,
    readOnly: env.HYDRA_UMC_READ_ONLY,
    connectionRecordAddress: env.HYDRA_UMC_CONNECTION_RECORD_ADDRESS,
    healthOpen: env.HYDRA_UMC_HEALTH_OPEN,
    productionRdpLevel: env.HYDRA_UMC_PRODUCTION_RDP_LEVEL,
    productionRequireSignedFlash: env.HYDRA_UMC_PRODUCTION_REQUIRE_SIGNED_FLASH,
    productionRequireAsymmetricSignature: env.HYDRA_UMC_PRODUCTION_REQUIRE_ASYMMETRIC_SIGNATURE,
    ingest: { ...Object.fromEntries(INGEST_SWITCH_KEYS.map((key) => [key, env[INGEST_SWITCH_VARIABLES[key]]])), proposalKeysFile: env[PROPOSAL_KEYS_VARIABLE] },
    ecosystemHealth: env.HYDRA_UMC_ECOSYSTEM_HEALTH,
    nodeHealth: env.HYDRA_UMC_NODE_HEALTH,
    twinRelay: env.HYDRA_UMC_TWIN_RELAY,
    infoTickets: env.HYDRA_UMC_INFO_TICKETS,
    deviceTokens: env.HYDRA_UMC_DEVICE_TOKENS,
    updateCheck: env.HYDRA_UMC_UPDATE_CHECK,
    advertiseAddress: env.HYDRA_UMC_ADVERTISE_ADDRESS,
    maintenance: env.HYDRA_UMC_MAINTENANCE,
    atcReset: env.HYDRA_UMC_ATC_RESET,
    manifestFlash: env.HYDRA_UMC_MANIFEST_FLASH,
    operatorPin: env.HYDRA_UMC_OPERATOR_PIN,
    jwtAlgorithm: env.HYDRA_UMC_JWT_ALGORITHM,
    jwtAcceptHs256: env.HYDRA_UMC_JWT_ACCEPT_HS256,
    serviceIdentity: env.HYDRA_UMC_SERVICE_IDENTITY,
    presence: env.HYDRA_UMC_PRESENCE,
    presenceAction: env.HYDRA_UMC_PRESENCE_ACTION,
    bridgeGateway: env.HYDRA_UMC_BRIDGE_GATEWAY,
    push: env.HYDRA_UMC_PUSH,
    trustedNetworks: env.HYDRA_UMC_TRUSTED_NETWORKS,
    rul: env.HYDRA_UMC_RUL,
    safetyPublishStop: env.HYDRA_UMC_SAFETY_PUBLISH_STOP,
    globalStopKeyFile: env.HYDRA_UMC_GLOBAL_STOP_KEY_FILE,
    safetyLatchStop: env.HYDRA_UMC_SAFETY_LATCH_STOP,
    framErase: env.HYDRA_UMC_FRAM_ERASE,
    estopWatch: env.HYDRA_UMC_ESTOP_WATCH_MS,
    cameraAuth: env.HYDRA_UMC_CAMERA_AUTH,
    wsQueryToken: env.HYDRA_UMC_WS_QUERY_TOKEN,
    wsLimitPayload: env.HYDRA_UMC_WS_LIMIT_PAYLOAD,
    wsCloseOnExpiry: env.HYDRA_UMC_WS_CLOSE_ON_EXPIRY,
    logRedaction: env.HYDRA_UMC_LOG_REDACTION,
    voiceRequireSignature: env.HYDRA_UMC_VOICE_CONFIRM_REQUIRE_SIGNATURE,
    cameraCredentialsViaEnv: env.HYDRA_UMC_CAMERA_CREDENTIALS_VIA_ENV,
    cameraLimitRecordings: env.HYDRA_UMC_CAMERA_LIMIT_RECORDINGS,
    newInstallTls: env.HYDRA_UMC_NEW_INSTALL_TLS,
    rateLimits: env[RATE_LIMITS_ENV_SWITCH],
    rateLimitNumbers: Object.fromEntries(RATE_LIMIT_KEYS.map((key) => [key, env[RATE_LIMIT_ENV_NAMES[key]]])) as Partial<Record<RateLimitKey, string>>,
    jobStopRelay: env.HYDRA_UMC_JOB_STOP_RELAY,
    jobExecutor: env.HYDRA_UMC_JOB_EXECUTOR,
    jobExecutorLive: env.HYDRA_UMC_JOB_EXECUTOR_LIVE,
    jobDispatcherConfig: env.HYDRA_UMC_JOB_DISPATCHER_CONFIG,
    orchestratorConfig: env.HYDRA_UMC_ORCHESTRATOR_CONFIG,
  };
}

const isSet = (value: string | undefined): value is string => (value ?? "").trim() !== "";

export function resolveAiAccess(env: string | undefined, file: SecurityFile): { value: AiAccess; source: Source } {
  if (isSet(env)) return { value: env.trim().toLowerCase() === "admin" ? "admin" : "open", source: "env" };
  if (file.aiAccess === "admin" || file.aiAccess === "open") return { value: file.aiAccess, source: "config" };
  return { value: "open", source: "default" };
}

export function resolveInfoAuth(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim().toLowerCase() === "required", source: "env" };
  if (typeof file.infoAuth === "boolean") return { value: file.infoAuth, source: "config" };
  return { value: false, source: "default" };
}

const BLE_MODES: readonly BleMode[] = ["off", "state", "commands"];

export function resolveBleMode(env: string | undefined, file: SecurityFile): { value: BleMode; source: Source } {
  if (isSet(env)) {
    const wanted = env.trim().toLowerCase();
    // An unknown word is the safe answer: no Bluetooth.
    return { value: (BLE_MODES as readonly string[]).includes(wanted) ? (wanted as BleMode) : "off", source: "env" };
  }
  if (file.ble?.mode && BLE_MODES.includes(file.ble.mode)) return { value: file.ble.mode, source: "config" };
  return { value: "off", source: "default" };
}

export function resolveBleEncryption(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim().toLowerCase() !== "off", source: "env" };
  if (typeof file.ble?.requireEncryption === "boolean") return { value: file.ble.requireEncryption, source: "config" };
  return { value: true, source: "default" };
}

/** A confidence is a finite number from 0 to 1. */
export function validConfidence(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Transcript in the reply: only the exact word "1" in the environment switches it on (same rule as the voice service). */
export function resolveVoiceHeardText(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.voice?.includeHeardText === "boolean") return { value: file.voice.includeHeardText, source: "config" };
  return { value: false, source: "default" };
}

/** A typing mistake in the environment never silently opens the check: a bad number is ignored, as the voice service does. */
export function resolveVoiceMinConfidence(env: string | undefined, file: SecurityFile): { value: number; source: Source } {
  if (isSet(env)) {
    const parsed = Number(env.trim());
    if (validConfidence(parsed)) return { value: parsed, source: "env" };
  }
  if (validConfidence(file.voice?.minConfidence)) return { value: file.voice.minConfidence, source: "config" };
  return { value: DEFAULT_VOICE_MIN_CONFIDENCE, source: "default" };
}

/** Read-only mode of the server: a plain yes in the environment (1, true, on, yes) switches it on, any other value in it switches it off; then the option of Server Admin; the default is off. */
export function resolveReadOnly(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: readOnlyEnabled(env), source: "env" };
  if (typeof file.robots?.readOnly === "boolean") return { value: file.robots.readOnly, source: "config" };
  return { value: false, source: "default" };
}

/** Enabling a disabled robot from a client: only the exact word "1" in the environment switches it on; the default is off. */
export function resolveRobotAllowEnable(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.robots?.allowEnable === "boolean") return { value: file.robots.allowEnable, source: "config" };
  return { value: false, source: "default" };
}

/** Keeping the address and user agent of the clients in the history: only the exact word "1" in the environment switches it on; the default is off. */
export function resolveConnectionRecordAddress(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.connections?.recordAddress === "boolean") return { value: file.connections.recordAddress, source: "config" };
  return { value: false, source: "default" };
}

/** The read-out protection level of a production flash: only the exact words "0" and "1" in the environment count; anything else is ignored and the file or the default (0, off) applies. */
export function resolveProductionRdpLevel(env: string | undefined, file: SecurityFile): { value: 0 | 1; source: Source } {
  if (isSet(env) && (env.trim() === "0" || env.trim() === "1")) return { value: env.trim() === "1" ? 1 : 0, source: "env" };
  if (file.production?.rdpLevel === 0 || file.production?.rdpLevel === 1) return { value: file.production.rdpLevel, source: "config" };
  return { value: 0, source: "default" };
}

/** Whether a firmware flash must carry its signature, its target and its minimum bootloader: only the exact words "1" and "0" in the environment count; the file decides next; the default is off (as before). */
export function resolveProductionRequireSignedFlash(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env) && (env.trim() === "0" || env.trim() === "1")) return { value: env.trim() === "1", source: "env" };
  if (typeof file.production?.requireSignedFlash === "boolean") return { value: file.production.requireSignedFlash, source: "config" };
  return { value: false, source: "default" };
}

/** Whether a firmware flash must carry the Ed25519 signature of its image: only the exact words "1" and "0" in the environment count; the file decides next; the default is off (as before). */
export function resolveProductionRequireAsymmetricSignature(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env) && (env.trim() === "0" || env.trim() === "1")) return { value: env.trim() === "1", source: "env" };
  if (typeof file.production?.requireAsymmetricSignature === "boolean") return { value: file.production.requireAsymmetricSignature, source: "config" };
  return { value: false, source: "default" };
}

/** One ingest switch: the exact words "1" (on) and "0" (off) in the environment decide and lock it; otherwise the file; the default is off. */
export function resolveIngestSwitch(key: IngestSwitchKey, env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  const word = (env ?? "").trim();
  if (word === "1" || word === "0") return { value: word === "1", source: "env" };
  if (typeof file.ingest?.[key] === "boolean") return { value: file.ingest[key] as boolean, source: "config" };
  return { value: false, source: "default" };
}

/** The file of the operators' public keys: a path in the environment (which locks it), else a name in the data folder from the file, else none. */
export function resolveProposalKeysFile(env: string | undefined, file: SecurityFile): { value: string; source: Source } {
  if (isSet(env)) return { value: env.trim(), source: "env" };
  const name = file.ingest?.proposalKeysFile;
  if (typeof name === "string" && PROPOSAL_KEYS_FILE_NAME.test(name) && !name.includes("..")) return { value: name, source: "config" };
  return { value: "", source: "default" };
}

/** The unauthenticated GET /health: only the exact word "1" in the environment switches it on; the default is off. */
export function resolveHealthOpen(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.health?.open === "boolean") return { value: file.health.open, source: "config" };
  return { value: false, source: "default" };
}

/** The health of the controller boards (GET /api/ecosystem/node-health): only the exact word "1" in the environment switches it on; the default is off. */
export function resolveNodeHealth(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.nodeHealth?.enabled === "boolean") return { value: file.nodeHealth.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** The health of the ecosystem (GET /api/ecosystem/health): only the exact word "1" in the environment switches it on; the default is off. */
export function resolveEcosystemHealth(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.ecosystemHealth?.enabled === "boolean") return { value: file.ecosystemHealth.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** The relay of the live state of the twin (WebSocket /api/twin/ws): only the exact word "1" in the environment switches it on; the default is off. */
export function resolveTwinRelay(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.twinRelay?.enabled === "boolean") return { value: file.twinRelay.enabled, source: "config" };
  return { value: false, source: "default" };
}

const clampNumber = (value: unknown, min: number, max: number, fallback: number): number => (typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback);

/** The times of the dead-man of the presence, with the limits applied (src/operatorPresence.ts reads the same numbers). */
export function presenceTimes(file: PresenceFile | undefined): { timeoutSeconds: number; slowFactor: number; recoverBeats: number; rampSeconds: number; leftImmediate: boolean } {
  return {
    timeoutSeconds: clampNumber(file?.timeoutSeconds, 3, 600, 15),
    slowFactor: clampNumber(file?.slowFactor, 0.05, 0.9, 0.3),
    recoverBeats: Math.round(clampNumber(file?.recoverBeats, 1, 20, 3)),
    rampSeconds: clampNumber(file?.rampSeconds, 0, 120, 5),
    leftImmediate: file?.leftImmediate !== false,
  };
}

/** The signed tickets of the information routes (POST /api/info/ticket): only the exact word "1" in the environment switches them on; the default is off. */
export function resolveInfoTickets(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.infoTickets?.enabled === "boolean") return { value: file.infoTickets.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** The device tokens: only the exact word "1" in the environment switches them on; the default is off. */
export function resolveDeviceTokens(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.deviceTokens?.enabled === "boolean") return { value: file.deviceTokens.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** The look at the newest published versions (GET /api/admin/updates): only the exact word "1" in the environment switches it on; the default is off. */
export function resolveUpdateCheck(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.updateCheck?.enabled === "boolean") return { value: file.updateCheck.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** The maintenance routes: only the exact word "1" in the environment switches them on; the default is off. */
export function resolveMaintenance(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.maintenance?.enabled === "boolean") return { value: file.maintenance.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** The reset of the arm state of a tool changer: only the exact word "1" in the environment switches it on; the default is off. */
export function resolveAtcReset(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.atc?.resetEnabled === "boolean") return { value: file.atc.resetEnabled, source: "config" };
  return { value: false, source: "default" };
}

/** A firmware flash vouched for by a signed update manifest: only the exact word "1" in the environment switches it on; the default is off. */
export function resolveManifestFlash(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.updateManifest?.flashEnabled === "boolean") return { value: file.updateManifest.flashEnabled, source: "config" };
  return { value: false, source: "default" };
}

/** The order that resets the operator PIN of the display: only the exact word "1" in the environment switches it on; the default is off. */
export function resolveOperatorPin(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.operatorPin?.enabled === "boolean") return { value: file.operatorPin.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** The reports of loaded models of DETECTION-HEF: only what the file holds decides (there is no environment word: the service has its own flag); the default is off. */
export function resolveDetectionHefReports(file: SecurityFile): { value: boolean; source: Source } {
  if (typeof file.detectionHef?.acceptLoadedReports === "boolean") return { value: file.detectionHef.acceptLoadedReports, source: "config" };
  return { value: false, source: "default" };
}

/** The addresses in the answer of GET /api/hydra-info: only the exact word "1" in the environment switches them on; the default is off. */
export function resolveAdvertiseAddress(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.discovery?.advertiseAddress === "boolean") return { value: file.discovery.advertiseAddress, source: "config" };
  return { value: false, source: "default" };
}

/** Does the server present its identity to the services? Only the exact words "1" (on) and "0" (off) in the environment decide and lock it; otherwise the file; the default is off. */
export function resolveServiceIdentity(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  const word = (env ?? "").trim();
  if (word === "1" || word === "0") return { value: word === "1", source: "env" };
  if (typeof file.auth?.serviceIdentity?.enabled === "boolean") return { value: file.auth.serviceIdentity.enabled, source: "config" };
  return { value: false, source: "default" };
}

const isJwtAlgorithm = (value: unknown): value is JwtAlgorithm => typeof value === "string" && (JWT_ALGORITHMS as readonly string[]).includes(value);

/** What new sign-in tokens are signed with: the environment first (HS256 or EdDSA, any case; anything else is ignored), then the file, then HS256 (the shared secret, as always). */
export function resolveJwtAlgorithm(env: string | undefined, file: SecurityFile): { value: JwtAlgorithm; source: Source } {
  if (isSet(env)) {
    const wanted = JWT_ALGORITHMS.find((name) => name.toLowerCase() === env.trim().toLowerCase());
    if (wanted) return { value: wanted, source: "env" };
  }
  if (isJwtAlgorithm(file.auth?.jwtAlgorithm)) return { value: file.auth.jwtAlgorithm, source: "config" };
  return { value: "HS256", source: "default" };
}

/** Whether HS256 tokens are still accepted while EdDSA is in use: only the exact word "0" in the environment switches it off; the default is yes (a transition must not sign anybody out). */
export function resolveJwtAcceptHs256(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env) && (env.trim() === "0" || env.trim() === "1")) return { value: env.trim() === "1", source: "env" };
  if (typeof file.auth?.acceptHs256 === "boolean") return { value: file.auth.acceptHs256, source: "config" };
  return { value: true, source: "default" };
}

export function resolveKeyOverlapSeconds(file: SecurityFile): number {
  const value = file.auth?.keyOverlapSeconds;
  return typeof value === "number" && Number.isFinite(value) && value >= MIN_KEY_OVERLAP_SECONDS && value <= MAX_KEY_OVERLAP_SECONDS ? Math.floor(value) : DEFAULT_KEY_OVERLAP_SECONDS;
}

/** The dead-man of the presence of the operator (POST /api/operator/presence): only the exact word "1" in the environment switches it on; the default is off. */
export function resolvePresence(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.presence?.enabled === "boolean") return { value: file.presence.enabled, source: "config" };
  return { value: false, source: "default" };
}

export const SILENT_ROBOT_VALUES = ["withhold", "server-state"] as const;
export type SilentRobotValue = (typeof SILENT_ROBOT_VALUES)[number];
const isSilentRobot = (value: unknown): value is SilentRobotValue => typeof value === "string" && (SILENT_ROBOT_VALUES as readonly string[]).includes(value);

/** What the stop relay does with the stop of a robot this server has not heard from: only the exact words of the file count, anything else is the conservative "withhold". */
export function resolveSilentRobot(file: SecurityFile): { value: SilentRobotValue; source: Source } {
  const saved = file.jobDispatcher?.stopRelay?.silentRobot;
  return isSilentRobot(saved) ? { value: saved, source: "config" } : { value: "withhold", source: "default" };
}

export const PRESENCE_ACTION_VALUES = ["slow", "pause", "notify", "stop"] as const;
export type PresenceActionValue = (typeof PRESENCE_ACTION_VALUES)[number];
const isPresenceAction = (value: unknown): value is PresenceActionValue => typeof value === "string" && (PRESENCE_ACTION_VALUES as readonly string[]).includes(value);

/** What a lost heartbeat does: the environment first (a word that is not one of the four is ignored), then the file, then "slow". */
export function resolvePresenceAction(env: string | undefined, file: SecurityFile): { value: PresenceActionValue; source: Source } {
  if (isSet(env) && isPresenceAction(env.trim().toLowerCase())) return { value: env.trim().toLowerCase() as PresenceActionValue, source: "env" };
  if (isPresenceAction(file.presence?.action)) return { value: file.presence.action, source: "config" };
  return { value: "slow", source: "default" };
}

/** The gateway to the machine bridges: only the exact word "1" in the environment switches it on; the default is off. */
export function resolveBridgeGateway(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.bridgeGateway?.enabled === "boolean") return { value: file.bridgeGateway.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** Push notifications: only the exact word "1" in the environment switches them on; the default is off. */
/** The Live Activity: only the file decides (there is no environment word); off by default, and the level is the conservative one unless an administrator raised it. */
export function resolveLiveActivity(file: SecurityFile): { enabled: { value: boolean; source: Source }; level: { value: LiveActivityLevel; source: Source } } {
  const enabled = typeof file.push?.liveActivity?.enabled === "boolean" ? { value: file.push.liveActivity.enabled, source: "config" as Source } : { value: false, source: "default" as Source };
  const raw = file.push?.liveActivity?.level;
  const level = isLiveLevel(raw) ? { value: raw, source: "config" as Source } : { value: DEFAULT_LIVE_ACTIVITY_LEVEL, source: "default" as Source };
  return { enabled, level };
}

export function resolvePush(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.push?.enabled === "boolean") return { value: file.push.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** Trusted networks (administering only from the house or the VPN): only the exact word "1" in the environment switches it on; the default is off. */
export function resolveTrustedNetworksEnabled(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.trustedNetworks?.enabled === "boolean") return { value: file.trustedNetworks.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** The remaining-useful-life relay for operators: only the exact word "1" in the environment switches it on; the default is off. */
export function resolveRul(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.rul?.enabled === "boolean") return { value: file.rul.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** The delivery of the stop requests of the job dispatcher: only the exact word "1" in the environment switches it on; the default is off. */
export function resolveJobStopRelay(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.jobDispatcher?.stopRelay?.enabled === "boolean") return { value: file.jobDispatcher.stopRelay.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** The execution of the assigned jobs: only the exact word "1" in the environment switches it on; the default is off. */
export function resolveJobExecutor(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.jobDispatcher?.executor?.enabled === "boolean") return { value: file.jobDispatcher.executor.enabled, source: "config" };
  return { value: false, source: "default" };
}

/** Whether the executor really moves the robots (true) or only decides and audits (false, the default): only the exact word "1" in the environment, or `dryRun: false` in the file. */
export function resolveJobExecutorLive(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.jobDispatcher?.executor?.dryRun === "boolean") return { value: file.jobDispatcher.executor.dryRun === false, source: "config" };
  return { value: false, source: "default" };
}

/** The configuration file of the dispatcher, from the deployment only (environment first, then the settings file). Empty: none. */
export function resolveDispatcherConfigFile(env: string | undefined, file: SecurityFile): string {
  if (isSet(env)) return env.trim();
  return typeof file.jobDispatcher?.configFile === "string" ? file.jobDispatcher.configFile.trim() : "";
}

/** The configuration file of the orchestrator, from the deployment only (environment first, then the settings file). Empty: none. */
export function resolveOrchestratorConfigFile(env: string | undefined, file: SecurityFile): string {
  if (isSet(env)) return env.trim();
  return typeof file.orchestrator?.configFile === "string" ? file.orchestrator.configFile.trim() : "";
}

/** The F-RAM erase and self-test of the brain: only the exact word "1" in the environment switches it on; the default is off. */
export function resolveFramErase(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.safety?.framErase === "boolean") return { value: file.safety.framErase, source: "config" };
  return { value: false, source: "default" };
}

/** Whether a value is a valid interval of the emergency stop watch: 0 (off) or a whole number of milliseconds from 500 to 60000. */
export function validEstopWatchMs(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && (value === 0 || (value >= 500 && value <= 60000));
}

/** The interval of the emergency stop watch in milliseconds: the environment decides and locks it (anything but a valid whole number leaves it off), then the file; the default is 0 (off). */
export function resolveEstopWatchMs(env: string | undefined, file: SecurityFile): { value: number; source: Source } {
  if (isSet(env)) {
    const text = env.trim();
    const value = /^\d+$/.test(text) ? Number(text) : 0;
    return { value: validEstopWatchMs(value) ? value : 0, source: "env" };
  }
  const stored = file.safety?.estopWatchMs;
  if (validEstopWatchMs(stored)) return { value: stored, source: "config" };
  return { value: 0, source: "default" };
}

/** Announcing a global stop on the MQTT bridge: ON by default. Only an explicit "0", "false", "off" or "no" in the environment (or `false` saved by an administrator) keeps it from being announced. */
export function resolveSafetyPublishStop(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: !["0", "false", "off", "no"].includes(env.trim().toLowerCase()), source: "env" };
  if (typeof file.safety?.publishGlobalStop === "boolean") return { value: file.safety.publishGlobalStop, source: "config" };
  return { value: true, source: "default" };
}

/** Refusing motion while the global stop is on: ON by default. Only an explicit "0", "false", "off" or "no" in the environment (or `false` saved by an administrator) lets commands pass during a stop. */
export function resolveSafetyLatchStop(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: !["0", "false", "off", "no"].includes(env.trim().toLowerCase()), source: "env" };
  if (typeof file.safety?.latchGlobalStop === "boolean") return { value: file.safety.latchGlobalStop, source: "config" };
  return { value: true, source: "default" };
}

/** Do the camera pictures need a ticket or a signed-in client? Yes, unless the environment says open/off/false/0/no/allow or an administrator opened them. */
export function resolveCameraOpen(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: ["open", "off", "false", "0", "no", "allow"].includes(env.trim().toLowerCase()), source: "env" };
  if (typeof file.camera?.open === "boolean") return { value: file.camera.open, source: "config" };
  return { value: false, source: "default" };
}

/** Is /ws?token= accepted? No, unless the environment says allow/true/1/yes/on or an administrator allowed it. */
export function resolveWsQueryToken(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: ["allow", "true", "1", "yes", "on"].includes(env.trim().toLowerCase()), source: "env" };
  if (typeof file.websocket?.allowQueryToken === "boolean") return { value: file.websocket.allowQueryToken, source: "config" };
  return { value: false, source: "default" };
}

/** Is a WebSocket message limited in size? Yes, unless the environment says "off" or an administrator turned it off. */
export function resolveWsLimitPayload(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim().toLowerCase() !== "off", source: "env" };
  if (typeof file.websocket?.limitPayload === "boolean") return { value: file.websocket.limitPayload, source: "config" };
  return { value: true, source: "default" };
}

/** Is a WebSocket closed when its token expires? Yes, unless the environment says "off" or an administrator turned it off. */
export function resolveWsCloseOnExpiry(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim().toLowerCase() !== "off", source: "env" };
  if (typeof file.websocket?.closeOnExpiry === "boolean") return { value: file.websocket.closeOnExpiry, source: "config" };
  return { value: true, source: "default" };
}

/** Are secrets blanked out of the log? Yes, unless the environment says "off" or an administrator turned it off. */
export function resolveLogRedaction(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim().toLowerCase() !== "off", source: "env" };
  if (typeof file.logging?.redactSecrets === "boolean") return { value: file.logging.redactSecrets, source: "config" };
  return { value: true, source: "default" };
}

/** Must a confirmed spoken request be signed? Only the exact word "1" in the environment, or an administrator, switches it on; the default is off. */
export function resolveVoiceRequireSignature(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.voice?.requireSignature === "boolean") return { value: file.voice.requireSignature, source: "config" };
  return { value: false, source: "default" };
}

/** Does a recording stop by itself at its limits? Yes, unless the environment says "off" or an administrator turned it off. */
export function resolveCameraLimitRecordings(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim().toLowerCase() !== "off", source: "env" };
  if (typeof file.camera?.limitRecordings === "boolean") return { value: file.camera.limitRecordings, source: "config" };
  return { value: true, source: "default" };
}

/** The three numbers of a recording (bounds and defaults), as Server Admin shows and checks them. */
export const RECORDING_LIMIT_BOUNDS = {
  recordingMaxSeconds: { def: 600, min: 1, max: 86_400 },
  recordingMaxBytes: { def: 500_000_000, min: 1_000_000, max: 100_000_000_000 },
  recordingQuotaBytes: { def: 5_000_000_000, min: 10_000_000, max: 10_000_000_000_000 },
} as const;
export type RecordingLimitKey = keyof typeof RECORDING_LIMIT_BOUNDS;

/** A limit of a recording that is a whole number inside its bounds, else the default. */
function recordingLimitValue(value: unknown, fallback: number, low: number, high: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= low && value <= high ? value : fallback;
}

/** Is the password of an IP camera handed over through the environment of its process? Yes, unless the environment says "off" or an administrator turned it off. */
export function resolveCameraCredentialsViaEnv(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim().toLowerCase() !== "off", source: "env" };
  if (typeof file.camera?.credentialsViaEnv === "boolean") return { value: file.camera.credentialsViaEnv, source: "config" };
  return { value: true, source: "default" };
}

/** Does a new installation start with TLS on? Yes, unless the environment says "off" or the saved configuration says no. */
export function resolveNewInstallTls(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim().toLowerCase() !== "off", source: "env" };
  if (typeof file.install?.newInstallTls === "boolean") return { value: file.install.newInstallTls, source: "config" };
  return { value: true, source: "default" };
}

export function resolveMavlinkKeyFile(env: string | undefined, file: SecurityFile): { value: string; source: Source } {
  if (isSet(env)) return { value: env.trim(), source: "env" };
  if (isSet(file.mavlink?.signingKeyFile)) return { value: file.mavlink.signingKeyFile.trim(), source: "config" };
  return { value: "", source: "default" };
}

export function resolveMavlinkAllowUnsigned(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: env.trim() === "1", source: "env" };
  if (typeof file.mavlink?.signingAllowUnsigned === "boolean") return { value: file.mavlink.signingAllowUnsigned, source: "config" };
  return { value: false, source: "default" };
}

/** Why a MAVLink signing key file cannot be used (null when it can): 32 raw bytes or 64 hexadecimal characters, like the bridge reads it. */
export function mavlinkKeyFileProblem(keyPath: string): string | null {
  let data: Buffer;
  try {
    data = fs.readFileSync(keyPath);
  } catch (error) {
    return `cannot read the signing key file: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`;
  }
  const text = data.toString("latin1").trim();
  if (text.length === MAVLINK_SIGNING_KEY_BYTES * 2 && /^[0-9a-fA-F]+$/.test(text)) return null;
  if (data.length === MAVLINK_SIGNING_KEY_BYTES) return null;
  return `the signing key file must hold ${MAVLINK_SIGNING_KEY_BYTES} bytes or ${MAVLINK_SIGNING_KEY_BYTES * 2} hexadecimal characters`;
}

export function resolveTls(env: SecurityEnv, file: SecurityFile): { enabled: boolean; certPath: string | null; keyPath: string | null; source: Source } {
  if (isSet(env.tlsCertPath) && isSet(env.tlsKeyPath)) {
    return { enabled: true, certPath: env.tlsCertPath, keyPath: env.tlsKeyPath, source: "env" };
  }
  const tls = file.tls;
  if (tls && tls.enabled === true && isSet(tls.certPath) && isSet(tls.keyPath)) {
    return { enabled: true, certPath: tls.certPath, keyPath: tls.keyPath, source: "config" };
  }
  return { enabled: false, certPath: tls?.certPath ?? null, keyPath: tls?.keyPath ?? null, source: tls ? "config" : "default" };
}

/** SHA-256 fingerprint of a PEM certificate file (the value a client pins), or null when it cannot be read. */
export function certFingerprint(certPath: string | null): string | null {
  if (!certPath) return null;
  try {
    return new crypto.X509Certificate(fs.readFileSync(certPath)).fingerprint256;
  } catch {
    return null;
  }
}

/** Why a certificate and key cannot be used together (null when they can). */
export function tlsFilesProblem(certPath: string, keyPath: string): string | null {
  let cert: Buffer;
  let key: Buffer;
  try {
    cert = fs.readFileSync(certPath);
  } catch (error) {
    return `cannot read the certificate file: ${(error as Error).message}`;
  }
  try {
    key = fs.readFileSync(keyPath);
  } catch (error) {
    return `cannot read the key file: ${(error as Error).message}`;
  }
  try {
    tls.createSecureContext({ cert, key });
  } catch (error) {
    return `the certificate and the key cannot be used together: ${(error as Error).message}`;
  }
  return null;
}

export class SecurityConfigError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Are the request limiters on? Yes, unless the environment says "off" (or false/0/no) or an administrator turned them off. */
export function resolveRateLimitsEnabled(env: string | undefined, file: SecurityFile): { value: boolean; source: Source } {
  if (isSet(env)) return { value: !["off", "false", "0", "no"].includes(env.trim().toLowerCase()), source: "env" };
  if (typeof file.rateLimits?.enabled === "boolean") return { value: file.rateLimits.enabled, source: "config" };
  return { value: true, source: "default" };
}

/** Is `value` a whole number inside the range of this limiter number? */
export function validRateLimitNumber(key: RateLimitKey, value: unknown): value is number {
  const bounds = RATE_LIMIT_BOUNDS[key];
  return typeof value === "number" && Number.isInteger(value) && value >= bounds.min && value <= bounds.max;
}

/**
 * One limiter number: the environment first (the window variables keep their old unit, milliseconds; the deployment may set any positive number, the
 * ranges bind what is saved from Server Admin), then the saved file, then the default.
 */
export function resolveRateLimitNumber(key: RateLimitKey, env: SecurityEnv, file: SecurityFile): { value: number; source: Source } {
  const raw = env.rateLimitNumbers?.[key];
  if (isSet(raw)) {
    const parsed = Number(raw.trim());
    const value = key.endsWith("WindowSeconds") ? parsed / 1000 : parsed;
    if (Number.isFinite(value) && value > 0 && value <= 2_147_483) return { value, source: "env" };
  }
  const saved = file.rateLimits?.[key];
  if (validRateLimitNumber(key, saved)) return { value: saved, source: "config" };
  return { value: RATE_LIMIT_BOUNDS[key].def, source: "default" };
}

export interface RateLimitSettings {
  enabled: boolean;
  loginMax: number;
  loginWindowMs: number;
  refreshMax: number;
  apiMax: number;
  sensitiveMax: number;
  apiWindowMs: number;
}

/** The limiter settings in force (the window in milliseconds, as express-rate-limit takes it). */
export function rateLimitSettings(env: SecurityEnv, file: SecurityFile): RateLimitSettings {
  const n = (key: RateLimitKey) => resolveRateLimitNumber(key, env, file).value;
  return {
    enabled: resolveRateLimitsEnabled(env.rateLimits, file).value,
    loginMax: n("loginMax"),
    loginWindowMs: n("loginWindowSeconds") * 1000,
    refreshMax: n("refreshMax"),
    apiMax: n("apiMax"),
    sensitiveMax: n("sensitiveMax"),
    apiWindowMs: n("apiWindowSeconds") * 1000,
  };
}

export interface SecuritySnapshot {
  aiAccess: { value: AiAccess; source: Source };
  infoAuth: { value: boolean; source: Source };
  tls: { enabled: boolean; source: Source; certPath: string | null; keyPath: string | null; fingerprint256: string | null; active: boolean; appliesOnRestart: boolean };
  ble: { mode: { value: BleMode; source: Source }; requireEncryption: { value: boolean; source: Source }; activeMode: BleMode; appliesOnRestart: boolean };
  mqtt: { mode: { value: MqttMode; source: Source }; url: string; prefix: string; username: string | null; commandUser: string | null; activeMode: MqttMode; appliesOnRestart: boolean; homeAssistant: { enabled: { value: boolean; source: Source }; discoveryPrefix: string } };
  voice: { includeHeardText: { value: boolean; source: Source }; minConfidence: { value: number; source: Source }; requireSignature: { value: boolean; source: Source } };
  robots: { allowEnable: { value: boolean; source: Source }; readOnly: { value: boolean; source: Source } };
  connections: { recordAddress: { value: boolean; source: Source } };
  production: { rdpLevel: { value: 0 | 1; source: Source }; requireSignedFlash: { value: boolean; source: Source }; requireAsymmetricSignature: { value: boolean; source: Source } };
  ingest: Record<IngestSwitchKey, { value: boolean; source: Source }> & { proposalKeysFile: { value: string; source: Source }; appliesOnRestart: boolean };
  health: { open: { value: boolean; source: Source } };
  ecosystemHealth: { enabled: { value: boolean; source: Source } };
  nodeHealth: { enabled: { value: boolean; source: Source } };
  twinRelay: { enabled: { value: boolean; source: Source } };
  infoTickets: { enabled: { value: boolean; source: Source } };
  deviceTokens: { enabled: { value: boolean; source: Source } };
  updateCheck: { enabled: { value: boolean; source: Source } };
  discovery: { advertiseAddress: { value: boolean; source: Source } };
  maintenance: { enabled: { value: boolean; source: Source }; requireReauth: { value: boolean }; requireTotp: { value: boolean }; reauthSeconds: { value: number } };
  atc: { resetEnabled: { value: boolean; source: Source } };
  /** `trustedKeysFile.configured` tells whether a list of trusted keys is set; where it is never leaves the server. */
  updateManifest: { flashEnabled: { value: boolean; source: Source }; trustedKeysFile: { configured: boolean } };
  /** `keyFile.configured` tells whether the key that signs the order is set; where it is never leaves the server. */
  operatorPin: { enabled: { value: boolean; source: Source }; keyFile: { configured: boolean } };
  detectionHef: { acceptLoadedReports: { value: boolean; source: Source } };
  /** How the sign-in tokens are signed; the overlap of a rotation is edited in the configuration file. */
  auth: { jwtAlgorithm: { value: JwtAlgorithm; source: Source }; acceptHs256: { value: boolean; source: Source }; keyOverlapSeconds: number; serviceIdentity: { enabled: { value: boolean; source: Source } } };
  /** The switch and the action of the dead-man of the presence of the operator; the times are edited in the configuration file. */
  presence: { enabled: { value: boolean; source: Source }; action: { value: PresenceActionValue; source: Source }; timeoutSeconds: number; slowFactor: number; recoverBeats: number; rampSeconds: number; leftImmediate: boolean };
  bridgeGateway: { enabled: { value: boolean; source: Source } };
  push: { enabled: { value: boolean; source: Source }; liveActivity: { enabled: { value: boolean; source: Source }; level: { value: LiveActivityLevel; source: Source }; maxLevel: LiveActivityLevel } };
  /** The switch, and what the configuration file says about the rest (read only here: the ranges are edited in the file). */
  trustedNetworks: { enabled: { value: boolean; source: Source }; outside: "operate" | "view"; outsideRequiresSecondFactor: boolean; localRanges: number; vpnRanges: number; invalidEntries: number };
  rul: { enabled: { value: boolean; source: Source } };
  safety: { publishGlobalStop: { value: boolean; source: Source }; latchGlobalStop: { value: boolean; source: Source }; framErase: { value: boolean; source: Source }; estopWatchMs: { value: number; source: Source }; globalStopSigning: GlobalStopSigningView };
  orchestrator: {
    /** Whether the orchestrator keeps asking this server to confirm a global stop (it reads this when it starts). On by default. */
    retryServer: { value: boolean; source: Source };
    /** Whether the deployment named the configuration file of the orchestrator; without it the option cannot be changed here. */
    editable: boolean;
    error?: string;
  };
  jobDispatcher: {
    stopRelay: { enabled: { value: boolean; source: Source }; robotMap: Record<string, number>; silentRobot: { value: SilentRobotValue; source: Source }; activeEnabled: boolean; appliesOnRestart: boolean };
    /** The execution of the assigned jobs: `enabled` switches it on (a dry run), `live` lets it move the robots. Both apply on the next start. */
    executor: { enabled: { value: boolean; source: Source }; live: { value: boolean; source: Source }; activeEnabled: boolean; activeLive: boolean; appliesOnRestart: boolean };
    replan: {
      allowUnconfirmed: { value: boolean; source: Source };
      stopAckTimeoutSeconds: { value: number; source: Source };
      /** Whether the deployment named the configuration file of the dispatcher; without it these two options cannot be changed here. */
      editable: boolean;
      /**
       * Whether the dispatcher has taken the file: "not_configured" (no address of the dispatcher, so it is asked nothing), "none" (nothing
       * written since this server started), "pending" (asked, no answer yet), "applied" or "failed" (it did not take it: its previous values
       * stay in force and it reads the file the next time it starts).
       */
      reload: "not_configured" | "none" | "pending" | "applied" | "failed";
      /** True while the dispatcher has not taken the file: the change then reaches it on its next start. */
      appliesOnDispatcherRestart: boolean;
    };
  };
  camera: { open: { value: boolean; source: Source }; credentialsViaEnv: { value: boolean; source: Source }; limitRecordings: { value: boolean; source: Source } } & Record<RecordingLimitKey, { value: number; source: Source; min: number; max: number }>;
  install: { newInstallTls: { value: boolean; source: Source } };
  websocket: { allowQueryToken: { value: boolean; source: Source }; limitPayload: { value: boolean; source: Source }; closeOnExpiry: { value: boolean; source: Source } };
  logging: { redactSecrets: { value: boolean; source: Source } };
  /** The request limiters per address: the switch and every number, each with where it comes from. A change reaches the limiters at once (their counters start again). */
  rateLimits: { enabled: { value: boolean; source: Source } } & Record<RateLimitKey, { value: number; source: Source; min: number; max: number }>;
  /** The switches of the machine bridges, each with its value, where it comes from, its default and whether turning it on asks for a confirmation. Off by default for everything that moves hardware. */
  bridges: BridgesSnapshot & { delivery: "gateway_on" | "gateway_off" };
  /** Whether the settings message of each bridge can be signed: where its key file is (never the key), its state, when a message was last signed and its counter. */
  bridgeSigning: Record<string, { keyFile: string; key: "present" | "missing" | "unusable"; lastSignedAt: string | null; seq: number }>;
  /** The signing key itself is never part of this; only where its file is. */
  mavlink: { signingKeyFile: { value: string; source: Source }; signingAllowUnsigned: { value: boolean; source: Source }; signing: boolean; appliesOnRestart: boolean };
}

/** The signed release of the global stop as an administrator sees it: never the key, nor the path of its file. */
export interface GlobalStopSigningView {
  value: boolean;
  source: Source;
  /** Whether a usable key stored through Server Admin is there. */
  keyStored: boolean;
  /** A key file named in the environment or in the security file decides: nothing can be changed from Server Admin. */
  external: boolean;
}

export interface SecurityConfigOptions {
  env: SecurityEnv;
  /** Where the key an administrator stores for the signed release of the global stop is kept (mode 600). Without it the switch is not offered. */
  managedStopKeyFile?: string;
  /** Called once the switches of the bridges are saved, so the gateway can announce them (src/bridgeGateway.ts). */
  afterBridgesWritten?: () => void;
  /** Writes the settings file that DETECTION-HEF re-reads (src/detectionHefSettings.ts); called once the value is saved. */
  writeDetectionHefSettings?: (acceptLoadedReports: boolean, settingsFile: string | undefined) => void;
  /** The state of the keys that sign the settings of the bridges (src/bridgeSettingsSigning.ts). */
  bridgeSigningStatus?: () => Record<string, { keyFile: string; key: "present" | "missing" | "unusable"; lastSignedAt: string | null; seq: number }>;
  load: () => SecurityFile;
  /** Writes the whole saved file (this class passes the stored object with its own fields merged in). */
  save: (file: SecurityFile) => void;
  /** Whether the listener that is running right now uses TLS. */
  tlsActive: boolean;
  /** The mode the Bluetooth service started with (it changes only on a restart). */
  bleActiveMode?: BleMode;
  /** The mode the MQTT bridge started with (it changes only on a restart). */
  mqttActiveMode?: MqttMode;
  /** Whether the delivery of the stop requests started with this server (it changes only on a restart). */
  jobStopRelayActive?: boolean;
  /** Whether the executor of the assigned jobs started with this server, and whether it started live (both change only on a restart). */
  jobExecutorActive?: boolean;
  jobExecutorLiveActive?: boolean;
  /** Asks the job dispatcher to read its configuration file again (called after the two replanning options were written). */
  afterReplanWritten?: () => void;
  /** What came of the last request to reload it. */
  dispatcherReload?: () => "not_configured" | "none" | "pending" | "applied" | "failed";
  log?: (message: string) => void;
}

export class SecurityConfig {
  private file: SecurityFile;
  /** The text of the file as it was last read: a change made by hand since then is read again before a change is merged over it. */
  private seen: string;
  /** A MAVLink signing option was saved since this server started: the bridge picks it up on its next start. */
  private mavlinkTouched = false;

  constructor(private options: SecurityConfigOptions) {
    this.file = options.load();
    this.seen = JSON.stringify(this.file);
  }

  /** The limiter settings in force right now (read by src/auth.ts on every request, so a change applies at once). */
  rateLimits(): RateLimitSettings {
    return rateLimitSettings(this.options.env, this.file);
  }

  aiAdminOnly(): boolean {
    return resolveAiAccess(this.options.env.aiAccess, this.file).value === "admin";
  }

  infoAuthRequired(): boolean {
    return resolveInfoAuth(this.options.env.infoAuth, this.file).value;
  }

  tls() {
    return resolveTls(this.options.env, this.file);
  }

  ble(): { mode: BleMode; requireEncryption: boolean; file: BleFile } {
    return {
      mode: resolveBleMode(this.options.env.bleGatt, this.file).value,
      requireEncryption: resolveBleEncryption(this.options.env.bleEncryption, this.file).value,
      file: this.file.ble ?? {},
    };
  }

  mqtt(): MqttSettings {
    return resolveMqttSettings(this.options.env.mqtt ?? {}, this.file);
  }

  /** Is the ingest switch on (environment first, then the file; off by default)? */
  ingestSwitch(key: IngestSwitchKey): boolean {
    return resolveIngestSwitch(key, this.options.env.ingest?.[key], this.file).value;
  }

  /**
   * The environment the ingest code reads: `base` with the switches and the keys file that an administrator saved put in where the
   * environment of the server does not already say (it always wins). `dataDir` is the data folder, where the keys file lives.
   */
  ingestEnv(base: Record<string, string | undefined>, dataDir: string): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = { ...base };
    for (const key of INGEST_SWITCH_KEYS) {
      const resolved = resolveIngestSwitch(key, this.options.env.ingest?.[key], this.file);
      if (resolved.source === "config") out[INGEST_SWITCH_VARIABLES[key]] = resolved.value ? "1" : "0";
    }
    const keys = resolveProposalKeysFile(this.options.env.ingest?.proposalKeysFile, this.file);
    if (keys.source === "config") out[PROPOSAL_KEYS_VARIABLE] = path.join(dataDir, keys.value);
    return out;
  }

  /** The feeds that read the broker (and the relay to the voice interface) start with the server: true when the saved switches differ from the ones it started with. */
  private ingestRestartPending(): boolean {
    const started = this.ingestStarted;
    if (!started) return false;
    return (["faultFeed", "anomalyFeed", "anomalyVoiceRelay"] as const).some((key) => this.ingestSwitch(key) !== started[key]);
  }

  /** The server tells which feeds it started with, so that the screen can say when a restart is needed. */
  noteIngestStarted(): void {
    this.ingestStarted = { faultFeed: this.ingestSwitch("faultFeed"), anomalyFeed: this.ingestSwitch("anomalyFeed"), anomalyVoiceRelay: this.ingestSwitch("anomalyVoiceRelay") };
  }

  private ingestStarted?: { faultFeed: boolean; anomalyFeed: boolean; anomalyVoiceRelay: boolean };

  /** The read-out protection level a production flash sets (0 = off unless an administrator chose 1). */
  productionRdpLevel(): 0 | 1 {
    return resolveProductionRdpLevel(this.options.env.productionRdpLevel, this.file).value;
  }

  /** Whether a firmware flash of a controller board is refused unless it is signed and names its board and bootloader (off unless an administrator turned it on). */
  productionRequireSignedFlash(): boolean {
    return resolveProductionRequireSignedFlash(this.options.env.productionRequireSignedFlash, this.file).value;
  }

  /** Whether a firmware flash is refused unless it carries the Ed25519 signature of its image (off unless an administrator turned it on). */
  productionRequireAsymmetricSignature(): boolean {
    return resolveProductionRequireAsymmetricSignature(this.options.env.productionRequireAsymmetricSignature, this.file).value;
  }

  /** Whether the history of connections may keep the address and user agent of a client (off unless an administrator turned it on). */
  connectionAddressRecorded(): boolean {
    return resolveConnectionRecordAddress(this.options.env.connectionRecordAddress, this.file).value;
  }

  /** Whether GET /health answers without a sign-in (off unless an administrator turned it on). */
  healthOpen(): boolean {
    return resolveHealthOpen(this.options.env.healthOpen, this.file).value;
  }

  /** Whether the gateway to the machine bridges answers (off unless an administrator turned it on). */
  bridgeGatewayEnabled(): boolean {
    return resolveBridgeGateway(this.options.env.bridgeGateway, this.file).value;
  }

  /** The trusted networks in force (the option is off unless an administrator turned it on). */
  trustedNetworks(): TrustedNetworksSettings {
    return resolveTrustedNetworks(resolveTrustedNetworksEnabled(this.options.env.trustedNetworks, this.file).value, this.file.trustedNetworks);
  }

  /** Whether the server sends push notifications (off unless an administrator turned it on). */
  /** Whether the Live Activities are sent (off unless an administrator turned them on, and push as well). */
  liveActivityEnabled(): boolean {
    return this.pushEnabled() && resolveLiveActivity(this.file).enabled.value;
  }

  /** The most the card of a robot may show on the lock screen. */
  liveActivityLevel(): LiveActivityLevel {
    return resolveLiveActivity(this.file).level.value;
  }

  pushEnabled(): boolean {
    return resolvePush(this.options.env.push, this.file).value;
  }

  /** Does this server present its identity to the services it calls (auth.serviceIdentity.enabled)? */
  serviceIdentityEnabled(): boolean {
    return resolveServiceIdentity(this.options.env.serviceIdentity, this.file).value;
  }

  /** What new sign-in tokens are signed with, and whether HS256 tokens are still accepted (HS256 unless an administrator chose EdDSA). */
  jwtPolicy(): { algorithm: JwtAlgorithm; acceptHs256: boolean } {
    return { algorithm: resolveJwtAlgorithm(this.options.env.jwtAlgorithm, this.file).value, acceptHs256: resolveJwtAcceptHs256(this.options.env.jwtAcceptHs256, this.file).value };
  }

  /** Seconds a retired signing key stays published and accepted. */
  keyOverlapSeconds(): number {
    return resolveKeyOverlapSeconds(this.file);
  }

  /** Whether GET /api/ecosystem/health answers (off unless an administrator turned it on). */
  infoTicketsEnabled(): boolean {
    return resolveInfoTickets(this.options.env.infoTickets, this.file).value;
  }

  /** Whether device tokens can be issued and used (off unless an administrator turned it on). */
  deviceTokensEnabled(): boolean {
    return resolveDeviceTokens(this.options.env.deviceTokens, this.file).value;
  }

  /** Whether the server looks up the newest published versions (off unless an administrator turned it on). */
  updateCheckEnabled(): boolean {
    return resolveUpdateCheck(this.options.env.updateCheck, this.file).value;
  }

  /** Whether the reset of the arm state of a tool changer answers (off unless an administrator turned it on). */
  atcResetEnabled(): boolean {
    return resolveAtcReset(this.options.env.atcReset, this.file).value;
  }

  /** Whether a firmware flash may be vouched for by a signed update manifest (off unless an administrator or the environment turned it on). */
  manifestFlashEnabled(): boolean {
    return resolveManifestFlash(this.options.env.manifestFlash, this.file).value;
  }

  /** The file with the trusted keys of the update manifests, as the configuration file holds it (read from the file only). */
  manifestTrustedKeysFile(): string | undefined {
    return this.file.updateManifest?.trustedKeysFile;
  }

  /** Whether the order that resets the operator PIN of the display is offered (off unless an administrator or the environment turned it on). */
  operatorPinEnabled(): boolean {
    return resolveOperatorPin(this.options.env.operatorPin, this.file).value;
  }

  /** The block of the order that resets the operator PIN, as the configuration file holds it (the key file and the folder are read from the file only). */
  operatorPinFile(): OperatorPinFile | undefined {
    return this.file.operatorPin;
  }

  /** Whether the maintenance routes answer (off unless an administrator turned it on). */
  maintenanceEnabled(): boolean {
    return resolveMaintenance(this.options.env.maintenance, this.file).value;
  }

  /** Whether GET /api/hydra-info lists the addresses of this server (off unless an administrator turned it on). */
  advertiseAddressEnabled(): boolean {
    return resolveAdvertiseAddress(this.options.env.advertiseAddress, this.file).value;
  }

  /** Whether the dead-man of the presence of the operator is on (off unless an administrator turned it on). */
  presenceEnabled(): boolean {
    return resolvePresence(this.options.env.presence, this.file).value;
  }

  /** What a lost heartbeat does to the robots of the operator (slow down unless an administrator chose another action). */
  presenceAction(): PresenceActionValue {
    return resolvePresenceAction(this.options.env.presenceAction, this.file).value;
  }

  /** Whether GET /api/ecosystem/node-health answers (off unless an administrator turned it on). */
  nodeHealthEnabled(): boolean {
    return resolveNodeHealth(this.options.env.nodeHealth, this.file).value;
  }

  /** Whether GET /api/ecosystem/health answers (off unless an administrator turned it on). */
  ecosystemHealthEnabled(): boolean {
    return resolveEcosystemHealth(this.options.env.ecosystemHealth, this.file).value;
  }

  /** Whether the relay of the live state of the twin accepts panels (off unless an administrator turned it on). */
  twinRelayEnabled(): boolean {
    return resolveTwinRelay(this.options.env.twinRelay, this.file).value;
  }

  /** Whether an operator may use the remaining-useful-life relay (off unless an administrator turned it on). */
  rulEnabled(): boolean {
    return resolveRul(this.options.env.rul, this.file).value;
  }

  /** Whether the camera pictures answer without a ticket (off unless an administrator opened them). */
  cameraOpen(): boolean {
    return resolveCameraOpen(this.options.env.cameraAuth, this.file).value;
  }

  /** Whether the password of an IP camera goes to its process through the environment (on unless an administrator turned it off). */
  /** The limits of a camera recording: the switch, and the values of Server Admin or their defaults (10 minutes, 500 MB, 5 GB). */
  cameraRecordingLimits(): { enabled: boolean; maxSeconds: number; maxBytes: number; quotaBytes: number } {
    const camera = this.file.camera;
    return {
      enabled: resolveCameraLimitRecordings(this.options.env.cameraLimitRecordings, this.file).value,
      maxSeconds: this.recordingLimitNumber("recordingMaxSeconds").value,
      maxBytes: this.recordingLimitNumber("recordingMaxBytes").value,
      quotaBytes: this.recordingLimitNumber("recordingQuotaBytes").value,
    };
  }

  /** One number of a recording: the saved value when it is inside its bounds, else the default. */
  private recordingLimitNumber(key: RecordingLimitKey): { value: number; source: Source; min: number; max: number } {
    const bounds = RECORDING_LIMIT_BOUNDS[key];
    const saved = this.file.camera?.[key];
    const valid = typeof saved === "number" && Number.isSafeInteger(saved) && saved >= bounds.min && saved <= bounds.max;
    return { value: valid ? saved : bounds.def, source: valid ? "config" : "default", min: bounds.min, max: bounds.max };
  }

  cameraCredentialsViaEnv(): boolean {
    return resolveCameraCredentialsViaEnv(this.options.env.cameraCredentialsViaEnv, this.file).value;
  }

  /** Whether /ws?token= is accepted (off unless an administrator allowed it). */
  wsLimitPayloadEnabled(): boolean {
    return resolveWsLimitPayload(this.options.env.wsLimitPayload, this.file).value;
  }

  wsCloseOnExpiryEnabled(): boolean {
    return resolveWsCloseOnExpiry(this.options.env.wsCloseOnExpiry, this.file).value;
  }

  wsQueryTokenAllowed(): boolean {
    return resolveWsQueryToken(this.options.env.wsQueryToken, this.file).value;
  }

  /** Whether secrets are blanked out of the log (on unless an administrator turned it off). */
  logRedactionOn(): boolean {
    return resolveLogRedaction(this.options.env.logRedaction, this.file).value;
  }

  /** Whether a confirmed spoken request must be signed (off unless an administrator turned it on). */
  voiceSignatureRequired(): boolean {
    return resolveVoiceRequireSignature(this.options.env.voiceRequireSignature, this.file).value;
  }

  /** The map of robots of the delivery of the stop requests (read at every pass of the relay, so a change needs no restart). */
  jobStopRobotMap(): Record<string, number> {
    return { ...(this.file.jobDispatcher?.stopRelay?.robotMap ?? {}) };
  }

  private orchestratorSnapshot(): SecuritySnapshot["orchestrator"] {
    const configFile = resolveOrchestratorConfigFile(this.options.env.orchestratorConfig, this.file);
    const saved = this.file.orchestrator?.retryServer;
    const kept: { value: boolean; source: Source } = typeof saved === "boolean" ? { value: saved, source: "config" } : { value: true, source: "default" };
    if (configFile === "") return { retryServer: kept, editable: false };
    try {
      // the file is what the orchestrator reads, so it wins over what was saved here
      const value = readRetryServer(configFile);
      return { retryServer: { value, source: value && saved === undefined ? "default" : "config" }, editable: true };
    } catch (error) {
      return { retryServer: kept, editable: false, error: error instanceof Error ? error.message : "the configuration file of the orchestrator cannot be read" };
    }
  }

  private jobDispatcherSnapshot(): SecuritySnapshot["jobDispatcher"] {
    const relay = resolveJobStopRelay(this.options.env.jobStopRelay, this.file);
    const executor = resolveJobExecutor(this.options.env.jobExecutor, this.file);
    const executorLive = resolveJobExecutorLive(this.options.env.jobExecutorLive, this.file);
    const executorActive = this.options.jobExecutorActive ?? false;
    const executorLiveActive = this.options.jobExecutorLiveActive ?? false;
    const configFile = resolveDispatcherConfigFile(this.options.env.jobDispatcherConfig, this.file);
    let allow = this.file.jobDispatcher?.replan?.allowUnconfirmed;
    let timeout = this.file.jobDispatcher?.replan?.stopAckTimeoutSeconds;
    if (configFile !== "") {
      try {
        const current = readReplanOptions(configFile);
        allow = current.allowUnconfirmed;
        timeout = current.stopAckTimeoutSeconds;
      } catch {
        // an unreadable file shows what this server last saved, and a write is refused until the file is fixed
      }
    }
    const stored = typeof allow === "boolean" || validTimeout(timeout);
    return {
      stopRelay: {
        enabled: relay,
        robotMap: this.jobStopRobotMap(),
        silentRobot: resolveSilentRobot(this.file),
        activeEnabled: this.options.jobStopRelayActive ?? false,
        appliesOnRestart: relay.value !== (this.options.jobStopRelayActive ?? false),
      },
      executor: {
        enabled: executor,
        live: executorLive,
        activeEnabled: executorActive,
        activeLive: executorLiveActive,
        appliesOnRestart: executor.value !== executorActive || (executor.value && executorLive.value !== executorLiveActive),
      },
      replan: {
        allowUnconfirmed: { value: allow === true, source: stored ? "config" : "default" },
        stopAckTimeoutSeconds: { value: validTimeout(timeout) ? timeout : DEFAULT_STOP_ACK_TIMEOUT_SECONDS, source: stored ? "config" : "default" },
        editable: configFile !== "",
        reload: this.options.dispatcherReload?.() ?? "not_configured",
        appliesOnDispatcherRestart: (this.options.dispatcherReload?.() ?? "not_configured") !== "applied",
      },
    };
  }

  /** Whether a global stop is also announced on the MQTT bridge (off unless an administrator turned it on). */
  globalStopPublished(): boolean {
    return resolveSafetyPublishStop(this.options.env.safetyPublishStop, this.file).value;
  }

  /** The file of the key that signs the announcement of the global stop, or undefined (unsigned). The environment wins over the file. */
  globalStopKeyFile(): string | undefined {
    return this.externalStopKeyFile() ?? (this.file.safety?.signGlobalStop === true ? this.options.managedStopKeyFile : undefined);
  }

  private externalStopKeyFile(): string | undefined {
    const chosen = this.options.env.globalStopKeyFile?.trim() || this.file.safety?.globalStopKeyFile;
    return typeof chosen === "string" && chosen.trim() ? chosen.trim() : undefined;
  }

  private globalStopSigningView(): GlobalStopSigningView {
    const external = this.externalStopKeyFile() !== undefined;
    const managed = this.options.managedStopKeyFile;
    const source: Source = this.options.env.globalStopKeyFile?.trim() ? "env" : external || typeof this.file.safety?.signGlobalStop === "boolean" ? "config" : "default";
    return { value: this.globalStopKeyFile() !== undefined, source, keyStored: managed !== undefined && globalStopKeyUsable(managed), external };
  }

  /** Whether motion commands are refused while the global stop is on (on unless the environment or an administrator turned it off). */
  globalStopLatched(): boolean {
    return resolveSafetyLatchStop(this.options.env.safetyLatchStop, this.file).value;
  }

  /** Whether the erase and the self-test of the F-RAM of the brain are offered (off unless an administrator turned it on). */
  framEraseEnabled(): boolean {
    return resolveFramErase(this.options.env.framErase, this.file).value;
  }

  /** The interval in milliseconds of the watch of the physical emergency stop (0: off). */
  estopWatchMs(): number {
    return resolveEstopWatchMs(this.options.env.estopWatch, this.file).value;
  }

  /** Whether the server is in read-only mode (off unless the environment or an administrator turned it on); read on every request. */
  readOnlyOn(): boolean {
    return resolveReadOnly(this.options.env.readOnly, this.file).value;
  }

  /** Whether the `enable` command may bring a disabled robot back (off unless an administrator turned it on). */
  robotEnableAllowed(): boolean {
    return resolveRobotAllowEnable(this.options.env.robotAllowEnable, this.file).value;
  }

  /** What the voice relay sends the voice service with every turn. */
  voiceOptions(): { includeHeardText: boolean; minConfidence: number } {
    return {
      includeHeardText: resolveVoiceHeardText(this.options.env.voiceHeardText, this.file).value,
      minConfidence: resolveVoiceMinConfidence(this.options.env.voiceMinConfidence, this.file).value,
    };
  }

  snapshot(): SecuritySnapshot {
    const tls = this.tls();
    return {
      aiAccess: resolveAiAccess(this.options.env.aiAccess, this.file),
      infoAuth: resolveInfoAuth(this.options.env.infoAuth, this.file),
      tls: {
        enabled: tls.enabled,
        source: tls.source,
        certPath: tls.certPath,
        keyPath: tls.keyPath,
        fingerprint256: tls.enabled ? certFingerprint(tls.certPath) : null,
        active: this.options.tlsActive,
        appliesOnRestart: tls.enabled !== this.options.tlsActive,
      },
      ble: {
        mode: resolveBleMode(this.options.env.bleGatt, this.file),
        requireEncryption: resolveBleEncryption(this.options.env.bleEncryption, this.file),
        activeMode: this.options.bleActiveMode ?? "off",
        appliesOnRestart: resolveBleMode(this.options.env.bleGatt, this.file).value !== (this.options.bleActiveMode ?? "off"),
      },
      robots: { allowEnable: resolveRobotAllowEnable(this.options.env.robotAllowEnable, this.file), readOnly: resolveReadOnly(this.options.env.readOnly, this.file) },
      connections: { recordAddress: resolveConnectionRecordAddress(this.options.env.connectionRecordAddress, this.file) },
      production: { rdpLevel: resolveProductionRdpLevel(this.options.env.productionRdpLevel, this.file), requireSignedFlash: resolveProductionRequireSignedFlash(this.options.env.productionRequireSignedFlash, this.file), requireAsymmetricSignature: resolveProductionRequireAsymmetricSignature(this.options.env.productionRequireAsymmetricSignature, this.file) },
      ingest: {
        ...(Object.fromEntries(INGEST_SWITCH_KEYS.map((key) => [key, resolveIngestSwitch(key, this.options.env.ingest?.[key], this.file)])) as Record<IngestSwitchKey, { value: boolean; source: Source }>),
        proposalKeysFile: resolveProposalKeysFile(this.options.env.ingest?.proposalKeysFile, this.file),
        // the two feeds that read the broker and the relay to the voice interface start with the server
        appliesOnRestart: this.ingestRestartPending(),
      },
      health: { open: resolveHealthOpen(this.options.env.healthOpen, this.file) },
      ecosystemHealth: { enabled: resolveEcosystemHealth(this.options.env.ecosystemHealth, this.file) },
      nodeHealth: { enabled: resolveNodeHealth(this.options.env.nodeHealth, this.file) },
      twinRelay: { enabled: resolveTwinRelay(this.options.env.twinRelay, this.file) },
      infoTickets: { enabled: resolveInfoTickets(this.options.env.infoTickets, this.file) },
      deviceTokens: { enabled: resolveDeviceTokens(this.options.env.deviceTokens, this.file) },
      updateCheck: { enabled: resolveUpdateCheck(this.options.env.updateCheck, this.file) },
      discovery: { advertiseAddress: resolveAdvertiseAddress(this.options.env.advertiseAddress, this.file) },
      maintenance: {
        enabled: resolveMaintenance(this.options.env.maintenance, this.file),
        requireReauth: { value: updateGuardSettings(this.file.maintenance).requireReauth },
        requireTotp: { value: updateGuardSettings(this.file.maintenance).requireTotp },
        reauthSeconds: { value: updateGuardSettings(this.file.maintenance).seconds },
      },
      atc: { resetEnabled: resolveAtcReset(this.options.env.atcReset, this.file) },
      updateManifest: {
        flashEnabled: resolveManifestFlash(this.options.env.manifestFlash, this.file),
        trustedKeysFile: { configured: typeof this.file.updateManifest?.trustedKeysFile === "string" && this.file.updateManifest.trustedKeysFile.trim() !== "" },
      },
      operatorPin: {
        enabled: resolveOperatorPin(this.options.env.operatorPin, this.file),
        keyFile: { configured: typeof this.file.operatorPin?.keyFile === "string" && this.file.operatorPin.keyFile.trim() !== "" },
      },
      detectionHef: { acceptLoadedReports: resolveDetectionHefReports(this.file) },
      auth: { jwtAlgorithm: resolveJwtAlgorithm(this.options.env.jwtAlgorithm, this.file), acceptHs256: resolveJwtAcceptHs256(this.options.env.jwtAcceptHs256, this.file), keyOverlapSeconds: resolveKeyOverlapSeconds(this.file), serviceIdentity: { enabled: resolveServiceIdentity(this.options.env.serviceIdentity, this.file) } },
      presence: (() => {
        const p = presenceTimes(this.file.presence);
        return { enabled: resolvePresence(this.options.env.presence, this.file), action: resolvePresenceAction(this.options.env.presenceAction, this.file), ...p };
      })(),
      bridgeGateway: { enabled: resolveBridgeGateway(this.options.env.bridgeGateway, this.file) },
      push: { enabled: resolvePush(this.options.env.push, this.file), liveActivity: { ...resolveLiveActivity(this.file), maxLevel: MAX_LIVE_ACTIVITY_LEVEL } },
      trustedNetworks: (() => {
        const settings = this.trustedNetworks();
        return {
          enabled: resolveTrustedNetworksEnabled(this.options.env.trustedNetworks, this.file),
          outside: settings.outside,
          outsideRequiresSecondFactor: settings.outsideRequiresSecondFactor,
          localRanges: settings.local.length,
          vpnRanges: settings.vpn.length,
          invalidEntries: settings.invalid.length,
        };
      })(),
      rul: { enabled: resolveRul(this.options.env.rul, this.file) },
      safety: {
        publishGlobalStop: resolveSafetyPublishStop(this.options.env.safetyPublishStop, this.file),
        latchGlobalStop: resolveSafetyLatchStop(this.options.env.safetyLatchStop, this.file),
        framErase: resolveFramErase(this.options.env.framErase, this.file),
        estopWatchMs: resolveEstopWatchMs(this.options.env.estopWatch, this.file),
        globalStopSigning: this.globalStopSigningView(),
      },
      orchestrator: this.orchestratorSnapshot(),
      jobDispatcher: this.jobDispatcherSnapshot(),
      camera: { open: resolveCameraOpen(this.options.env.cameraAuth, this.file), credentialsViaEnv: resolveCameraCredentialsViaEnv(this.options.env.cameraCredentialsViaEnv, this.file), limitRecordings: resolveCameraLimitRecordings(this.options.env.cameraLimitRecordings, this.file), recordingMaxSeconds: this.recordingLimitNumber("recordingMaxSeconds"), recordingMaxBytes: this.recordingLimitNumber("recordingMaxBytes"), recordingQuotaBytes: this.recordingLimitNumber("recordingQuotaBytes") },
      install: { newInstallTls: resolveNewInstallTls(this.options.env.newInstallTls, this.file) },
      websocket: {
        allowQueryToken: resolveWsQueryToken(this.options.env.wsQueryToken, this.file),
        limitPayload: resolveWsLimitPayload(this.options.env.wsLimitPayload, this.file),
        closeOnExpiry: resolveWsCloseOnExpiry(this.options.env.wsCloseOnExpiry, this.file),
      },
      logging: { redactSecrets: resolveLogRedaction(this.options.env.logRedaction, this.file) },
      bridges: { ...resolveBridgeSettings(this.file.bridges), delivery: resolveBridgeGateway(this.options.env.bridgeGateway, this.file).value ? "gateway_on" : "gateway_off" },
      bridgeSigning: this.options.bridgeSigningStatus?.() ?? {},
      rateLimits: {
        enabled: resolveRateLimitsEnabled(this.options.env.rateLimits, this.file),
        ...(Object.fromEntries(RATE_LIMIT_KEYS.map((key) => [key, { ...resolveRateLimitNumber(key, this.options.env, this.file), min: RATE_LIMIT_BOUNDS[key].min, max: RATE_LIMIT_BOUNDS[key].max }])) as Record<RateLimitKey, { value: number; source: Source; min: number; max: number }>),
      },
      voice: {
        includeHeardText: resolveVoiceHeardText(this.options.env.voiceHeardText, this.file),
        minConfidence: resolveVoiceMinConfidence(this.options.env.voiceMinConfidence, this.file),
        requireSignature: resolveVoiceRequireSignature(this.options.env.voiceRequireSignature, this.file),
      },
      mavlink: (() => {
        const keyFile = resolveMavlinkKeyFile(this.options.env.mavlinkKeyFile, this.file);
        return {
          signingKeyFile: keyFile,
          signingAllowUnsigned: resolveMavlinkAllowUnsigned(this.options.env.mavlinkAllowUnsigned, this.file),
          signing: keyFile.value !== "",
          // the bridge reads the file once, when it starts
          appliesOnRestart: this.mavlinkTouched,
        };
      })(),
      mqtt: (() => {
        const settings = this.mqtt();
        return {
          mode: { value: settings.mode, source: settings.modeSource },
          url: redactMqttUrl(settings.url),
          prefix: settings.prefix,
          username: settings.username ?? null,
          commandUser: settings.commandUser ?? null,
          activeMode: this.options.mqttActiveMode ?? "off",
          appliesOnRestart: settings.mode !== (this.options.mqttActiveMode ?? "off"),
          homeAssistant: { enabled: { value: settings.homeAssistant, source: settings.homeAssistantSource }, discoveryPrefix: settings.discoveryPrefix },
        };
      })(),
    };
  }

  /** Applies a change asked for by an administrator; returns the new state and the warnings to show. */
  update(patch: any, actor: string): { snapshot: SecuritySnapshot; warnings: string[]; appliesOnRestart: boolean } {
    const warnings: string[] = [];
    const onDisk = this.options.load();
    if (JSON.stringify(onDisk) !== this.seen) this.file = onDisk;
    // The files of other programs are written only once the whole request has been accepted.
    const externalWrites: (() => void)[] = [];
    const next: SecurityFile = { ...this.file, tls: this.file.tls ? { ...this.file.tls } : undefined, ble: this.file.ble ? { ...this.file.ble } : undefined, mqtt: this.file.mqtt ? { ...this.file.mqtt } : undefined, voice: this.file.voice ? { ...this.file.voice } : undefined, mavlink: this.file.mavlink ? { ...this.file.mavlink } : undefined, robots: this.file.robots ? { ...this.file.robots } : undefined, connections: this.file.connections ? { ...this.file.connections } : undefined, ingest: this.file.ingest ? { ...this.file.ingest } : undefined, health: this.file.health ? { ...this.file.health } : undefined, ecosystemHealth: this.file.ecosystemHealth ? { ...this.file.ecosystemHealth } : undefined, nodeHealth: this.file.nodeHealth ? { ...this.file.nodeHealth } : undefined, twinRelay: this.file.twinRelay ? { ...this.file.twinRelay } : undefined, infoTickets: this.file.infoTickets ? { ...this.file.infoTickets } : undefined, deviceTokens: this.file.deviceTokens ? { ...this.file.deviceTokens } : undefined, updateCheck: this.file.updateCheck ? { ...this.file.updateCheck } : undefined, discovery: this.file.discovery ? { ...this.file.discovery } : undefined, maintenance: this.file.maintenance ? { ...this.file.maintenance } : undefined, atc: this.file.atc ? { ...this.file.atc } : undefined, detectionHef: this.file.detectionHef ? { ...this.file.detectionHef } : undefined, presence: this.file.presence ? { ...this.file.presence } : undefined, bridgeGateway: this.file.bridgeGateway ? { ...this.file.bridgeGateway } : undefined, push: this.file.push ? { ...this.file.push } : undefined, trustedNetworks: this.file.trustedNetworks ? { ...this.file.trustedNetworks } : undefined, rul: this.file.rul ? { ...this.file.rul } : undefined, safety: this.file.safety ? { ...this.file.safety } : undefined, jobDispatcher: this.file.jobDispatcher ? { ...this.file.jobDispatcher } : undefined, orchestrator: this.file.orchestrator ? { ...this.file.orchestrator } : undefined };
    let appliesOnRestart = false;
    const log = this.options.log ?? (() => undefined);
    const lockedBy = (name: string) => new SecurityConfigError(409, `${name} is set in the environment of this server; remove it there to change it here`);

    if (patch.aiAccess !== undefined) {
      if (patch.aiAccess !== "open" && patch.aiAccess !== "admin") throw new SecurityConfigError(400, 'aiAccess must be "open" or "admin"');
      if (resolveAiAccess(this.options.env.aiAccess, this.file).source === "env") throw lockedBy("HYDRA_UMC_AI_ACCESS");
      next.aiAccess = patch.aiAccess;
    }
    if (patch.infoAuth !== undefined) {
      if (typeof patch.infoAuth !== "boolean") throw new SecurityConfigError(400, "infoAuth must be true or false");
      if (resolveInfoAuth(this.options.env.infoAuth, this.file).source === "env") throw lockedBy("HYDRA_UMC_INFO_AUTH");
      next.infoAuth = patch.infoAuth;
      if (!patch.infoAuth) {
        warnings.push("info_auth_off");
      }
    }
    if (patch.tls !== undefined) {
      const tlsPatch = patch.tls;
      if (typeof tlsPatch !== "object" || tlsPatch === null || Array.isArray(tlsPatch)) throw new SecurityConfigError(400, "tls must be an object");
      if (this.tls().source === "env") throw lockedBy("TLS_CERT_PATH and TLS_KEY_PATH");
      const merged: TlsFile = { ...(next.tls ?? {}) };
      for (const field of ["certPath", "keyPath"] as const) {
        if (tlsPatch[field] !== undefined) {
          if (typeof tlsPatch[field] !== "string") throw new SecurityConfigError(400, `tls.${field} must be a text`);
          merged[field] = tlsPatch[field].trim();
        }
      }
      if (tlsPatch.enabled !== undefined) {
        if (typeof tlsPatch.enabled !== "boolean") throw new SecurityConfigError(400, "tls.enabled must be true or false");
        merged.enabled = tlsPatch.enabled;
      }
      if (merged.enabled === true) {
        if (!isSet(merged.certPath) || !isSet(merged.keyPath)) throw new SecurityConfigError(400, "tls needs both certPath and keyPath to be enabled");
        const problem = tlsFilesProblem(merged.certPath, merged.keyPath);
        if (problem) throw new SecurityConfigError(400, problem);
      }
      next.tls = merged;
      appliesOnRestart = true;
    }

    if (patch.ble !== undefined) {
      const blePatch = patch.ble;
      if (typeof blePatch !== "object" || blePatch === null || Array.isArray(blePatch)) throw new SecurityConfigError(400, "ble must be an object");
      const merged: BleFile = { ...(next.ble ?? {}) };
      if (blePatch.mode !== undefined) {
        if (!(BLE_MODES as readonly unknown[]).includes(blePatch.mode)) throw new SecurityConfigError(400, 'ble.mode must be "off", "state" or "commands"');
        if (resolveBleMode(this.options.env.bleGatt, this.file).source === "env") throw lockedBy("HYDRA_UMC_BLE_GATT");
        merged.mode = blePatch.mode;
      }
      if (blePatch.requireEncryption !== undefined) {
        if (typeof blePatch.requireEncryption !== "boolean") throw new SecurityConfigError(400, "ble.requireEncryption must be true or false");
        if (resolveBleEncryption(this.options.env.bleEncryption, this.file).source === "env") throw lockedBy("HYDRA_UMC_BLE_ENCRYPTION");
        merged.requireEncryption = blePatch.requireEncryption;
      }
      next.ble = merged;
      appliesOnRestart = true;
      const mode = resolveBleMode(this.options.env.bleGatt, { ble: merged }).value;
      const encrypted = resolveBleEncryption(this.options.env.bleEncryption, { ble: merged }).value;
      if (mode === "commands" && !encrypted) warnings.push("ble_commands_unencrypted");
    }

    if (patch.mqtt !== undefined) {
      const mqttPatch = patch.mqtt;
      if (typeof mqttPatch !== "object" || mqttPatch === null || Array.isArray(mqttPatch)) throw new SecurityConfigError(400, "mqtt must be an object");
      const merged: MqttFile = { ...(next.mqtt ?? {}) };
      const envOf = this.options.env.mqtt ?? {};
      if (mqttPatch.mode !== undefined) {
        if (!(MQTT_MODES as readonly unknown[]).includes(mqttPatch.mode)) throw new SecurityConfigError(400, 'mqtt.mode must be "off", "state" or "commands"');
        if (resolveMqttMode(envOf.mode, this.file).source === "env") throw lockedBy("HYDRA_UMC_MQTT_BRIDGE");
        merged.mode = mqttPatch.mode;
      }
      if (mqttPatch.url !== undefined) {
        const url = validMqttUrl(mqttPatch.url);
        if (!url) throw new SecurityConfigError(400, "mqtt.url must be an mqtt://, mqtts://, ws:// or wss:// address");
        if (isSet(envOf.url)) throw lockedBy("HYDRA_UMC_MQTT_URL");
        merged.url = url;
      }
      if (mqttPatch.prefix !== undefined) {
        const prefix = validMqttPrefix(mqttPatch.prefix);
        if (!prefix) throw new SecurityConfigError(400, "mqtt.prefix must be topic levels of letters, digits, . _ - separated by /");
        if (isSet(envOf.prefix)) throw lockedBy("HYDRA_UMC_MQTT_PREFIX");
        merged.prefix = prefix;
      }
      for (const field of ["username", "commandUser"] as const) {
        if (mqttPatch[field] !== undefined) {
          if (typeof mqttPatch[field] !== "string" || mqttPatch[field].length > 128 || /[ -]/.test(mqttPatch[field])) throw new SecurityConfigError(400, `mqtt.${field} must be a short text`);
          merged[field] = mqttPatch[field].trim();
        }
      }
      if (mqttPatch.homeAssistant !== undefined) {
        const haPatch = mqttPatch.homeAssistant;
        if (typeof haPatch !== "object" || haPatch === null || Array.isArray(haPatch)) throw new SecurityConfigError(400, "mqtt.homeAssistant must be an object");
        const mergedHa: NonNullable<MqttFile["homeAssistant"]> = { ...(merged.homeAssistant ?? {}) };
        if (haPatch.enabled !== undefined) {
          if (typeof haPatch.enabled !== "boolean") throw new SecurityConfigError(400, "mqtt.homeAssistant.enabled must be true or false");
          if (resolveMqttSettings(envOf, { mqtt: merged }).homeAssistantSource === "env") throw lockedBy("HYDRA_UMC_MQTT_HOME_ASSISTANT");
          mergedHa.enabled = haPatch.enabled;
          if (haPatch.enabled === true) warnings.push("mqtt_home_assistant_on");
        }
        if (haPatch.discoveryPrefix !== undefined) {
          const dp = validMqttPrefix(haPatch.discoveryPrefix);
          if (!dp) throw new SecurityConfigError(400, "mqtt.homeAssistant.discoveryPrefix must be topic levels of letters, digits, . _ - separated by /");
          mergedHa.discoveryPrefix = dp;
        }
        merged.homeAssistant = mergedHa;
      }
      next.mqtt = merged;
      appliesOnRestart = true;
      const resolved = resolveMqttSettings(envOf, { mqtt: merged });
      if (resolved.mode === "commands") {
        if (!resolved.commandUser) throw new SecurityConfigError(400, "mqtt commands need an account to carry them out (mqtt.commandUser, and its password in HYDRA_UMC_MQTT_COMMAND_PASSWORD or HYDRA_UMC_MQTT_COMMAND_PASSWORD_FILE)");
        warnings.push("mqtt_commands_on");
      }
    }

    if (patch.voice !== undefined) {
      const voicePatch = patch.voice;
      if (typeof voicePatch !== "object" || voicePatch === null || Array.isArray(voicePatch)) throw new SecurityConfigError(400, "voice must be an object");
      const merged: VoiceFile = { ...(next.voice ?? {}) };
      if (voicePatch.includeHeardText !== undefined) {
        if (typeof voicePatch.includeHeardText !== "boolean") throw new SecurityConfigError(400, "voice.includeHeardText must be true or false");
        if (resolveVoiceHeardText(this.options.env.voiceHeardText, this.file).source === "env") throw lockedBy("HYDRA_UMC_VOICE_UI_INCLUDE_HEARD_TEXT");
        merged.includeHeardText = voicePatch.includeHeardText;
      }
      if (voicePatch.minConfidence !== undefined) {
        if (!validConfidence(voicePatch.minConfidence)) throw new SecurityConfigError(400, "voice.minConfidence must be a number from 0 to 1");
        if (resolveVoiceMinConfidence(this.options.env.voiceMinConfidence, this.file).source === "env") throw lockedBy("HYDRA_UMC_VOICE_UI_MIN_CONFIDENCE");
        merged.minConfidence = voicePatch.minConfidence;
      }
      if (voicePatch.requireSignature !== undefined) {
        if (typeof voicePatch.requireSignature !== "boolean") throw new SecurityConfigError(400, "voice.requireSignature must be true or false");
        if (resolveVoiceRequireSignature(this.options.env.voiceRequireSignature, this.file).source === "env") throw lockedBy("HYDRA_UMC_VOICE_CONFIRM_REQUIRE_SIGNATURE");
        merged.requireSignature = voicePatch.requireSignature;
      }
      next.voice = merged;
      if (voicePatch.includeHeardText === true) warnings.push("voice_heard_text_on");
      if (voicePatch.minConfidence === 0) warnings.push("voice_confidence_off");
    }

    if (patch.robots !== undefined) {
      const robotsPatch = patch.robots;
      if (typeof robotsPatch !== "object" || robotsPatch === null || Array.isArray(robotsPatch)) throw new SecurityConfigError(400, "robots must be an object");
      const merged: RobotsFile = { ...(next.robots ?? {}) };
      if (robotsPatch.allowEnable !== undefined) {
        if (typeof robotsPatch.allowEnable !== "boolean") throw new SecurityConfigError(400, "robots.allowEnable must be true or false");
        if (resolveRobotAllowEnable(this.options.env.robotAllowEnable, this.file).source === "env") throw lockedBy("HYDRA_UMC_ROBOT_ALLOW_ENABLE");
        merged.allowEnable = robotsPatch.allowEnable;
      }
      if (robotsPatch.readOnly !== undefined) {
        if (typeof robotsPatch.readOnly !== "boolean") throw new SecurityConfigError(400, "robots.readOnly must be true or false");
        if (resolveReadOnly(this.options.env.readOnly, this.file).source === "env") throw lockedBy("HYDRA_UMC_READ_ONLY");
        merged.readOnly = robotsPatch.readOnly;
      }
      next.robots = merged;
      if (robotsPatch.allowEnable === true) warnings.push("robot_enable_allowed");
      if (robotsPatch.readOnly === true) warnings.push("server_read_only_on");
    }

    if (patch.production !== undefined) {
      const productionPatch = patch.production;
      if (typeof productionPatch !== "object" || productionPatch === null || Array.isArray(productionPatch)) throw new SecurityConfigError(400, "production must be an object");
      const merged: ProductionFile = { ...(next.production ?? {}) };
      if (productionPatch.rdpLevel !== undefined) {
        if (productionPatch.rdpLevel !== 0 && productionPatch.rdpLevel !== 1) throw new SecurityConfigError(400, "production.rdpLevel must be 0 (off) or 1; level 2 is permanent and is not offered");
        if (this.options.env.productionRdpLevel !== undefined && resolveProductionRdpLevel(this.options.env.productionRdpLevel, this.file).source === "env") throw lockedBy("HYDRA_UMC_PRODUCTION_RDP_LEVEL");
        merged.rdpLevel = productionPatch.rdpLevel;
      }
      if (productionPatch.requireSignedFlash !== undefined) {
        if (typeof productionPatch.requireSignedFlash !== "boolean") throw new SecurityConfigError(400, "production.requireSignedFlash must be true or false");
        if (resolveProductionRequireSignedFlash(this.options.env.productionRequireSignedFlash, this.file).source === "env") throw lockedBy("HYDRA_UMC_PRODUCTION_REQUIRE_SIGNED_FLASH");
        merged.requireSignedFlash = productionPatch.requireSignedFlash;
      }
      if (productionPatch.requireAsymmetricSignature !== undefined) {
        if (typeof productionPatch.requireAsymmetricSignature !== "boolean") throw new SecurityConfigError(400, "production.requireAsymmetricSignature must be true or false");
        if (resolveProductionRequireAsymmetricSignature(this.options.env.productionRequireAsymmetricSignature, this.file).source === "env") throw lockedBy("HYDRA_UMC_PRODUCTION_REQUIRE_ASYMMETRIC_SIGNATURE");
        merged.requireAsymmetricSignature = productionPatch.requireAsymmetricSignature;
      }
      next.production = merged;
    }

    if (patch.ingest !== undefined) {
      const ingestPatch = patch.ingest;
      if (typeof ingestPatch !== "object" || ingestPatch === null || Array.isArray(ingestPatch)) throw new SecurityConfigError(400, "ingest must be an object");
      for (const key of Object.keys(ingestPatch)) {
        if (key !== "confirm" && key !== "proposalKeysFile" && !(INGEST_SWITCH_KEYS as readonly string[]).includes(key)) throw new SecurityConfigError(400, `ingest.${key} cannot be changed here`);
      }
      if (ingestPatch.confirm !== undefined && typeof ingestPatch.confirm !== "boolean") throw new SecurityConfigError(400, "ingest.confirm must be true or false");
      const merged: IngestFile = { ...(next.ingest ?? {}) };
      let turnsOn = false;
      for (const key of INGEST_SWITCH_KEYS) {
        if (ingestPatch[key] === undefined) continue;
        if (typeof ingestPatch[key] !== "boolean") throw new SecurityConfigError(400, `ingest.${key} must be true or false`);
        if (resolveIngestSwitch(key, this.options.env.ingest?.[key], this.file).source === "env") throw lockedBy(INGEST_SWITCH_VARIABLES[key]);
        if (ingestPatch[key] === true && resolveIngestSwitch(key, this.options.env.ingest?.[key], this.file).value !== true) turnsOn = true;
        merged[key] = ingestPatch[key];
      }
      if (ingestPatch.proposalKeysFile !== undefined) {
        const name = ingestPatch.proposalKeysFile;
        if (typeof name !== "string" || (name !== "" && (!PROPOSAL_KEYS_FILE_NAME.test(name) || name.includes("..")))) throw new SecurityConfigError(400, "ingest.proposalKeysFile must be the name of a file in the data folder of the server (letters, digits, dot, dash and underscore), or empty");
        if (resolveProposalKeysFile(this.options.env.ingest?.proposalKeysFile, this.file).source === "env") throw lockedBy(PROPOSAL_KEYS_VARIABLE);
        if (name === "") delete merged.proposalKeysFile;
        else {
          if (name !== this.file.ingest?.proposalKeysFile) turnsOn = true;
          merged.proposalKeysFile = name;
        }
      }
      if (turnsOn && ingestPatch.confirm !== true) throw new SecurityConfigError(400, "Turning on what this server accepts and keeps from the services, or changing the keys that vouch for trajectory proposals, needs confirm: true");
      next.ingest = merged;
      if (turnsOn) warnings.push("ingest_on");
      if (INGEST_SWITCH_KEYS.some((key) => ingestPatch[key] !== undefined && ["faultFeed", "anomalyFeed", "anomalyVoiceRelay"].includes(key))) appliesOnRestart = true;
    }

    if (patch.connections !== undefined) {
      const connectionsPatch = patch.connections;
      if (typeof connectionsPatch !== "object" || connectionsPatch === null || Array.isArray(connectionsPatch)) throw new SecurityConfigError(400, "connections must be an object");
      const merged: ConnectionsFile = { ...(next.connections ?? {}) };
      if (connectionsPatch.recordAddress !== undefined) {
        if (typeof connectionsPatch.recordAddress !== "boolean") throw new SecurityConfigError(400, "connections.recordAddress must be true or false");
        if (resolveConnectionRecordAddress(this.options.env.connectionRecordAddress, this.file).source === "env") throw lockedBy("HYDRA_UMC_CONNECTION_RECORD_ADDRESS");
        merged.recordAddress = connectionsPatch.recordAddress;
      }
      next.connections = merged;
      if (connectionsPatch.recordAddress === true) warnings.push("connection_address_recorded");
    }

    if (patch.health !== undefined) {
      const healthPatch = patch.health;
      if (typeof healthPatch !== "object" || healthPatch === null || Array.isArray(healthPatch)) throw new SecurityConfigError(400, "health must be an object");
      const merged: HealthFile = { ...(next.health ?? {}) };
      if (healthPatch.open !== undefined) {
        if (typeof healthPatch.open !== "boolean") throw new SecurityConfigError(400, "health.open must be true or false");
        if (resolveHealthOpen(this.options.env.healthOpen, this.file).source === "env") throw lockedBy("HYDRA_UMC_HEALTH_OPEN");
        merged.open = healthPatch.open;
      }
      next.health = merged;
      if (healthPatch.open === true) warnings.push("health_open");
    }

    if (patch.nodeHealth !== undefined) {
      const nodePatch = patch.nodeHealth;
      if (typeof nodePatch !== "object" || nodePatch === null || Array.isArray(nodePatch)) throw new SecurityConfigError(400, "nodeHealth must be an object");
      const merged: NodeHealthFile = { ...(next.nodeHealth ?? {}) };
      if (nodePatch.enabled !== undefined) {
        if (typeof nodePatch.enabled !== "boolean") throw new SecurityConfigError(400, "nodeHealth.enabled must be true or false");
        if (resolveNodeHealth(this.options.env.nodeHealth, this.file).source === "env") throw lockedBy("HYDRA_UMC_NODE_HEALTH");
        merged.enabled = nodePatch.enabled;
      }
      next.nodeHealth = merged;
    }

    if (patch.ecosystemHealth !== undefined) {
      const ecoPatch = patch.ecosystemHealth;
      if (typeof ecoPatch !== "object" || ecoPatch === null || Array.isArray(ecoPatch)) throw new SecurityConfigError(400, "ecosystemHealth must be an object");
      const merged: EcosystemHealthFile = { ...(next.ecosystemHealth ?? {}) };
      if (ecoPatch.enabled !== undefined) {
        if (typeof ecoPatch.enabled !== "boolean") throw new SecurityConfigError(400, "ecosystemHealth.enabled must be true or false");
        if (resolveEcosystemHealth(this.options.env.ecosystemHealth, this.file).source === "env") throw lockedBy("HYDRA_UMC_ECOSYSTEM_HEALTH");
        merged.enabled = ecoPatch.enabled;
      }
      next.ecosystemHealth = merged;
    }

    if (patch.twinRelay !== undefined) {
      const relayPatch = patch.twinRelay;
      if (typeof relayPatch !== "object" || relayPatch === null || Array.isArray(relayPatch)) throw new SecurityConfigError(400, "twinRelay must be an object");
      const merged: TwinRelayFile = { ...(next.twinRelay ?? {}) };
      if (relayPatch.enabled !== undefined) {
        if (typeof relayPatch.enabled !== "boolean") throw new SecurityConfigError(400, "twinRelay.enabled must be true or false");
        if (resolveTwinRelay(this.options.env.twinRelay, this.file).source === "env") throw lockedBy("HYDRA_UMC_TWIN_RELAY");
        merged.enabled = relayPatch.enabled;
      }
      next.twinRelay = merged;
    }

    if (patch.infoTickets !== undefined) {
      const ticketsPatch = patch.infoTickets;
      if (typeof ticketsPatch !== "object" || ticketsPatch === null || Array.isArray(ticketsPatch)) throw new SecurityConfigError(400, "infoTickets must be an object");
      const merged: InfoTicketsFile = { ...(next.infoTickets ?? {}) };
      if (ticketsPatch.enabled !== undefined) {
        if (typeof ticketsPatch.enabled !== "boolean") throw new SecurityConfigError(400, "infoTickets.enabled must be true or false");
        if (resolveInfoTickets(this.options.env.infoTickets, this.file).source === "env") throw lockedBy("HYDRA_UMC_INFO_TICKETS");
        merged.enabled = ticketsPatch.enabled;
        if (ticketsPatch.enabled === true) warnings.push("info_tickets_on");
      }
      next.infoTickets = merged;
    }

    if (patch.deviceTokens !== undefined) {
      const devicesPatch = patch.deviceTokens;
      if (typeof devicesPatch !== "object" || devicesPatch === null || Array.isArray(devicesPatch)) throw new SecurityConfigError(400, "deviceTokens must be an object");
      if (devicesPatch.confirm !== undefined && typeof devicesPatch.confirm !== "boolean") throw new SecurityConfigError(400, "deviceTokens.confirm must be true or false");
      const merged: DeviceTokensFile = { ...(next.deviceTokens ?? {}) };
      if (devicesPatch.enabled !== undefined) {
        if (typeof devicesPatch.enabled !== "boolean") throw new SecurityConfigError(400, "deviceTokens.enabled must be true or false");
        if (resolveDeviceTokens(this.options.env.deviceTokens, this.file).source === "env") throw lockedBy("HYDRA_UMC_DEVICE_TOKENS");
        // A device token signs a screen in without a person: turning that on needs the confirmation. Turning it off needs nothing and ends the sessions at their next renewal.
        if (devicesPatch.enabled === true && resolveDeviceTokens(this.options.env.deviceTokens, this.file).value !== true) {
          if (devicesPatch.confirm !== true) throw new SecurityConfigError(400, "Turning on the device tokens needs confirm: true");
          warnings.push("device_tokens_on");
        }
        merged.enabled = devicesPatch.enabled;
      }
      next.deviceTokens = merged;
    }

    if (patch.updateCheck !== undefined) {
      const updatePatch = patch.updateCheck;
      if (typeof updatePatch !== "object" || updatePatch === null || Array.isArray(updatePatch)) throw new SecurityConfigError(400, "updateCheck must be an object");
      const merged: UpdateCheckFile = { ...(next.updateCheck ?? {}) };
      if (updatePatch.enabled !== undefined) {
        if (typeof updatePatch.enabled !== "boolean") throw new SecurityConfigError(400, "updateCheck.enabled must be true or false");
        if (resolveUpdateCheck(this.options.env.updateCheck, this.file).source === "env") throw lockedBy("HYDRA_UMC_UPDATE_CHECK");
        merged.enabled = updatePatch.enabled;
        if (updatePatch.enabled === true) warnings.push("update_check_on");
      }
      next.updateCheck = merged;
    }

    if (patch.discovery !== undefined) {
      const discoveryPatch = patch.discovery;
      if (typeof discoveryPatch !== "object" || discoveryPatch === null || Array.isArray(discoveryPatch)) throw new SecurityConfigError(400, "discovery must be an object");
      const merged: DiscoveryFile = { ...(next.discovery ?? {}) };
      if (discoveryPatch.advertiseAddress !== undefined) {
        if (typeof discoveryPatch.advertiseAddress !== "boolean") throw new SecurityConfigError(400, "discovery.advertiseAddress must be true or false");
        if (resolveAdvertiseAddress(this.options.env.advertiseAddress, this.file).source === "env") throw lockedBy("HYDRA_UMC_ADVERTISE_ADDRESS");
        merged.advertiseAddress = discoveryPatch.advertiseAddress;
        if (discoveryPatch.advertiseAddress === true) warnings.push("discovery_address_on");
      }
      next.discovery = merged;
    }

    if (patch.maintenance !== undefined) {
      const maintenancePatch = patch.maintenance;
      if (typeof maintenancePatch !== "object" || maintenancePatch === null || Array.isArray(maintenancePatch)) throw new SecurityConfigError(400, "maintenance must be an object");
      if (maintenancePatch.confirm !== undefined && typeof maintenancePatch.confirm !== "boolean") throw new SecurityConfigError(400, "maintenance.confirm must be true or false");
      const merged: MaintenanceFile = { ...(next.maintenance ?? {}) };
      if (maintenancePatch.enabled !== undefined) {
        if (typeof maintenancePatch.enabled !== "boolean") throw new SecurityConfigError(400, "maintenance.enabled must be true or false");
        if (resolveMaintenance(this.options.env.maintenance, this.file).source === "env") throw lockedBy("HYDRA_UMC_MAINTENANCE");
        // The routes install and replace the programs of this machine: turning them on needs the confirmation. Turning them off needs nothing.
        if (maintenancePatch.enabled === true && resolveMaintenance(this.options.env.maintenance, this.file).value !== true) {
          if (maintenancePatch.confirm !== true) throw new SecurityConfigError(400, "Turning on the maintenance routes needs confirm: true");
          warnings.push("maintenance_on");
        }
        merged.enabled = maintenancePatch.enabled;
      }
      // The proof asked before an update from Studio (src/updateGuard.ts): turning it down is a security decision, so it is only possible with confirm.
      for (const key of ["requireReauth", "requireTotp"] as const) {
        if (maintenancePatch[key] === undefined) continue;
        if (typeof maintenancePatch[key] !== "boolean") throw new SecurityConfigError(400, `maintenance.${key} must be true or false`);
        if (maintenancePatch[key] === false && merged[key] !== false) {
          if (maintenancePatch.confirm !== true) throw new SecurityConfigError(400, `Turning off maintenance.${key} needs confirm: true`);
          warnings.push("update_guard_weakened");
        }
        merged[key] = maintenancePatch[key];
      }
      if (maintenancePatch.reauthSeconds !== undefined) {
        const seconds = maintenancePatch.reauthSeconds;
        if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < GUARD_MIN_SECONDS || seconds > GUARD_MAX_SECONDS) throw new SecurityConfigError(400, `maintenance.reauthSeconds must be a whole number from ${GUARD_MIN_SECONDS} to ${GUARD_MAX_SECONDS}`);
        merged.reauthSeconds = seconds;
      }
      next.maintenance = merged;
    }

    if (patch.atc !== undefined) {
      const atcPatch = patch.atc;
      if (typeof atcPatch !== "object" || atcPatch === null || Array.isArray(atcPatch)) throw new SecurityConfigError(400, "atc must be an object");
      if (atcPatch.confirm !== undefined && typeof atcPatch.confirm !== "boolean") throw new SecurityConfigError(400, "atc.confirm must be true or false");
      const merged: AtcFile = { ...(next.atc ?? {}) };
      if (atcPatch.resetEnabled !== undefined) {
        if (typeof atcPatch.resetEnabled !== "boolean") throw new SecurityConfigError(400, "atc.resetEnabled must be true or false");
        if (resolveAtcReset(this.options.env.atcReset, this.file).source === "env") throw lockedBy("HYDRA_UMC_ATC_RESET");
        // The route puts back the arm state of a tool changer, so turning it on needs the confirmation. Turning it off needs nothing.
        if (atcPatch.resetEnabled === true && resolveAtcReset(this.options.env.atcReset, this.file).value !== true) {
          if (atcPatch.confirm !== true) throw new SecurityConfigError(400, "Turning on the reset of the tool changer needs confirm: true");
          warnings.push("atc_reset_on");
        }
        merged.resetEnabled = atcPatch.resetEnabled;
      }
      next.atc = merged;
    }

    if (patch.updateManifest !== undefined) {
      const manifestPatch = patch.updateManifest;
      if (typeof manifestPatch !== "object" || manifestPatch === null || Array.isArray(manifestPatch)) throw new SecurityConfigError(400, "updateManifest must be an object");
      if (manifestPatch.confirm !== undefined && typeof manifestPatch.confirm !== "boolean") throw new SecurityConfigError(400, "updateManifest.confirm must be true or false");
      const merged: UpdateManifestFile = { ...(next.updateManifest ?? {}) };
      if (manifestPatch.flashEnabled !== undefined) {
        if (typeof manifestPatch.flashEnabled !== "boolean") throw new SecurityConfigError(400, "updateManifest.flashEnabled must be true or false");
        if (resolveManifestFlash(this.options.env.manifestFlash, this.file).source === "env") throw lockedBy("HYDRA_UMC_MANIFEST_FLASH");
        // A flash vouched for by a signed manifest skips the signed-flash check of the image, so turning it on needs the confirmation. Turning it off needs nothing.
        if (manifestPatch.flashEnabled === true && resolveManifestFlash(this.options.env.manifestFlash, this.file).value !== true) {
          if (manifestPatch.confirm !== true) throw new SecurityConfigError(400, "Turning on the flash with a signed update manifest needs confirm: true");
          warnings.push("manifest_flash_on");
        }
        merged.flashEnabled = manifestPatch.flashEnabled;
      }
      next.updateManifest = merged;
    }

    if (patch.operatorPin !== undefined) {
      const pinPatch = patch.operatorPin;
      if (typeof pinPatch !== "object" || pinPatch === null || Array.isArray(pinPatch)) throw new SecurityConfigError(400, "operatorPin must be an object");
      if (pinPatch.confirm !== undefined && typeof pinPatch.confirm !== "boolean") throw new SecurityConfigError(400, "operatorPin.confirm must be true or false");
      const merged: OperatorPinFile = { ...(next.operatorPin ?? {}) };
      if (pinPatch.enabled !== undefined) {
        if (typeof pinPatch.enabled !== "boolean") throw new SecurityConfigError(400, "operatorPin.enabled must be true or false");
        if (resolveOperatorPin(this.options.env.operatorPin, this.file).source === "env") throw lockedBy("HYDRA_UMC_OPERATOR_PIN");
        // Offering the order lets an administrator with a one-time code make the display forget its operator PIN, so turning it on needs the confirmation. Turning it off needs nothing.
        if (pinPatch.enabled === true && resolveOperatorPin(this.options.env.operatorPin, this.file).value !== true) {
          if (pinPatch.confirm !== true) throw new SecurityConfigError(400, "Turning on the order that resets the operator PIN needs confirm: true");
          warnings.push("operator_pin_on");
        }
        merged.enabled = pinPatch.enabled;
      }
      next.operatorPin = merged;
    }

    if (patch.detectionHef !== undefined) {
      const hefPatch = patch.detectionHef;
      if (typeof hefPatch !== "object" || hefPatch === null || Array.isArray(hefPatch)) throw new SecurityConfigError(400, "detectionHef must be an object");
      if (hefPatch.confirm !== undefined && typeof hefPatch.confirm !== "boolean") throw new SecurityConfigError(400, "detectionHef.confirm must be true or false");
      const merged: DetectionHefFile = { ...(next.detectionHef ?? {}) };
      if (hefPatch.acceptLoadedReports !== undefined) {
        if (typeof hefPatch.acceptLoadedReports !== "boolean") throw new SecurityConfigError(400, "detectionHef.acceptLoadedReports must be true or false");
        // Accepting the reports of a loaded model lets the model be taken as seen by the safety chain: turning it on needs the confirmation.
        if (hefPatch.acceptLoadedReports === true && resolveDetectionHefReports(this.file).value !== true) {
          if (hefPatch.confirm !== true) throw new SecurityConfigError(400, "Turning on the reports of loaded models needs confirm: true");
          warnings.push("detection_hef_reports_on");
        }
        merged.acceptLoadedReports = hefPatch.acceptLoadedReports;
      }
      next.detectionHef = merged;
    }

    if (patch.auth !== undefined) {
      const authPatch = patch.auth;
      if (typeof authPatch !== "object" || authPatch === null || Array.isArray(authPatch)) throw new SecurityConfigError(400, "auth must be an object");
      const merged: AuthFile = { ...(next.auth ?? {}) };
      if (authPatch.jwtAlgorithm !== undefined) {
        if (!isJwtAlgorithm(authPatch.jwtAlgorithm)) throw new SecurityConfigError(400, 'auth.jwtAlgorithm must be "HS256" or "EdDSA"');
        if (resolveJwtAlgorithm(this.options.env.jwtAlgorithm, this.file).source === "env") throw lockedBy("HYDRA_UMC_JWT_ALGORITHM");
        merged.jwtAlgorithm = authPatch.jwtAlgorithm;
        if (authPatch.jwtAlgorithm === "EdDSA") warnings.push("jwt_eddsa_on");
      }
      if (authPatch.acceptHs256 !== undefined) {
        if (typeof authPatch.acceptHs256 !== "boolean") throw new SecurityConfigError(400, "auth.acceptHs256 must be true or false");
        if (resolveJwtAcceptHs256(this.options.env.jwtAcceptHs256, this.file).source === "env") throw lockedBy("HYDRA_UMC_JWT_ACCEPT_HS256");
        merged.acceptHs256 = authPatch.acceptHs256;
        if (authPatch.acceptHs256 === false) warnings.push("jwt_hs256_refused");
      }
      if (authPatch.serviceIdentity !== undefined) {
        const si = authPatch.serviceIdentity;
        if (typeof si !== "object" || si === null || Array.isArray(si)) throw new SecurityConfigError(400, "auth.serviceIdentity must be an object");
        for (const key of Object.keys(si)) if (key !== "enabled" && key !== "confirm") throw new SecurityConfigError(400, `auth.serviceIdentity.${key} cannot be changed here`);
        if (si.enabled === undefined) throw new SecurityConfigError(400, "auth.serviceIdentity.enabled must be true or false");
        if (typeof si.enabled !== "boolean") throw new SecurityConfigError(400, "auth.serviceIdentity.enabled must be true or false");
        if (si.confirm !== undefined && typeof si.confirm !== "boolean") throw new SecurityConfigError(400, "auth.serviceIdentity.confirm must be true or false");
        if (resolveServiceIdentity(this.options.env.serviceIdentity, this.file).source === "env") throw lockedBy("HYDRA_UMC_SERVICE_IDENTITY");
        if (si.enabled === true && si.confirm !== true) throw new SecurityConfigError(400, "Turning on the identity of the server in its calls to the services needs confirm: true (turn the key on in a service only after this)");
        merged.serviceIdentity = { enabled: si.enabled };
        warnings.push(si.enabled ? "service_identity_on" : "service_identity_off");
      }
      next.auth = merged;
    }

    if (patch.presence !== undefined) {
      const presencePatch = patch.presence;
      if (typeof presencePatch !== "object" || presencePatch === null || Array.isArray(presencePatch)) throw new SecurityConfigError(400, "presence must be an object");
      const merged: PresenceFile = { ...(next.presence ?? {}) };
      if (presencePatch.enabled !== undefined) {
        if (typeof presencePatch.enabled !== "boolean") throw new SecurityConfigError(400, "presence.enabled must be true or false");
        if (resolvePresence(this.options.env.presence, this.file).source === "env") throw lockedBy("HYDRA_UMC_PRESENCE");
        merged.enabled = presencePatch.enabled;
        if (presencePatch.enabled === true) warnings.push("presence_on");
      }
      if (presencePatch.action !== undefined) {
        if (!isPresenceAction(presencePatch.action)) throw new SecurityConfigError(400, "presence.action must be slow, pause, notify or stop");
        if (resolvePresenceAction(this.options.env.presenceAction, this.file).source === "env") throw lockedBy("HYDRA_UMC_PRESENCE_ACTION");
        merged.action = presencePatch.action;
        if (presencePatch.action === "notify") warnings.push("presence_action_notify");
      }
      next.presence = merged;
    }

    if (patch.bridgeGateway !== undefined) {
      const gatewayPatch = patch.bridgeGateway;
      if (typeof gatewayPatch !== "object" || gatewayPatch === null || Array.isArray(gatewayPatch)) throw new SecurityConfigError(400, "bridgeGateway must be an object");
      const merged: BridgeGatewayFile = { ...(next.bridgeGateway ?? {}) };
      if (gatewayPatch.enabled !== undefined) {
        if (typeof gatewayPatch.enabled !== "boolean") throw new SecurityConfigError(400, "bridgeGateway.enabled must be true or false");
        if (resolveBridgeGateway(this.options.env.bridgeGateway, this.file).source === "env") throw lockedBy("HYDRA_UMC_BRIDGE_GATEWAY");
        merged.enabled = gatewayPatch.enabled;
      }
      next.bridgeGateway = merged;
      if (gatewayPatch.enabled === true) warnings.push("bridge_gateway_on");
    }

    if (patch.push !== undefined) {
      const pushPatch = patch.push;
      if (typeof pushPatch !== "object" || pushPatch === null || Array.isArray(pushPatch)) throw new SecurityConfigError(400, "push must be an object");
      const merged: PushFile = { ...(next.push ?? {}) };
      if (pushPatch.enabled !== undefined) {
        if (typeof pushPatch.enabled !== "boolean") throw new SecurityConfigError(400, "push.enabled must be true or false");
        if (resolvePush(this.options.env.push, this.file).source === "env") throw lockedBy("HYDRA_UMC_PUSH");
        merged.enabled = pushPatch.enabled;
      }
      if (pushPatch.liveActivity !== undefined) {
        const live = pushPatch.liveActivity;
        if (typeof live !== "object" || live === null || Array.isArray(live)) throw new SecurityConfigError(400, "push.liveActivity must be an object");
        if (live.confirm !== undefined && typeof live.confirm !== "boolean") throw new SecurityConfigError(400, "push.liveActivity.confirm must be true or false");
        const before = resolveLiveActivity(this.file);
        const mergedLive: LiveActivityFile = { ...(merged.liveActivity ?? {}) };
        let exposes = false;
        if (live.enabled !== undefined) {
          if (typeof live.enabled !== "boolean") throw new SecurityConfigError(400, "push.liveActivity.enabled must be true or false");
          if (live.enabled === true && before.enabled.value !== true) exposes = true;
          mergedLive.enabled = live.enabled;
        }
        if (live.level !== undefined) {
          if (!isLiveLevel(live.level)) throw new SecurityConfigError(400, `push.liveActivity.level must be one of ${LIVE_ACTIVITY_LEVELS.join(", ")}`);
          if (raisesExposure(before.level.value, live.level)) exposes = true;
          mergedLive.level = live.level;
        }
        // more on a lock screen, or the card on at all, is what a person who only holds the phone can read: it asks for the confirmation. Less never does.
        if (exposes) {
          if (live.confirm !== true) throw new SecurityConfigError(400, "Turning on the Live Activity or raising its level needs confirm: true");
          warnings.push("live_activity_exposure_raised");
        }
        merged.liveActivity = mergedLive;
      }
      next.push = merged;
      if (pushPatch.enabled === true) warnings.push("push_enabled");
    }

    if (patch.trustedNetworks !== undefined) {
      const netPatch = patch.trustedNetworks;
      if (typeof netPatch !== "object" || netPatch === null || Array.isArray(netPatch)) throw new SecurityConfigError(400, "trustedNetworks must be an object");
      const merged: TrustedNetworksFile = { ...(next.trustedNetworks ?? {}) };
      if (netPatch.enabled !== undefined) {
        if (typeof netPatch.enabled !== "boolean") throw new SecurityConfigError(400, "trustedNetworks.enabled must be true or false");
        if (resolveTrustedNetworksEnabled(this.options.env.trustedNetworks, this.file).source === "env") throw lockedBy("HYDRA_UMC_TRUSTED_NETWORKS");
        merged.enabled = netPatch.enabled;
      }
      next.trustedNetworks = merged;
      if (netPatch.enabled === true) warnings.push("trusted_networks_on");
    }

    if (patch.rul !== undefined) {
      const rulPatch = patch.rul;
      if (typeof rulPatch !== "object" || rulPatch === null || Array.isArray(rulPatch)) throw new SecurityConfigError(400, "rul must be an object");
      const merged: RulFile = { ...(next.rul ?? {}) };
      if (rulPatch.enabled !== undefined) {
        if (typeof rulPatch.enabled !== "boolean") throw new SecurityConfigError(400, "rul.enabled must be true or false");
        if (resolveRul(this.options.env.rul, this.file).source === "env") throw lockedBy("HYDRA_UMC_RUL");
        merged.enabled = rulPatch.enabled;
      }
      next.rul = merged;
    }

    if (patch.camera !== undefined) {
      const cameraPatch = patch.camera;
      if (typeof cameraPatch !== "object" || cameraPatch === null || Array.isArray(cameraPatch)) throw new SecurityConfigError(400, "camera must be an object");
      const merged: CameraFile = { ...(next.camera ?? {}) };
      if (cameraPatch.open !== undefined) {
        if (typeof cameraPatch.open !== "boolean") throw new SecurityConfigError(400, "camera.open must be true or false");
        if (resolveCameraOpen(this.options.env.cameraAuth, this.file).source === "env") throw lockedBy("HYDRA_UMC_CAMERA_AUTH");
        merged.open = cameraPatch.open;
      }
      if (cameraPatch.credentialsViaEnv !== undefined) {
        if (typeof cameraPatch.credentialsViaEnv !== "boolean") throw new SecurityConfigError(400, "camera.credentialsViaEnv must be true or false");
        if (resolveCameraCredentialsViaEnv(this.options.env.cameraCredentialsViaEnv, this.file).source === "env") throw lockedBy("HYDRA_UMC_CAMERA_CREDENTIALS_VIA_ENV");
        merged.credentialsViaEnv = cameraPatch.credentialsViaEnv;
      }
      if (cameraPatch.limitRecordings !== undefined) {
        if (typeof cameraPatch.limitRecordings !== "boolean") throw new SecurityConfigError(400, "camera.limitRecordings must be true or false");
        if (resolveCameraLimitRecordings(this.options.env.cameraLimitRecordings, this.file).source === "env") throw lockedBy("HYDRA_UMC_CAMERA_LIMIT_RECORDINGS");
        merged.limitRecordings = cameraPatch.limitRecordings;
      }
      for (const key of Object.keys(RECORDING_LIMIT_BOUNDS) as RecordingLimitKey[]) {
        const { min: low, max: high } = RECORDING_LIMIT_BOUNDS[key];
        const value = (cameraPatch as Record<string, unknown>)[key];
        if (value === undefined) continue;
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < low || value > high) throw new SecurityConfigError(400, `camera.${key} must be a whole number from ${low} to ${high}`);
        merged[key] = value;
      }
      next.camera = merged;
      if (cameraPatch.limitRecordings === false) warnings.push("camera_recordings_unlimited");
      if (cameraPatch.open === true) warnings.push("camera_open");
      if (cameraPatch.credentialsViaEnv === false) warnings.push("camera_credentials_in_arguments");
    }

    if (patch.install !== undefined) {
      const installPatch = patch.install;
      if (typeof installPatch !== "object" || installPatch === null || Array.isArray(installPatch)) throw new SecurityConfigError(400, "install must be an object");
      const merged: InstallFile = { ...(next.install ?? {}) };
      if (installPatch.newInstallTls !== undefined) {
        if (typeof installPatch.newInstallTls !== "boolean") throw new SecurityConfigError(400, "install.newInstallTls must be true or false");
        if (resolveNewInstallTls(this.options.env.newInstallTls, this.file).source === "env") throw lockedBy("HYDRA_UMC_NEW_INSTALL_TLS");
        merged.newInstallTls = installPatch.newInstallTls;
      }
      next.install = merged;
      if (installPatch.newInstallTls === false) warnings.push("new_install_tls_off");
    }

    if (patch.websocket !== undefined) {
      const websocketPatch = patch.websocket;
      if (typeof websocketPatch !== "object" || websocketPatch === null || Array.isArray(websocketPatch)) throw new SecurityConfigError(400, "websocket must be an object");
      const merged: WebsocketFile = { ...(next.websocket ?? {}) };
      if (websocketPatch.allowQueryToken !== undefined) {
        if (typeof websocketPatch.allowQueryToken !== "boolean") throw new SecurityConfigError(400, "websocket.allowQueryToken must be true or false");
        if (resolveWsQueryToken(this.options.env.wsQueryToken, this.file).source === "env") throw lockedBy("HYDRA_UMC_WS_QUERY_TOKEN");
        merged.allowQueryToken = websocketPatch.allowQueryToken;
      }
      if (websocketPatch.limitPayload !== undefined) {
        if (typeof websocketPatch.limitPayload !== "boolean") throw new SecurityConfigError(400, "websocket.limitPayload must be true or false");
        if (resolveWsLimitPayload(this.options.env.wsLimitPayload, this.file).source === "env") throw lockedBy("HYDRA_UMC_WS_LIMIT_PAYLOAD");
        merged.limitPayload = websocketPatch.limitPayload;
      }
      if (websocketPatch.closeOnExpiry !== undefined) {
        if (typeof websocketPatch.closeOnExpiry !== "boolean") throw new SecurityConfigError(400, "websocket.closeOnExpiry must be true or false");
        if (resolveWsCloseOnExpiry(this.options.env.wsCloseOnExpiry, this.file).source === "env") throw lockedBy("HYDRA_UMC_WS_CLOSE_ON_EXPIRY");
        merged.closeOnExpiry = websocketPatch.closeOnExpiry;
      }
      next.websocket = merged;
      if (websocketPatch.allowQueryToken === true) warnings.push("ws_query_token_allowed");
      if (websocketPatch.limitPayload === false) warnings.push("ws_payload_unlimited");
      if (websocketPatch.closeOnExpiry === false) warnings.push("ws_expiry_not_enforced");
    }

    if (patch.logging !== undefined) {
      const loggingPatch = patch.logging;
      if (typeof loggingPatch !== "object" || loggingPatch === null || Array.isArray(loggingPatch)) throw new SecurityConfigError(400, "logging must be an object");
      const merged: LoggingFile = { ...(next.logging ?? {}) };
      if (loggingPatch.redactSecrets !== undefined) {
        if (typeof loggingPatch.redactSecrets !== "boolean") throw new SecurityConfigError(400, "logging.redactSecrets must be true or false");
        if (resolveLogRedaction(this.options.env.logRedaction, this.file).source === "env") throw lockedBy("HYDRA_UMC_LOG_REDACTION");
        merged.redactSecrets = loggingPatch.redactSecrets;
      }
      next.logging = merged;
      if (loggingPatch.redactSecrets === false) warnings.push("log_redaction_off");
    }

    // the key to store (a text) or to remove (null); written only once the whole patch is accepted
    let stopKeyWrite: string | null | undefined;
    if (patch.safety !== undefined) {
      const safetyPatch = patch.safety;
      if (typeof safetyPatch !== "object" || safetyPatch === null || Array.isArray(safetyPatch)) throw new SecurityConfigError(400, "safety must be an object");
      const merged: SafetyFile = { ...(next.safety ?? {}) };
      if (safetyPatch.publishGlobalStop !== undefined) {
        if (typeof safetyPatch.publishGlobalStop !== "boolean") throw new SecurityConfigError(400, "safety.publishGlobalStop must be true or false");
        if (resolveSafetyPublishStop(this.options.env.safetyPublishStop, this.file).source === "env") throw lockedBy("HYDRA_UMC_SAFETY_PUBLISH_STOP");
        merged.publishGlobalStop = safetyPatch.publishGlobalStop;
      }
      if (safetyPatch.latchGlobalStop !== undefined) {
        if (typeof safetyPatch.latchGlobalStop !== "boolean") throw new SecurityConfigError(400, "safety.latchGlobalStop must be true or false");
        if (resolveSafetyLatchStop(this.options.env.safetyLatchStop, this.file).source === "env") throw lockedBy("HYDRA_UMC_SAFETY_LATCH_STOP");
        merged.latchGlobalStop = safetyPatch.latchGlobalStop;
      }
      if (safetyPatch.framErase !== undefined) {
        if (typeof safetyPatch.framErase !== "boolean") throw new SecurityConfigError(400, "safety.framErase must be true or false");
        if (resolveFramErase(this.options.env.framErase, this.file).source === "env") throw lockedBy("HYDRA_UMC_FRAM_ERASE");
        if (safetyPatch.framErase === true && patch.safety.confirm !== true) throw new SecurityConfigError(400, "turning the F-RAM erase on needs confirm: true");
        merged.framErase = safetyPatch.framErase;
      }
      if (safetyPatch.estopWatchMs !== undefined) {
        if (!validEstopWatchMs(safetyPatch.estopWatchMs)) throw new SecurityConfigError(400, "safety.estopWatchMs must be 0 (off) or a whole number of milliseconds from 500 to 60000");
        if (resolveEstopWatchMs(this.options.env.estopWatch, this.file).source === "env") throw lockedBy("HYDRA_UMC_ESTOP_WATCH_MS");
        merged.estopWatchMs = safetyPatch.estopWatchMs;
        appliesOnRestart = true;
      }
      if (safetyPatch.signGlobalStop !== undefined || safetyPatch.globalStopKey !== undefined) {
        const { signGlobalStop: sign, globalStopKey: key } = safetyPatch;
        const managed = this.options.managedStopKeyFile;
        if (sign !== undefined && typeof sign !== "boolean") throw new SecurityConfigError(400, "safety.signGlobalStop must be true or false");
        // never echo what was sent: it is a key
        if (key !== undefined && key !== null && !(typeof key === "string" && GLOBAL_STOP_KEY_PATTERN.test(key))) throw new SecurityConfigError(400, "safety.globalStopKey must be 32 to 256 printable characters without spaces, or null to remove it");
        if (this.externalStopKeyFile() !== undefined || managed === undefined) throw new SecurityConfigError(409, "The global stop key file is set in the environment or in the security file of this server; remove it there to change it here");
        const willSign = sign ?? merged.signGlobalStop === true;
        const willHaveKey = key === undefined ? globalStopKeyUsable(managed) : key !== null;
        if (willSign && !willHaveKey) throw new SecurityConfigError(400, "The signed release needs a stored key: send safety.globalStopKey, or turn safety.signGlobalStop off to remove it");
        if (sign !== undefined) merged.signGlobalStop = sign;
        stopKeyWrite = key;
        if (sign === true) warnings.push("global_stop_signed");
        if (sign === false) warnings.push("global_stop_unsigned");
        if (typeof key === "string") warnings.push("global_stop_key_stored");
      }
      next.safety = merged;
      if (safetyPatch.publishGlobalStop === true) warnings.push("global_stop_published");
      if (safetyPatch.latchGlobalStop === false) warnings.push("global_stop_not_latched");
      if (safetyPatch.framErase === true) warnings.push("fram_erase_on");
    }

    if (patch.orchestrator !== undefined) {
      const orch = patch.orchestrator;
      if (typeof orch !== "object" || orch === null || Array.isArray(orch)) throw new SecurityConfigError(400, "orchestrator must be an object");
      for (const key of Object.keys(orch)) if (key !== "retryServer") throw new SecurityConfigError(400, `orchestrator.${key} cannot be changed here`);
      if (orch.retryServer !== undefined) {
        if (typeof orch.retryServer !== "boolean") throw new SecurityConfigError(400, "orchestrator.retryServer must be true or false");
        const configFile = resolveOrchestratorConfigFile(this.options.env.orchestratorConfig, this.file);
        if (configFile === "") throw new SecurityConfigError(409, "the configuration file of the orchestrator is not set on this server (HYDRA_UMC_ORCHESTRATOR_CONFIG or orchestrator.configFile); the option cannot be changed here");
        const retryServer = orch.retryServer;
        externalWrites.push(() => {
          try {
            writeRetryServer(configFile, retryServer);
          } catch (error) {
            throw new SecurityConfigError(409, error instanceof OrchestratorConfigError ? error.message : "the configuration file of the orchestrator could not be written");
          }
        });
        next.orchestrator = { ...(next.orchestrator ?? {}), retryServer: orch.retryServer };
        appliesOnRestart = true;
        if (!orch.retryServer) warnings.push("orchestrator_stop_retry_off");
        log(`[SECURITY] ${actor} set the orchestrator to ${orch.retryServer ? "keep asking" : "NOT ask again"} until a global stop is confirmed (it reads this on its next start).`);
      }
    }

    let replanWritten = false;
    if (patch.jobDispatcher !== undefined) {
      const jd = patch.jobDispatcher;
      if (typeof jd !== "object" || jd === null || Array.isArray(jd)) throw new SecurityConfigError(400, "jobDispatcher must be an object");
      for (const key of Object.keys(jd)) if (key !== "stopRelay" && key !== "replan" && key !== "executor") throw new SecurityConfigError(400, `jobDispatcher.${key} cannot be changed here`);
      const merged: JobDispatcherFile = { ...(next.jobDispatcher ?? {}) };
      if (jd.stopRelay !== undefined) {
        const sr = jd.stopRelay;
        if (typeof sr !== "object" || sr === null || Array.isArray(sr)) throw new SecurityConfigError(400, "jobDispatcher.stopRelay must be an object");
        for (const key of Object.keys(sr)) if (key !== "enabled" && key !== "robotMap" && key !== "silentRobot") throw new SecurityConfigError(400, `jobDispatcher.stopRelay.${key} cannot be changed here`);
        const relay = { ...(merged.stopRelay ?? {}) };
        if (sr.enabled !== undefined) {
          if (typeof sr.enabled !== "boolean") throw new SecurityConfigError(400, "jobDispatcher.stopRelay.enabled must be true or false");
          if (resolveJobStopRelay(this.options.env.jobStopRelay, this.file).source === "env") throw lockedBy("HYDRA_UMC_JOB_STOP_RELAY");
          relay.enabled = sr.enabled;
          appliesOnRestart = true;
          if (sr.enabled) warnings.push("job_stop_relay_on");
        }
        if (sr.silentRobot !== undefined) {
          if (!isSilentRobot(sr.silentRobot)) throw new SecurityConfigError(400, 'jobDispatcher.stopRelay.silentRobot must be "withhold" or "server-state"');
          relay.silentRobot = sr.silentRobot;
          appliesOnRestart = true;
          if (sr.silentRobot === "server-state") warnings.push("job_stop_silent_server_state");
        }
        if (sr.robotMap !== undefined) {
          const map = sr.robotMap;
          if (typeof map !== "object" || map === null || Array.isArray(map)) throw new SecurityConfigError(400, "jobDispatcher.stopRelay.robotMap must be an object");
          const entries = Object.entries(map);
          if (entries.length > MAX_ROBOT_MAP_ENTRIES) throw new SecurityConfigError(400, `jobDispatcher.stopRelay.robotMap has at most ${MAX_ROBOT_MAP_ENTRIES} entries`);
          const clean: Record<string, number> = {};
          for (const [dispatcherId, serverId] of entries) {
            if (!ROBOT_MAP_KEY.test(dispatcherId)) throw new SecurityConfigError(400, `jobDispatcher.stopRelay.robotMap: "${dispatcherId.slice(0, 64)}" is not a robot id of the dispatcher (1 to 64 characters: letters, digits, . _ : -)`);
            if (typeof serverId !== "number" || !Number.isInteger(serverId) || serverId < 0) throw new SecurityConfigError(400, `jobDispatcher.stopRelay.robotMap: "${dispatcherId}" must map to a robot id of this server (a whole number, 0 or more)`);
            clean[dispatcherId] = serverId;
          }
          relay.robotMap = clean;
        }
        merged.stopRelay = relay;
      }
      if (jd.executor !== undefined) {
        const ex = jd.executor;
        if (typeof ex !== "object" || ex === null || Array.isArray(ex)) throw new SecurityConfigError(400, "jobDispatcher.executor must be an object");
        for (const key of Object.keys(ex)) if (key !== "enabled" && key !== "live") throw new SecurityConfigError(400, `jobDispatcher.executor.${key} cannot be changed here`);
        const executor = { ...(merged.executor ?? {}) };
        if (ex.enabled !== undefined) {
          if (typeof ex.enabled !== "boolean") throw new SecurityConfigError(400, "jobDispatcher.executor.enabled must be true or false");
          if (resolveJobExecutor(this.options.env.jobExecutor, this.file).source === "env") throw lockedBy("HYDRA_UMC_JOB_EXECUTOR");
          executor.enabled = ex.enabled;
          appliesOnRestart = true;
          if (ex.enabled) warnings.push("job_executor_on");
        }
        if (ex.live !== undefined) {
          if (typeof ex.live !== "boolean") throw new SecurityConfigError(400, "jobDispatcher.executor.live must be true or false");
          if (resolveJobExecutorLive(this.options.env.jobExecutorLive, this.file).source === "env") throw lockedBy("HYDRA_UMC_JOB_EXECUTOR_LIVE");
          executor.dryRun = !ex.live;
          appliesOnRestart = true;
          if (ex.live) warnings.push("job_executor_live");
        }
        merged.executor = executor;
      }
      if (jd.replan !== undefined) {
        const rp = jd.replan;
        if (typeof rp !== "object" || rp === null || Array.isArray(rp)) throw new SecurityConfigError(400, "jobDispatcher.replan must be an object");
        for (const key of Object.keys(rp)) if (key !== "allowUnconfirmed" && key !== "stopAckTimeoutSeconds") throw new SecurityConfigError(400, `jobDispatcher.replan.${key} cannot be changed here`);
        if (rp.allowUnconfirmed !== undefined && typeof rp.allowUnconfirmed !== "boolean") throw new SecurityConfigError(400, "jobDispatcher.replan.allowUnconfirmed must be true or false");
        if (rp.stopAckTimeoutSeconds !== undefined && !validTimeout(rp.stopAckTimeoutSeconds)) throw new SecurityConfigError(400, "jobDispatcher.replan.stopAckTimeoutSeconds must be a number greater than 0 and at most 86400");
        const configFile = resolveDispatcherConfigFile(this.options.env.jobDispatcherConfig, this.file);
        if (configFile === "") throw new SecurityConfigError(409, "the configuration file of the dispatcher is not set on this server (HYDRA_UMC_JOB_DISPATCHER_CONFIG or jobDispatcher.configFile); the replanning options cannot be changed here");
        // The current values are those of the file the dispatcher will read; a field the request leaves out keeps them.
        let current;
        try {
          current = readReplanOptions(configFile);
        } catch (error) {
          throw new SecurityConfigError(409, error instanceof DispatcherConfigError ? error.message : "the configuration file of the dispatcher cannot be read");
        }
        const wanted = {
          allowUnconfirmed: rp.allowUnconfirmed ?? current.allowUnconfirmed,
          stopAckTimeoutSeconds: rp.stopAckTimeoutSeconds ?? current.stopAckTimeoutSeconds,
        };
        // The file first: if it cannot be written nothing is saved here, so the two never disagree about a change that was refused.
        externalWrites.push(() => {
          try {
            writeReplanOptions(configFile, wanted);
          } catch (error) {
            throw new SecurityConfigError(409, error instanceof DispatcherConfigError ? error.message : "the configuration file of the dispatcher could not be written");
          }
        });
        merged.replan = { ...wanted };
        replanWritten = true;
        if (wanted.allowUnconfirmed) warnings.push("replan_unconfirmed_allowed");
      }
      next.jobDispatcher = merged;
    }

    if (patch.mavlink !== undefined) {
      const mavPatch = patch.mavlink;
      if (typeof mavPatch !== "object" || mavPatch === null || Array.isArray(mavPatch)) throw new SecurityConfigError(400, "mavlink must be an object");
      const merged: MavlinkFile = { ...(next.mavlink ?? {}) };
      if (mavPatch.signingKeyFile !== undefined) {
        if (typeof mavPatch.signingKeyFile !== "string" || mavPatch.signingKeyFile.length > 1024 || /[\u0000-\u001f]/.test(mavPatch.signingKeyFile)) {
          throw new SecurityConfigError(400, "mavlink.signingKeyFile must be a file path (or empty for no signing)");
        }
        if (resolveMavlinkKeyFile(this.options.env.mavlinkKeyFile, this.file).source === "env") throw lockedBy("HYDRA_UMC_BRIDGE_UAV_SIGNING_KEY_FILE");
        const keyPath = mavPatch.signingKeyFile.trim();
        if (keyPath !== "") {
          const problem = mavlinkKeyFileProblem(keyPath);
          if (problem) throw new SecurityConfigError(400, problem);
        }
        merged.signingKeyFile = keyPath;
      }
      if (mavPatch.signingAllowUnsigned !== undefined) {
        if (typeof mavPatch.signingAllowUnsigned !== "boolean") throw new SecurityConfigError(400, "mavlink.signingAllowUnsigned must be true or false");
        if (resolveMavlinkAllowUnsigned(this.options.env.mavlinkAllowUnsigned, this.file).source === "env") throw lockedBy("HYDRA_UMC_BRIDGE_UAV_SIGNING_ALLOW_UNSIGNED");
        merged.signingAllowUnsigned = mavPatch.signingAllowUnsigned;
      }
      next.mavlink = merged;
      appliesOnRestart = true;
      const signing = resolveMavlinkKeyFile(this.options.env.mavlinkKeyFile, { mavlink: merged }).value !== "";
      const unsigned = resolveMavlinkAllowUnsigned(this.options.env.mavlinkAllowUnsigned, { mavlink: merged }).value;
      if (signing && unsigned) warnings.push("mavlink_unsigned_allowed");
      if (!signing) warnings.push("mavlink_signing_off");
    }

    if (patch.rateLimits !== undefined) {
      const limitsPatch = patch.rateLimits;
      if (typeof limitsPatch !== "object" || limitsPatch === null || Array.isArray(limitsPatch)) throw new SecurityConfigError(400, "rateLimits must be an object");
      const known = new Set<string>(["enabled", ...RATE_LIMIT_KEYS, ...RETIRED_RATE_LIMIT_KEYS]);
      for (const field of Object.keys(limitsPatch)) if (!known.has(field)) throw new SecurityConfigError(400, `rateLimits.${field} is not a known option`);
      const merged: RateLimitsFile = { ...(next.rateLimits ?? {}) };
      // The numbers of the retired limiter of the global stop are dropped from what is saved (a client that still sends them is not refused).
      for (const retired of RETIRED_RATE_LIMIT_KEYS) delete (merged as unknown as Record<string, unknown>)[retired];
      if (limitsPatch.enabled !== undefined) {
        if (typeof limitsPatch.enabled !== "boolean") throw new SecurityConfigError(400, "rateLimits.enabled must be true or false");
        if (resolveRateLimitsEnabled(this.options.env.rateLimits, this.file).source === "env") throw lockedBy(RATE_LIMITS_ENV_SWITCH);
        merged.enabled = limitsPatch.enabled;
        if (limitsPatch.enabled === false) warnings.push("rate_limits_off");
      }
      for (const key of RATE_LIMIT_KEYS) {
        if (limitsPatch[key] === undefined) continue;
        const bounds = RATE_LIMIT_BOUNDS[key];
        if (!validRateLimitNumber(key, limitsPatch[key])) throw new SecurityConfigError(400, `rateLimits.${key} must be a whole number from ${bounds.min} to ${bounds.max}`);
        if (resolveRateLimitNumber(key, this.options.env, this.file).source === "env") throw lockedBy(RATE_LIMIT_ENV_NAMES[key]);
        merged[key] = limitsPatch[key];
      }
      next.rateLimits = merged;
      const effective = rateLimitSettings(this.options.env, { ...next, rateLimits: merged });
      if (effective.enabled && (effective.loginMax > 20 || effective.sensitiveMax > 300)) warnings.push("rate_limits_loose");
    }

    if (patch.bridges !== undefined) {
      try {
        const result = applyBridgesPatch(this.file.bridges, patch.bridges);
        next.bridges = result.next;
        warnings.push(...result.warnings);
      } catch (error) {
        throw new SecurityConfigError(400, error instanceof Error ? error.message : "bridges is not valid");
      }
    }

    if (stopKeyWrite !== undefined && this.options.managedStopKeyFile !== undefined) {
      try {
        if (stopKeyWrite === null) removeGlobalStopKey(this.options.managedStopKeyFile);
        else storeGlobalStopKey(this.options.managedStopKeyFile, stopKeyWrite);
      } catch (error) {
        log(`[SECURITY] The global stop key file could not be written (${(error as NodeJS.ErrnoException).code ?? "unknown error"}).`);
        throw new SecurityConfigError(500, "The global stop key file could not be written; nothing was changed");
      }
    }
    for (const write of externalWrites) write();
    this.options.save(next);
    this.file = next;
    this.seen = JSON.stringify(this.options.load());
    // the file is on disk and the settings are saved: now the dispatcher is asked to read it (the answer comes later)
    if (replanWritten) this.options.afterReplanWritten?.();
    if (patch.bridges !== undefined) this.options.afterBridgesWritten?.();
    // the settings file of DETECTION-HEF follows the saved value; a failed write is told, never hidden
    if (patch.detectionHef?.acceptLoadedReports !== undefined) {
      try {
        this.options.writeDetectionHefSettings?.(resolveDetectionHefReports(next).value, next.detectionHef?.settingsFile);
      } catch (error) {
        warnings.push("detection_hef_settings_file_not_written");
        log(`[SECURITY] The settings file of DETECTION-HEF could not be written: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (patch.mavlink !== undefined) this.mavlinkTouched = true;
    const snapshot = this.snapshot();
    if (patch.aiAccess !== undefined) log(`[SECURITY] ${actor} set the local AI relay access to ${snapshot.aiAccess.value}.`);
    if (patch.infoAuth !== undefined) {
      log(
        snapshot.infoAuth.value
          ? `[SECURITY] ${actor} made the host information (metrics, supervisor, ecosystem status) ask for a signed-in client.`
          : `[SECURITY] ${actor} turned the sign-in requirement for the host information OFF: it is readable by the whole network.`,
      );
    }
    if (patch.ble !== undefined) {
      log(`[SECURITY] ${actor} set Bluetooth to ${snapshot.ble.mode.value}${snapshot.ble.requireEncryption.value ? "" : " WITHOUT link encryption"}; it applies on the next start.`);
    }
    if (patch.mqtt !== undefined) {
      log(`[SECURITY] ${actor} set the MQTT bridge to ${snapshot.mqtt.mode.value}${snapshot.mqtt.mode.value === "commands" ? ` (commands carried out as ${snapshot.mqtt.commandUser})` : ""}; it applies on the next start.`);
    }
    if (patch.voice !== undefined) {
      log(`[SECURITY] ${actor} set the voice options: transcript in replies ${snapshot.voice.includeHeardText.value ? "ON" : "off"}, minimum confidence ${snapshot.voice.minConfidence.value}, signature of a confirmed request ${snapshot.voice.requireSignature.value ? "required" : "not required"}.`);
    }
    if (patch.robots !== undefined) {
      if (patch.robots.allowEnable !== undefined) log(`[SECURITY] ${actor} ${snapshot.robots.allowEnable.value ? "allowed" : "forbade"} bringing a disabled robot back with the enable command (an administrator only).`);
      if (patch.robots.readOnly !== undefined) log(`[SECURITY] ${actor} switched the read-only mode of the server ${snapshot.robots.readOnly.value ? "ON (nothing is changed except STOP and the safe-mode disable)" : "off"}.`);
    }
    if (patch.production !== undefined) {
      if (patch.production.rdpLevel !== undefined) log(`[SECURITY] ${actor} set the read-out protection level of a production flash to ${snapshot.production.rdpLevel.value} (${snapshot.production.rdpLevel.value === 1 ? "on" : "off"}).`);
      if (patch.production.requireSignedFlash !== undefined) log(`[SECURITY] ${actor} ${snapshot.production.requireSignedFlash.value ? "now requires" : "no longer requires"} a signature, a target and a minimum bootloader on a firmware flash.`);
      if (patch.production.requireAsymmetricSignature !== undefined) log(`[SECURITY] ${actor} ${snapshot.production.requireAsymmetricSignature.value ? "now requires" : "no longer requires"} the Ed25519 signature of the image on a firmware flash.`);
    }

    if (patch.ingest !== undefined) {
      const state = snapshot.ingest;
      const listed = INGEST_SWITCH_KEYS.filter((key) => state[key].value).join(", ") || "none";
      log(`[SECURITY] ${actor} set what this server accepts and keeps from the services; on now: ${listed}; keys file of the proposals: ${state.proposalKeysFile.value ? "set" : "none"}. The feeds that read the broker apply on the next start.`);
    }
    if (patch.connections !== undefined) {
      log(`[SECURITY] ${actor} ${snapshot.connections.recordAddress.value ? "allowed" : "forbade"} keeping the address and user agent of the clients in the history of connections.`);
    }
    if (patch.camera !== undefined) {
      log(`[SECURITY] ${actor} ${snapshot.camera.open.value ? "OPENED the camera pictures to the whole network (no ticket needed)" : "made the camera pictures ask for a ticket or a signed-in client"}; the password of an IP camera ${snapshot.camera.credentialsViaEnv.value ? "goes to its process through the environment" : "is on the command line of its process (visible in the process table)"}.`);
    }
    if (patch.install !== undefined) {
      log(`[SECURITY] ${actor} ${snapshot.install.newInstallTls.value ? "allowed" : "forbade"} a new installation to start with TLS on by itself.`);
    }
    if (patch.websocket !== undefined) {
      log(`[SECURITY] ${actor} ${snapshot.websocket.allowQueryToken.value ? "allowed a token in the address of the WebSocket (it is recorded in proxy and server logs)" : "forbade a token in the address of the WebSocket"}.`);
    }
    if (patch.rateLimits !== undefined) {
      const r = snapshot.rateLimits;
      log(`[SECURITY] ${actor} set the request limits per address: ${r.enabled.value ? "ON" : "OFF"}; sign-in ${r.loginMax.value} failed per ${r.loginWindowSeconds.value} s, renewals ${r.refreshMax.value}, API ${r.apiMax.value} and code/service routes ${r.sensitiveMax.value} per ${r.apiWindowSeconds.value} s; the global stop is never limited.`);
    }
    if (patch.bridges !== undefined) {
      const changed = Object.entries(patch.bridges as Record<string, Record<string, unknown>>).flatMap(([b, o]) => Object.entries(o).map(([k, v]) => `${b}.${k}=${String(v)}`));
      log(`[SECURITY] ${actor} set the switches of the machine bridges (${changed.join(", ")}); ${snapshot.bridges.delivery === "gateway_on" ? "they are announced to the bridges" : "the bridge gateway is off, so nothing is announced"}.`);
    }
    if (patch.logging !== undefined) {
      log(`[SECURITY] ${actor} turned the blanking of secrets in the log ${snapshot.logging.redactSecrets.value ? "on" : "OFF"}.`);
    }
    if (patch.health !== undefined) {
      log(`[SECURITY] ${actor} ${snapshot.health.open.value ? "opened" : "closed"} GET /health to clients that are not signed in.`);
    }
    if (patch.push !== undefined) {
      if (patch.push.enabled !== undefined) log(`[SECURITY] ${actor} turned the push notifications to the registered phones ${snapshot.push.enabled.value ? "on" : "off"}.`);
      if (patch.push.liveActivity !== undefined) log(`[SECURITY] ${actor} set the Live Activity on the lock screen to ${snapshot.push.liveActivity.enabled.value ? "on" : "off"}, showing ${snapshot.push.liveActivity.level.value}.`);
    }
    if (patch.nodeHealth !== undefined) {
      log(`[SECURITY] ${actor} turned the health of the controller boards (GET /api/ecosystem/node-health) ${snapshot.nodeHealth.enabled.value ? "on" : "off"}.`);
    }
    if (patch.ecosystemHealth !== undefined) {
      log(`[SECURITY] ${actor} turned the health of the ecosystem (GET /api/ecosystem/health) ${snapshot.ecosystemHealth.enabled.value ? "on" : "off"}.`);
    }
    if (patch.twinRelay !== undefined) {
      log(`[SECURITY] ${actor} turned the relay of the live state of the twin (WebSocket /api/twin/ws) ${snapshot.twinRelay.enabled.value ? "on" : "off"}.`);
    }
    if (patch.infoTickets !== undefined) {
      log(`[SECURITY] ${actor} turned the signed tickets of the information routes (POST /api/info/ticket) ${snapshot.infoTickets.enabled.value ? "on" : "off"}.`);
    }
    if (patch.deviceTokens !== undefined) {
      log(`[SECURITY] ${actor} turned the device tokens (POST /api/admin/device-tokens, POST /api/device/login) ${snapshot.deviceTokens.enabled.value ? "on" : "off"}.`);
    }
    if (patch.updateCheck !== undefined) {
      log(`[SECURITY] ${actor} turned the look at the newest published versions (GET /api/admin/updates) ${snapshot.updateCheck.enabled.value ? "on (this server now asks GitHub)" : "off"}.`);
    }
    if (patch.maintenance !== undefined) {
      log(`[SECURITY] ${actor} turned the maintenance routes (/api/admin/maintenance) ${snapshot.maintenance.enabled.value ? "on (an administrator can now install, go back and prune releases)" : "off"}.`);
    }
    if (patch.atc !== undefined) {
      log(`[SECURITY] ${actor} turned the reset of the arm state of the tool changers (POST /api/tool-arms/reset) ${snapshot.atc.resetEnabled.value ? "on (an administrator can now put back the arm state of a stopped, disarmed robot)" : "off"}.`);
    }
    if (patch.updateManifest?.flashEnabled !== undefined) {
      log(`[SECURITY] ${actor} turned the firmware flash with a signed update manifest (POST /api/hardware/canota/flash) ${snapshot.updateManifest.flashEnabled.value ? "on (a flash may now be vouched for by a manifest signed with a trusted key)" : "off"}.`);
    }
    if (patch.operatorPin?.enabled !== undefined) {
      log(`[SECURITY] ${actor} turned the order that resets the operator PIN of the display (POST /api/admin/operator-pin/reset) ${snapshot.operatorPin.enabled.value ? "on (an administrator with a recent sign-in and a one-time code can now make the display forget its PIN)" : "off"}.`);
    }
    if (patch.detectionHef?.acceptLoadedReports !== undefined) {
      log(`[SECURITY] ${actor} turned the reports of loaded models of DETECTION-HEF ${snapshot.detectionHef.acceptLoadedReports.value ? "on" : "off"}.`);
    }
    if (patch.discovery !== undefined) {
      log(`[SECURITY] ${actor} ${snapshot.discovery.advertiseAddress.value ? "let" : "stopped"} GET /api/hydra-info list${snapshot.discovery.advertiseAddress.value ? "" : "ing"} the addresses of this server to clients that are not signed in.`);
    }
    if (patch.auth?.serviceIdentity !== undefined) {
      log(`[SECURITY] ${actor} turned the identity of this server in its calls to the services ${snapshot.auth.serviceIdentity.enabled.value ? "ON (a service with its identity key on now receives a signed token)" : "off (a service with its identity key on will refuse this server)"}.`);
    }
    if (patch.auth?.jwtAlgorithm !== undefined || patch.auth?.acceptHs256 !== undefined) {
      log(`[SECURITY] ${actor} set the sign-in tokens: signed with ${snapshot.auth.jwtAlgorithm.value}${snapshot.auth.jwtAlgorithm.value === "EdDSA" ? ` (public keys at /.well-known/jwks.json), HS256 tokens ${snapshot.auth.acceptHs256.value ? "still accepted" : "REFUSED"}` : ""}.`);
    }
    if (patch.presence !== undefined) {
      log(`[SECURITY] ${actor} set the dead-man of the presence of the operator (POST /api/operator/presence): ${snapshot.presence.enabled.value ? "on" : "off"}, a lost heartbeat will ${snapshot.presence.action.value === "slow" ? "slow the robots down" : snapshot.presence.action.value === "pause" ? "pause the robots" : snapshot.presence.action.value === "stop" ? "stop the robots" : "only warn (no robot is touched)"}.`);
    }
    if (patch.bridgeGateway !== undefined) {
      log(`[SECURITY] ${actor} turned the gateway to the machine bridges (GET /api/bridges, POST /api/bridges/:name/cmd/:verb) ${snapshot.bridgeGateway.enabled.value ? "on" : "off"}.`);
    }
    if (patch.trustedNetworks !== undefined) {
      log(`[SECURITY] ${actor} turned the trusted networks ${snapshot.trustedNetworks.enabled.value ? "ON (administering the server and signing in without the second factor are refused from outside the listed networks)" : "off"}.`);
    }
    if (patch.rul !== undefined) {
      log(`[SECURITY] ${actor} turned the remaining-useful-life relay for operators (POST /api/ai/anomaly-detector/rul) ${snapshot.rul.enabled.value ? "on" : "off"}.`);
    }
    if (patch.safety?.signGlobalStop !== undefined || patch.safety?.globalStopKey !== undefined) {
      const s = snapshot.safety.globalStopSigning;
      log(`[SECURITY] ${actor} ${stopKeyWrite === null ? "removed the global stop key" : stopKeyWrite === undefined ? "kept the global stop key" : "stored a new global stop key"}; the release of the global stop is ${s.value ? "SIGNED (only bridges with the same key end their stop)" : "not signed"}.`);
    }
    if (patch.safety !== undefined) {
      log(`[SECURITY] ${actor} ${snapshot.safety.publishGlobalStop.value ? "allowed" : "forbade"} announcing a global stop on the MQTT bridge; motion commands are ${snapshot.safety.latchGlobalStop.value ? "refused while the global stop is on" : "not held back by the global stop"}; the F-RAM erase of the brain is ${snapshot.safety.framErase.value ? "on" : "off"}; the emergency stop watch is ${snapshot.safety.estopWatchMs.value ? `every ${snapshot.safety.estopWatchMs.value} ms` : "off"}.`);
    }
    if (patch.jobDispatcher !== undefined) {
      const jd = snapshot.jobDispatcher;
      log(`[SECURITY] ${actor} set the job dispatcher options: delivery of its stop requests ${jd.stopRelay.enabled.value ? "ON" : "off"} (${Object.keys(jd.stopRelay.robotMap).length} robot(s) mapped; it applies on the next start), the execution of the assigned jobs ${jd.executor.enabled.value ? (jd.executor.live.value ? "ON and LIVE (it moves the robots)" : "on as a dry run") : "off"}, replanning without a confirmed stop ${jd.replan.allowUnconfirmed.value ? "ALLOWED" : "not allowed"}, wait for the confirmation ${jd.replan.stopAckTimeoutSeconds.value} s (the dispatcher reads this on its next start).`);
    }
    if (patch.mavlink !== undefined) {
      log(`[SECURITY] ${actor} set MAVLink signing ${snapshot.mavlink.signing ? "on" : "OFF"}${snapshot.mavlink.signing && snapshot.mavlink.signingAllowUnsigned.value ? " (unsigned messages still accepted)" : ""}; the bridge applies it on its next start.`);
    }
    if (patch.tls !== undefined) log(`[SECURITY] ${actor} set TLS to ${snapshot.tls.enabled ? "enabled" : "disabled"}; it applies on the next start.`);
    return { snapshot, warnings, appliesOnRestart };
  }
}

/** The address of the broker without a user name or password typed into it. */
function redactMqttUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return "";
  }
}
