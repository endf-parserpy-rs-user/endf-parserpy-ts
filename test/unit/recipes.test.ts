import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { getRecipeDict, listEndfFlavors, parseRecipe, RecipeSyntaxError, resolveEndfFlavor, getTapeStructure } from "../../src/index.js";

describe("recipes", () => {
  test("all embedded recipes of all flavors parse", () => {
    let count = 0;
    for (const flavor of listEndfFlavors()) {
      for (const entry of Object.values(getRecipeDict(flavor))) {
        const texts = typeof entry === "string" ? [entry] : Object.values(entry);
        for (const text of texts) {
          parseRecipe(text);
          count += 1;
        }
      }
    }
    assert.ok(count > 100, `only ${count} recipes`);
  });

  test("flavors", () => {
    const flavors = listEndfFlavors();
    for (const f of ["endf6", "endf6-ext", "jendl", "pendf", "errorr"]) assert.ok(flavors.some((x) => x.startsWith(f)), f);
    assert.equal(resolveEndfFlavor("endf6-ext"), resolveEndfFlavor("endf6-ext"));
    assert.ok(getTapeStructure("endf6-ext").isEndf6);
    assert.throws(() => getRecipeDict("no-such-flavor"));
  });

  test("syntax errors report line and column like endf-parserpy", () => {
    const recipe = "\n[MAT,1,1/ X, Y, 0,0,NR,NP/ E / xs] (tab)\n";
    assert.throws(
      () => parseRecipe(recipe),
      (e: unknown) => {
        assert.ok(e instanceof RecipeSyntaxError);
        assert.equal(e.line, 2);
        assert.match(e.message, /^Invalid ENDF recipe: unexpected '\(' at line 2, column 36\./);
        assert.match(e.message, /Expected one of: 'LIST', 'TAB1', 'TAB2', CONT_SUBTYPE/);
        return true;
      },
    );
  });

  test("AST of a loop", () => {
    const r = parseRecipe("\nfor i=1 to N:\n[MAT,1,1/ A[i], 0.0, 0, 0, 0, 0] CONT\nendfor\n");
    assert.equal(r.body.length, 1);
    const loop = r.body[0]!;
    assert.equal(loop.k, "for");
  });
});
