import { describe, expect, it } from "vitest";

import { displaySizeOf, sizeOf } from "./unit-label";

describe("capsules and milligrams (0296)", () => {
  it("counts capsules, and says a size in either", () => {
    const capsule = { unit: "capsule", quantity: 30, step: null } as const;
    expect(sizeOf(capsule, 1, "en")).toBe("30 capsules");
    expect(sizeOf(capsule, 1, "ar")).toBe("30 كبسولة");
    expect(displaySizeOf({ sizeQuantity: 30, sizeUnit: "capsule" }, "en")).toBe(
      "30 capsules",
    );
    expect(displaySizeOf({ sizeQuantity: 2, sizeUnit: "capsule" }, "ar")).toBe(
      "كبسولتان",
    );
    expect(displaySizeOf({ sizeQuantity: 1000, sizeUnit: "mg" }, "en")).toBe(
      "1000 mg",
    );
  });
});
