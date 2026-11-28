/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import { app, BrowserWindow, ipcMain } from "electron";
import { isValidIP, isLocalhostAddress, getRokuOS } from "../helpers/util";
import { ECP_PORT, ICONS_DIR, SSDP_PORT } from "../constants";
import { iconFileName } from "../helpers/hash"; // also installs String.prototype.hashCode, used by genAppRegistry
import { requestEngineData } from "./engineData";
import { Server as SSDP } from "@lvcabral/node-ssdp";
import xmlbuilder from "xmlbuilder";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Bundled, this module lives at app/main.js so __dirname is app/, alongside the copied
// images/ and web/ directories. Loaded directly from source -- by the tests -- __dirname
// is src/server/ and the same assets sit in src/app/. Resolve once, preferring the
// bundled layout, so both arrangements use one code path.
const ASSET_BASE =
    [__dirname, path.join(__dirname, "..", "app")].find((base) => fs.existsSync(path.join(base, "images"))) ??
    __dirname;

const WebSocket = require("ws");
const url = require("node:url");
const DEBUG = false;
const MAC = getMacAddress();
const UDN = "138aedd0-d6ad-11eb-b8bc-" + MAC.replaceAll(/:\s*/g, "");
let window;
let device;
let ecp;
let ssdp;
let ssdpSerial;
let currentApp;
let localOnly = false;
let ecpPort = ECP_PORT;
let rendezvousTrackingEnabled = false;
const rendezvousQueue = [];
let rendezvousDropCount = 0;
let pendingRendezvousResolve = null;
let wss;

const APP_ID_UNSAFE = /[^a-zA-Z0-9_\-.]/g;
const sanitizeAppId = (id) => (id ?? "").replaceAll(APP_ID_UNSAFE, "");

// restana leaves path params percent-encoded, and ECP clients encode Lit_ characters (Lit_%20 is a space).
function decodeKey(key) {
    try {
        return decodeURIComponent(key);
    } catch {
        return key;
    }
}

ipcMain.on("currentApp", (_, data) => {
    currentApp = data;
});

let ecpEnabled = false;
/** @returns {boolean} - True while the server is bound */
export function isECPEnabled() {
    return ecpEnabled;
}
export function initECP() {
    device = globalThis.sharedObject.deviceInfo;
}
function startSSDPServer(port) {
    // The serial number reaches the main process from the renderer after the services start; an
    // advertisement made before that would name the device "uuid:roku:ecp:undefined", which no two
    // simulators could tell apart. refreshSSDPIdentity() starts it once the serial is known.
    if (!device?.serialNumber) {
        return;
    }
    ssdpSerial = device.serialNumber;
    ssdp = new SSDP({
        location: { port: port, path: "/" },
        adInterval: 120000,
        ttl: 3600,
        udn: `uuid:roku:ecp:${device.serialNumber}`,
        ssdpSig: "Roku UPnP/1.0 Roku/9.1.0",
        ssdpPort: SSDP_PORT,
        suppressRootDeviceAdvertisements: true,
        headers: { "device-group.roku.com": "46F5CCE2472F2B14D77" },
    });
    ssdp.addUSN("roku:ecp");
    ssdp._usns["roku:ecp"] = `uuid:roku:ecp:${device.serialNumber}`;
    ssdp.start().catch((e) => {
        window.webContents.send("console", `Failed to start SSDP server:${e.message}`, true);
    });
}

function stopSSDPServer() {
    if (ssdp) {
        ssdp.stop();
        ssdp = undefined;
    }
    ssdpSerial = undefined;
}

/**
 * Starts the SSDP advertisement, or restarts it, when the device's serial number is not the one it
 * announces (see startSSDPServer). Does nothing while ECP is off or limited to this machine.
 */
export function refreshSSDPIdentity() {
    if (!ecpEnabled || localOnly || ssdpSerial === device?.serialNumber) {
        return;
    }
    stopSSDPServer();
    startSSDPServer(ecpPort);
}

/**
 * Closes the ECP-2 sessions opened from other machines. The upgrade handler only filters new
 * connections, so a session established while remote access was allowed would otherwise keep
 * receiving events after the user turned it off.
 */
function destroyRemoteSessions() {
    for (const ws of wss?.clients ?? []) {
        if (!isLocalhostAddress(ws.remoteAddress)) {
            ws.terminate();
        }
    }
}

export function setECPLocalOnly(value) {
    localOnly = value;
    if (!ecpEnabled) return;
    if (localOnly) {
        stopSSDPServer();
        destroyRemoteSessions();
    } else if (!ssdp) {
        startSSDPServer(ecpPort);
    }
}
export function enableECP(win, port = ECP_PORT, { localOnly: lo = false } = {}) {
    window = win ?? BrowserWindow.fromId(1);
    if (ecpEnabled) {
        return; // already started do nothing
    }
    localOnly = lo;
    ecpPort = port;
    // Create ECP Server
    ecp = require("restana")({
        ignoreTrailingSlash: true,
    });
    ecp.getServer().on("error", (error) => {
        window.webContents.send("console", `Failed to start ECP server:${error.message}`, true);
    });
    ecp.use((req, res, next) => {
        if (localOnly && !isLocalhostAddress(req.socket.remoteAddress)) {
            res.send("Forbidden", 403);
            return;
        }
        return next();
    });
    ecp.get("/", sendDeviceRoot);
    ecp.get("/device-image.png", sendDeviceImage);
    ecp.get("/ecp_SCPD.xml", sendScpdXML);
    ecp.get("/dial_SCPD.xml", sendScpdXML);
    ecp.get("/query/device-info", sendDeviceInfo);
    ecp.get("//query/device-info", sendDeviceInfo);
    ecp.get("/query/apps", sendApps);
    ecp.get("/query/active-app", sendActiveApp);
    ecp.get("/query/media-player", sendMediaPlayer);
    ecp.get("/query/icon/:appID", sendAppIcon);
    ecp.get("/query/registry/:appID", sendRegistry);
    ecp.get("/query/graphics-frame-rate", sendGraphicsFrameRate);
    ecp.get("/query/app-state/:appID", sendAppState);
    ecp.get("/query/app-ui", sendAppUi);
    ecp.get("/query/chanperf", sendChanperf);
    ecp.get("/query/chanperf/:appID", sendChanperf);
    ecp.get("/query/r2d2-bitmaps", sendR2D2Bitmaps);
    ecp.get("/query/app-object-counts/:appID", sendAppObjectCounts);
    ecp.get("/query/sgnodes", sendSgNodes);
    ecp.get("/query/sgnodes/:scope", sendSgNodes);
    ecp.get("/query/sgnodes/nodes/:nodeId", sendSgNodes);
    ecp.get("/query/sgrendezvous", sendRendezvousQuery);
    ecp.post("/sgrendezvous/track", sendRendezvousTrack);
    ecp.post("/sgrendezvous/track/:channelId", sendRendezvousTrack);
    ecp.post("/sgrendezvous/untrack", sendRendezvousUntrack);
    ecp.post("/input", sendInput);
    ecp.post("/input/:appID", sendInput);
    ecp.post("/launch/:appID", sendLaunchApp);
    ecp.post("/exit-app/:appID", sendExitApp);
    ecp.post("/keypress/:key", sendKeyPress);
    ecp.post("/keydown/:key", sendKeyDown);
    ecp.post("/keyup/:key", sendKeyUp);
    if (DEBUG) {
        ecp.use((req, res, next) => {
            console.log(req.url, req.method, req.headers);
            return next();
        });
    }
    ecp.start(port)
        .catch((error) => {
            window.webContents.send("console", `ECP server error:${error.message}`, true);
        })
        .then((server) => {
            ecpEnabled = true;
            notifyAll("enabled", true);
            // Skip SSDP advertisement when remote access is disabled — the device
            // should not appear to LAN scanners if it won't accept their connections.
            if (localOnly) {
                stopSSDPServer();
            } else {
                startSSDPServer(port);
            }
            // Create ECP-2 WebSocket Server
            wss = new WebSocket.Server({ noServer: true });
            wss.on("connection", function connection(ws, request) {
                // Kept on the socket so a later switch to local-only can tell which sessions
                // came from the network without reaching into the ws library internals.
                ws.remoteAddress = request.socket.remoteAddress;
                const auth = `{"notify":"authenticate","param-challenge":"jONQirQ3WxSQWdI9Zn0enA==","timestamp":"${process
                    .uptime()
                    .toFixed(3)}"}`;
                if (DEBUG) {
                    console.log("received connection!", auth);
                }
                ws.send(auth);
                ws.on("message", function incoming(message) {
                    processRequest(ws, message);
                });
                ws.on("ping", function heartbeat(p) {
                    ws.pong();
                });
            });
            server.on("upgrade", function upgrade(request, socket, head) {
                if (localOnly && !isLocalhostAddress(request.socket.remoteAddress)) {
                    socket.destroy();
                    return;
                }
                const pathname = url.parse(request.url).pathname;
                if (pathname === "/ecp-session") {
                    if (DEBUG) {
                        console.log("ecp-2 websocket session started!");
                    }
                    wss.handleUpgrade(request, socket, head, function done(ws) {
                        wss.emit("connection", ws, request);
                    });
                } else {
                    socket.destroy();
                }
            });
        });
}

export function disableECP() {
    if (ecpEnabled) {
        if (ecp) {
            ecp.close();
        }
        stopSSDPServer();
        ecpEnabled = false;
        notifyAll("enabled", false);
    }
}

// Observers Handling
const observers = new Map();
export function subscribeECP(observerId, observerCallback) {
    observers.set(observerId, observerCallback);
}
export function unsubscribeECP(observerId) {
    observers.delete(observerId);
}
function notifyAll(eventName, eventData) {
    for (const callback of observers.values()) {
        callback(eventName, eventData);
    }
}

// ECP-2 WebSocket API
export function processRequest(ws, message) {
    if (message) {
        if (DEBUG) {
            console.log("received: %s", message);
        }
        let reply = "";
        let msg;
        try {
            msg = JSON.parse(message);
        } catch (error) {
            console.warn("invalid ecp-2 message:", message);
            return;
        }
        const statusOK = `"response":"${msg["request"]}","response-id":"${msg["request-id"]}","status":"200","status-msg":"OK"`;
        if (msg["request"] === "authenticate" && msg["param-response"]) {
            reply = `{${statusOK}}`;
        } else if (msg["request"]?.startsWith("query")) {
            reply = queryReply(msg, statusOK);
        } else if (msg["request"] === "launch") {
            notifyAll("launch", { appID: sanitizeAppId(msg["param-channel-id"]) });
            reply = `{${statusOK}}`;
        } else if (msg["request"] === "key-press") {
            window.webContents.send("postKeyPress", msg["param-key"], 300, 50);
            reply = `{${statusOK}}`;
        } else {
            // Reply OK to any other request, including "request-events"
            reply = `{${statusOK}}`;
        }
        if (DEBUG) {
            console.log(`replying: ${msg["request-id"]}:${msg["request"]} with ${reply}`);
        }
        ws.send(reply);
    }
}

export function queryReply(msg, statusOK) {
    const request = msg["request"];
    const xml = `<?xml version="1.0" encoding="UTF-8" ?>`;
    const xml64 = Buffer.from(xml).toString("base64");
    const template = `{"content-data":"$data","content-type":"text/xml; charset='utf-8'",${statusOK}}`;
    let reply = `{${statusOK}}`;
    if (request === "query-device-info") {
        reply = template.replace("$data", genDeviceInfoXml(true));
    } else if (request === "query-themes") {
        reply = template.replace("$data", genThemesXml(true));
    } else if (request === "query-screensavers") {
        reply = template.replace("$data", genScrsvXml(true));
    } else if (request === "query-apps") {
        reply = template.replace("$data", genAppsXml(true));
    } else if (request === "query-icon") {
        reply = template.replace("$data", genAppIcon(msg["param-channel-id"], true));
        reply = reply.replace("text/xml", "image/png");
    } else if (request === "query-tv-active-channel") {
        reply = template.replace("$data", genActiveApp(true));
    } else if (msg["request"] === "query-media-player") {
        reply = template.replace("$data", xml64);
    } else if (msg["request"] === "query-audio-device") {
        reply = template.replace("$data", xml64);
    } else if (msg["request"] === "query-textedit-state") {
        const content = Buffer.from(`{"textedit-state":{"textedit-id":"none"}}`).toString("base64");
        reply = template.replace("$data", content);
        reply = reply.replace("text/xml", "application/json");
    }
    return reply;
}

// ECP REST API Methods
function sendDeviceRoot(req, res) {
    res.setHeader("content-type", "application/xml");
    res.send(genDeviceRootXml());
}

function sendDeviceInfo(req, res) {
    res.setHeader("content-type", "application/xml");
    res.send(genDeviceInfoXml(false));
}

function sendApps(req, res) {
    res.setHeader("content-type", "application/xml");
    res.send(genAppsXml(false));
}

function sendActiveApp(req, res) {
    res.setHeader("content-type", "application/xml");
    res.send(genActiveApp(false));
}

// The player state lives in the renderer, next to the video element. Automation polls this
// endpoint in tight loops, so a renderer that doesn't answer falls back to "close" quickly.
const MEDIA_PLAYER_TIMEOUT_MS = 1000;
const pendingMediaPlayer = new Map();
let mediaPlayerRequestId = 0;

function sendMediaPlayer(req, res) {
    const requestId = ++mediaPlayerRequestId;
    const reply = (info) => {
        clearTimeout(timeout);
        pendingMediaPlayer.delete(requestId);
        res.setHeader("content-type", "application/xml");
        res.send(genMediaPlayer(false, info));
    };
    const timeout = setTimeout(() => reply(undefined), MEDIA_PLAYER_TIMEOUT_MS);
    pendingMediaPlayer.set(requestId, reply);
    window?.webContents.send("requestMediaPlayer", requestId);
}

ipcMain.on("mediaPlayer", (_, data) => {
    pendingMediaPlayer.get(data?.requestId)?.(data?.info);
});

function sendDeviceImage(req, res) {
    let image = fs.readFileSync(path.join(ASSET_BASE, "images", "device-image.png"));
    res.setHeader("content-type", "image/png");
    res.send(image);
}

function sendScpdXML(req, res) {
    let file = fs.readFileSync(path.join(ASSET_BASE, "web", "ecp_SCPD.xml"));
    res.setHeader("content-type", "application/xml");
    res.send(file);
}

function sendAppIcon(req, res) {
    res.setHeader("content-type", "image/png");
    res.send(genAppIcon(sanitizeAppId(req.params.appID), false));
}

function sendRegistry(req, res) {
    res.setHeader("content-type", "application/xml");
    res.send(genAppRegistry(sanitizeAppId(req.params.appID), false));
}

async function sendGraphicsFrameRate(req, res) {
    const fps = await requestAppData("frameRate");
    res.setHeader("content-type", "application/xml");
    res.send(genGraphicsFrameRate(fps, false));
}

function sendAppState(req, res) {
    res.setHeader("content-type", "application/xml");
    res.send(genAppState(sanitizeAppId(req.params.appID), false));
}

function sendInput(req, res) {
    const params = req.query ?? {};
    const sourceIp = req.socket.remoteAddress;
    if (sourceIp?.startsWith("::ffff:")) {
        params.source_ip_addr = sourceIp.slice(7);
    } else if (sourceIp?.startsWith("::1")) {
        params.source_ip_addr = "127.0.0.1";
    } else if (isValidIP(sourceIp)) {
        params.source_ip_addr = sourceIp;
    }
    window.webContents.send("postInputParams", params);
    res.end();
}

function sendLaunchApp(req, res) {
    notifyAll("launch", { appID: sanitizeAppId(req.params.appID), query: req.query });
    res.end();
}

function sendExitApp(req, res) {
    window?.webContents.send("closeChannel", "EXIT_USER_NAV", sanitizeAppId(req.params.appID));
    res.end();
}

function sendKeyDown(req, res) {
    window.webContents.send("postKeyDown", decodeKey(req.params.key));
    res.end();
}

function sendKeyUp(req, res) {
    window.webContents.send("postKeyUp", decodeKey(req.params.key));
    res.end();
}

function sendKeyPress(req, res) {
    window.webContents.send("postKeyPress", decodeKey(req.params.key));
    res.end();
}

function sendRendezvousTrack(req, res) {
    rendezvousTrackingEnabled = true;
    rendezvousQueue.length = 0;
    rendezvousDropCount = 0;
    window?.webContents.send("setRendezvousTracking", true);
    res.setHeader("content-type", "application/xml");
    res.send(genSgRendezvousStatusXml(true));
}

function sendRendezvousUntrack(req, res) {
    rendezvousTrackingEnabled = false;
    window?.webContents.send("setRendezvousTracking", false);
    res.setHeader("content-type", "application/xml");
    res.send(genSgRendezvousStatusXml(false));
}

function sendRendezvousQuery(req, res) {
    if (!rendezvousTrackingEnabled) {
        // Not tracking — return immediately with no events
        res.setHeader("content-type", "application/xml");
        res.send(genSgRendezvousQueryXml([], 0, false));
        return;
    }
    // Request queued events from the renderer/engine
    window?.webContents.send("requestRendezvousEvents");
    const timeout = setTimeout(() => {
        pendingRendezvousResolve = null;
        res.setHeader("content-type", "application/xml");
        // Fallback: return whatever is in the local queue
        const events = rendezvousQueue.splice(0);
        const dropCount = rendezvousDropCount;
        rendezvousDropCount = 0;
        res.send(genSgRendezvousQueryXml(events, dropCount, rendezvousTrackingEnabled));
    }, 2000);
    pendingRendezvousResolve = (data) => {
        clearTimeout(timeout);
        pendingRendezvousResolve = null;
        const events = data?.events ?? [];
        const dropCount = data?.dropCount ?? 0;
        res.setHeader("content-type", "application/xml");
        res.send(genSgRendezvousQueryXml(events, dropCount, rendezvousTrackingEnabled));
    };
}

ipcMain.on("rendezvousEvents", (_, data) => {
    if (pendingRendezvousResolve) {
        pendingRendezvousResolve(data);
    }
});

// The renderer asks the engine for the scene, which the render thread serializes from its message
// loop. Each request carries an id so concurrent queries each get their own answer.
const APP_UI_TIMEOUT_MS = 3000;
const pendingAppUi = new Map();
let appUiRequestId = 0;

function sendAppUi(req, res) {
    if (!isAppRunning()) {
        sendQueryXml(res, genAppUiXml(undefined, "notRunning"));
        return;
    }
    const requestId = ++appUiRequestId;
    const reply = (sceneXml) => {
        clearTimeout(timeout);
        pendingAppUi.delete(requestId);
        sendQueryXml(res, genAppUiXml(sceneXml, queryFailure()), sceneXml === undefined);
    };
    const timeout = setTimeout(() => reply(undefined), APP_UI_TIMEOUT_MS);
    pendingAppUi.set(requestId, reply);
    window?.webContents.send("requestAppUi", requestId);
}

ipcMain.on("appUi", (_, data) => {
    pendingAppUi.get(data?.requestId)?.(data?.xml);
});

/**
 * Asks the running app's engine for data only it has.
 * @param {string} kind - `bitmaps`, `objectCounts`, `sgNodes` or `frameRate`
 * @param {string} [arg] - The request's argument (the sgnodes scope)
 * @returns {Promise<any>} The data, or undefined when no app answered in time
 */
async function requestAppData(kind, arg) {
    return isAppRunning() ? requestEngineData(window, kind, arg) : undefined;
}

/** The renderer sends the app on load (before it is flagged running) and an empty id on exit. */
export function isAppRunning() {
    return Boolean(currentApp?.id);
}

/** Why an engine query got no data, worded as a device words it. */
const QUERY_ERRORS = {
    notRunning: "Channel not running",
    timeout: "Plugin RPC event timed out",
    invalid: "Invalid argument",
};

/** @returns {"notRunning"|"timeout"} Why the running app's engine sent no data */
function queryFailure() {
    return isAppRunning() ? "timeout" : "notRunning";
}

/**
 * Sends a query's XML. A device answers a query the busy app did not get to with HTTP 202.
 * @param {object} res - The HTTP response object
 * @param {string} xml - The response body
 * @param {boolean} [timedOut] - Whether the app did not answer in time
 */
function sendQueryXml(res, xml, timedOut = false) {
    res.setHeader("content-type", "application/xml");
    if (timedOut && isAppRunning()) {
        res.statusCode = 202;
    }
    res.send(xml);
}

async function sendChanperf(req, res) {
    const seconds = Number.parseFloat(req.query?.["duration-seconds"] ?? "1");
    const xml = await genChanperfXml(Number.isFinite(seconds) ? seconds : 1);
    res.setHeader("content-type", "application/xml");
    res.send(xml);
}

async function sendR2D2Bitmaps(req, res) {
    const data = await requestAppData("bitmaps");
    res.setHeader("content-type", "application/xml");
    res.send(genR2D2BitmapsXml(data));
}

async function sendAppObjectCounts(req, res) {
    const appID = sanitizeAppId(req.params.appID);
    const counts = appID === currentApp?.id || appID === "dev" ? await requestAppData("objectCounts") : undefined;
    res.setHeader("content-type", "application/xml");
    res.send(genAppObjectCountsXml(counts));
}

async function sendSgNodes(req, res) {
    const { scope = "all" } = req.params;
    const nodeId = req.params.nodeId === undefined ? undefined : decodeKey(req.params.nodeId);
    const id = nodeId ?? (scope === "nodes" ? req.query?.["node-id"] : undefined);
    const valid = id !== undefined || scope === "all" || scope === "roots";
    const data = valid ? await requestAppData("sgNodes", id === undefined ? scope : `nodes:${id}`) : undefined;
    const failure = valid ? queryFailure() : "invalid";
    const xml = genSgNodesXml(id === undefined ? scope : "nodes", data, req.query?.count_only === "true", failure);
    sendQueryXml(res, xml, data === undefined && failure === "timeout");
}

// Content Generation Functions
export function genDeviceRootXml() {
    const xml = xmlbuilder.create("root").att("xmlns", "urn:schemas-upnp-org:device-1-0");
    const spec = xml.ele("specVersion");
    spec.ele("major", {}, 1);
    spec.ele("minor", {}, 0);
    const xmlDevice = xml.ele("device");
    xmlDevice.ele("deviceType", {}, "urn:roku-com:device:player:1-0");
    xmlDevice.ele("friendlyName", {}, device.friendlyName);
    xmlDevice.ele("manufacturer", {}, "Roku");
    xmlDevice.ele("manufacturerURL", {}, "https://www.roku.com/");
    xmlDevice.ele("modelDescription", {}, app.getName());
    xmlDevice.ele("modelName", {}, getModelName(device.deviceModel));
    xmlDevice.ele("modelNumber", {}, device.deviceModel);
    xmlDevice.ele("modelURL", {}, "https://www.lvcabral.com/brs/");
    xmlDevice.ele("serialNumber", {}, device.serialNumber);
    xmlDevice.ele("UDN", {}, `uuid:${UDN}`);
    const xmlIcons = xmlDevice.ele("iconList");
    const xmlIcon = xmlIcons.ele("icon");
    xmlIcon.ele("mimetype", {}, "image/png");
    xmlIcon.ele("width", {}, "360");
    xmlIcon.ele("height", {}, "219");
    xmlIcon.ele("depth", {}, "8");
    xmlIcon.ele("url", {}, "device-image.png");
    const xmlList = xmlDevice.ele("serviceList");
    const xmlService = xmlList.ele("service");
    xmlService.ele("serviceType", {}, "urn:roku-com:service:ecp:1");
    xmlService.ele("serviceId", {}, "urn:roku-com:serviceId:ecp1-0");
    xmlService.ele("controlURL");
    xmlService.ele("eventSubURL");
    xmlService.ele("SCPDURL", {}, "ecp_SCPD.xml");
    const xmlDial = xmlList.ele("service");
    xmlDial.ele("serviceType", {}, "urn:dial-multiscreen-org:service:dial:1");
    xmlDial.ele("serviceId", {}, "urn:dial-multiscreen-org:serviceId:dial1-0");
    xmlDial.ele("controlURL");
    xmlDial.ele("eventSubURL");
    xmlDial.ele("SCPDURL", {}, "dial_SCPD.xml");
    return xml.end({ pretty: true });
}

export function genDeviceInfoXml(encrypt) {
    const xml = xmlbuilder.create("device-info");
    const modelName = getModelName(device.deviceModel);
    xml.ele("udn", {}, UDN);
    if (encrypt) {
        xml.ele("virtual-device-id", {}, device.serialNumber);
    }
    xml.ele("serial-number", {}, device.serialNumber);
    xml.ele("device-id", {}, device.serialNumber);
    xml.ele("advertising-id", {}, device.RIDA);
    xml.ele("user-profile-type", {}, "none");
    xml.ele("vendor-name", {}, "Roku");
    xml.ele("model-name", {}, modelName);
    xml.ele("model-number", {}, device.deviceModel);
    xml.ele("model-region", {}, device.countryCode);
    xml.ele("is-tv", {}, modelName.toLowerCase().includes("tv"));
    xml.ele("is-stick", {}, modelName.toLowerCase().includes("stick"));
    xml.ele("ui-resolution", {}, device.displayMode);
    xml.ele("wifi-mac", {}, MAC);
    xml.ele("ethernet-mac", {}, MAC);
    xml.ele("network-type", {}, "wifi");
    xml.ele("network-name", {}, device.connectionInfo?.ssid ?? "Local");
    xml.ele("friendly-device-name", {}, device.friendlyName);
    xml.ele("friendly-model-name", {}, modelName);
    xml.ele("default-device-name", {}, `${device.friendlyName} - ${device.serialNumber}`);
    xml.ele("user-device-name", {}, device.friendlyName);
    xml.ele("build-number", {}, device.firmwareVersion);
    xml.ele("software-version", {}, getRokuOS(device.firmwareVersion));
    xml.ele("software-build", {}, getRokuOS(device.firmwareVersion, false));
    xml.ele("secure-device", {}, true);
    xml.ele("ecp-setting-mode", {}, "enabled");
    xml.ele("language", {}, device.locale.split("_")[0]);
    xml.ele("country", {}, device.countryCode);
    xml.ele("locale", {}, device.locale);
    xml.ele("closed-caption-mode", {}, device.captionMode);
    xml.ele("time-zone-auto", {}, device.timeZoneAuto);
    xml.ele("time-zone", {}, device.timeZone);
    xml.ele("time-zone-name", {}, device.timeZone);
    xml.ele("time-zone-tz", {}, device.timeZoneIANA);
    xml.ele("time-zone-offset", {}, device.timeZoneOffset);
    xml.ele("clock-format", {}, device.clockFormat);
    xml.ele("uptime", {}, Math.round(process.uptime()));
    xml.ele("power-mode", {}, "PowerOn");
    xml.ele("support-suspend", {}, false);
    xml.ele("support-find-remote", {}, false);
    xml.ele("support-audio-guide", {}, false);
    xml.ele("supports-audio-volume-control", {}, true);
    xml.ele("support-power-control", {}, true);
    xml.ele("support-rva", {}, true);
    xml.ele("developer-enabled", {}, true);
    xml.ele("keyed-developer-id", {}, device.developerId);
    xml.ele("search-enabled", {}, false);
    xml.ele("search-channels-enabled", {}, false);
    xml.ele("voice-search-enabled", {}, false);
    xml.ele("notifications-enabled", {}, true);
    xml.ele("notifications-first-use", {}, false);
    xml.ele("supports-private-listening", {}, false);
    xml.ele("headphones-connected", {}, false);
    xml.ele("supports-ecs-textedit", {}, true);
    xml.ele("supports-ecs-microphone", {}, false);
    xml.ele("supports-wake-on-wlan", {}, false);
    xml.ele("has-play-on-roku", {}, false);
    xml.ele("has-mobile-screensaver", {}, false);
    xml.ele("support-url", {}, "roku.com/support");
    const strXml = xml.end({ pretty: true });
    return encrypt ? Buffer.from(strXml).toString("base64") : strXml;
}

export function genThemesXml(encrypt) {
    const xml = xmlbuilder.create("themes");
    xml.ele("theme", { id: "brand", selected: true }, "Roku (default)");
    xml.ele("theme", { id: "Graphene" }, "Graphene");
    xml.ele("theme", { id: "Brown" }, "Decaf");
    xml.ele("theme", { id: "Space" }, "Nebula");
    const strXml = xml.end({ pretty: true });
    return encrypt ? Buffer.from(strXml).toString("base64") : strXml;
}

export function genScrsvXml(encrypt) {
    const xml = xmlbuilder.create("screensavers");
    xml.ele("screensaver", { default: true, id: "5533", selected: true }, "Roku Digital Clock");
    xml.ele("screensaver", { id: "5534" }, "Roku Analog Clock");
    const strXml = xml.end({ pretty: true });
    return encrypt ? Buffer.from(strXml).toString("base64") : strXml;
}

export function genAppsXml(encrypt) {
    const xml = xmlbuilder.create("apps");
    if (device.appList === undefined || device.appList.length < 2) {
        // Dummy app as Roku Deep Linking Tester requires at least 2 apps
        xml.ele("app", { id: "home", type: "appl", version: "1.0.0" }, "Home");
    }
    if (device?.appList.length) {
        for (const app of device.appList) {
            xml.ele("app", { id: app.id, type: "appl", version: app.version }, app.title);
        }
    }
    const strXml = xml.end({ pretty: true });
    return encrypt ? Buffer.from(strXml).toString("base64") : strXml;
}

function genAppIcon(appID, encrypt) {
    const image = fs.readFileSync(getAppIconPath(appID));
    return encrypt ? image.toString("base64") : image;
}

/**
 * The running app's entry in the app list, which is always first. Matched by path: the renderer
 * identifies a sideloaded package by its path hash, while the list names it "dev" as a device does.
 * @returns {object|undefined} - The app list entry, or undefined when no listed app is running
 */
function getActiveApp() {
    const firstApp = device.appList[0];
    if (!firstApp || !currentApp) {
        return undefined;
    }
    return currentApp.id === firstApp.id || (currentApp.path && currentApp.path === firstApp.path)
        ? firstApp
        : undefined;
}

export function genActiveApp(encrypt) {
    try {
        const xml = xmlbuilder.create("active-app");
        const firstApp = getActiveApp();
        if (firstApp) {
            const id = firstApp.id ?? "home";
            const title = firstApp.title ?? "Home";
            const version = firstApp.version ?? "1.0.0";
            xml.ele("app", { id: id, type: "appl", version: version, "ui-location": id }, title);
        } else {
            const id = currentApp?.id ?? "home";
            xml.ele("app", { id: id, type: "home", version: "1.0.0", "ui-location": id }, "Home");
        }
        const strXml = xml.end({ pretty: true });
        return encrypt ? Buffer.from(strXml).toString("base64") : strXml;
    } catch (error) {
        console.error("Error generating active app XML:", error);
        return "";
    }
}

/**
 * @param {boolean} encrypt Base64-encode the XML
 * @param {object} [info] The engine's `getMediaPlayerInfo()`; without it the player reports closed
 */
export function genMediaPlayer(encrypt, info) {
    try {
        const xml = xmlbuilder.create("player");
        xml.att("state", info?.state ?? "close");
        xml.att("error", info?.error ? "true" : "false");
        const firstApp = getActiveApp();
        let id, title;
        if (firstApp) {
            id = firstApp.id ?? "home";
            title = firstApp.title ?? "Home";
        } else {
            id = currentApp?.id ?? "home";
            title = currentApp?.title ?? "Home";
        }
        xml.ele("plugin", { id: id, name: title, bandwidth: "5000000 bps" });
        if (Number.isFinite(info?.position)) {
            xml.ele("position", {}, `${info.position} ms`);
        }
        if (Number.isFinite(info?.duration)) {
            xml.ele("duration", {}, `${info.duration} ms`);
        }
        if (typeof info?.isLive === "boolean") {
            xml.ele("is_live", { blocked: "false" }, String(info.isLive));
        }
        const strXml = xml.end({ pretty: true });
        return encrypt ? Buffer.from(strXml).toString("base64") : strXml;
    } catch (error) {
        console.error("Error generating media player XML:", error);
        return "";
    }
}

// Code-unit order, as a bare sort() uses: locale-independent, so the XML is the same on every machine.
const compareCodeUnits = (a, b) => (a < b ? -1 : Number(a > b));

export function genAppRegistry(plugin, encrypt) {
    const xml = xmlbuilder.create("plugin-registry");
    const plugins = Array.from(device.appList.values()).map((value) => {
        return value.id;
    });
    let index = plugins.indexOf(plugin);
    if (index >= 0 || plugin.toLowerCase() === "dev") {
        const devId = path.join(app.getPath("userData"), "dev.zip").hashCode();
        const devIdx = plugins.indexOf(devId);
        if (devIdx >= 0) {
            plugins[devIdx] = "dev";
            plugins.sort(compareCodeUnits);
        }
        const regXml = xml.ele("registry");
        regXml.ele("dev-id", {}, device.developerId);
        regXml.ele("plugins", {}, plugins.join());
        regXml.ele("space-available", {}, 32768);
        const secsXml = regXml.ele("sections");
        let curSection = "";
        let scXml, itsXml, itXml;
        // Same startup window as getModelName: spreading an undefined registry would throw.
        // Sorted explicitly by key: a bare .sort() compares the "key,value" string each
        // entry coerces to, which happens to order by key but only by accident. Registry
        // keys are unique, so comparing them alone is equivalent and says what it means.
        const registry = new Map([...(device.registry ?? [])].sort(([keyA], [keyB]) => compareCodeUnits(keyA, keyB)));
        for (const [key, value] of registry) {
            const sections = key.split(".");
            if (sections.length > 2 && sections[0] === device.developerId) {
                if (sections[1] !== curSection) {
                    curSection = sections[1];
                    scXml = secsXml.ele("section");
                    scXml.ele("name", {}, curSection);
                    itsXml = scXml.ele("items");
                }
                itXml = itsXml.ele("item");
                let key = sections[2];
                if (sections.length > 3) {
                    key = sections.slice(2).join(".");
                }
                itXml.ele("key", {}, key);
                itXml.ele("value", {}, value);
            }
        }
        xml.ele("status", {}, "OK");
    } else {
        xml.ele("status", {}, "FAILED");
        xml.ele("error", {}, `Plugin ${plugin} not found`);
    }
    const strXml = xml.end({ pretty: true });
    return encrypt ? Buffer.from(strXml).toString("base64") : strXml;
}

/**
 * Generates the `query/graphics-frame-rate` response.
 * @param {number|undefined} fps - The frames per second the app rendered, undefined when no app answered
 * @param {boolean} encrypt - Whether to return the XML base64 encoded
 * @returns {string} The graphics-frame-rate XML string
 */
export function genGraphicsFrameRate(fps, encrypt) {
    try {
        const xml = xmlbuilder.create("graphics-frame-rate");
        xml.ele("fps", {}, (Number.isFinite(fps) ? fps : 0).toFixed(6));
        xml.ele("timestamp", {}, `${Date.now()}`);
        xml.ele("status", {}, "OK");
        const strXml = xml.end({ pretty: true });
        return encrypt ? Buffer.from(strXml).toString("base64") : strXml;
    } catch (error) {
        console.error("Error generating graphics frame rate XML:", error);
        return "";
    }
}

export function genAppState(appID, encrypt) {
    try {
        const app = device.appList.find((app) => app.id === appID);
        const xml = xmlbuilder.create("app-state");
        xml.ele("app-id", {}, appID);
        if (app) {
            xml.ele("app-title", {}, app.title);
            xml.ele("app-version", {}, app.version);
            xml.ele("app-dev-id", {}, device.developerId);
            xml.ele("state", {}, app.id === currentApp?.id ? "active" : "inactive");
            xml.ele("status", {}, "OK");
        } else {
            xml.ele("status", {}, "FAILED");
            xml.ele("error", {}, `Channel not found: ${appID}`);
        }
        const strXml = xml.end({ pretty: true });
        return encrypt ? Buffer.from(strXml).toString("base64") : strXml;
    } catch (error) {
        console.error("Error generating app state XML:", error);
        return "";
    }
}

/**
 * Generates the `<sgrendezvous>` status response for `sgrendezvous/track` and `sgrendezvous/untrack`.
 * @param {boolean} enabled - Whether tracking is now enabled
 * @returns {string} The status XML string
 */
export function genSgRendezvousStatusXml(enabled) {
    const xml = xmlbuilder.create("sgrendezvous");
    xml.ele("tracking-enabled", {}, enabled);
    xml.ele("status", {}, "OK");
    return xml.end({ pretty: true });
}

/**
 * Generates the `query/app-ui` response around the scene element the engine serialized.
 * @param {string|undefined} sceneXml - The scene element, empty when no scene is shown, or undefined
 *   when no app is running or the engine did not answer in time
 * @param {"notRunning"|"timeout"} [failure] - Why there is no scene element
 * @returns {string} The app-ui XML string
 */
export function genAppUiXml(sceneXml, failure = "timeout") {
    const lines = [`<?xml version="1.0" encoding="UTF-8" ?>`, "<app-ui>"];
    if (sceneXml === undefined) {
        lines.push("\t<status>FAILED</status>", `\t<error>${QUERY_ERRORS[failure]}</error>`);
    } else {
        const app = getActiveApp() ?? currentApp;
        const plugin = xmlbuilder
            .create("plugin", { headless: true })
            .att("id", app?.id ?? "dev")
            .att("name", app?.title ?? "")
            .end();
        lines.push("\t<status>OK</status>", "\t<topscreen>", `\t\t${plugin}`);
        if (sceneXml) {
            const indented = sceneXml.replaceAll(/^/gm, "\t\t\t");
            lines.push(`\t\t<screen type="SGScreen" focused="true">`, indented, "\t\t</screen>");
        }
        lines.push("\t</topscreen>");
    }
    lines.push("</app-ui>");
    return lines.join("\n");
}

/**
 * Generates the `query/chanperf` response in a device's shape, measured on the simulator's renderer
 * process, which hosts the interpreter (and every Task thread). CPU is the share of all host cores
 * used over `durationSeconds`, as a device reports it; the user/sys split is not available, so all of
 * it is reported as user time. Memory is the process's resident set; `limit` is the host's RAM.
 * Like a device, a window of 0.1 s or less reports memory only.
 * @param {number} durationSeconds - How long to sample CPU usage, clamped to 0..10 s
 * @returns {Promise<string>} The chanperf XML string
 */
export async function genChanperfXml(durationSeconds) {
    const xml = xmlbuilder.create("chanperf");
    const perf = await sampleChanperf(durationSeconds);
    if (!perf) {
        xml.ele("status", {}, "FAILED");
        xml.ele("error", {}, "Channel not running: active UI");
        return xml.end({ pretty: true });
    }
    xml.ele("timestamp", {}, `${Date.now()}`);
    const plugin = xml.ele("plugin");
    if (perf.cpu) {
        const cpu = plugin.ele("cpu-percent");
        cpu.ele("duration-seconds", {}, perf.cpu.seconds.toFixed(6));
        cpu.ele("user", {}, perf.cpu.percent.toFixed(1));
        cpu.ele("sys", {}, "0.0");
        const stat = plugin.ele("proc-stat");
        const clockTicks = 100;
        stat.ele("utime", {}, Math.round(perf.cpu.cumulativeSeconds * clockTicks));
        for (const name of ["stime", "cutime", "cstime", "minflt", "majflt", "cminflt", "cmajflt", "starttime"]) {
            stat.ele(name, {}, 0);
        }
        stat.ele("state", {}, perf.cpu.percent >= 1 ? "R" : "S");
        stat.ele("clk-tck", {}, clockTicks);
    }
    const memory = plugin.ele("memory");
    memory.ele("used", {}, perf.memory.used);
    memory.ele("res", {}, perf.memory.used);
    memory.ele("anon", {}, perf.memory.used);
    memory.ele("swap", {}, 0);
    memory.ele("file", {}, 0);
    memory.ele("shared", {}, 0);
    memory.ele("limit", {}, perf.memory.limit);
    plugin.ele("id", {}, currentApp?.id || "dev");
    xml.ele("status", {}, "OK");
    return xml.end({ pretty: true });
}

/**
 * Measures the renderer process, which hosts the interpreter and every Task thread, for `chanperf`.
 * @param {number} durationSeconds - How long to sample CPU usage, clamped to 0..10 s; 0.1 s or
 *   less measures memory only
 * @param {Electron.BrowserWindow} [win] - The simulator window, when ECP was not enabled with one
 * @returns {Promise<{cpu?: {seconds: number, percent: number, cumulativeSeconds: number},
 *   memory: {used: number, limit: number}}|undefined>} The figures, or undefined when no app runs
 */
export async function sampleChanperf(durationSeconds, win = window) {
    const pid = win?.webContents.getOSProcessId?.();
    const sample = () => app.getAppMetrics().find((metric) => metric.pid === pid);
    const start = isAppRunning() ? sample() : undefined;
    if (!start) {
        return undefined;
    }
    const seconds = Math.min(Math.max(durationSeconds, 0), 10);
    const startMs = performance.now();
    let end = start;
    let cpu;
    if (seconds > 0.1) {
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
        end = sample() ?? start;
        const elapsed = (performance.now() - startMs) / 1000;
        const cpuSeconds =
            end.cpu.cumulativeCPUUsage === undefined
                ? (end.cpu.percentCPUUsage / 100) * elapsed
                : end.cpu.cumulativeCPUUsage - (start.cpu.cumulativeCPUUsage ?? 0);
        cpu = {
            seconds: elapsed,
            percent: (Math.max(cpuSeconds, 0) / elapsed / os.cpus().length) * 100,
            cumulativeSeconds: end.cpu.cumulativeCPUUsage ?? 0,
        };
    }
    return { cpu, memory: { used: end.memory.workingSetSize * 1024, limit: os.totalmem() } };
}

/**
 * Generates the `query/r2d2-bitmaps` response in a device's shape (keeping Roku's `sytem-memory`
 * typo): an empty system instance, then the app's, listing the textures the engine holds.
 * @param {object} [data] - The engine's graphics data; an empty snapshot when undefined
 * @returns {string} The r2d2-bitmaps XML string
 */
export function genR2D2BitmapsXml(data) {
    const max = data?.textureMemory?.max ?? 0;
    const xml = xmlbuilder.create("r2d2-bitmaps");
    xml.ele("timestamp", {}, `${data?.timestamp ?? Date.now()}`);
    xml.ele("channel-id", {}, data?.channelId ?? currentApp?.id ?? "dev");
    const instances = xml.ele("graphics-instances");
    const system = instances.ele("rographics");
    system.ele("sytem-memory").ele("used", {}, 0);
    const systemTexture = system.ele("texture-memory");
    systemTexture.ele("used", {}, 0);
    systemTexture.ele("available", {}, max);
    systemTexture.ele("max", {}, max);
    const plugin = instances.ele("rographics");
    plugin.ele("sytem-memory").ele("used", {}, data?.systemMemory?.used ?? 0);
    const texture = plugin.ele("texture-memory");
    texture.ele("used", {}, data?.textureMemory?.used ?? 0);
    texture.ele("available", {}, data?.textureMemory?.available ?? max);
    texture.ele("max", {}, max);
    for (const bitmap of data?.bitmaps ?? []) {
        const element = plugin.ele("bitmap");
        element.ele("width", {}, bitmap.width);
        element.ele("height", {}, bitmap.height);
        element.ele("bpp", {}, bitmap.bpp);
        element.ele("size", {}, bitmap.size);
        element.ele("name", {}, bitmap.name);
    }
    xml.ele("status", {}, "OK");
    return xml.end({ pretty: true });
}

/**
 * Generates the `query/app-object-counts` response in a device's shape. The engine counts live
 * BrightScript components by type, only while resource tracking ("Debug on Crash") is on; it has no
 * byte sizes, so those are left out.
 * @param {Array<{type: string, count: number}>} [counts] - The counts; undefined when no app answered
 * @returns {string} The app-object-counts XML string
 */
export function genAppObjectCountsXml(counts) {
    const xml = xmlbuilder.create("app-object-counts");
    if (counts === undefined) {
        xml.ele("status", {}, "FAILED");
        xml.ele("error", {}, "Channel not running");
        return xml.end({ pretty: true });
    }
    const appInfo = getActiveApp() ?? currentApp;
    xml.ele("timestamp", {}, `${Date.now()}`);
    xml.ele("channel-id", {}, currentApp?.id || "dev");
    xml.ele("channel-title", {}, appInfo?.title ?? "");
    xml.ele("channel-version", {}, appInfo?.version ?? "");
    const outer = xml.ele("objects");
    outer.ele(
        "objects-count",
        {},
        counts.reduce((total, { count }) => total + count, 0)
    );
    const inner = outer.ele("objects");
    for (const { type, count } of counts) {
        const object = inner.ele("object");
        object.ele("type", {}, type);
        object.ele("count", {}, count);
    }
    xml.ele("status", {}, "OK");
    return xml.end({ pretty: true });
}

/**
 * Generates the `query/sgnodes` response in a device's shape, wrapping the node elements the engine
 * serialized. The engine lists only nodes reachable from the scene, so `roots` holds just the scene.
 * @param {string} scope - `all`, `roots` or `nodes`
 * @param {{xml: string, count: number}} [data] - The node elements; undefined when no app answered
 * @param {boolean} [countOnly] - Report only the node count, as `count_only=true` does
 * @param {"notRunning"|"timeout"|"invalid"} [failure] - Why there is no data
 * @returns {string} The sgnodes XML string
 */
export function genSgNodesXml(scope, data, countOnly = false, failure = "timeout") {
    const lines = [`<?xml version="1.0" encoding="UTF-8" ?>`, "<sgnodes>"];
    if (data === undefined) {
        lines.push("\t<status>FAILED</status>", `\t<error>${QUERY_ERRORS[failure]}</error>`);
    } else {
        const appInfo = getActiveApp() ?? currentApp;
        const header = xmlbuilder.create("header", { headless: true });
        header.ele("timestamp", {}, `${Date.now()}`);
        header.ele("channel-id", {}, currentApp?.id || "dev");
        header.ele("channel-title", {}, appInfo?.title ?? "");
        header.ele("channel-version", {}, appInfo?.version ?? "");
        const fields = header.end({ pretty: true, indent: "\t" }).split("\n").slice(1, -1);
        lines.push(...fields);
        const tag = { all: "All_Nodes", roots: "Root_Nodes" }[scope] ?? "Nodes";
        if (countOnly || data.count === 0) {
            lines.push(`\t<${tag} node-count="${data.count}" />`);
        } else {
            lines.push(`\t<${tag} node-count="${data.count}">`, data.xml.replaceAll(/^/gm, "\t\t"), `\t</${tag}>`);
        }
        lines.push("\t<status>OK</status>");
    }
    lines.push("</sgnodes>");
    return lines.join("\n");
}

/**
 * Generates the `<sgrendezvous>` events response for `query/sgrendezvous`.
 * @param {Array} events - Rendezvous events queued since tracking started or the previous query
 * @param {number} dropCount - Number of events dropped because the queue exceeded its cap
 * @param {boolean} tracking - Whether tracking is currently enabled
 * @returns {string} The events XML string
 */
export function genSgRendezvousQueryXml(events, dropCount, tracking) {
    const xml = xmlbuilder.create("sgrendezvous");
    const data = xml.ele("data");
    data.ele("tracking-enabled", {}, tracking);
    data.ele("plugin-id", {}, currentApp?.id ?? "dev");
    data.ele("plugin-title", {}, currentApp?.title ?? "dev");
    data.ele("drop-count", {}, dropCount);
    data.ele("count", {}, events.length);
    for (const event of events) {
        const item = data.ele("item");
        item.ele("id", {}, event.id);
        item.ele("start-tm", {}, event.startTm);
        item.ele("end-tm", {}, event.endTm);
        item.ele("line-number", {}, event.line);
        item.ele("file", {}, event.file);
    }
    xml.ele("timestamp", {}, `${Date.now()}`);
    xml.ele("status", {}, "OK");
    return xml.end({ pretty: true });
}

// Helper Functions

export function getMacAddress() {
    const os = require("node:os");
    const ifaces = os.networkInterfaces();
    let mac = "";
    for (const ifname of Object.keys(ifaces)) {
        if (mac !== "" || ifname.toLowerCase().startsWith("vmware") || ifname.toLowerCase().startsWith("virtualbox")) {
            continue;
        }
        for (const iface of ifaces[ifname]) {
            if ("IPv4" !== iface.family || iface.internal !== false) {
                // skip over internal (i.e. 127.0.0.1) and non-ipv4 addresses
                continue;
            }
            mac = iface.mac;
            break;
        }
    }
    if (mac === "") {
        mac = "87:3e:aa:9f:77:70";
    }
    return mac;
}

function getAppIconPath(appID) {
    const fallbackIcon = path.join(ASSET_BASE, "images", "channel-icon.png");
    // Recompute the on-disk path (helpers/hash.js's iconFileName) rather than parsing it back
    // out of the icon URL.
    const zipPath = device.appList.find((app) => app.id === appID)?.path;
    const iconPath = zipPath ? path.join(app.getPath("userData"), ICONS_DIR, iconFileName(zipPath)) : null;
    return iconPath && fs.existsSync(iconPath) ? iconPath : fallbackIcon;
}

export function getModelName(model) {
    // `models` is populated by the renderer's deviceData message, so it is absent for the
    // first moments after startup. The generic fallback below already covers an unknown
    // model; without the optional chaining it is unreachable and the caller 500s instead.
    const modelName = device.models?.get(model);
    return modelName ? modelName[0].split("(")[0].trim() : `Roku (${model})`;
}
