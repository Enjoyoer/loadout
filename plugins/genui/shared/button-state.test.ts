import { describe, expect, it } from "vitest";
import type { Action } from "./core/types";
import { buttonSendState } from "./logic/button-state";

const send = (text: string): Action => ({ kind: "action", type: "send", text });
const open: Action = { kind: "action", type: "openUrl", url: "https://example.com" };

describe("buttonSendState", () => {
  it("stays open before the block has replied", () => {
    expect(buttonSendState([send("Add 👍")], null)).toBe("open");
  });

  it("marks the button whose Send went out as chosen", () => {
    expect(buttonSendState([send("Add 👍")], "Add 👍")).toBe("chosen");
  });

  it("locks the block's other Send buttons", () => {
    expect(buttonSendState([send("Skip")], "Add 👍")).toBe("locked");
  });

  it("matches a Send that follows other actions in the same button", () => {
    expect(buttonSendState([open, send("Done")], "Done")).toBe("chosen");
  });

  it("leaves buttons without a Send pressable", () => {
    expect(buttonSendState([open], "Add 👍")).toBe("open");
  });

  it("locks Send buttons in a superseded block", () => {
    expect(buttonSendState([send("Add 👍")], null, true)).toBe("locked");
  });
});
