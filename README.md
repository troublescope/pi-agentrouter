# pi-agentrouter

Unified [AgentRouter](https://agentrouter.org) provider for [Pi](https://pi.dev) with live model discovery, WAF auto-recovery, and configurable prompt caching.

## Install

```bash
pi install /path/to/pi-agentrouter
```

Configure your API key via `/login agentrouter` or:

```bash
export AGENTROUTER_API_KEY="your-key"
```

## Models

Discovered live from `GET /v1/models` on startup and `/login`.

| Model | Context | Input | Protocol | Thinking |
| :--- | :--- | :--- | :--- | :--- |
| `agentrouter/deepseek-v4.1-flash` | 128k | text, image | OpenAI Completions | `low` – `xhigh` |
| `agentrouter/gpt-6.2-sol` | 272k | text, image | OpenAI Responses | `low` – `xhigh` |

## Commands

| Command | Description |
| :--- | :--- |
| `/agentrouter` | Interactive menu (`Status`, `Usage`, `Cache`) |
| `/agentrouter status` | Live per-model quota, pricing, and cache status |
| `/agentrouter usage` | Monthly billing total and per-model token usage |
| `/agentrouter cache` | Toggle prompt cache `on`/`off` or set mode (`simple`, `medium`, `hard`) |

### Cache Modes

- `simple` — Default. Keeps `openai-responses` stateless while preserving completions/Anthropic caching.
- `medium` — Enables `prompt_cache_key` (`in_memory`) and session affinity headers across all APIs.
- `hard` — Enables `24h` retention and Anthropic prefix `cache_control` pinning.
- `off` — Strips all cache keys, retention settings, `cache_control` blocks, and session headers.

## Development

```bash
npm test
```
