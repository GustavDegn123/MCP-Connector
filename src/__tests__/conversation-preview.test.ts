import { describe, expect, it } from "vitest";
import { messagePreview } from "../db/conversations.js";

// Uddraget af sidste besked i sidebarens samtaleliste.
describe("messagePreview", () => {
  it("viser sidste besked på én linje uden markdown", () => {
    expect(messagePreview([{ role: "user", content: "hej" }, { role: "assistant", content: "**Fed** [link](https://example.dk) `kode`\n\nnæste" }])).toBe("Fed link kode næste");
  });

  it("afkorter lange beskeder og springer tomme over", () => {
    const preview = messagePreview([{ role: "user", content: "a".repeat(200) }, { role: "assistant", content: "  " }]);
    expect(preview).toHaveLength(91);
    expect(preview?.endsWith("…")).toBe(true);
  });

  it("giver null uden beskeder", () => {
    expect(messagePreview([])).toBeNull();
    expect(messagePreview(null)).toBeNull();
  });
});
