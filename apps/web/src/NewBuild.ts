import { useEffect } from "react"

import { useNotify } from "./Notices.tsx"

/**
 * Notices that the daemon serves another build of the dashboard than the one
 * running, as after an update with the page open, or when the browser opened
 * a page it had kept. A page out of sight reloads by itself, unless the owner
 * left it in the middle of something; otherwise it gets a notice with a Reload
 * button, and reloads the next time it goes out of sight.
 */

/** The build's own files `page` loads: hashed by content, so they name the build. None from a dev server. */
const assetsOf = (page: Document): ReadonlyArray<string> =>
  [...page.querySelectorAll('script[src^="/assets/"], link[href^="/assets/"]')].map(
    (element) => element.getAttribute("src") ?? element.getAttribute("href") ?? "",
  )

/** True when the daemon's page loads a file this page did not; false when it can't tell. */
const isOutdated = async (fetchImpl: typeof fetch): Promise<boolean> => {
  try {
    const response = await fetchImpl("/", { cache: "no-store", headers: { accept: "text/html" } })
    if (!response.ok) return false
    const served = new DOMParser().parseFromString(await response.text(), "text/html")
    const running = assetsOf(document)
    return assetsOf(served).some((asset) => !running.includes(asset))
  } catch {
    return false
  }
}

/** What the owner opens over the page, whose state a reload loses. Notices are dialogs too, but not among them. */
const OPENED = ["dialog-content", "alert-dialog-content", "sheet-content", "popover-content"]
  .map((slot) => `[data-slot="${slot}"]`)
  .join(", ")

/** True while a reload would lose what the owner is doing, such as a sign-in, or typing in a field. */
const isBusy = () =>
  document.querySelector(OPENED) !== null || document.activeElement instanceof HTMLInputElement

/**
 * Checks for another build each time the daemon turns out to have started at
 * another time (`daemonStartedAt`), as an update restarts it, and each time
 * the page goes out of sight. The page is only reloaded right after the
 * daemon served one, so a stopped daemon never leaves an error page behind.
 */
export const useNewBuild = (fetchImpl: typeof fetch, daemonStartedAt: string | undefined) => {
  const { updated } = useNotify()

  useEffect(() => {
    if (daemonStartedAt === undefined) return
    let stopped = false
    const check = async () => {
      if (!(await isOutdated(fetchImpl)) || stopped) return
      if (document.visibilityState === "visible" || isBusy()) updated()
      else window.location.reload()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") void check()
    }
    void check()
    document.addEventListener("visibilitychange", onVisibilityChange)
    return () => {
      stopped = true
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [fetchImpl, daemonStartedAt, updated])
}
