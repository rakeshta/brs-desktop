/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import { BrowserWindow } from "electron";
import { DEBUG_PORT } from "../constants";
import { HELP_COMMANDS, PRESS_HELP, getHelpText } from "./debugHelp";
import { getPressKey } from "./debugKeys";
import { isLocalhostAddress, destroyRemoteClients, getRokuOS, splitCommand } from "../helpers/util";
import { reloadDevice } from "../helpers/window";
import { checkMenuItem } from "../menu/menuService";
import { requestEngineData } from "./engineData";
import { isAppRunning, sampleChanperf } from "./ecp";
import { formatBitmaps, formatChanperf, formatFree } from "./debugPerf";
import { writeConsole } from "./telnet";
import * as telnet from "net";
import os from "node:os";

/** How long `chanperf` samples CPU usage for each line it prints. */
const CHANPERF_SAMPLE_SECONDS = 0.25;

let server;
let device;
let window;
let settings;
let clientId = 0;
let clients = new Map();
let lines = new Map();
let typeQueue = [];
let isTyping = false;
let rendezvousTrackingEnabled = false;
let localOnly = false;
let chanperfTimer;

let debugEnabled = false;
/** @returns {boolean} - True while the server is bound */
export function isDebugEnabled() {
    return debugEnabled;
}

export function setDebugLocalOnly(value) {
    localOnly = value;
    if (localOnly) {
        destroyRemoteClients(clients);
    }
}
export function enableDebugServer(win, prefs, port = DEBUG_PORT, { localOnly: lo = false } = {}) {
    if (debugEnabled) {
        return;
    }
    localOnly = lo;
    if (!window && win) {
        window = win;
    }
    if (!settings && prefs) {
        settings = prefs;
    }
    server = telnet.createServer();
    server.on("connection", (client) => {
        if (localOnly && !isLocalhostAddress(client.remoteAddress)) {
            client.destroy();
            return;
        }
        let id = clientId;
        clientId++;
        // listen for the actual data from the client
        client.on("data", (data) => {
            processData(data, id);
        });
        // Handle exceptions from the client
        client.on("error", (e) => {
            console.error(`Debug server client error: ${e.message}`);
            client.destroy();
        });
        client.on("close", function () {
            clients.delete(id);
            lines.delete(id);
        });
        device ||= globalThis.sharedObject.deviceInfo;
        const version = getRokuOS(device.firmwareVersion, true, true);
        client.write(`${device.serialNumber} (${device.friendlyName} - ${version})\r\n>`);
        clients.set(id, client);
        lines.set(id, "");
    });
    server.on("listening", () => {
        debugEnabled = true;
        notifyAll("enabled", true);
    });
    server.on("error", (error) => {
        console.error(`Debug server error: ${error.message}`);
    });
    server.listen(port);
}

export function disableDebugServer() {
    if (debugEnabled) {
        if (server) {
            server.close();
            clients.forEach((client, id) => {
                client.destroy();
            });
            clientId = 0;
            clients = new Map();
        }
        stopChanperfRepeat();
        debugEnabled = false;
        notifyAll("enabled", false);
    }
}

// Observers Handling
const observers = new Map();
export function subscribeDebugServer(observerId, observerCallback) {
    observers.set(observerId, observerCallback);
}
export function unsubscribeDebugServer(observerId) {
    observers.delete(observerId);
}
function notifyAll(eventName, eventData) {
    observers.forEach((callback, id) => {
        callback(eventName, eventData);
    });
}

// Data Processing
export function processData(data, id) {
    if (data?.length > 0) {
        const client = clients.get(id);
        let line = lines.get(id);
        const hexData = data.toString("hex");

        // Ignore telnet control characters
        if (data[0] === 0xff || data[0] === 0x03) {
            return;
        }

        line += data.toString();
        if (!hexData.endsWith("0d") && !hexData.endsWith("0a")) {
            lines.set(id, line);
            return;
        }
        sendDebugCommand(line, client);
        lines.set(id, "");
    }
}

function processTypeQueue() {
    if (typeQueue.length === 0) {
        isTyping = false;
        return;
    }
    isTyping = true;
    const step = typeQueue.shift();
    if (step.key === null) {
        if (!step.client.destroyed) {
            step.client.write(">");
        }
        processTypeQueue();
    } else {
        if (!step.client.destroyed) {
            step.window.webContents.send("postKeyPress", step.key);
        }
        setTimeout(processTypeQueue, 300);
    }
}

// Handlers return SUPPRESS_PROMPT when they take responsibility for writing the prompt
// themselves -- the key queue emits it once the last key has been sent, and quitting emits
// none at all. Anything else gets the trailing ">" from sendDebugCommand.
const SUPPRESS_PROMPT = Symbol("suppress-prompt");

/**
 * Handlers for the dev-console command set, keyed by command name. Aliases point at the
 * same function. Each receives the trimmed argument, the client socket, and the raw
 * (untrimmed) argument for the commands that treat whitespace as data.
 */
const commandHandlers = {
    exit: handleQuit,
    quit: handleQuit,
    q: handleQuit,
    help: handleHelp,
    "?": handleHelp,
    genkey: handleGenkey,
    showkey: handleShowkey,
    fps_display: handleFpsDisplay,
    chanperf: handleChanperf,
    clear_launch_caches: handleClearLaunchCaches,
    free: handleFree,
    r2d2_bitmaps: handleR2D2Bitmaps,
    sgperf: handleSgPerf,
    "bsprof-status": handleBsprof,
    "bsprof-pause": handleBsprof,
    "bsprof-resume": handleBsprof,
    loaded_textures: handleLoadedTextures,
    logrendezvous: handleLogRendezvous,
    plugins: handlePlugins,
    remove_plugin: handleRemovePlugin,
    press: handlePress,
    target: handleTarget,
    type: handleType,
};

export function sendDebugCommand(line, client) {
    const expr = splitCommand(line);
    const cmd = expr[0];
    const raw = expr[1] ?? "";
    const arg = raw.trim();

    const handler = commandHandlers[cmd];
    if (handler) {
        if (handler(arg, client, raw) === SUPPRESS_PROMPT) {
            return;
        }
    } else if (cmd !== "") {
        handleUnknown(cmd, client);
    }
    client.write(">");
}

function handleQuit(arg, client) {
    client.write("Quit command received, exiting.\r\n");
    client.destroy();
    return SUPPRESS_PROMPT;
}

function handleHelp(arg, client) {
    client.write(getHelpText(arg));
}

function handleGenkey(arg, client) {
    client.write("Setup your Developer Id in Settings->Device.\r\n");
}

function handleShowkey(arg, client) {
    client.write(`Dev ID: ${device?.developerId ?? "<unkeyed>"}\r\n`);
}

function handleFpsDisplay(arg) {
    const displayOptions = settings?.value("display.options");
    if (displayOptions && window) {
        const shown = displayOptions.includes("perfStats");
        const show = arg === "" ? !shown : arg !== "0";
        if (show !== shown) {
            const options = show ? [...displayOptions, "perfStats"] : displayOptions.filter((o) => o !== "perfStats");
            settings.value("display.options", options);
            window.webContents.send("setPerfStats", show);
            checkMenuItem("perf-stats", show);
        }
    }
}

function handleClearLaunchCaches(arg, client) {
    client.write("Done.\r\n");
}

function handleBsprof(arg, client) {
    client.write("No profiling session\r\n");
}

/**
 * Writes an asynchronous command's output, then the prompt the command suppressed.
 * @param {object} client - The client socket
 * @param {Promise<string>} output - The command's output
 * @returns {symbol} - SUPPRESS_PROMPT
 */
function writeLater(client, output) {
    output.then((text) => {
        if (!client.destroyed) {
            client.write(`${text}>`);
        }
    });
    return SUPPRESS_PROMPT;
}

/** Longest `chanperf -r` repeat: past 2^31 ms a timer fires every millisecond instead. */
const CHANPERF_MAX_REPEAT_SECONDS = 3600;

function handleChanperf(arg, client) {
    const match = /^-r\s+(\d+)$/.exec(arg);
    if ((arg && !match) || Number(match?.[1]) > CHANPERF_MAX_REPEAT_SECONDS) {
        client.write("usage: chanperf [-r <repeat-seconds>]\r\n");
        return undefined;
    }
    stopChanperfRepeat();
    const seconds = match ? Number(match[1]) : 0;
    if (seconds > 0) {
        let sampling = false;
        chanperfTimer = setInterval(async () => {
            if (sampling) {
                return;
            }
            sampling = true;
            try {
                const perf = await sampleChanperf(CHANPERF_SAMPLE_SECONDS, window);
                writeConsole(formatChanperf(perf, seconds));
            } finally {
                sampling = false;
            }
        }, seconds * 1000);
        return undefined;
    }
    if (match) {
        return undefined;
    }
    return writeLater(
        client,
        sampleChanperf(CHANPERF_SAMPLE_SECONDS, window).then((perf) => formatChanperf(perf))
    );
}

function stopChanperfRepeat() {
    clearInterval(chanperfTimer);
    chanperfTimer = undefined;
}

function handleFree(arg, client) {
    client.write(formatFree(os.totalmem(), os.freemem()));
}

function handleR2D2Bitmaps(arg, client) {
    return writeLater(
        client,
        requestBitmaps().then((data) => formatBitmaps(data, "RoGraphics instance (app)"))
    );
}

function handleLoadedTextures(arg, client) {
    if (arg === "overlay") {
        client.write("No textures loaded in the overlay RenderContext\r\n");
        return undefined;
    }
    return writeLater(
        client,
        requestBitmaps().then((data) => formatBitmaps(data, "Loaded textures (main RenderContext)"))
    );
}

async function requestBitmaps() {
    return isAppRunning() ? requestEngineData(window, "bitmaps") : undefined;
}

function handleSgPerf(arg, client) {
    if (!["start", "clear", "report", "stop"].includes(arg)) {
        client.write("usage: sgperf start|clear|report|stop\r\n");
        return undefined;
    }
    return writeLater(
        client,
        requestEngineData(window, "sgPerf", arg).then((text) => text ?? "sgperf: the simulator did not respond\r\n")
    );
}

function handleLogRendezvous(arg, client) {
    let state = arg;
    if (state && ["on", "off"].includes(state)) {
        rendezvousTrackingEnabled = state === "on";
        if (window) {
            window.webContents.send("setRendezvousLog", rendezvousTrackingEnabled);
        }
    } else {
        state ||= rendezvousTrackingEnabled ? "on" : "off";
    }
    if (["on", "off"].includes(state)) {
        client.write(`logrendezvous: rendezvous logging is ${state}\r\n`);
    } else {
        client.write("usage: logrendezvous [on|off]\r\n");
    }
}

function handlePlugins(arg, client) {
    if (device?.appList) {
        for (const app of device.appList) {
            const idStr = app.id.toString().padStart(20, " ");
            client.write(` F-C + S - S6 ${idStr} [usg     0] [ref  0]       ${app.title}, ${app.version}\r\n`);
        }
    }
}

function handleRemovePlugin(arg, client) {
    if (!arg) {
        client.write("Usage: remove_plugin <channel id>\r\n");
    } else if (device?.appList) {
        const index = device.appList.findIndex((app) => app.id === arg || app.id.toString() === arg);
        if (index > -1) {
            const title = device.appList[index].title;
            device.appList.splice(index, 1);
            client.write(`Removed plugin id: ${arg}, name: ${title}\r\n`);
            reloadDevice();
        } else {
            client.write(
                `Failed to remove plugin id: ${arg}, name: unknown. Plugin is NOT installed on the device\r\n`
            );
        }
    }
}

function handleTarget(arg, client) {
    if (!arg) {
        client.write("Usage: target list | <n> | <name> | -p <pid>\r\n");
    } else if (arg === "list" || arg === "0") {
        client.write("* [0] main\r\n");
    } else {
        client.write(`No such target ${arg}\r\n`);
    }
}

function handlePress(arg, client) {
    if (!arg) {
        client.write(PRESS_HELP + "\r\n");
        return undefined;
    }
    // Resolved per call rather than using the cached module-level window, matching the
    // original: the key queue needs whatever window is current.
    const pressWindow = BrowserWindow.fromId(1);
    if (!pressWindow) {
        return undefined;
    }
    for (const char of arg) {
        const key = getPressKey(char);
        if (key) {
            typeQueue.push({ key, window: pressWindow, client });
        }
    }
    return queueTerminator(pressWindow, client);
}

function handleType(arg, client, raw) {
    if (!window) {
        return undefined;
    }
    // Uses the untrimmed argument: trailing spaces are part of the text to send.
    for (const char of raw) {
        typeQueue.push({ key: `lit_${char}`, window, client });
    }
    return queueTerminator(window, client);
}

/**
 * Close a run of queued keys and start draining, if not already draining
 * @param {object} target - The window the keys are sent to
 * @param {object} client - The client socket awaiting the prompt
 * @returns {symbol} - SUPPRESS_PROMPT, since the queue writes the prompt when it drains
 */
function queueTerminator(target, client) {
    typeQueue.push({ key: null, window: target, client });
    if (!isTyping) {
        processTypeQueue();
    }
    return SUPPRESS_PROMPT;
}

function handleUnknown(cmd, client) {
    const isValid = HELP_COMMANDS.some((c) => c.cmd.toLowerCase() === cmd);
    if (isValid) {
        client.write(`Command not implemented yet: ${cmd}\r\n`);
    } else {
        client.write("Command not recognized\r\n");
    }
}
