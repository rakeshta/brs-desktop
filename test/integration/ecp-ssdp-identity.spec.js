/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createFakeWindow, __registerWindow } from "../mocks/electron.js";
import { makeSharedObject, makeEngineDeviceInfo } from "../fixtures/sharedObject.js";
import { getFreePort } from "../helpers/freePort.js";
import {
    initECP,
    enableECP,
    disableECP,
    refreshSSDPIdentity,
    subscribeECP,
    unsubscribeECP,
} from "../../src/server/ecp";
import { Server } from "../mocks/node-ssdp.js";

/**
 * The SSDP advertisement names the device `uuid:roku:ecp:<serial>`. Tools that discover Rokus
 * (the Roku mobile app, roku-mcp's SSDP lookup) tell devices apart by that name, and the serial
 * only reaches the main process from the renderer after the services have started.
 */
describe("SSDP identity", () => {
    const created = Server.instances;

    beforeEach(async () => {
        created.length = 0;
        globalThis.sharedObject = makeSharedObject(makeEngineDeviceInfo({ serialNumber: undefined }));
        initECP();
        const win = __registerWindow(createFakeWindow(1));
        const port = await getFreePort();
        await new Promise((resolve) => {
            subscribeECP("ssdp-ready", (event, enabled) => event === "enabled" && enabled && resolve());
            enableECP(win, port);
        });
        unsubscribeECP("ssdp-ready");
    });

    afterEach(() => {
        disableECP();
    });

    it("does not advertise until the serial number is known", () => {
        expect(created).toEqual([]);
    });

    it("advertises under the serial once it arrives, and only once", () => {
        globalThis.sharedObject.deviceInfo.serialNumber = "1G0BRS020701";
        refreshSSDPIdentity();
        refreshSSDPIdentity();
        expect(created.map((s) => s.options.udn)).toEqual(["uuid:roku:ecp:1G0BRS020701"]);
        expect(created[0]._usns["roku:ecp"]).toBe("uuid:roku:ecp:1G0BRS020701");
    });

    it("re-announces when the serial changes", () => {
        globalThis.sharedObject.deviceInfo.serialNumber = "1G0BRS020701";
        refreshSSDPIdentity();
        globalThis.sharedObject.deviceInfo.serialNumber = "1G0BRS020702";
        refreshSSDPIdentity();
        expect(created.map((s) => s.options.udn)).toEqual(["uuid:roku:ecp:1G0BRS020701", "uuid:roku:ecp:1G0BRS020702"]);
        expect(created[0].stop).toHaveBeenCalled();
    });
});
