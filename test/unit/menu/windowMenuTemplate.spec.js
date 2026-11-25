/*---------------------------------------------------------------------------------------------
 *  BrightScript Simulation Desktop Application (https://github.com/lvcabral/brs-desktop)
 *
 *  Copyright (c) 2019-2026 Marcelo Lv Cabral. All Rights Reserved.
 *
 *  Licensed under the MIT License. See LICENSE in the repository root for license information.
 *--------------------------------------------------------------------------------------------*/
import { describe, it, expect } from "vitest";
import { windowMenuTemplate } from "../../../src/menu/windowMenuTemplate";

describe("windowMenuTemplate", () => {
    it("matches its snapshot", () => {
        expect(windowMenuTemplate).toMatchSnapshot();
    });

    it("declares the window role", () => {
        expect(windowMenuTemplate.label).toBe("Window");
        expect(windowMenuTemplate.role).toBe("window");
    });

    it("delegates every item but Scale to a built-in Electron role", () => {
        // Electron's roles handle the behavior. An item with neither a role, a separator type nor a
        // submenu would silently do nothing.
        for (const item of windowMenuTemplate.submenu) {
            expect(item.role ?? item.type ?? item.submenu).toBeDefined();
        }
        expect(windowMenuTemplate.submenu.map((item) => item.role ?? item.type ?? item.id)).toEqual([
            "minimize",
            "zoom",
            "separator",
            "window-size",
            "separator",
            "front",
        ]);
    });

    it("offers the window scales, Fit Screen last", () => {
        const scale = windowMenuTemplate.submenu.find((item) => item.id === "window-size");
        expect(scale.label).toBe("Scale");
        const labels = scale.submenu.map((item) => item.label ?? item.type);
        expect(labels).toEqual([
            "200%",
            "Pixel Accurate (100%)",
            "75%",
            "50%",
            "33%",
            "25%",
            "separator",
            "Fit Screen",
        ]);
        expect(scale.submenu.map((item) => item.accelerator)).toEqual([
            "CmdOrCtrl+6",
            "CmdOrCtrl+1",
            "CmdOrCtrl+2",
            "CmdOrCtrl+3",
            "CmdOrCtrl+4",
            "CmdOrCtrl+5",
            undefined,
            "CmdOrCtrl+0",
        ]);
    });

    it("binds Minimize to the platform-appropriate accelerator", () => {
        const minimize = windowMenuTemplate.submenu.find((item) => item.role === "minimize");
        expect(minimize.accelerator).toBe("CmdOrCtrl+M");
    });
});
