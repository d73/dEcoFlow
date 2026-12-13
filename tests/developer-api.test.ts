import assert from "node:assert/strict";
import test from "node:test";
import { outputCommand, signingFields } from "../local-dashboard.ts";

test("DELTA Max developer commands sign each module and only the requested switch", () => {
  for (const [output, module, id] of [["ac", 3, 66], ["dc", 5, 81], ["usb", 1, 34]] as const) {
    for (const enabled of [false, true]) {
      const body = outputCommand("DEMO", output, enabled);
      assert.deepEqual(signingFields(body), [
        "moduleType=" + module, "operateType=TCP", "params.cmdSet=32",
        "params.enabled=" + Number(enabled), "params.id=" + id, "sn=DEMO",
      ]);
    }
  }
});
