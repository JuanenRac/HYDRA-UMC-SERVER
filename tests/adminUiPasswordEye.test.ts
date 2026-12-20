// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LANGUAGES, translate } from "../admin-ui/src/i18n.ts";

// Every password field of the admin UI has an eye: it goes through PasswordInput, whose two labels exist in the eight languages.

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : /\.tsx$/.test(name) ? [path] : [];
  });
}

test("no screen of the admin UI writes a bare password input", () => {
  const bare = sources("admin-ui/src").filter((path) => !path.endsWith("PasswordInput.tsx") && /type=["']password["']/.test(readFileSync(path, "utf8")));
  assert.deepEqual(bare, []);
});

test("the eye hides at first, toggles both ways and is labelled in the eight languages", () => {
  const field = readFileSync("admin-ui/src/PasswordInput.tsx", "utf8");
  assert.match(field, /useState\(false\)/);
  assert.match(field, /type=\{shown \? 'text' : 'password'\}/);
  assert.match(field, /setShown\(value => !value\)/);
  for (const language of LANGUAGES) {
    const show = translate(language, "pw_show");
    const hide = translate(language, "pw_hide");
    assert.notEqual(show, "pw_show", language);
    assert.notEqual(hide, "pw_hide", language);
    assert.notEqual(show, hide, language);
    if (language !== "en") assert.notEqual(show, translate("en", "pw_show"), language);
  }
});
