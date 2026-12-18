import { describe, expect, it } from "vitest";
import { nameDrifts } from "./reapply.js";

describe("nameDrifts", () => {
  it("is false when the composed name matches name and suffix", () => {
    expect(nameDrifts("Speakers (USB Audio)", { name: "Speakers", suffix: "USB Audio" })).toBe(false);
  });

  it("is true when the suffix changed", () => {
    expect(nameDrifts("Speakers (Other)", { name: "Speakers", suffix: "USB Audio" })).toBe(true);
  });

  it("settles for a suffix with an unbalanced closing paren", () => {
    expect(nameDrifts("A (B))", { name: "A", suffix: "B)" })).toBe(false);
  });

  it("settles for a suffix with an unbalanced opening paren", () => {
    expect(nameDrifts("A (x (y)", { name: "A", suffix: "x (y" })).toBe(false);
  });

  it("settles for a name that itself ends in brackets", () => {
    expect(nameDrifts("Desk (left)", { name: "Desk (left)" })).toBe(false);
  });

  it("is true when only the name was reset", () => {
    expect(nameDrifts("Realtek Audio (Realtek(R) Audio)", { name: "Speakers" })).toBe(true);
  });
});
