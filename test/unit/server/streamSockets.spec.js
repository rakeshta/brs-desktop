/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import net from "node:net";
import { describe, it, expect, afterEach, vi } from "vitest";
import { handleStreamSocketCommand, closeAllStreamSockets } from "../../../src/server/streamSockets";

/** A renderer stand-in that records the events the main process sends it. */
function fakeSender() {
    const events = [];
    return {
        events,
        send: vi.fn((channel, id, event) => events.push({ channel, id, ...event })),
        on: vi.fn(),
        once: vi.fn(),
        isDestroyed: () => false,
        next: (type) =>
            vi.waitFor(() => {
                const found = events.find((event) => event.type === type);
                expect(found).toBeDefined();
                events.splice(events.indexOf(found), 1);
                return found;
            }),
    };
}

describe("roStreamSocket provider", () => {
    let sender;

    afterEach(() => {
        closeAllStreamSockets();
    });

    async function listenOnFreePort(id = "listener") {
        sender = fakeSender();
        handleStreamSocketCommand(sender, { streamSocketCommand: "listen", id, seq: 1, port: 0, backlog: 4 });
        const ack = await sender.next("ack");
        expect(ack).toMatchObject({ channel: "streamSocketEvent", id, seq: 1, ok: true });
        return ack.boundPort;
    }

    it("serves an HTTP-style exchange through accept, data, send, and close", async () => {
        const port = await listenOnFreePort();
        const client = net.connect({ host: "127.0.0.1", port });
        const received = [];
        client.on("data", (chunk) => received.push(chunk.toString()));
        const clientEnded = new Promise((resolve) => client.on("end", resolve));

        const { connId } = await sender.next("accept");
        client.write("GET /focusedNode HTTP/1.1\r\n\r\n");
        const data = await sender.next("data");
        expect(data.connId).toBe(connId);
        expect(Buffer.from(data.dataBase64, "base64").toString()).toBe("GET /focusedNode HTTP/1.1\r\n\r\n");

        const reply = Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
        handleStreamSocketCommand(sender, {
            streamSocketCommand: "send",
            id: "listener",
            connId,
            dataBase64: reply.toString("base64"),
        });
        handleStreamSocketCommand(sender, { streamSocketCommand: "close", id: "listener", connId });
        await clientEnded;
        expect(received.join("")).toBe(reply.toString());
    });

    it("reports a port that is already taken", async () => {
        const port = await listenOnFreePort("first");
        handleStreamSocketCommand(sender, { streamSocketCommand: "listen", id: "second", seq: 7, port });
        expect(await sender.next("ack")).toMatchObject({ id: "second", seq: 7, ok: false, error: "EADDRINUSE" });
    });

    it("connects a client whose events carry no connection id", async () => {
        const port = await listenOnFreePort();
        handleStreamSocketCommand(sender, {
            streamSocketCommand: "connect",
            id: "client",
            seq: 2,
            host: "127.0.0.1",
            port,
        });
        expect(await sender.next("ack")).toMatchObject({ id: "client", seq: 2, ok: true });
        const { connId } = await sender.next("accept");

        handleStreamSocketCommand(sender, {
            streamSocketCommand: "send",
            id: "listener",
            connId,
            dataBase64: Buffer.from("hi").toString("base64"),
        });
        const data = await sender.next("data");
        expect(data).toMatchObject({ id: "client", connId: undefined });
        expect(Buffer.from(data.dataBase64, "base64").toString()).toBe("hi");
    });

    it("still sends to a client that has ended its side", async () => {
        const port = await listenOnFreePort();
        const client = net.connect({ host: "127.0.0.1", port, allowHalfOpen: true });
        const received = [];
        client.on("data", (chunk) => received.push(chunk.toString()));
        const clientEnded = new Promise((resolve) => client.on("end", resolve));

        const { connId } = await sender.next("accept");
        client.end("request");
        await sender.next("end");
        handleStreamSocketCommand(sender, {
            streamSocketCommand: "send",
            id: "listener",
            connId,
            dataBase64: Buffer.from("reply").toString("base64"),
        });
        handleStreamSocketCommand(sender, { streamSocketCommand: "close", id: "listener", connId });
        await clientEnded;
        expect(received.join("")).toBe("reply");
        expect(sender.events.find((event) => event.type === "error")).toBeUndefined();
    });

    it("reports an IPv4 peer of a dual-stack listener as IPv4", async () => {
        sender = fakeSender();
        handleStreamSocketCommand(sender, { streamSocketCommand: "listen", id: "dual", seq: 1, host: "::", port: 0 });
        const ack = await sender.next("ack");
        if (!ack.ok) {
            return; // The host has no IPv6.
        }
        const client = net.connect({ host: "127.0.0.1", port: ack.boundPort });
        const accepted = await sender.next("accept");
        client.destroy();
        expect(accepted.host).toBe("127.0.0.1");
    });

    it("abandons a connect that is closed before it completes", async () => {
        const port = await listenOnFreePort();
        handleStreamSocketCommand(sender, {
            streamSocketCommand: "connect",
            id: "client",
            seq: 3,
            host: "127.0.0.1",
            port,
        });
        handleStreamSocketCommand(sender, { streamSocketCommand: "close", id: "client" });
        expect(await sender.next("ack")).toMatchObject({ id: "client", seq: 3, ok: false, error: "ECONNABORTED" });
        handleStreamSocketCommand(sender, {
            streamSocketCommand: "send",
            id: "client",
            dataBase64: Buffer.from("late").toString("base64"),
        });
        expect(sender.events.find((event) => event.type === "data")).toBeUndefined();
    });

    it("does not leave a listener behind when the listen is closed before it binds", async () => {
        const port = await new Promise((resolve) => {
            const probe = net.createServer().listen(0, "127.0.0.1", () => {
                const { port: free } = probe.address();
                probe.close(() => resolve(free));
            });
        });
        sender = fakeSender();
        handleStreamSocketCommand(sender, { streamSocketCommand: "listen", id: "early", seq: 1, port });
        handleStreamSocketCommand(sender, { streamSocketCommand: "close", id: "early" });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(sender.events.find((event) => event.type === "ack" && event.ok)).toBeUndefined();
        await new Promise((resolve, reject) => {
            const probe = net.connect({ host: "127.0.0.1", port });
            probe.once("connect", () => {
                probe.destroy();
                reject(new Error("still listening"));
            });
            probe.once("error", resolve);
        });
    });

    it("fully closes a connection whose peer keeps its side open", async () => {
        const port = await listenOnFreePort();
        const client = net.connect({ host: "127.0.0.1", port, allowHalfOpen: true });
        client.on("error", () => {});
        const clientEnded = new Promise((resolve) => client.on("end", resolve));

        const { connId } = await sender.next("accept");
        handleStreamSocketCommand(sender, { streamSocketCommand: "close", id: "listener", connId });
        await clientEnded;
        client.write("late");
        await new Promise((resolve) => setTimeout(resolve, 200));
        client.destroy();
        // Only half-closed, the connection would still read "late" and relay it to the renderer.
        expect(sender.events.find((event) => event.type === "data")).toBeUndefined();
    });

    it("stops listening when the owning renderer goes away", async () => {
        const port = await listenOnFreePort();
        closeAllStreamSockets(sender);
        await vi.waitFor(
            () =>
                new Promise((resolve, reject) => {
                    const probe = net.connect({ host: "127.0.0.1", port });
                    probe.once("connect", () => {
                        probe.destroy();
                        reject(new Error("still listening"));
                    });
                    probe.once("error", resolve);
                })
        );
    });
});
