/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import { BrowserWindow } from "electron";
import { setThemeSource, setSimulatorOption, setStatusBar, setPerfStats } from "../helpers/settings";
import { openDevTools, setAlwaysOnTop, openCodeEditor, setWindowScale } from "../helpers/window";

const isMacOS = process.platform === "darwin";

let devToolsAccelerator = "Ctrl+Shift+I";
if (isMacOS) {
    devToolsAccelerator = "Cmd+Option+I";
}

export const viewMenuTemplate = {
    id: "view-menu",
    label: "&View",
    submenu: [
        {
            label: "Full Screen",
            role: "togglefullscreen",
        },
        {
            id: "window-size",
            label: "Window Size",
            submenu: [
                { label: "Pixel Accurate", accelerator: "CmdOrCtrl+1", click: () => setWindowScale(1) },
                { label: "75%", accelerator: "CmdOrCtrl+2", click: () => setWindowScale(0.75) },
                { label: "50%", accelerator: "CmdOrCtrl+3", click: () => setWindowScale(0.5) },
                { label: "33%", accelerator: "CmdOrCtrl+4", click: () => setWindowScale(1 / 3) },
                { label: "25%", accelerator: "CmdOrCtrl+5", click: () => setWindowScale(0.25) },
                { type: "separator" },
                { label: "Fit Screen", accelerator: "CmdOrCtrl+0", click: () => setWindowScale(Infinity) },
            ],
        },
        {
            label: "Developer Tools",
            accelerator: devToolsAccelerator,
            click: (_, window) => {
                window ||= BrowserWindow.fromId(1);
                if (window.webContents.isDevToolsOpened()) {
                    window.webContents.closeDevTools();
                } else {
                    openDevTools(window);
                }
            },
        },
        { type: "separator" },
        {
            id: "open-editor",
            label: "Editor and Console...",
            accelerator: "F12",
            enabled: true,
            click: () => {
                openCodeEditor();
            },
        },
        { type: "separator" },
        {
            id: "theme-purple",
            label: "Purple Theme",
            type: "radio",
            checked: true,
            click: (item) => {
                setThemeSource(item.id.slice(6), true);
            },
        },
        {
            id: "theme-light",
            label: "Light Theme",
            type: "radio",
            checked: false,
            click: (item) => {
                setThemeSource(item.id.slice(6), true);
            },
        },
        {
            id: "theme-dark",
            label: "Dark Theme",
            type: "radio",
            checked: false,
            click: (item) => {
                setThemeSource(item.id.slice(6), true);
            },
        },
        {
            id: "theme-system",
            label: "System Theme",
            type: "radio",
            checked: false,
            click: (item) => {
                setThemeSource(item.id.slice(6), true);
            },
        },
        { type: "separator" },
        {
            id: "on-top",
            label: "Always on Top",
            type: "checkbox",
            checked: false,
            enabled: true,
            click: (item) => {
                setSimulatorOption("alwaysOnTop", item.checked, item.id);
                setAlwaysOnTop(item.checked);
            },
        },
        {
            id: "status-bar",
            label: "Status Bar",
            type: "checkbox",
            checked: true,
            enabled: true,
            click: (item) => {
                setSimulatorOption("statusBar", item.checked, item.id);
                setStatusBar(item.checked);
            },
        },
        {
            id: "perf-stats",
            label: "Performance Overlay",
            type: "checkbox",
            checked: false,
            enabled: true,
            click: (item) => {
                setPerfStats(item.checked);
            },
        },
    ],
};
