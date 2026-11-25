/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import { setWindowScale } from "../helpers/window";

/**
 * The window size presets, as the old iOS Simulator's Window > Scale menu: Cmd/Ctrl+1 to +5 as in
 * Xcode, with 200% on +6 and Fit Screen on +0.
 * @param {string} label - "Scale" in the macOS Window menu, "Window Size" in the View menu elsewhere
 * @returns {Electron.MenuItemConstructorOptions}
 */
export function windowScaleMenu(label) {
    return {
        id: "window-size",
        label,
        submenu: [
            { label: "200%", accelerator: "CmdOrCtrl+6", click: () => setWindowScale(2) },
            { label: "Pixel Accurate (100%)", accelerator: "CmdOrCtrl+1", click: () => setWindowScale(1) },
            { label: "75%", accelerator: "CmdOrCtrl+2", click: () => setWindowScale(0.75) },
            { label: "50%", accelerator: "CmdOrCtrl+3", click: () => setWindowScale(0.5) },
            { label: "33%", accelerator: "CmdOrCtrl+4", click: () => setWindowScale(1 / 3) },
            { label: "25%", accelerator: "CmdOrCtrl+5", click: () => setWindowScale(0.25) },
            { type: "separator" },
            { label: "Fit Screen", accelerator: "CmdOrCtrl+0", click: () => setWindowScale(Infinity) },
        ],
    };
}
