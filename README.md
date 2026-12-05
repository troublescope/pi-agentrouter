<div align="center">

# pi-agentrouter

**Unified [AgentRouter](https://agentrouter.org) provider for [Pi](https://pi.dev).**

Live catalog discovery, WAF auto-recovery, and configurable prompt caching.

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
- **Configurable Prompt Caching** — Supports `simple`, `medium`, `hard`, and `off` caching policies across OpenAI Completions, OpenAI Responses, and Anthropic Messages.
- **Cross-Protocol Framing** — Handles session affinity headers, response item ID stripping, and model-specific thinking/reasoning configurations.

## Models

Models are discovered dynamically from `GET /v1/models`. Default snapshot models:

| Model | Context | Input | Protocol | Thinking |
| :--- | :--- | :--- | :--- | :--- |
| `agentrouter/deepseek-v4.1-flash` | 128k | text, image | OpenAI Completions | `low` – `xhigh` |
| `agentrouter/gpt-6.2-sol` | 272k | text, image | OpenAI Responses | `low` – `xhigh` |

## Commands

| Command | Description |
| :--- | :--- |
| `/agentrouter` | Open interactive menu (`Status`, `Usage`, `Cache`) |
| `/agentrouter status` | View live per-model quota, pricing, and cache status |
| `/agentrouter usage` | Inspect monthly billing total and per-model token usage |
| `/agentrouter cache` | Toggle prompt cache `on`/`off`, switch cache mode, or view statistics |
| `/agentrouter cache stats` | Show session & monthly cache hit rate, visual bars, and USD savings |
| `/agentrouter cache reset` | Reset live session cache statistics |

### Cache Modes

| Mode | Behavior |
| :--- | :--- |
| `hard` | **Default.** Aggressive `24h` retention, deterministic `prompt_cache_key`, sticky headers + Azure failover rotation, and Anthropic `system`/`tools`/multi-turn `cache_control` pinning. |
| `medium` | Enables `prompt_cache_key` (`in_memory`) and session affinity headers across all APIs. |
| `simple` | Keeps `openai-responses` stateless while preserving completions and Anthropic caching. |
| `off` | Strips all cache keys, retention settings, `cache_control` blocks, and session headers. |

## Development

```bash
# Run extension locally
npm run dev

# Run test suite
npm test
```
