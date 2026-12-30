# Security

## What a theme can and cannot do

A theme Thing stores colour tokens only. Every value is schema-validated as `#rrggbb`; syntax and terminal maps use fixed role vocabularies; unknown keys are refused by the schema and dropped with a report on import. There is no raw CSS, font, image, gradient or `url()`/`var()`/`expression()` surface: derivation from tokens to `--semantic-color-*` properties is the only path to the page, and the payload corpus in `test/theme-things.test.ts` covers injection attempts, prototype-pollution keys and oversized imports (64 KiB cap). Import never auto-activates.

## Who may do what

- Make: people only, Editor of the place. Agents cannot make a theme.
- Read (`theme` state): people only, Viewer and above. Appearance is public to everyone present in the folder, so the theme applies to them; the editor still requires Configure.
- Catalogue (`summary`: mode/active, plus the list row's name): Viewer and above, agents included. This is the whole agent surface; colour values are never exposed to agents.
- Configure (save, activate/deactivate): people only, Editor and above. Activation deactivates active siblings in the home folder through their own Configure path; a sibling the caller cannot configure aborts the activation.
- Personal escape hatch: **Always use my palette** ignores folder themes for that person only.

## Stored identity and upgrades

Plugin `rcarmo.themes`, kind `theme` (`rcarmo.themes.theme`), the `state` thing value, preference names (`palette`, `tint`, `striped-tables`, `ignore-folder-themes`) and the version-1 theme state shape are keys in stored rows. Renaming any of them orphans existing themes instead of moving them. State is versioned from v1 with explicit-reconstruction migration: unknown fields are dropped, malformed or newer data fails closed, saves copy the whole state and are revision-fenced. Base palettes are copy-on-duplicate, so catalogue changes in a plugin upgrade never mutate stored themes.

The browser remembered-colours cache is versioned (v2: personal palette plus per-folder entries), strictly validated against fixed token/value vocabularies, and capped; stale, oversized or newer entries fall back to the personal palette, never to another folder's colours.
