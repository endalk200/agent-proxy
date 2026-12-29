# The proxy reads prompts for names and keeps no prompt text

To break usage down by project, effort, subagent and skill, the daemon reads what each proxied request already carries. Claude Code names its folder and the skills it loads only in the prompt, so the proxy reads the prompt for those two things. It stores the folder, the project and the skill's name, and never any other prompt text. ADR-0006 still holds: a request goes to the provider unchanged, whatever was read from it.

The one thing the daemon looks up outside the request is git: when the client's folder is on the daemon's own machine, it asks which repository the folder belongs to, because Claude Code sends a worktree's path without saying whose worktree it is.

## Considered Options

- **Reading the clients' transcripts.** They hold more, and would fill in past usage, but they live on each client's machine, so a remote daemon could not read them. They belong to the session archive (`docs/vision.md`).
- **Having clients send extra headers.** This needs setup in every client, and a fixed header cannot name the folder or a skill.
- **Headers and request settings only.** This never opens the prompt, but it gives Claude Code no project and no skills.

## Consequences

- A client release may reword what the proxy looks for. The value is then recorded as unknown, and the request is served as usual.
- Breakdowns start with the build that records them. Older usage stays unknown.
- Each usage row keeps the provider's request id, so a later session archive can match usage to transcripts.
