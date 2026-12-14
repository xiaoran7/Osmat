Osmat Integrated Workstation Runner (`osmat-runner`)
====================================================

During packaging (`npm --workspace @osmat/desktop-win run stage:runner`),
the SHA-256-verified workstation runner binary (`osmat-runner.exe`) is staged
into this directory and bundled directly inside the Osmat desktop installer.

Upstream attribution:
- AgentHub Remote v3 runner (`xiaoran7/agenthub`, MIT License)
- Osmat native runner & Windows driver extensions (`dev.tanner.osmat`, Tanner, MIT License)
