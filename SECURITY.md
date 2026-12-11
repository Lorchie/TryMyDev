# Security policy

## Reporting a vulnerability

Please do not open a public issue. Report it privately:
**[Report a vulnerability](https://github.com/Lorchie/TryMyDev/security/advisories/new)**
(the repository's Security tab → Report a vulnerability).

Say what an attacker can do, and how: steps, a branch or file that shows it, the TryMyDev version and your system.
You will get an answer in the advisory. Once a fix is released, the advisory is published, with your name if you wish.

## Supported versions

Only the latest release is fixed. Update before reporting, if you can.

## What counts

TryMyDev runs code from branches a tester chooses — running it is its purpose. A vulnerability is TryMyDev doing
something nobody approved, for example:

- a branch's commands running before the tester has seen and approved them, or with another repository's approval;
- anything reaching the tester's files, tokens or programs outside what the approved commands do — through the
  TryMyDev window, its IPC, the tools overlay, a bug report page or the agent access server;
- an agent (MCP) approving, running script in a page, or reading files it was not given;
- a bug report or test report leaking what masking should have hidden, or running script when opened;
- a downloaded runtime used without its checksum.

Not a vulnerability on its own: an approved branch doing harm (the approval shows its commands), or the installers
being unsigned (said in the README).
