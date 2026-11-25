/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import net from "node:net";
import { ipcMain } from "electron";

// Real TCP behind BrightScript's roStreamSocket. The renderer has no socket API, so brs-engine
// relays each socket command here (see setStreamSocketProvider in brs-engine's streamSocketHost.ts
// for the command and event contract) and this module answers with events on "streamSocketEvent".
// Each id is one listener or one client; a listener numbers the connections it accepts by connId.

/** @type {Map<string, {id: string, sender: Electron.WebContents, server?: net.Server, client?: net.Socket, connections: Map<number, net.Socket>, nextConnId: number}>} */
const sockets = new Map();
const watchedSenders = new WeakSet();

/** Starts answering the renderer's roStreamSocket commands. */
export function enableStreamSockets() {
    ipcMain.on("streamSocketCommand", (event, command) => handleStreamSocketCommand(event.sender, command));
}

/**
 * Performs one roStreamSocket command for a renderer.
 * @param {Electron.WebContents} sender - The renderer that owns the socket, which receives its events
 * @param {object} command - The command, as relayed by brs-engine
 */
export function handleStreamSocketCommand(sender, command) {
    const { streamSocketCommand: cmd, id, connId } = command ?? {};
    if (typeof id !== "string") {
        return;
    }
    if (cmd === "listen") {
        listen(sender, command);
    } else if (cmd === "connect") {
        connect(sender, command);
    } else if (cmd === "send") {
        const socket = socketFor(id, connId);
        if (socket && !socket.destroyed) {
            socket.write(Buffer.from(command.dataBase64 ?? "", "base64"));
        } else {
            emit(sockets.get(id), { type: "error", connId, error: "ENOTCONN" });
        }
    } else if (cmd === "setOption") {
        const socket = socketFor(id, connId);
        if (command.option === "noDelay") {
            socket?.setNoDelay(!!command.value);
        } else if (command.option === "keepAlive") {
            socket?.setKeepAlive(!!command.value);
        }
    } else if (cmd === "closeListener") {
        const entry = sockets.get(id);
        entry?.server?.close();
        if (entry) {
            entry.server = undefined;
        }
    } else if (cmd === "close") {
        close(id, connId);
    }
}

/** Closes every socket, e.g. when the renderer that owns them reloads or goes away. */
export function closeAllStreamSockets(sender) {
    for (const entry of sockets.values()) {
        if (!sender || entry.sender === sender) {
            close(entry.id);
        }
    }
}

function listen(sender, { id, seq, host, port, backlog }) {
    const entry = register(sender, id);
    const server = net.createServer((socket) => {
        const connId = entry.nextConnId++;
        entry.connections.set(connId, socket);
        wire(entry, socket, connId);
        emit(entry, { type: "accept", connId, host: socket.remoteAddress, port: socket.remotePort });
    });
    server.once("error", (err) => {
        if (!server.listening) {
            sockets.delete(id);
            emit(entry, { type: "ack", seq, ok: false, error: err.code ?? String(err) });
        }
    });
    server.listen({ host: host || undefined, port: port || 0, backlog: backlog || 511 }, () => {
        entry.server = server;
        emit(entry, { type: "ack", seq, ok: true, boundPort: server.address().port });
    });
}

function connect(sender, { id, seq, host, port, timeoutMs }) {
    const entry = register(sender, id);
    const socket = net.connect({ host, port });
    let settled = false;
    const settle = (ack) => {
        if (!settled) {
            settled = true;
            clearTimeout(timer);
            emit(entry, { type: "ack", seq, ...ack });
        }
    };
    const timer = setTimeout(() => {
        socket.destroy();
        sockets.delete(id);
        settle({ ok: false, error: "ETIMEDOUT" });
    }, timeoutMs || 8000);
    socket.once("connect", () => {
        entry.client = socket;
        wire(entry, socket);
        settle({ ok: true });
    });
    socket.once("error", (err) => {
        if (!entry.client) {
            sockets.delete(id);
            settle({ ok: false, error: err.code ?? String(err) });
        }
    });
}

function close(id, connId) {
    const entry = sockets.get(id);
    if (!entry) {
        return;
    }
    if (connId !== undefined) {
        entry.connections.get(connId)?.end();
        entry.connections.delete(connId);
        return;
    }
    sockets.delete(id);
    entry.server?.close();
    entry.client?.end();
    for (const socket of entry.connections.values()) {
        socket.end();
    }
    entry.connections.clear();
}

function register(sender, id) {
    close(id);
    const entry = { id, sender, connections: new Map(), nextConnId: 1 };
    sockets.set(id, entry);
    // A reloaded or crashed renderer can never close its own sockets.
    if (!watchedSenders.has(sender)) {
        watchedSenders.add(sender);
        const closeOwned = () => closeAllStreamSockets(sender);
        sender.on?.("did-start-loading", closeOwned);
        sender.on?.("render-process-gone", closeOwned);
        sender.once?.("destroyed", closeOwned);
    }
    return entry;
}

function wire(entry, socket, connId) {
    socket.on("data", (chunk) => emit(entry, { type: "data", connId, dataBase64: chunk.toString("base64") }));
    socket.on("end", () => emit(entry, { type: "end", connId }));
    socket.on("error", (err) => emit(entry, { type: "error", connId, error: err.code ?? String(err) }));
    if (connId !== undefined) {
        socket.on("close", () => entry.connections.delete(connId));
    }
}

function socketFor(id, connId) {
    const entry = sockets.get(id);
    return connId === undefined ? entry?.client : entry?.connections.get(connId);
}

function emit(entry, event) {
    if (entry && !entry.sender.isDestroyed?.()) {
        entry.sender.send("streamSocketEvent", entry.id, event);
    }
}
