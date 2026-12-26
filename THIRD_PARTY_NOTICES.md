# Third-party notices

Versionstead includes code adapted from the projects below. Each is used under the license that follows its entry.

## T3 Code

Source: https://github.com/pingdotgg/t3code

- Components in `apps/web/src/components/ui`, `apps/web/src/lib/utils.ts`, `apps/web/src/appearance-previews.tsx`, `apps/web/src/appearance-settings.tsx`, and the discovery-row layout in `apps/web/src/components/source-control-row.tsx` are adapted from T3 Code.
- Provider and VCS icons in `apps/web/src/components/source-control-icons.tsx` are copied from T3 Code `Icons.tsx`. Theme palette values in `apps/web/src/theme-palettes.ts` are adapted from `packages/shared/src/themePalettes.ts`.
- The Claude and OpenAI marks in `apps/web/src/components/tool-icons.tsx` are copied from T3 Code `Icons.tsx`.
- Account redaction, tooltip/refresh components, visible-animation handling, and the Add Project source/back/confirmation flow are adapted from T3 Code.
- Connections section layout, environment mode cards, pairing dialog structure, and menu interactions are adapted from T3 Code `ConnectionsSettings.tsx` and its Base UI menu.
- Native caption geometry/appearance and window restoration in `apps/desktop/src/window.ts`, and the settings search, breadcrumb, sidebar, and return navigation patterns are adapted from T3 Code `DesktopWindow.ts`, `WorkspacePageHeader.tsx`, `SettingsSidebarNav.tsx`, and `settings.tsx`.
- The path shortened from the left in `apps/web/src/components/path-text.tsx` is adapted from T3 Code.
- Project settings layout, icon picker/editor flow, action editor/list, and identity/color helpers are adapted from T3 Code `ProjectSettingsPanel.tsx`, `ProjectActionsSettings.tsx`, `ProjectIconPickerDialog.tsx`, `projectScriptEditor.tsx`, and `projectIdentity.ts`.
- The global tool **Update now** control and Windows CLI fallback directories are adapted from T3 Code `ProviderInstanceCard.tsx`, `providerMaintenance.ts`, `providerMaintenanceRunner.ts`, and `packages/shared/src/shell.ts`.

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## shadcn/ui

Source: https://ui.shadcn.com/docs/components/base/toast

The toast component in `apps/web/src/components/ui/toast.tsx` is adapted from shadcn/ui's Base UI `base-mira` registry.

```text
MIT License

Copyright (c) 2023 shadcn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Lobe Icons

Source: https://github.com/lobehub/lobe-icons

The Antigravity mark in `apps/web/src/components/tool-icons.tsx` is copied from `@lobehub/icons-static-svg` 1.107.0.

```text
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Simple Icons

Source: https://github.com/simple-icons/simple-icons

The marks in `apps/web/src/components/tool-marks.ts` are copied from `simple-icons` 16.41.0, released under CC0 1.0 Universal (https://creativecommons.org/publicdomain/zero/1.0/).

## Lucide

Source: https://github.com/lucide-icons/lucide

The interface icons in `apps/gpui/app/assets` are copied from `lucide-react` 1.91.0. That folder also holds the marks named in the entries above, and `apps/gpui` uses the same T3 Code palettes and layouts as `apps/web`.

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

---

The following Lucide icons are derived from the Feather project:

airplay, alert-circle, alert-octagon, alert-triangle, aperture, arrow-down-circle, arrow-down-left, arrow-down-right, arrow-down, arrow-left-circle, arrow-left, arrow-right-circle, arrow-right, arrow-up-circle, arrow-up-left, arrow-up-right, arrow-up, at-sign, calendar, cast, check, chevron-down, chevron-left, chevron-right, chevron-up, chevrons-down, chevrons-left, chevrons-right, chevrons-up, circle, clipboard, clock, code, columns, command, compass, corner-down-left, corner-down-right, corner-left-down, corner-left-up, corner-right-down, corner-right-up, corner-up-left, corner-up-right, crosshair, database, divide-circle, divide-square, dollar-sign, download, external-link, feather, frown, hash, headphones, help-circle, info, italic, key, layout, life-buoy, link-2, link, loader, lock, log-in, log-out, maximize, meh, minimize, minimize-2, minus-circle, minus-square, minus, monitor, moon, more-horizontal, more-vertical, move, music, navigation-2, navigation, octagon, pause-circle, percent, plus-circle, plus-square, plus, power, radio, rss, search, server, share, shopping-bag, sidebar, smartphone, smile, square, table-2, tablet, target, terminal, trash-2, trash, triangle, tv, type, upload, x-circle, x-octagon, x-square, x, zoom-in, zoom-out

The MIT License (MIT) (for the icons listed above)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Trademarks

Claude and Claude Code are trademarks of Anthropic, OpenAI and Codex of OpenAI, and Antigravity of Google. The names and marks of these and of the other tools shown belong to their respective owners. Versionstead shows them only to identify the tools installed on a PC; it is not affiliated with, sponsored by, or endorsed by these companies. The licenses above cover the drawings, not the trademarks.
