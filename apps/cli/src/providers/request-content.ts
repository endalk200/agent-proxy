import { createHash } from "node:crypto"

import type { RequestDetails, SkillLoad } from "../usage/usage.ts"
import { asObject, type Json } from "./upstream.ts"

/**
 * What the readers of both providers' requests share (ADR-0011). They look
 * for a few markers the clients write themselves, and take only a name or a
 * path from each. Everything they return is checked for shape, so text that
 * merely sits where a name should be is left out rather than kept.
 */

/** `value`'s items, when it is an array. */
export const itemsOf = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : []

/** A block of text in a message, and its place among the message's blocks. */
export interface TextBlock {
  readonly text: string
  readonly index: number
}

/** The text blocks of a message's content, which is a string or an array of blocks; tool results are not text. */
export const textBlocks = (content: unknown): ReadonlyArray<TextBlock> => {
  if (typeof content === "string") return [{ text: content, index: 0 }]
  return itemsOf(content).flatMap((block, index) => {
    const { type, text } = asObject(block) ?? {}
    return (type === "text" || type === "input_text") && typeof text === "string"
      ? [{ text, index }]
      : []
  })
}

/** An effort as providers name them: one short word. */
export const effortOf = (settings: unknown): string | undefined => {
  const effort = asObject(settings)?.["effort"]
  return typeof effort === "string" && /^[\w.-]{1,32}$/.test(effort) ? effort : undefined
}

/** A skill's name, without the slash a typed one starts with. */
export const skillName = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const name = value.trim().replace(/^\//, "")
  return /^[^\s<>]{1,128}$/.test(name) ? name : undefined
}

/** An absolute path to a folder, as a client writes it. */
export const folderPath = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const path = value.trim()
  return /^(?:\/|[A-Za-z]:[\\/])[^\n\r]{0,4096}$/.test(path) ? path : undefined
}

/**
 * A skill load whose id is a digest of `identity`: what tells this load from
 * every other, such as the client's id for its tool call.
 */
export const skillLoad = (skill: string, identity: ReadonlyArray<unknown>): SkillLoad => ({
  id: createHash("sha256")
    .update(JSON.stringify([skill, ...identity]))
    .digest("hex"),
  skill,
})

/**
 * What the model last replied, and what the client added after it. Clients
 * send the whole conversation with each request, so only these are new.
 * Each item keeps its place in the conversation.
 */
export const sinceLastReply = (
  conversation: ReadonlyArray<unknown>,
  isReply: (item: Json) => boolean,
) => {
  const items = conversation.map((item, index) => ({ item: asObject(item) ?? {}, index }))
  const last = items.findLastIndex(({ item }) => isReply(item))
  const before = items.slice(0, last + 1).findLastIndex(({ item }) => !isReply(item))
  return { reply: items.slice(before + 1, last + 1), added: items.slice(last + 1) }
}

/** `read`'s answer, or nothing when it throws: a request is served whatever its reader makes of it. */
export const readSafely = (read: () => RequestDetails): RequestDetails => {
  try {
    return read()
  } catch {
    return { skillLoads: [] }
  }
}
