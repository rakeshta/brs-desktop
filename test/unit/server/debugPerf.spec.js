/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, it, expect } from "vitest";
import { formatBitmaps, formatChanperf, formatFree } from "../../../src/server/debugPerf";

describe("formatChanperf", () => {
    const perf = { cpu: { percent: 7.4 }, memory: { used: 15156 * 1024 } };

    it("prints a device's chanperf line, memory in KiB", () => {
        expect(formatChanperf(perf)).toBe("channel: mem=15156KiB{anon=15156,file=0,shared=0},%cpu=7{user=7,sys=0}\r\n");
    });

    it("adds the repeat note to a chanperf -r line", () => {
        expect(formatChanperf(perf, 10)).toBe(
            "channel: mem=15156KiB{anon=15156,file=0,shared=0},%cpu=7{user=7,sys=0}" +
                " repeat 10s (on dev console), chanperf -r 0 to stop\r\n"
        );
    });

    it("says so when no app runs", () => {
        expect(formatChanperf(undefined)).toBe("channel: not running\r\n");
    });
});

describe("formatBitmaps", () => {
    it("lists each bitmap, then the texture memory totals", () => {
        const data = {
            bitmaps: [
                { address: "0x1a2b", width: 1920, height: 1080, bpp: 4, size: 8294400, name: "pkg:/images/bg.png" },
            ],
            textureMemory: { used: 8294400, available: 91705600, max: 100000000 },
        };
        expect(formatBitmaps(data, "RoGraphics instance (app)").split("\r\n")).toEqual([
            "RoGraphics instance (app)",
            "  0x1a2b 1920x1080x32 8294400 pkg:/images/bg.png",
            "Available memory 91705600 used 8294400 max 100000000",
            "",
        ]);
    });

    it("says so when no app answered", () => {
        expect(formatBitmaps(undefined, "title")).toMatch(/not running or did not respond/);
    });
});

describe("formatFree", () => {
    it("prints busybox free's columns in KiB", () => {
        const lines = formatFree(4096 * 1024, 1024 * 1024).split("\r\n");
        expect(lines[0].trim().split(/\s+/)).toEqual(["total", "used", "free", "shared", "buffers"]);
        expect(lines[1].trim().split(/\s+/)).toEqual(["Mem:", "4096", "3072", "1024", "0", "0"]);
        expect(lines[2].trim().split(/\s+/)).toEqual(["Swap:", "0", "0", "0"]);
    });
});
