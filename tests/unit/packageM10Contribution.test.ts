import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

interface PackageManifest {
  readonly contributes?: {
    readonly configuration?: {
      readonly properties?: Readonly<
        Record<string, { readonly restricted?: boolean; readonly type?: string }>
      >;
    };
    readonly commands?: readonly { readonly command?: string }[];
    readonly menus?: Readonly<Record<string, readonly { readonly command?: string }[]>>;
    readonly keybindings?: readonly {
      readonly command?: string;
      readonly key?: string;
      readonly when?: string;
    }[];
  };
}

describe("M10 package contributions", () => {
  it("retains explicit history commands and restricted CSS without global Undo/Redo shortcuts", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as PackageManifest;
    const commands = manifest.contributes?.commands?.map(({ command }) => command);
    expect(commands).toContain("vscodeMarkdownLiveEditor.undo");
    expect(commands).toContain("vscodeMarkdownLiveEditor.redo");
    for (const command of [
      "table-row-add",
      "table-row-delete",
      "table-column-add",
      "table-column-delete",
      "table-align-left",
      "table-align-center",
      "table-align-right",
      "table-source",
    ])
      expect(commands).toContain(`vscodeMarkdownLiveEditor.${command}`);
    const keybindings = manifest.contributes?.keybindings ?? [];
    const editMenu = manifest.contributes?.menus?.["menubar/edit"] ?? [];
    for (const command of ["vscodeMarkdownLiveEditor.undo", "vscodeMarkdownLiveEditor.redo"]) {
      expect(keybindings).not.toContainEqual(expect.objectContaining({ command }));
      expect(editMenu).toContainEqual(expect.objectContaining({ command }));
    }
    expect(
      manifest.contributes?.configuration?.properties?.["vscodeMarkdownLiveEditor.customCss"],
    ).toMatchObject({ type: "string", restricted: true });
  });
});
