# WinOptimizer Website Design System — Aurora

Reference: WinOptimizer desktop UI and the graphite / emerald visual direction used by FrameRAM.

## Design intent

The website is a product introduction for everyday Windows users, not a public inventory of internal system tweaks. Explain user outcomes, common workflows and safety principles. Keep detailed parameter names, registry paths, service names and internal implementation checklists inside the application or private development documentation.

## Color tokens

| Token | Value | Use |
|---|---|---|
| Page background | `#0B1118` | Main canvas |
| Surface | `#111B24` | Sections and panels |
| Raised surface | `#15222D` | Cards |
| Hover surface | `#1B2B37` | Interactive card state |
| Border | `#263744` | Dividers and outlines |
| Strong border | `#344957` | Focused / emphasized surfaces |
| Primary accent | `#39DDA7` | Primary actions and active states |
| Deep accent | `#17996F` | Accent depth |
| Main text | `#F2F6F8` | Headings and primary copy |
| Secondary text | `#A4B2BC` | Body copy |
| Muted text | `#778994` | Metadata |

## Geometry

- Main content width: approximately 1160 px.
- Header height: 66–76 px depending on viewport.
- Main card radius: 20 px.
- Compact control radius: 12–13 px.
- Prefer subtle borders over heavy shadows.
- Use generous spacing and readable line lengths.
- Use responsive grids that collapse to one column on narrow screens.

## Motion and accessibility

- Use short, restrained transitions.
- Respect `prefers-reduced-motion`.
- Preserve keyboard focus visibility and semantic headings.
- Mobile navigation must expose `aria-expanded` and close on Escape.
- Charts and live status messages must remain understandable without color alone.

## Content principles

1. Lead with the user problem and outcome.
2. Summarize capabilities by product area.
3. Do not publish the complete tweak list or exact internal system parameters.
4. Do not promise guaranteed FPS or performance gains.
5. Explain that users choose which changes to apply.
6. Keep roadmap public view aggregated to stage names and status; do not render task checklists.
7. Keep download and release links tied to the official application repository.

## Integrations to preserve

- GitHub Releases for the current installer and release downloads.
- Anonymous site statistics through `site-stats.js`.
- Aggregated roadmap source from the application repository.
- GitHub Pages deployment from `main`.

Analytics and roadmap failures must never block the main landing page.
