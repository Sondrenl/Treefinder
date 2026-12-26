---
version: "0.1.1"
level: copilot
processes:
  design: pair
  implementation: copilot
  testing: copilot
  documentation: copilot
  review: pair
  deployment: copilot
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.1).

## Notes

- **Tools & Workflow**: Treefinder is developed with AI coding agents (including Google Antigravity) operating under repository guardrails defined in [`AGENTS.md`](AGENTS.md) and [`.agents/rules/domain-invariants.md`](.agents/rules/domain-invariants.md).
- **Human Direction & Oversight**: Product concept, UX and visual design direction, architectural trade-off decisions, real-device mobile testing (GPS, magnetometer, and iOS/Android platform quirks), and all pull request reviews and merges are performed by the human maintainer (`Sondrenl`).
- **Quality & Verification**: All changes must pass the offline verification gate (`npm run check`: TypeScript typechecking, Biome linting, Knip dead-code analysis, Vitest test suite, and Vite production build). High-risk subsystems—geodesic and heading math, canopy search, sensor lifecycle state machines, and the Cloudflare Worker proxy and security headers—also undergo independent clean-room audits.
- **Accountability & Licensing**: AI tools are not listed as authors. The human maintainer takes full responsibility for all merged code, accuracy, and compliance with the project's `GPL-3.0-or-later` license.
- **Contributions**: AI-assisted contributions are welcome and held to the same quality, security, licensing, and human-understanding standards as hand-written code. Contributors should disclose material AI involvement (tool/model and scope) in their pull request description.
