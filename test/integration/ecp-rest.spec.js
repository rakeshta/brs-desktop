/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { app, createFakeWindow, __registerWindow, ipcMain } from "../mocks/electron.js";
import { makeSharedObject, makeDeviceInfo, makeEngineDeviceInfo } from "../fixtures/sharedObject.js";
import { getFreePort } from "../helpers/freePort.js";
import { initECP, enableECP, disableECP, subscribeECP, unsubscribeECP } from "../../src/server/ecp";

/**
 * The real ECP REST API, running in-process on an ephemeral port.
 *
 * This is the surface other tools speak to: the VS Code BrightScript extension discovers
 * the simulator as a Roku over ECP, and the Roku Deep Linking Tester drives it the same way.
 */
describe("ECP REST API", () => {
    let win;
    let base;

    beforeAll(async () => {
        globalThis.sharedObject = makeSharedObject(makeEngineDeviceInfo());
        win = __registerWindow(createFakeWindow(1));
        const port = await getFreePort();
        initECP();
        // The observer fires exactly when the socket is listening, so no sleeping.
        await new Promise((resolve) => {
            subscribeECP("test-ready", (event, enabled) => {
                if (event === "enabled" && enabled) {
                    resolve();
                }
            });
            enableECP(win, port);
        });
        unsubscribeECP("test-ready");
        base = `http://127.0.0.1:${port}`;
    });

    afterAll(() => {
        disableECP();
    });

    describe("discovery endpoints", () => {
        it("serves the UPnP device root", async () => {
            const response = await fetch(`${base}/`);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toContain("application/xml");
            const body = await response.text();
            expect(body).toContain("<friendlyName>");
            expect(body.trimEnd().endsWith("</root>")).toBe(true);
        });

        it("serves device info", async () => {
            const response = await fetch(`${base}/query/device-info`);
            expect(response.status).toBe(200);
            const body = await response.text();
            expect(body).toContain("<serial-number>BRSDESKTOP070</serial-number>");
            expect(body).toContain("<software-version>11.3.0</software-version>");
        });

        // BUG: src/server/ecp.js registers `//query/device-info` alongside the single-slash
        // route, evidently to serve clients that build the URL by concatenation. That
        // registration never matches — restana is created with ignoreTrailingSlash, which
        // normalises the duplicate away, so the double-slash path 404s. Verified with a raw
        // HTTP request, so this is the server's behaviour and not fetch normalising the URL.
        // Pinned rather than fixed: whether to support that path, and how, is a product call.
        it("does not answer the double-slash form, despite the extra route", async () => {
            expect((await fetch(`${base}/query/device-info`)).status).toBe(200);
            expect((await fetch(`${base}//query/device-info`)).status).toBe(404);
        });
    });

    describe("app queries", () => {
        it("lists the installed apps", async () => {
            const body = await fetch(`${base}/query/apps`).then((r) => r.text());
            expect(body).toContain('id="dev"');
            expect(body).toContain("Test App");
        });

        it("reports the active app", async () => {
            const body = await fetch(`${base}/query/active-app`).then((r) => r.text());
            expect(body).toContain("<active-app>");
        });

        it("reports app state for a known app", async () => {
            const body = await fetch(`${base}/query/app-state/dev`).then((r) => r.text());
            expect(body).not.toContain("FAILED");
        });

        it("reports FAILED for an unknown app", async () => {
            const body = await fetch(`${base}/query/app-state/nosuchapp`).then((r) => r.text());
            expect(body).toContain("FAILED");
        });

        it("serves the app registry", async () => {
            const body = await fetch(`${base}/query/registry/dev`).then((r) => r.text());
            expect(body).toContain("<dev-id>brs-dev-id</dev-id>");
        });

        it("serves the media player state the renderer reports", async () => {
            win.sent.length = 0;
            const response = fetch(`${base}/query/media-player`);
            await vi.waitFor(() => expect(win.sentOn("requestMediaPlayer")).toHaveLength(1));
            const [requestId] = win.sentOn("requestMediaPlayer")[0].args;
            ipcMain.emit("mediaPlayer", {}, { requestId, info: { state: "play", error: false, position: 1500 } });
            const body = await (await response).text();
            expect(body).toContain('<player state="play" error="false">');
            expect(body).toContain("<position>1500 ms</position>");
        });

        it("reports a closed player when the renderer doesn't answer", async () => {
            win.sent.length = 0;
            const body = await fetch(`${base}/query/media-player`).then((r) => r.text());
            expect(body).toContain('<player state="close" error="false">');
        });

        // The renderer names a sideloaded package by its path hash; a device calls it "dev".
        it("reports a sideloaded package as the listed dev app", async () => {
            ipcMain.emit("currentApp", {}, { id: "a1b2c3", title: "Test App", path: "/fixtures/apps/dev.zip" });
            const body = await fetch(`${base}/query/active-app`).then((r) => r.text());
            expect(body).toContain('<app id="dev" type="appl"');
            ipcMain.emit("currentApp", {}, undefined);
        });
    });

    describe("app-ui", () => {
        /** Answers the next requestAppUi IPC the way the renderer does. */
        async function answerAppUi(xml) {
            await vi.waitFor(() => expect(win.sentOn("requestAppUi")).toHaveLength(1));
            const [requestId] = win.sentOn("requestAppUi")[0].args;
            ipcMain.emit("appUi", {}, { requestId, xml });
        }

        it("wraps the scene the renderer serialized in the device envelope", async () => {
            win.sent.length = 0;
            ipcMain.emit("currentApp", {}, { id: "a1b2c3", title: "Test App", path: "/fixtures/apps/dev.zip" });
            const response = fetch(`${base}/query/app-ui`);
            await answerAppUi(`<MainScene children="0" extends="Scene" focused="true" />`);
            const body = await (await response).text();
            expect(body).toContain("<status>OK</status>");
            expect(body).toContain('<plugin id="dev" name="Test App"/>');
            expect(body).toContain(
                `<screen type="SGScreen" focused="true">\n\t\t\t<MainScene children="0" extends="Scene" focused="true" />`
            );
            ipcMain.emit("currentApp", {}, undefined);
        });

        it("reports FAILED without asking the renderer when no app runs", async () => {
            win.sent.length = 0;
            const response = await fetch(`${base}/query/app-ui`);
            const body = await response.text();
            expect(response.status).toBe(200);
            expect(body).toContain("<status>FAILED</status>");
            expect(body).toContain("<error>Channel not running</error>");
            expect(body).not.toContain("<topscreen>");
            expect(win.sentOn("requestAppUi")).toHaveLength(0);
        });

        it("answers 202 when the running app does not answer, as a busy device does", async () => {
            win.sent.length = 0;
            ipcMain.emit("currentApp", {}, { id: "a1b2c3", title: "Test App", path: "/fixtures/apps/dev.zip" });
            const response = fetch(`${base}/query/app-ui`);
            await answerAppUi(undefined);
            const reply = await response;
            const body = await reply.text();
            expect(reply.status).toBe(202);
            expect(body).toContain("<error>Plugin RPC event timed out</error>");
            ipcMain.emit("currentApp", {}, undefined);
        });
    });

    describe("debug queries", () => {
        const runningApp = { id: "dev", title: "Test App", path: "/fixtures/apps/dev.zip", running: true };

        /** Answers the next requestEngineData IPC of a kind the way the renderer does. */
        async function answerEngineData(kind, data) {
            await vi.waitFor(() => expect(win.sentOn("requestEngineData")).toHaveLength(1));
            const [requestId, sentKind, arg] = win.sentOn("requestEngineData")[0].args;
            expect(sentKind).toBe(kind);
            ipcMain.emit("engineData", {}, { requestId, data });
            return arg;
        }

        beforeEach(() => {
            win.sent.length = 0;
            ipcMain.emit("currentApp", {}, runningApp);
        });

        afterEach(() => {
            ipcMain.emit("currentApp", {}, undefined);
            app.getAppMetrics.mockReset();
            app.getAppMetrics.mockReturnValue([]);
        });

        it("chanperf reports FAILED when no channel runs", async () => {
            ipcMain.emit("currentApp", {}, { id: "", running: false });
            const body = await (await fetch(`${base}/query/chanperf`)).text();
            expect(body).toContain("<status>FAILED</status>");
            expect(body).toContain("<error>Channel not running: active UI</error>");
        });

        it("chanperf measures the renderer process in the device's shape", async () => {
            const metric = (cpuSeconds) => ({
                pid: 4242,
                type: "Tab",
                cpu: { percentCPUUsage: 0, cumulativeCPUUsage: cpuSeconds, idleWakeupsPerSecond: 0 },
                memory: { workingSetSize: 1000, peakWorkingSetSize: 1000 },
            });
            app.getAppMetrics.mockReturnValueOnce([metric(10)]).mockReturnValueOnce([metric(10.1)]);
            const body = await (await fetch(`${base}/query/chanperf?duration-seconds=0.25`)).text();
            expect(body).toContain("<status>OK</status>");
            expect(body).toMatch(
                /<cpu-percent>\s*<duration-seconds>0\.2\d+<\/duration-seconds>\s*<user>\d+\.\d<\/user>/
            );
            expect(body).toContain("<utime>1010</utime>");
            expect(body).toContain("<clk-tck>100</clk-tck>");
            expect(body).toContain("<res>1024000</res>");
            expect(body).toContain("<id>dev</id>");
        });

        it("chanperf with a short window reports memory only", async () => {
            app.getAppMetrics.mockReturnValue([
                { pid: 4242, cpu: { percentCPUUsage: 0 }, memory: { workingSetSize: 1, peakWorkingSetSize: 1 } },
            ]);
            const body = await (await fetch(`${base}/query/chanperf?duration-seconds=0`)).text();
            expect(body).toContain("<memory>");
            expect(body).not.toContain("<cpu-percent>");
            expect(body).not.toContain("<proc-stat>");
        });

        it("r2d2-bitmaps lists the engine's textures", async () => {
            const response = fetch(`${base}/query/r2d2-bitmaps`);
            await answerEngineData("bitmaps", {
                timestamp: 1,
                channelId: "dev",
                systemMemory: { used: 0 },
                textureMemory: { used: 4096, available: 95904, max: 100000 },
                bitmaps: [{ width: 32, height: 32, bpp: 4, size: 4096, name: "pkg:/images/a.png" }],
            });
            const body = await (await response).text();
            expect(body).toContain("<sytem-memory>");
            expect(body).toContain("<name>pkg:/images/a.png</name>");
            expect(body).toContain("<status>OK</status>");
        });

        it("app-object-counts lists the engine's counts", async () => {
            const response = fetch(`${base}/query/app-object-counts/dev`);
            await answerEngineData("objectCounts", [
                { type: "roArray", count: 3 },
                { type: "roSGNode", count: 2 },
            ]);
            const body = await (await response).text();
            expect(body).toContain("<objects-count>5</objects-count>");
            expect(body).toMatch(/<object>\s*<type>roArray<\/type>\s*<count>3<\/count>\s*<\/object>/);
        });

        it("sgnodes wraps the engine's nodes and accepts both node-id forms", async () => {
            let response = fetch(`${base}/query/sgnodes/all`);
            expect(await answerEngineData("sgNodes", { xml: `<MainScene bscref="0" />`, count: 1 })).toBe("all");
            let body = await (await response).text();
            expect(body).toContain(`<All_Nodes node-count="1">\n\t\t<MainScene bscref="0" />\n\t</All_Nodes>`);

            win.sent.length = 0;
            response = fetch(`${base}/query/sgnodes/nodes?node-id=menu`);
            expect(await answerEngineData("sgNodes", { xml: "", count: 0 })).toBe("nodes:menu");
            body = await (await response).text();
            expect(body).toContain(`<Nodes node-count="0" />`);

            win.sent.length = 0;
            response = fetch(`${base}/query/sgnodes/nodes/menu?count_only=true`);
            expect(await answerEngineData("sgNodes", { xml: "<Label />", count: 1 })).toBe("nodes:menu");
            body = await (await response).text();
            expect(body).toContain(`<Nodes node-count="1" />`);

            win.sent.length = 0;
            response = fetch(`${base}/query/sgnodes/nodes/main%20menu`);
            expect(await answerEngineData("sgNodes", { xml: "", count: 0 })).toBe("nodes:main menu");
            await response;
        });

        it("sgnodes rejects an unknown scope without asking the engine", async () => {
            win.sent.length = 0;
            const body = await fetch(`${base}/query/sgnodes/bogus`).then((r) => r.text());
            expect(body).toContain("<error>Invalid argument</error>");
            expect(win.sentOn("requestEngineData")).toHaveLength(0);
        });
    });

    describe("remote control", () => {
        it("forwards a keypress to the renderer", async () => {
            win.sent.length = 0;
            const response = await fetch(`${base}/keypress/home`, { method: "POST" });
            expect(response.status).toBe(200);
            expect(win.sentOn("postKeyPress")[0].args[0]).toBe("home");
        });

        it("forwards keydown and keyup separately", async () => {
            win.sent.length = 0;
            await fetch(`${base}/keydown/select`, { method: "POST" });
            await fetch(`${base}/keyup/select`, { method: "POST" });
            expect(win.sentOn("postKeyDown")[0].args[0]).toBe("select");
            expect(win.sentOn("postKeyUp")[0].args[0]).toBe("select");
        });

        it("decodes percent-encoded literal keys", async () => {
            win.sent.length = 0;
            await fetch(`${base}/keypress/Lit_%20`, { method: "POST" });
            await fetch(`${base}/keypress/Lit_%C3%A9`, { method: "POST" });
            await fetch(`${base}/keydown/Lit_%40`, { method: "POST" });
            await fetch(`${base}/keypress/Lit_%`, { method: "POST" });
            expect(win.sentOn("postKeyPress").map((s) => s.args[0])).toEqual(["Lit_ ", "Lit_é", "Lit_%"]);
            expect(win.sentOn("postKeyDown")[0].args[0]).toBe("Lit_@");
        });

        it("notifies observers of a launch, carrying the deep-link query", async () => {
            const observer = vi.fn();
            subscribeECP("launch-test", observer);
            try {
                await fetch(`${base}/launch/dev?contentId=123&mediaType=movie`, { method: "POST" });
                expect(observer).toHaveBeenCalledWith("launch", expect.objectContaining({ appID: "dev" }));
            } finally {
                unsubscribeECP("launch-test");
            }
        });

        it("closes the running app on exit-app", async () => {
            win.sent.length = 0;
            await fetch(`${base}/exit-app/dev`, { method: "POST" });
            expect(win.sentOn("closeChannel")).toHaveLength(1);
        });

        it("normalises the caller address on /input", async () => {
            // Reaching the server over a real socket is the only way to exercise the
            // IPv4-mapped IPv6 handling in sendInput; on localhost Node reports either
            // ::1 or ::ffff:127.0.0.1 depending on the stack.
            win.sent.length = 0;
            await fetch(`${base}/input?a=1`, { method: "POST" });
            const params = win.sentOn("postInputParams")[0].args[0];
            expect(params.source_ip_addr).toBe("127.0.0.1");
        });
    });

    describe("endpoints that read bundled files", () => {
        it("serves the device image", async () => {
            const response = await fetch(`${base}/device-image.png`);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toContain("image/png");
            const body = Buffer.from(await response.arrayBuffer());
            expect(body.length).toBeGreaterThan(0);
            // PNG magic number, so a stub or an error page would not pass.
            expect(body.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        });

        it.each(["/ecp_SCPD.xml", "/dial_SCPD.xml"])("serves %s", async (route) => {
            const response = await fetch(`${base}${route}`);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toContain("application/xml");
            const body = await response.text();
            expect(body).toContain("<?xml");
            expect(body).toContain("scpd");
        });

        it("serves the fallback icon for an app with no icon on disk", async () => {
            // The fixture's icon path does not exist, so this exercises the fallback.
            const response = await fetch(`${base}/query/icon/dev`);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toContain("image/png");
            const body = Buffer.from(await response.arrayBuffer());
            expect(body.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        });
    });

    describe("sgrendezvous tracking", () => {
        it("enables tracking via POST /sgrendezvous/track", async () => {
            win.sent.length = 0;
            const response = await fetch(`${base}/sgrendezvous/track`, { method: "POST" });
            expect(response.status).toBe(200);
            const body = await response.text();
            expect(body).toContain("<tracking-enabled>true</tracking-enabled>");
            expect(body).toContain("<status>OK</status>");
            // Should not include query-only elements
            expect(body).not.toContain("<data>");
            expect(body).not.toContain("<count>");
        });

        it("sends setRendezvousTracking IPC when tracking is enabled", async () => {
            win.sent.length = 0;
            await fetch(`${base}/sgrendezvous/track`, { method: "POST" });
            const msg = win.sentOn("setRendezvousTracking")[0];
            expect(msg).toBeDefined();
            expect(msg.args[0]).toBe(true);
        });

        it("accepts an optional channelId on track", async () => {
            const response = await fetch(`${base}/sgrendezvous/track/dev`, { method: "POST" });
            expect(response.status).toBe(200);
            const body = await response.text();
            expect(body).toContain("<tracking-enabled>true</tracking-enabled>");
        });

        it("disables tracking via POST /sgrendezvous/untrack", async () => {
            win.sent.length = 0;
            const response = await fetch(`${base}/sgrendezvous/untrack`, { method: "POST" });
            expect(response.status).toBe(200);
            const body = await response.text();
            expect(body).toContain("<tracking-enabled>false</tracking-enabled>");
            expect(body).toContain("<status>OK</status>");
        });

        it("sends setRendezvousTracking IPC when tracking is disabled", async () => {
            win.sent.length = 0;
            await fetch(`${base}/sgrendezvous/untrack`, { method: "POST" });
            const msg = win.sentOn("setRendezvousTracking")[0];
            expect(msg).toBeDefined();
            expect(msg.args[0]).toBe(false);
        });

        it("returns query with tracking disabled when not tracking", async () => {
            await fetch(`${base}/sgrendezvous/untrack`, { method: "POST" });
            const response = await fetch(`${base}/query/sgrendezvous`);
            const body = await response.text();
            expect(body).toContain("<tracking-enabled>false</tracking-enabled>");
            expect(body).toContain("<count>0</count>");
            expect(body).toContain("<drop-count>0</drop-count>");
            expect(body).toContain("<plugin-title>");
            expect(body).toContain("<timestamp>");
            expect(body).toContain("<status>OK</status>");
        });
    });
});

describe("ECP REST API before the renderer reports device data", () => {
    // makeDeviceInfo() is the object main.js builds at startup: no `models`, no `registry`.
    // A client that queries in the window before the renderer's first deviceData message
    // used to get a 500; it should get a usable answer instead.
    let win;
    let base;

    beforeAll(async () => {
        globalThis.sharedObject = makeSharedObject(makeDeviceInfo());
        win = __registerWindow(createFakeWindow(1));
        const port = await getFreePort();
        initECP();
        await new Promise((resolve) => {
            subscribeECP("test-startup", (event, enabled) => {
                if (event === "enabled" && enabled) {
                    resolve();
                }
            });
            enableECP(win, port);
        });
        unsubscribeECP("test-startup");
        base = `http://127.0.0.1:${port}`;
    });

    afterAll(() => {
        disableECP();
    });

    it("answers device-info with a generic model name rather than 500", async () => {
        const response = await fetch(`${base}/query/device-info`);
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).toContain("Roku (4200X)");
        expect(body).toContain("<device-info>");
    });

    it("answers the app registry rather than 500", async () => {
        const response = await fetch(`${base}/query/registry/dev`);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("<dev-id>brs-dev-id</dev-id>");
    });

    it("serves the UPnP root rather than 500", async () => {
        const response = await fetch(`${base}/`);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("<modelName>");
    });
});
