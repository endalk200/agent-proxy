import { describe, expect, it } from "vitest"

import { OTHER, seriesColor } from "./charts.tsx"

/** The theme variable a colour is built on. */
const hue = (id: string) => /--chart-\w+/.exec(seriesColor(id))?.[0]

describe("a model's colour", () => {
  it.each([
    ["claude-opus-5", "claude-opus-5-5", "claude-opus-5-6"],
    ["claude-opus-4-5", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8"],
    ["claude-sonnet-5", "claude-sonnet-5-5", "claude-sonnet-5-6"],
    ["gpt-5.6-sol", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol"],
    ["gpt-6-astra", "gpt-6.2-astra", "gpt-6.3-astra"],
  ])("keeps the family's hue and tells its versions apart: %s, %s, %s", (...ids) => {
    expect(new Set(ids.map(hue)).size).toBe(1)
    expect(new Set(ids.map(seriesColor)).size).toBe(ids.length)
  })

  it("reads the version, not the release date", () => {
    expect(seriesColor("claude-haiku-4-5-20251001")).toBe(seriesColor("claude-haiku-4-5"))
    expect(seriesColor("claude-opus-4-20250514")).toBe(seriesColor("claude-opus-4"))
  })

  it("is the plain grey for Other", () => {
    expect(seriesColor(OTHER)).toBe("var(--chart-other)")
  })
})
