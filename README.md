# CircuiTi*k*Z-Designer

[![License](https://img.shields.io/github/license/HarshaVardhan3002/CircuiTikZ-Designer)](LICENSE)
![Version](https://img.shields.io/badge/version-1.1.0-4f5bd5)
![GitHub last commit](https://img.shields.io/github/last-commit/HarshaVardhan3002/CircuiTikZ-Designer/main)
![Tests](https://img.shields.io/badge/tests-242%20passing-2e9d5b)

An interactive, visual editor for drawing electrical circuit diagrams and exporting them as LaTeX/CircuiTi*k*Z code. Draw the circuit, export compilable Ti*k*Z, and paste it into your paper. You can also go the other way: paste existing CircuiTi*k*Z code and edit it visually, or (Beta) detect a circuit from a photo of a hand-drawn diagram.

> **About this fork.** This is a fork of [Circuit2TikZ/CircuiTikZ-Designer](https://github.com/Circuit2TikZ/CircuiTikZ-Designer), the open-source editor from FAU Erlangen-Nürnberg. The editor itself is their work, and you can try the original [online](https://circuit2tikz.tf.fau.de/designer/). This fork adds the v1.1 features listed below: CircuiTikZ import with an import report, circuit detection from photos through vision models, an AI assistant with tool calling, an MCP server, the redesigned interface with themes and a command palette, a German translation, a cubic spline tool, logging, and import fixes. The CircuiTikZ import parser (lexer, parser, transformer) was offered upstream as [PR #81](https://github.com/Circuit2TikZ/CircuiTikZ-Designer/pull/81), which was closed without being merged.

![CircuiTikZ-Designer editor with an inverting amplifier](./examples/screenshots/editor.png)

## Contents

- [What's new in v1.1](#whats-new-in-v11)
- [Screenshots](#screenshots)
- [Getting started](#getting-started)
- [All commands](#all-commands)
- [Using the AI features (Beta)](#using-the-ai-features-beta)
- [Driving the editor from an agent (MCP, Beta)](#driving-the-editor-from-an-agent-mcp-beta)
- [Tests](#tests)
- [Project layout](#project-layout)
- [Known limitations](#known-limitations)
- [Contributing](#contributing)
- [Roadmap](#roadmap)

## What's new in v1.1

### Stable

- **Import CircuiTikZ code.** Paste code, drop a `.tex` / `.tikz` file, or open one, and get an editable diagram. The importer understands the common textbook idioms: short forms like `to[R=1k]`, `to[C, l=$C_1$]`, `node[op amp]`, named nodes and coordinates, `..controls..` splines and more. Pin and compass anchors such as `(oa.out)`, `(Q1.C)`, `(ic.pin 15)` and `(M1.north)` land on the exact pin, also on rotated nodes and inside `(A |- B)` intersections. It also handles:
  - node placement: `right`, `above left=2mm` and `anchor=B`;
  - end markers such as `to[R, *-o]`;
  - simple `\newcommand` and `\def` macros;
  - `scale`, `shift`, `rotate` and `transform shape` on the picture, on scopes and on single paths;
  - global styles such as `\ctikzset{resistor=european}`, `[american voltages]` and `voltage dir=RP`.
- **Import report.** Every import that is not perfectly clean opens a report. Each warning shows the line and column, the source line, and a plain-English tip. Click an issue to jump to its line, then fix the source and press _Fix and retry_. The report can be copied or downloaded.
- **JSON round trip.** Files saved by the Designer re-open with forgiving validation: missing optional fields become warnings, and unknown fields are kept.
- **One Import dialog** with tabs for _Upload file_, _Paste code_ and _Image (Beta)_, plus automatic detection of JSON vs. CircuiTikZ.
- **Cubic spline tool** (Symbols → Basic). Draw curved paths with draggable handles. Each anchor can be a corner, smooth (G¹) or mirrored (C¹), and splines export as `..controls (c1) and (c2) ..`.
- **Redesigned interface.** A new toolbar, a status bar (tool, cursor position in cm, zoom, component count), a first-visit welcome card and an empty-canvas hint. The original Bootstrap look is still available as **Classic** mode in Settings.
- **10 themes**: Modern Light, Modern Charcoal, AMOLED Black, Peach, Sky, Forest, Nord, Bauhaus, Classic Light and Classic Dark.
- **Command palette** (`Ctrl/⌘ + K`) with fuzzy search across tools, file actions, themes and languages.
- **English and German interface.** It follows your browser language on first visit and can be switched in the top bar.
- **Keyboard shortcuts** for every main action. Press `?` for the full list.
- **Log panel** with a runtime log of imports, exports and AI calls, so failures are never silent.
- **One-command development** with `npm run dev`, which starts the app and the local AI proxy together.

### Beta

These depend on the AI provider and model you choose, so review their results:

- **Detect from image.** Drop a photo or scan of a hand-drawn circuit, and a vision model turns it into components and wires. Components the model was unsure about are marked for review.
- **AI Assistant chat.** Ask it to build or change the circuit ("draw an RC low-pass filter"). It reads and edits the canvas through tools and can check its own work visually.
- **Bring your own provider.** OpenAI-compatible endpoints (OpenAI, Ollama, LM Studio, vLLM and others), Anthropic Claude, and Google Gemini.
- **MCP server.** Lets an external agent (for example Claude Code) inspect and edit the open circuit.

## Screenshots

|                              Paste CircuiTikZ code                               |               Import report with line-level warnings               |
| :------------------------------------------------------------------------------: | :----------------------------------------------------------------: |
|          ![Paste code import](./examples/screenshots/import-paste.png)           |     ![Import report](./examples/screenshots/import-report.png)     |
|                       **Export to compilable Ti*k*Z code**                       |                        **Command palette**                         |
|        ![Export CircuiTikZ code](./examples/screenshots/export-tikz.png)         |   ![Command palette](./examples/screenshots/command-palette.png)   |
|                           **Detect from image (Beta)**                           |                      **AI Assistant (Beta)**                       |
|          ![Detect from image](./examples/screenshots/detect-image.png)           |      ![AI Assistant](./examples/screenshots/ai-assistant.png)      |
|                      **Dark theme with the symbol library**                      |                  **German interface, Nord theme**                  |
| ![Dark theme with symbol drawer](./examples/screenshots/editor-dark-symbols.png) | ![German interface](./examples/screenshots/editor-german-nord.png) |

The original workflow from the upstream project still works the same way:

|         Edit in CircuiTi*k*Z-Designer         |            Export to compilable Ti*k*Z code            |
| :-------------------------------------------: | :----------------------------------------------------: |
| ![sallen-key edit](./examples/sallen-key.png) | ![sallen-key export](./examples/sallen-key_export.png) |

|               Use it in your LaTeX project!                |
| :--------------------------------------------------------: |
| ![sallen-key overleaf](./examples/sallen-key_overleaf.png) |

## Getting started

**You need** [Node.js](https://nodejs.org/) 22.7 or newer (the tests use `--experimental-transform-types`). The steps below were checked with Node 24.18 and npm 12.0.

```bash
git clone https://github.com/HarshaVardhan3002/CircuiTikZ-Designer.git
cd CircuiTikZ-Designer
npm install
npm run dev
```

Then open <http://localhost:1234>. `npm run dev` starts two things together, and `Ctrl+C` stops both:

- the Parcel dev server with hot reload, on port 1234
- the local AI proxy on port 8787 (see [Using the AI features](#using-the-ai-features-beta))

If you don't need the AI features, `npm start` runs only the dev server.

**Note for npm 12.** npm 12 does not run package install scripts unless you approve them. The web app doesn't need them. The desktop app needs Electron's script, which downloads the Electron binary:

```bash
npm install-scripts approve electron
npm install
```

## All commands

| Command                                                           | What it does                                                                                  |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `npm run dev`                                                     | Dev server on <http://localhost:1234> **and** the AI proxy on port 8787, in one terminal.     |
| `npm start`                                                       | Dev server only (Parcel, hot reload, port 1234).                                              |
| `npm run build`                                                   | Production build into `dist/`. The output is static files you can host anywhere.              |
| `npm test`                                                        | Runs all five test suites (see [Tests](#tests)).                                              |
| `npm run test:import`                                             | CircuiTikZ lexer, parser and transformer tests.                                               |
| `npm run test:spline` / `test:spline-stress` / `test:spline-edit` | Spline round-trip, stress and editing tests.                                                  |
| `npm run test:vision`                                             | Image-detection tests: providers, prompt, schema, mapper, storage.                            |
| `npm run electron`                                                | Builds, then opens the app in an Electron desktop window.                                     |
| `npm run standalone`                                              | Runs the desktop app through Electron Forge.                                                  |
| `npm run package`                                                 | Packages the desktop app (output in `build/`).                                                |
| `npm run make`                                                    | Builds installers: Squirrel and WiX on Windows, `.deb` / `.rpm` on Linux, `.zip` everywhere.  |
| `node scripts/ai-proxy.mjs`                                       | Only the AI proxy. On Windows you can double-click `run-ai-proxy.bat` instead.                |
| `node scripts/mcp-server.mjs`                                     | The MCP server for external agents (see [below](#driving-the-editor-from-an-agent-mcp-beta)). |

## Using the AI features (Beta)

1. Open **Settings** (gear icon, top right) and go to **AI Provider**.
2. Choose a provider and enter your API key and model. For a local server such as Ollama or LM Studio, enter its base URL and leave the key empty. Press **Test connection**, then **Save**.
3. To detect a circuit from a photo, click the sparkle icon in the top bar (or drop an image on the canvas), pick a PNG, JPEG or WebP image, and press **Detect (Beta)**. Check the highlighted low-confidence components before you export.
4. To use the assistant, click the chat button in the bottom right corner.

![AI provider settings](./examples/screenshots/ai-provider-settings.png)

**If you see "Failed to fetch".** Some OpenAI-compatible gateways don't send CORS headers, so the browser blocks their replies. Run the included proxy (`npm run dev` already does) and set the base URL to `http://localhost:8787/v1`. By default the proxy forwards to `https://chat-ai.academiccloud.de`. To use another server, start it with `UPSTREAM=https://your.host node scripts/ai-proxy.mjs` (and `PORT=...` to change the port).

**Your keys.** Keys are sent only to the provider you configured. They are saved in this browser's local storage, encrypted with AES-GCM. The encryption key is random, created once per browser profile, and kept in IndexedDB in a form that page scripts can use but never read out. A copy of local storage (a backup or a synced profile) therefore doesn't reveal your keys. Someone who controls this browser profile can still use them, so don't save keys on a shared computer. If the browser can't encrypt (no Web Crypto or IndexedDB), keys are saved unencrypted and the console says so.

## Driving the editor from an agent (MCP, Beta)

`scripts/mcp-server.mjs` exposes the open editor as [Model Context Protocol](https://modelcontextprotocol.io/) tools. It runs on stdio for the agent and talks to the editor over a local WebSocket.

1. Register the server with your agent, for example in Claude Code:
    ```bash
    claude mcp add circuitikz -- node /path/to/CircuiTikZ-Designer/scripts/mcp-server.mjs
    ```
2. Open the editor with `?harness=7077` in the address, for example <http://localhost:1234/?harness=7077>. The editor connects to the server, and the server's terminal shows `editor connected`.
3. The agent can now use these tools: `list_components`, `get_component`, `describe_canvas`, `list_symbols`, `resolve_components`, `lookup_pattern`, `add_component`, `connect`, `place_relative`, `move_component`, `rotate_component`, `flip_component`, `delete_component`, `clear`, `import_tikz`, `export_tikz`, `export_json`, `verify_circuit` and `get_logs`.

The WebSocket port defaults to 7077. Change it with `HARNESS_PORT=...`. The bridge only runs when the `?harness=` parameter is present. It has no authentication, so keep it on your own machine.

The same functions are available in the browser console as `window.circuitAPI`, for example `circuitAPI.importTikz("\\draw (0,0) to[R] (2,0);")`.

## Tests

```bash
npm test
```

| Suite                                                                       | Tests   |
| --------------------------------------------------------------------------- | ------- |
| Import (lexer, parser, transformer, integration, fuzz)                      | 112     |
| Spline round trip                                                           | 14      |
| Spline stress                                                               | 8       |
| Spline editing                                                              | 17      |
| Vision (providers, prompt, schema, mapper, classifier, storage, vocabulary) | 91      |
| **Total**                                                                   | **242** |

The tests run directly on the TypeScript sources with Node. They need no browser and no build.

## Project layout

```
src/
  pages/index.html          the single page app
  scripts/
    controllers/            UI controllers (import, export, themes, command palette, ...)
    components/             circuit components, including the cubic spline
    import/                 CircuiTikZ lexer, parser, transformer and diagnostics
    vision/                 Detect from image: providers, prompts, pipeline, storage
    chatController.ts       AI Assistant
    circuitAPI.ts           programmatic API used by the assistant and the MCP server
    harnessBridge.ts        WebSocket bridge to scripts/mcp-server.mjs
    i18n.ts                 English and German strings
  styles/                   design tokens, themes and polish layer (SCSS)
scripts/                    dev runner, AI proxy, MCP server, SVG inliner
tests/                      import, spline and vision test suites
examples/                   example images and README screenshots
```

## Known limitations

- **Import is not a TeX engine.** These are not supported, and the import report lists each one when it skips it:
  - placement relative to other nodes (`right=of A`, from the positioning library);
  - macros with delimited parameters (`\def\a#1.{...}`);
  - `transform canvas`;
  - `\ctikzset` keys that have no Designer setting, such as `resistors/scale`.
- **`transform shape`** scales and rotates node symbols such as transistors and grounds. Bipoles such as resistors keep their normal size.
- **Imported style settings apply to the whole drawing.** Voltage style, voltage direction and label alignment are settings of the whole drawing in the Designer. Importing code that sets them changes them for everything already on the canvas.
- **CircuiTikZ names stay in English** in the German interface. Anchors (`north`), line styles (`dashed`), arrow tips (`latex`), font sizes (`small`) and symbol options are shown as they appear in the exported code.
- **Beta features** depend on the model. Image detection can misread components, so always review its result.

## Contributing

- **Bugs:** please open an issue with the steps to reproduce it. Issues about the original editor belong on the [upstream issues page](https://github.com/Circuit2TikZ/CircuiTikZ-Designer/issues).
- **Ideas:** the upstream [discussions](https://github.com/Circuit2TikZ/CircuiTikZ-Designer/discussions/categories/ideas) page is the place for feature requests to the original project.
- **Code:** fork the repository, run `npm test`, and open a pull request.

## Roadmap

These are goals, not promises:

- **v1.5: simulation.** Animated circuit simulation with a TypeScript DC/AC/transient solver that uses the same component graph as the image detector. Inspired by NgSpice and Falstad.
- **v2: chip design subset.** An IC design mode with pin layouts, package outlines, multi-layer routing and design rule checks.
- **Other work:** reading values from photos (R₁ = 10 kΩ, not only "resistor"), a second checking pass for detection, and an in-browser ONNX model for people who don't want a cloud provider.

## License

GPL-3.0, like the upstream project. See [LICENSE](LICENSE). The original editor is by Manuel Kirzinger, Philipp Wiedemann and Christof Pfannenmüller at FAU Erlangen-Nürnberg.
