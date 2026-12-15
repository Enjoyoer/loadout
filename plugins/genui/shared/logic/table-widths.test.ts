import { describe, expect, it } from "vitest";
import { COL_MIN, columnWeights, columnWidths } from "./table-widths";

describe("columnWeights", () => {
  it("weights columns by average cell length, first column by its longest cell", () => {
    const rows = [
      ["a-long-label", "x", "short text here"],
      ["b", "y", "short text here"],
    ];
    const w = columnWeights(["Name", "Id", "Notes"], rows);
    expect(w[0]).toBeGreaterThan(w[1]!);
    expect(w[2]).toBeGreaterThan(w[1]!);
  });

  it("never grows a column more than 3x the narrowest", () => {
    const w = columnWeights(["A", "B"], [["x", "y".repeat(200)]]);
    expect(Math.max(...w)).toBeLessThanOrEqual(Math.min(...w) * 3);
  });

  it("reads object rows by column name and tolerates missing cells", () => {
    const w = columnWeights(["name", "note"], [{ name: "abc" }, { name: "abcdef", note: "hello world" }]);
    expect(w).toHaveLength(2);
    expect(w.every((n) => n >= 4)).toBe(true);
  });

  it("uses the longest header word as a floor, not the whole header", () => {
    const w = columnWeights(["a very long header title", "B"], [["xx", "yy"]]);
    expect(w[0]).toBe("header".length);
  });
});

describe("columnWidths", () => {
  it("shares the total in proportion to the weights", () => {
    expect(columnWidths([1, 3], 800)).toEqual([200, 600]);
  });

  it("holds narrow columns at the minimum and re-shares the rest", () => {
    const w = columnWidths([1, 10, 10], 400);
    expect(w[0]).toBe(COL_MIN);
    expect(w[1]).toBe(Math.floor((400 - COL_MIN) / 2));
    expect(w[1]).toBe(w[2]);
  });

  it("returns whole pixel widths", () => {
    for (const w of columnWidths([3, 5, 7], 777)) expect(Number.isInteger(w)).toBe(true);
  });
});
