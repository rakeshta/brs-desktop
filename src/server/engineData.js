/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import { ipcMain } from "electron";

const ENGINE_DATA_TIMEOUT_MS = 3000;
const pendingEngineData = new Map();
let engineDataRequestId = 0;

ipcMain.on("engineData", (_, data) => {
    pendingEngineData.get(data?.requestId)?.(data?.data);
});

/**
 * Asks the renderer for data only the engine has (see the "requestEngineData" handler in app.js),
 * for the ECP debug queries and the dev console commands.
 * @param {Electron.BrowserWindow|undefined} window - The simulator window
 * @param {string} kind - `bitmaps`, `objectCounts`, `sgNodes`, `frameRate` or `sgPerf`
 * @param {string} [arg] - The request's argument (the sgnodes scope, the sgperf subcommand)
 * @returns {Promise<any>} The data, or undefined when the renderer did not answer in time
 */
export async function requestEngineData(window, kind, arg) {
    if (!window || window.isDestroyed()) {
        return undefined;
    }
    return new Promise((resolve) => {
        const requestId = ++engineDataRequestId;
        const finish = (data) => {
            clearTimeout(timeout);
            pendingEngineData.delete(requestId);
            resolve(data);
        };
        const timeout = setTimeout(() => finish(undefined), ENGINE_DATA_TIMEOUT_MS);
        pendingEngineData.set(requestId, finish);
        window.webContents.send("requestEngineData", requestId, kind, arg);
    });
}
