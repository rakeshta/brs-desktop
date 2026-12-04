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

/** @type {Map<string, {id: string, sender: Electron.WebContents, server?: net.Server, client?: net.Socket, pending?: net.Socket, connections: Map<number, net.Socket>, nextConnId: number}>} */
const sockets = new Map();
const watchedSenders = new WeakSet();
/** Longest a closed socket waits for its unsent data to drain before it is destroyed. */
const CLOSE_FLUSH_MS = 5000;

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
            close(entry.id, undefined, true);
        }
    }
}

function listen(sender, { id, seq, host, port, backlog }) {
    const entry = register(sender, id);
    const current = () => sockets.get(id) === entry;
    // Half-open, as a device's sockets are: a client that ends its sends still gets the reply.
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        if (!current()) {
            socket.destroy();
            return;
        }
        const connId = entry.nextConnId++;
        entry.connections.set(connId, socket);
        wire(entry, socket, connId);
        emit(entry, { type: "accept", connId, host: peerHost(socket.remoteAddress), port: socket.remotePort });
    });
    // Kept for the server's life: an error without a listener would crash the main process.
    server.on("error", (err) => {
        const error = err.code ?? String(err);
        if (server.listening) {
            emit(entry, { type: "error", error });
            return;
        }
        if (current()) {
            sockets.delete(id);
        }
        emit(entry, { type: "ack", seq, ok: false, error });
    });
    // Reachable from the entry while binding, so a close before the bind completes stops it.
    entry.server = server;
    server.listen({ host: host || "0.0.0.0", port: port || 0, backlog: backlog || 511 }, () => {
        if (!current()) {
            server.close();
            return;
        }
        emit(entry, { type: "ack", seq, ok: true, boundPort: server.address().port });
    });
}

function connect(sender, { id, seq, host, port, timeoutMs }) {
    const entry = register(sender, id);
    const socket = net.connect({ host, port, allowHalfOpen: true });
    // Reachable from the entry while connecting, so a close before it connects destroys it.
    entry.pending = socket;
    const current = () => sockets.get(id) === entry;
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
        if (current()) {
            sockets.delete(id);
        }
        settle({ ok: false, error: "ETIMEDOUT" });
    }, timeoutMs || 8000);
    socket.once("connect", () => {
        entry.pending = undefined;
        if (!current()) {
            socket.destroy();
            return;
        }
        entry.client = socket;
        wire(entry, socket);
        settle({ ok: true });
    });
    socket.once("error", (err) => {
        if (!entry.client) {
            if (current()) {
                sockets.delete(id);
            }
            settle({ ok: false, error: err.code ?? String(err) });
        }
    });
    socket.once("close", () => settle({ ok: false, error: "ECONNABORTED" }));
}

/**
 * Closes a socket the way roStreamSocket.Close() does.
 * @param {string} id - The listener or client
 * @param {number} [connId] - One accepted connection, instead of the whole listener or client
 * @param {boolean} [teardown] - Destroy at once, without flushing, because the owner is gone
 */
function close(id, connId, teardown = false) {
    const entry = sockets.get(id);
    if (!entry) {
        return;
    }
    const finish = teardown ? (socket) => socket.destroy() : closeAfterFlush;
    if (connId !== undefined) {
        const socket = entry.connections.get(connId);
        if (socket) {
            finish(socket);
        }
        entry.connections.delete(connId);
        return;
    }
    sockets.delete(id);
    entry.pending?.destroy();
    entry.server?.close();
    if (entry.client) {
        finish(entry.client);
    }
    for (const socket of entry.connections.values()) {
        finish(socket);
    }
    entry.connections.clear();
}

/**
 * Sends what was already written, then closes both directions. With allowHalfOpen, end() alone only
 * sends FIN and leaves the socket open for as long as the peer keeps its side open.
 * @param {net.Socket} socket - The socket to close
 */
function closeAfterFlush(socket) {
    socket.end(() => socket.destroy());
    setTimeout(() => socket.destroy(), CLOSE_FLUSH_MS).unref?.();
}

function register(sender, id) {
    close(id, undefined, true);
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

/**
 * A dual-stack listener reports IPv4 peers as IPv4-mapped IPv6 (`::ffff:1.2.3.4`); a device reports `1.2.3.4`.
 * @param {string | undefined} address - The socket's remote address
 * @returns {string} The address as a device reports it
 */
function peerHost(address) {
    return String(address ?? "").replace(/^::ffff:/, "");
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
