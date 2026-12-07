# Development

## Prerequisites

- [Node.js](https://nodejs.org/) (v18+)
- [Rust](https://www.rust-lang.org/tools/install) (latest stable)
- Tauri v2 system dependencies ([see Tauri docs](https://v2.tauri.app/start/prerequisites/))

## Commands

```bash
# Start Tauri dev (frontend + backend)
npm run tauri dev

# Vite dev server only (no Tauri)
npm run dev

# Run tests
npm run test

# Run tests in watch mode
npm run test:watch

# Run a specific test file
npx vitest run src/stores/uiStore.test.ts

# Type-check
npx tsc --noEmit

# Build for production
npm run tauri build

# Rust only (from src-tauri/)
cd src-tauri && cargo build
```

## Testing

- **Framework:** Vitest + jsdom
- **Setup:** `src/test/setup.ts` (imports `@testing-library/jest-dom/vitest`)
- **Config:** `globals: true` -- no imports needed for `describe`, `it`, `expect`
- **Location:** Tests are colocated with source files (e.g., `uiStore.test.ts` next to `uiStore.ts`)
- **Count:** 143 test files across stores (8), services (80), utils (16), components (32), constants (3), hooks (2), router (1), and config (1)

### Zustand test pattern

```ts
beforeEach(() => {
  useStore.setState(initialState);
});

it('does something', () => {
  useStore.getState().someAction();
  expect(useStore.getState().value).toBe(expected);
});
```

## Building

```bash
# Build for your current platform
npm run tauri build
```

Produces native installers:
- **Windows** -- `.msi` / `.exe`
- **macOS** -- `.dmg` / `.app`
- **Linux** -- `.deb` / `.AppImage`

## Email Account Setup

### Gmail (OAuth)

Melo connects directly to Gmail via OAuth. You need your own Google Cloud credentials:

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create a new project (or use an existing one)
3. Enable the **Gmail API** and **Google Calendar API**
4. Create OAuth 2.0 credentials (Desktop application)
5. In Melo's Settings, enter your Client ID

> Melo uses PKCE flow -- no client secret is required.

### IMAP/SMTP

For non-Gmail providers (Outlook, Yahoo, iCloud, Fastmail, etc.):

1. Click the account switcher in the sidebar → **Add IMAP Account**
2. Enter your email address and password (or app-password)
3. Melo auto-discovers server settings for well-known providers
4. For other providers, enter IMAP/SMTP host, port, and security manually
5. Test connection, then save

> No Google Cloud project or Client ID needed. Passwords are encrypted with AES-256-GCM in the local database. Some providers (e.g., Gmail, Yahoo) require an app-specific password instead of your main password.

## Internationalization (i18n)

All user-visible strings are stored in `public/locale/en-US.json` and accessed via the `t()` helper in `src/i18n.ts`. The locale is bundled at build time (Vite static import), so `t()` is synchronous with no async loading step.

### Adding or changing UI strings

1. **Add the key** to `public/locale/en-US.json` under the appropriate nested section:
   ```json
   "myComponent": {
     "myLabel": "My Label",
     "myPlaceholder": "Type something...",
     "countMessage": "{count} item found"
   }
   ```

2. **Use `t()` in the component:**
   ```ts
   import { t } from "@/i18n";

   // Simple lookup
   t("myComponent.myLabel")                       // → "My Label"

   // With interpolation
   t("myComponent.countMessage", { count: 3 })    // → "3 items found"
   ```

3. **If other locale files exist** (e.g., `public/locale/it-IT.json`), add the key there too. Missing keys fall back to the last segment of the key path.

### Key naming conventions

- Use camelCase for keys: `myComponent.buttonLabel`
- Group by component/feature at the top level: `sidebar`, `composer`, `settings`, `email`, `tasks`, `calendar`, `attachments`, `help`, `search`, `ui`, `common`
- Settings subtabs go under `settings.*`: `settings.ai.*`, `settings.general.*`, etc.
- For plural forms, use separate keys: `messageCount` / `messageCountPlural`
- For parameterized strings, use `{name}` placeholders: `"Found {count} results"`

### Rule

**Any PR that changes, adds, or removes user-visible UI text must also update `public/locale/en-US.json`** and any other locale files present in `public/locale/`.

## AI Setup (Optional)

To enable AI features, add your API key for one or more providers in Settings:

- **Anthropic Claude** -- [Get API key](https://console.anthropic.com/) -- Haiku 4.5 (default), Sonnet 4.6, Opus 4.8, Fable 5
- **OpenAI** -- [Get API key](https://platform.openai.com/) -- GPT-5 Mini (default), GPT-5
- **Google AI Studio** -- [Get API key](https://aistudio.google.com/) -- Gemini 3.6 Flash (default), 3.5 Flash-Lite, 3.8 Flash, 3.1 Pro (preview), Gemma 4 31B / 26B A4B. Retired ids stored in settings are remapped on read (`resolveModelId` in `ai/types.ts`)
- **Ollama** (local) -- Install [Ollama](https://ollama.com/), set server URL (default `http://localhost:11434`) and model (default `llama3.3`, e.g. `gemma4:12b`) in Settings > AI. No API key required.
- **GitHub Copilot** -- Requires a Copilot subscription. Set your API key in Settings > AI.
- **Kilo Gateway** -- OpenAI-compatible router with free models (`kilo-auto/free`, `*:free`, rate-limited). Create a key at app.kilo.ai and set it in Settings > AI.
- **Groq** -- OpenAI-compatible API (`https://api.groq.com/openai/v1`), free plan with per-model limits (~30 requests/min, 1,000/day); default `qwen/qwen3.8-27b`, Melo caps itself at 24/min. Create a `gsk_` key at console.groq.com and set it in Settings > AI.
- **NVIDIA NIM** -- OpenAI-compatible API catalog at build.nvidia.com: every hosted model (default `nvidia/nemotron-3.5-super-vl-120b-a12b`; some listed models, Gemma 4 included, may sit queued and never answer) is free on the developer tier, ~40 requests/min per key; Melo caps itself at 30/min. Create an `nvapi-` key there and set it in Settings > AI.
- **Mistral (La Plateforme)** -- OpenAI-compatible API (`https://api.mistral.ai/v1`): Mistral Small (default, `mistral-small-latest`), Medium, Large, Ministral 8B, or any chat model from your catalog. The free Experiment plan needs phone verification, uses your data for training and allows about 1 request/second per model (check the exact limits in the console); Melo caps itself at 50/min. Create a key at [console.mistral.ai](https://console.mistral.ai/) and set it in Settings > AI.

After configuring a provider, select which model to use per feature in Settings > AI.
