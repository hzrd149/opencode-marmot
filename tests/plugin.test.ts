import { expect, test } from "bun:test";
import plugin from "opencode-marmot";
import localPlugin from "../dev-loader/index.ts";

test("the development loader exposes the same plugin as the package", () => {
  expect(localPlugin).toBe(plugin);
  expect(plugin.id).toBe("opencode-marmot");
});
