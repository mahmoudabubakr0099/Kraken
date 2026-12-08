# Third-party notices

The installer ships agent skills written by other people. All bundled skills are MIT
licensed, which permits redistribution provided the copyright notice is kept. Each skill
directory keeps its upstream notice file where the repository had one.

| Skill (installed as `skills/Claude/<id>`) | Upstream | License |
|---|---|---|
| `brainstorming` | https://github.com/obra/superpowers | MIT |
| `systematic-debugging` | https://github.com/obra/superpowers | MIT |
| `writing-plans` | https://github.com/obra/superpowers | MIT |
| `tdd` | https://github.com/mattpocock/skills | MIT |
| `code-review` | https://github.com/mattpocock/skills | MIT |
| `triage` | https://github.com/mattpocock/skills | MIT |
| `to-spec` | https://github.com/mattpocock/skills | MIT |
| `humanizer` | https://github.com/blader/humanizer | MIT |

Upstream copyright remains with the original authors; this project only adapts the
frontmatter where the loader required it.

## Not bundled

Skills from repositories without a redistribution license (for example
`anthropics/skills`) are never vendored. They can be installed locally for personal use
but are not part of any release artifact.
