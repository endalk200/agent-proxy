import { describe, expect, it } from "vitest"

import { projectOfRemote } from "./projects.ts"

describe("projectOfRemote", () => {
  it.each([
    ["git@github.com:owner/repo.git"],
    ["github.com:owner/repo"],
    ["ssh://git@github.com/owner/repo.git"],
    ["ssh://git@github.com:2222/owner/repo.git"],
    ["https://github.com/owner/repo.git/"],
    ["https://GitHub.com/owner/repo?x=1"],
    ["https://user:secret@github.com/owner/repo.git"],
    ["git://github.com/owner/repo.git"],
    ["ssh://git@ssh.github.com:443/owner/repo.git"],
  ])("%s is github.com/owner/repo", (remote) => {
    expect(projectOfRemote(remote)).toEqual({ id: "github.com/owner/repo", name: "repo" })
  })

  it("is one project however a host that ignores case has it written, under its name as written", () => {
    expect(projectOfRemote("git@github.com:Owner/Repo.git")).toEqual({
      id: "github.com/owner/repo",
      name: "Repo",
    })
    expect(projectOfRemote("git@git.example.com:Owner/Repo.git")?.id).toBe(
      "git.example.com/Owner/Repo",
    )
  })

  it("keeps every level of a nested group", () => {
    expect(projectOfRemote("git@gitlab.com:group/sub/repo.git")?.id).toBe(
      "gitlab.com/group/sub/repo",
    )
  })

  it.each([["/srv/git/repo.git"], ["file:///srv/git/repo.git"], ["/srv/git/repo/.git"]])(
    "%s is the folder it is in",
    (remote) => {
      expect(projectOfRemote(remote)).toEqual({ id: "/srv/git/repo", name: "repo" })
    },
  )

  it.each([[""], ["../repo"], ["https://"], ["user:secret@host/repo"], ["not a remote"]])(
    "%j names no project",
    (remote) => {
      expect(projectOfRemote(remote)).toBeUndefined()
    },
  )
})
