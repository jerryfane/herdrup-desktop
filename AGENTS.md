# Agent rules

- UI changes (desktop and the web chat) follow herdrup's
  [`design/STYLE.md`](https://github.com/themartianapp/herdrup/blob/main/design/STYLE.md): tokens only,
  nothing from its banned list, and its screenshot check. A PR that changes how a screen looks includes the
  final screenshots and the line `Style check: list empty`.
- Never edit synced design files here (`src/tokens.css`, `third_party/herdrup/`, `public/`); change them
  in herdrup and move the pin ([docs/DESIGN.md](docs/DESIGN.md#design-tokens-and-shared-assets)).
