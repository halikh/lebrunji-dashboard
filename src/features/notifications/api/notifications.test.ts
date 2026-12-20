import { describe, expect, it } from "vitest";

import { BODY_MAX, draftProblems, TITLE_MAX } from "./notifications";

const ok = {
  titleEn: "New shop",
  bodyEn: "Khalifeh is now on LebRunji.",
  titleAr: "متجر جديد",
  bodyAr: "خليفة الآن على لبرنجي.",
  storeId: null,
  bundleId: null,
};

describe("draftProblems", () => {
  it("accepts a draft written in both languages", () => {
    expect(draftProblems(ok)).toEqual({});
  });

  it("needs every field in both languages", () => {
    expect(draftProblems({ ...ok, titleAr: "  ", bodyEn: "" })).toEqual({
      titleAr: "required",
      bodyEn: "required",
    });
  });

  it("holds the database's limits", () => {
    expect(
      draftProblems({
        ...ok,
        titleEn: "x".repeat(TITLE_MAX + 1),
        bodyAr: "x".repeat(BODY_MAX + 1),
      }),
    ).toEqual({ titleEn: "tooLong", bodyAr: "tooLong" });
  });

  it("needs a shop for a bundle", () => {
    expect(draftProblems({ ...ok, bundleId: "b" })).toEqual({
      storeId: "required",
    });
  });
});
