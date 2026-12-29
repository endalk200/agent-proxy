import { BunServices } from "@effect/platform-bun"
import { expect, it } from "@effect/vitest"
import { Context, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"

import { Launchd } from "./launchd.ts"

/**
 * Launchd over a fake `launchctl`, never the real one, which would act on the
 * developer's own launch agent. `bootout` exits with `status`, and each
 * `print` finds the next of `prints`, then no job: a pid is the job running as
 * it, "error" a `launchctl` that failed.
 */
const fake = (options: {
  readonly status: number
  readonly prints: ReadonlyArray<number | "error">
}) => {
  const calls: Array<string> = []
  const prints = options.prints.values()
  const layer = Launchd.layerOf((args) =>
    Effect.sync(() => {
      calls.push(args[0] ?? "")
      if (args[0] === "bootout") return { status: options.status, output: "" }
      const found = prints.next().value
      if (found === undefined) return { status: 113, output: "" }
      return found === "error"
        ? { status: 1, output: "" }
        : { status: 0, output: `\tpid = ${found}` }
    }),
  ).pipe(Layer.provide(BunServices.layer))
  const bootout = Effect.gen(function* () {
    const launchd = Context.get(yield* Layer.build(layer), Launchd)
    const fiber = yield* Effect.forkChild(Effect.exit(launchd.bootout))
    yield* TestClock.adjust("1 minute")
    return yield* Fiber.join(fiber)
  })
  return { calls, bootout }
}

it.effect("bootout waits until launchd has let go of a job that is slow to exit", () =>
  Effect.gen(function* () {
    const { calls, bootout } = fake({ status: 0, prints: [501, 501, 501] })
    expect((yield* bootout)._tag).toBe("Success")
    expect(calls).toEqual(["print", "bootout", "print", "print", "print"])
  }),
)

it.effect("bootout fails when launchd never lets go of the job", () =>
  Effect.gen(function* () {
    const { bootout } = fake({ status: 0, prints: Array.from({ length: 10_000 }, () => 501) })
    expect(String(yield* bootout)).toContain("did not unload the launch agent within 30 seconds")
  }),
)

it.effect("bootout succeeds at once when the job was not loaded", () =>
  Effect.gen(function* () {
    const { calls, bootout } = fake({ status: 3, prints: [] })
    expect((yield* bootout)._tag).toBe("Success")
    expect(calls).toEqual(["print", "bootout"])
  }),
)

it.effect("bootout waits too when launchctl says the job is still exiting", () =>
  Effect.gen(function* () {
    const { calls, bootout } = fake({ status: 36, prints: [501, 501] })
    expect((yield* bootout)._tag).toBe("Success")
    expect(calls).toEqual(["print", "bootout", "print", "print"])
  }),
)

it.effect("bootout does not take a failed look at the job for the job being gone", () =>
  Effect.gen(function* () {
    const { calls, bootout } = fake({ status: 0, prints: [501, "error"] })
    expect((yield* bootout)._tag).toBe("Success")
    expect(calls).toEqual(["print", "bootout", "print", "print"])
  }),
)

it.effect("bootout does not wait for a job another command loaded meanwhile", () =>
  Effect.gen(function* () {
    const { calls, bootout } = fake({ status: 0, prints: [501, 501, 502, 502, 502] })
    expect((yield* bootout)._tag).toBe("Success")
    expect(calls).toEqual(["print", "bootout", "print", "print"])
  }),
)
