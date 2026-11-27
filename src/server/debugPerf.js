/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Formats a `chanperf` sample as a device prints it on the dev console, memory in KiB:
 * `channel: mem=15156KiB{anon=2720,file=12392,shared=44},%cpu=7{user=1,sys=6}`.
 * The simulator measures its renderer process, which has no anon/file split nor a user/sys one.
 * @param {{cpu?: {percent: number}, memory: {used: number}}|undefined} perf - The sample, undefined
 *   when no app runs
 * @param {number} [repeatSeconds] - The repeat interval, for a `chanperf -r` line
 * @returns {string} The output line, with its line terminator
 */
export function formatChanperf(perf, repeatSeconds) {
    if (!perf) {
        return "channel: not running\r\n";
    }
    const kib = Math.round(perf.memory.used / 1024);
    const cpu = Math.round(perf.cpu?.percent ?? 0);
    const repeat = repeatSeconds ? ` repeat ${repeatSeconds}s (on dev console), chanperf -r 0 to stop` : "";
    return `channel: mem=${kib}KiB{anon=${kib},file=0,shared=0},%cpu=${cpu}{user=${cpu},sys=0}${repeat}\r\n`;
}

/**
 * Formats the engine's texture memory snapshot for `r2d2_bitmaps` and `loaded_textures`: one line
 * per bitmap (address, width x height x bits per pixel, bytes, name), then the totals.
 * @param {object|undefined} data - The engine's graphics data, undefined when no app answered
 * @param {string} title - The heading line
 * @returns {string} The output lines, each with its line terminator
 */
export function formatBitmaps(data, title) {
    if (!data) {
        return "No graphics instance: the app is not running or did not respond\r\n";
    }
    const lines = [title];
    for (const bitmap of data.bitmaps ?? []) {
        lines.push(
            `  ${bitmap.address} ${bitmap.width}x${bitmap.height}x${bitmap.bpp * 8} ${bitmap.size} ${bitmap.name}`
        );
    }
    const { used = 0, available = 0, max = 0 } = data.textureMemory ?? {};
    lines.push(`Available memory ${available} used ${used} max ${max}`);
    return lines.map((line) => `${line}\r\n`).join("");
}

/**
 * Formats the host's memory in the layout of busybox `free`, in KiB, for the `free` command.
 * @param {number} total - Total memory in bytes
 * @param {number} free - Free memory in bytes
 * @returns {string} The output lines, each with its line terminator
 */
export function formatFree(total, free) {
    const kib = (bytes) => String(Math.round(bytes / 1024)).padStart(12);
    const zero = "0".padStart(12);
    return [
        `             ${"total".padStart(12)}${"used".padStart(12)}${"free".padStart(12)}${"shared".padStart(12)}${"buffers".padStart(12)}`,
        `Mem:         ${kib(total)}${kib(total - free)}${kib(free)}${zero}${zero}`,
        `Swap:        ${zero}${zero}${zero}`,
    ]
        .map((line) => `${line}\r\n`)
        .join("");
}
