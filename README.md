<div align="center">

# pi-agentrouter

**Unified [AgentRouter](https://agentrouter.org) provider for [Pi](https://pi.dev).**

Live catalog discovery and WAF auto-recovery. For prompt-cache controls and statistics, install `pi-cachedx`.

</div>

---

## Installation

Install directly from GitHub with `pi`:

```bash
pi install git:github.com/troublescope/pi-agentrouter
```

Or install from a local clone:

```bash
git clone https://github.com/troublescope/pi-agentrouter.git
pi install ./pi-agentrouter
```

### Authentication

Run `/login agentrouter` inside Pi, or export your API key:

```bash
export AGENTROUTER_API_KEY="your-key"
```

## Features

- **Live Model Discovery** — Fetches available models from `GET /v1/models` on startup and `/login`, with a built-in static snapshot for offline fallback.
- **WAF Auto-Recovery** — Automatically detects upstream WAF blocks, sanitizes and redacts poisoned turns, and retries cleanly.
- **Cross-Protocol Framing** — Handles response item ID stripping and model-specific thinking/reasoning configurations.

## Models

Models are discovered dynamically from `GET /v1/models`. The fallback catalog contains:

| Model | Context | Input | Protocol | Thinking |
| :--- | :--- | :--- | :--- | :--- |
| `agentrouter/deepseek-v4.1-flash` | 128k | text, image | OpenAI Completions | `low` – `xhigh` |
| `agentrouter/gpt-6.2-sol` | 272k | text, image | OpenAI Responses | `low` – `xhigh` |

### Remember your model

Switch AgentRouter models with `/model` (Enter) or `Ctrl+P`. The extension saves the model you switch to as Pi's default for new sessions. Resuming a session keeps its own model without changing this default. Pi still honors explicit `--model` choices, model scope, and trusted project settings. If the saved model is no longer available, Pi can fall back to another model.

## Commands

| Command | Description |
| :--- | :--- |
| `/agentrouter` | Open interactive menu (`Status`, `Usage`) |
| `/agentrouter status` | View live per-model quota and pricing |
| `/agentrouter usage` | Inspect monthly billing total and per-model token usage |

### Prompt caching

AgentRouter's cache modes, Azure cache-affinity recovery, and cache statistics now live in [pi-cachedx](https://github.com/troublescope/pi-cachedx), a private repository. If you have access, install it with `pi install git:github.com/troublescope/pi-cachedx` and run `/cachedx stats`. Without `pi-cachedx`, AgentRouter uses Pi's native caching behavior.

## Development

```bash
# Run extension locally
npm run dev

# Run unit checks
npm test

# Verify startup model persistence with a local Pi CLI (offline)
npm run test:pi
```
