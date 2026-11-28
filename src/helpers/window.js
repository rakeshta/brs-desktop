/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import { app, BrowserWindow, ipcMain, screen } from "electron";
import { getSimulatorOption, getTitleOverlayTheme, showSettings } from "./settings";
import * as dialog from "../helpers/dialog";
import { readJsonFile, writeJsonFile } from "./util";
import path from "node:path";

const userDataDir = app.getPath("userData");
const isMacOS = process.platform === "darwin";
const isWindows = process.platform === "win32";
const WINDOW_STATE_SAVE_DELAY_MS = 500;
/** Height of the renderer's `.statusbar` (styles/main.css). */
const STATUS_BAR_HEIGHT = 20;
/** How much of a restored window must stay on a screen to be grabbed and moved back. */
const MIN_VISIBLE_WIDTH = 120;
const MIN_VISIBLE_HEIGHT = 30;

let appHasFocus = false;
/**
 * Whether any of the app's windows currently has focus.
 * @returns {boolean} - True while an app window is focused
 */
export function appFocused() {
    return appHasFocus;
}

export function createWindow(name, options) {
    const stateStoreFile = `window-state-${name}.json`;
    const defaultSize = {
        width: options.width,
        height: options.height,
    };
    let state = {};
    let win;

    state = restoreWindowState(stateStoreFile, defaultSize);

    win = new BrowserWindow(
        Object.assign(options, state, {
            webPreferences: {
                preload: path.join(__dirname, "./preload.js"),
                contextIsolation: true,
                enableRemoteModule: true,
                nodeIntegration: true,
                nodeIntegrationInWorker: true,
                webSecurity: true,
                nativeWindowOpen: true,
                // A device keeps running behind other windows; throttled, a hidden simulator paints
                // and answers ECP/automation many times slower.
                backgroundThrottling: false,
            },
            icon: __dirname + "/images/icon.ico",
            frame: false,
            show: false,
            // Electron 43 defaults frameless windows to rounded corners on Linux; keep the square
            // look (same fix in helpers/settings.js's Settings window).
            ...(!isMacOS && !isWindows && { roundedCorners: false }),
        })
    );
    require("@electron/remote/main").enable(win.webContents);

    // Control Child Windows behavior
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (url.endsWith("editor.html")) {
            const stateStoreFile = "window-state-editor.json";
            const defaultSize = { width: 1440, height: 800 };
            const state = restoreWindowState(stateStoreFile, defaultSize);
            const userTheme = globalThis.sharedObject.theme;
            return {
                action: "allow",
                overrideBrowserWindowOptions: Object.assign(state, {
                    title: "Code Editor",
                    titleBarStyle: isWindows || isMacOS ? "hidden" : null,
                    titleBarOverlay: getTitleOverlayTheme(userTheme),
                    minWidth: 600,
                    minHeight: 600,
                    webPreferences: {
                        preload: path.join(__dirname, "./preload.js"),
                        contextIsolation: true,
                        enableRemoteModule: true,
                        nodeIntegration: true,
                        nodeIntegrationInWorker: true,
                        webSecurity: true,
                    },
                }),
            };
        }
        return { action: "allow" };
    });

    // OOM / Crash Detection — render-process-gone fires when Electron detects the renderer terminated
    win.webContents.on("render-process-gone", (event, details) => {
        if (details.reason === "oom" || details.reason === "crashed") {
            handleRendererOOM(win, `render-process-gone: ${details.reason}`);
        }
    });

    // Window Focus Events
    win.on("focus", () => {
        appHasFocus = true;
    });
    win.on("blur", () => {
        if (!isMacOS) {
            for (const window of BrowserWindow.getAllWindows()) {
                if (window.isMenuBarVisible()) {
                    window.setMenuBarVisibility(false);
                }
            }
        }
        appHasFocus = false;
    });
    win.on("close", () => {
        clearTimeout(saveTimer);
        saveWindowState(stateStoreFile, state, win);
    });
    // Saved as the window moves too, so a crash or a kill keeps the last placement.
    let saveTimer;
    const scheduleSave = () => {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            if (!win.isDestroyed()) {
                saveWindowState(stateStoreFile, state, win);
            }
        }, WINDOW_STATE_SAVE_DELAY_MS);
    };
    win.on("move", scheduleSave);
    // App Renderer Events
    ipcMain.on("openConsole", () => {
        openCodeEditor();
    });
    ipcMain.on("debugStarted", () => {
        if (getSimulatorOption("consoleOnDebug")) {
            openCodeEditor();
        }
    });
    ipcMain.on("setBackgroundColor", (_, color) => {
        win.setBackgroundColor(color);
        globalThis.sharedObject.backgroundColor = color;
    });
    ipcMain.on("isFullScreen", (event) => {
        event.returnValue = win.isFullScreen();
    });
    ipcMain.on("toggleFullScreen", () => {
        win.setFullScreen(!win.isFullScreen());
    });
    ipcMain.on("updateRegistry", (_, data) => {
        if (data instanceof Map) {
            globalThis.sharedObject.deviceInfo.registry = data;
        }
    });
    ipcMain.on("showEditor", showEditorWindow);
    ipcMain.on("reset", () => {
        win.reload();
    });

    ipcMain.on("closeSimulator", () => {
        win.close();
        app.quit();
    });

    ipcMain.on("openAppPackage", () => {
        dialog.openChannelPackage();
    });

    ipcMain.on("openSettings", (event, section) => {
        showSettings(section);
    });

    if (isMacOS) {
        // macOS windows flags
        win.setMaximizable(true);
        win.setWindowButtonVisibility(true);
    }
    win.on("resize", () => {
        setAspectRatio(false);
        scheduleSave();
    });
    win.webContents.on("did-finish-load", () => {
        void measureDisplayChrome(win);
    });
    return win;
}

export function openDevTools(window) {
    window.openDevTools({ mode: "detach" });
    if (window.id === 1) {
        window.webContents.send(
            "showToast",
            "Warning: DevTools severely impacts interpreter performance. Once you close it, use Device > Reset Device in the menu to restore the performance.",
            10000,
            true
        );
    }
}

export function setAspectRatio(changed = true) {
    const { width: modeWidth, height: modeHeight } = displayModeDims();
    const window = BrowserWindow.fromId(1);
    const aspectRatio = modeWidth / modeHeight;
    const offset = displayChromeHeight();
    if (window) {
        const height = window.getBounds().height;
        const availableHeight = Math.max(height - offset, 1);
        const targetWidth = Math.max(Math.round(availableHeight * aspectRatio), 1);
        const normalizedAspect = targetWidth / height;
        window.setAspectRatio(normalizedAspect);
        if (changed) {
            window.setBounds({ width: targetWidth });
        }
    }
}

/** The simulated screen's size in device pixels for the current display mode. */
function displayModeDims() {
    switch (globalThis.sharedObject.deviceInfo.displayMode) {
        case "480p":
            return { width: 720, height: 540 };
        case "1080p":
            return { width: 1920, height: 1080 };
        default:
            return { width: 1280, height: 720 };
    }
}

/** Title bar height above the display, as last measured in the renderer (CSS px). */
let titleBarHeight = 30;

/** Height of the window chrome around the display: the title bar, plus the status bar when shown. */
function displayChromeHeight() {
    return titleBarHeight + (getSimulatorOption("statusBar") ? STATUS_BAR_HEIGHT : 0);
}

/**
 * Measures the title bar above the display in the renderer, whose height differs by platform.
 * @param {BrowserWindow} win - The simulator window
 */
async function measureDisplayChrome(win) {
    try {
        const top = await win.webContents.executeJavaScript(
            `(() => { const display = document.getElementById("display"); return display ? Math.round(display.getBoundingClientRect().top) : -1; })()`
        );
        if (top > 0 && top !== titleBarHeight && !win.isFullScreen()) {
            titleBarHeight = top;
            setAspectRatio(false);
        }
    } catch (err) {
        // The page is reloading; keep the last measurement.
    }
}

/**
 * Sizes the simulator window so the display shows the simulated screen at a fraction of its pixel
 * size: 1 is one device pixel per screen pixel ("Pixel Accurate"). A size that would not fit the
 * screen becomes the largest that does.
 * @param {number} scale - Fraction of the pixel size, or Infinity to fill the screen ("Fit Screen")
 */
export async function setWindowScale(scale) {
    const win = BrowserWindow.fromId(1);
    if (!win || win.isDestroyed()) {
        return;
    }
    if (win.isFullScreen()) {
        await new Promise((resolve) => {
            win.once("leave-full-screen", resolve);
            win.setFullScreen(false);
        });
    }
    if (win.isMaximized()) {
        win.unmaximize();
    }
    if (win.isMinimized()) {
        win.restore();
    }
    await measureDisplayChrome(win);
    const dims = displayModeDims();
    const aspect = dims.width / dims.height;
    const display = screen.getDisplayMatching(win.getBounds());
    const area = display.workArea;
    const chrome = displayChromeHeight();
    const [minWidth, minHeight] = win.getMinimumSize();
    const maxWidth = Math.min(area.width, Math.floor((area.height - chrome) * aspect));
    const minDisplayWidth = Math.max(minWidth, Math.ceil((minHeight - chrome) * aspect));
    let width = Number.isFinite(scale) ? Math.round((dims.width * scale) / display.scaleFactor) : maxWidth;
    width = Math.max(minDisplayWidth, Math.min(width, maxWidth));
    // Same rounding as the engine's redrawDisplay, which fits the display to the window's width.
    const height = Math.trunc(width / aspect) + chrome;
    const bounds = win.getBounds();
    win.setAspectRatio(0);
    win.setBounds({
        x: clamp(bounds.x, area.x, area.x + area.width - width),
        y: clamp(bounds.y, area.y, area.y + area.height - height),
        width,
        height,
    });
    setAspectRatio(false);
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(value, max));
}

export function setAlwaysOnTop(enabled) {
    const window = BrowserWindow.fromId(1);
    if (window) {
        window.setAlwaysOnTop(enabled);
    }
}

export function copyScreenshot() {
    const window = BrowserWindow.fromId(1);
    if (window) {
        window.webContents.send("copyScreenshot");
    }
}

export function closeChannel() {
    const window = BrowserWindow.fromId(1);
    if (window) {
        window.webContents.send("closeChannel", "EXIT_USER_NAV");
    }
}

export function reloadDevice() {
    // Close all windows except the main window before reloading
    const allWindows = BrowserWindow.getAllWindows();
    const mainWindow = BrowserWindow.fromId(1);
    for (const window of allWindows) {
        if (window.id !== 1 && !window.isDestroyed()) {
            window.close();
        }
    }
    if (mainWindow) {
        mainWindow.webContents.reloadIgnoringCache();
    }
}

export function openCodeEditor() {
    const window = BrowserWindow.fromId(1);
    if (window) {
        window.webContents.send("openEditor");
    }
}

/**
 * Restores and focuses the code editor window, if one is open
 * @returns {boolean} - Whether an editor window was found
 */
export function showEditorWindow() {
    // The URL lives on webContents: BrowserWindow itself has no getURL().
    const editor = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith("editor.html"));
    if (!editor) {
        return false;
    }
    if (editor.isMinimized()) {
        editor.restore();
    } else if (!editor.isVisible()) {
        editor.show();
    }
    editor.focus({ steal: true });
    return true;
}

export function saveWindowState(stateStoreFile, state, win) {
    if (!win.isMinimized() && !win.isMaximized() && !win.isFullScreen() && win.isVisible()) {
        Object.assign(state, getWindowState(win));
    }
    if (state.width && state.height) {
        writeJsonFile(path.join(userDataDir, stateStoreFile), state);
    }
}

// Helper Functions
function getWindowState(win) {
    const bounds = win.getBounds();
    return {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        backgroundColor: globalThis.sharedObject.backgroundColor,
    };
}

function restoreWindowState(stateStoreFile, defaultSize) {
    let restoredState = {};
    try {
        restoredState = readJsonFile(path.join(userDataDir, stateStoreFile));
    } catch (err) {
        // For some reason json can't be read (might be corrupted).
        // No worries, we have defaults.
    }
    return ensureVisibleOnSomeDisplay({ ...defaultSize, ...restoredState }, defaultSize);
}

export function ensureVisibleOnSomeDisplay(windowState, defaultSize) {
    const visible = screen.getAllDisplays().some((display) => {
        return windowWithinBounds(windowState, display.bounds);
    });
    if (visible) {
        return windowState;
    }
    const display = displayOverlapping(windowState);
    if (display) {
        // Partly off screen, or bigger than the screen: keep the size that fits and pull it back in.
        const area = display.workArea;
        const width = Math.min(windowState.width, area.width);
        const height = Math.min(windowState.height, area.height);
        return Object.assign({}, windowState, {
            width,
            height,
            x: clamp(windowState.x, area.x, area.x + area.width - width),
            y: clamp(windowState.y, area.y, area.y + area.height - height),
        });
    }
    // Not grabbable on any display (e.g. its monitor was unplugged): reset it to safe defaults.
    const bounds = screen.getPrimaryDisplay().bounds;
    return Object.assign({}, defaultSize, {
        x: (bounds.width - defaultSize.width) / 2,
        y: (bounds.height - defaultSize.height) / 2,
    });
}

/**
 * The display a window overlaps most, if enough of it shows there to be grabbed.
 * @param {{x: number, y: number, width: number, height: number}} rect - Window bounds
 * @returns {Electron.Display | undefined}
 */
function displayOverlapping(rect) {
    let best;
    let bestArea = 0;
    for (const display of screen.getAllDisplays()) {
        const { x, y, width, height } = display.workArea;
        const overlapWidth = Math.min(rect.x + rect.width, x + width) - Math.max(rect.x, x);
        const overlapHeight = Math.min(rect.y + rect.height, y + height) - Math.max(rect.y, y);
        if (overlapWidth >= MIN_VISIBLE_WIDTH && overlapHeight >= MIN_VISIBLE_HEIGHT) {
            const area = overlapWidth * overlapHeight;
            if (area > bestArea) {
                best = display;
                bestArea = area;
            }
        }
    }
    return best;
}

export function windowWithinBounds(windowState, bounds) {
    return (
        windowState.x >= bounds.x &&
        windowState.y >= bounds.y &&
        windowState.x + windowState.width <= bounds.x + bounds.width &&
        windowState.y + windowState.height <= bounds.y + bounds.height
    );
}

// OOM Recovery — reloads the device and shows an error toast after reload
let isRecovering = false;
function handleRendererOOM(win, source) {
    if (isRecovering || win.isDestroyed()) return;
    isRecovering = true;
    console.error(`[OOM Watch] Renderer crash detected via ${source}. Reloading device...`);
    reloadDevice();
    win.webContents.once("did-finish-load", () => {
        win.webContents.send(
            "showToast",
            "Out of memory! The running app exhausted the available memory. Device has been reset.",
            8000,
            true
        );
        isRecovering = false;
    });
    // Safety: clear recovering flag after a timeout in case did-finish-load never fires
    setTimeout(() => {
        isRecovering = false;
    }, 15000);
}
