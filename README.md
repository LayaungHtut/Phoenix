# Phoenix

**Phoenix** is a terminal-first AI coding agent (rebranded from OpenCode, MIT licensed) built for the VS Code integrated terminal, featuring:

- **Multi-Provider Free Model Routing (`phoenix/auto-free`)** across **OpenCode API**, **OpenRouter API**, and **Unorouter API**
- **Multi-Key Pools per Provider** — declare multiple API keys per provider; when one key hits rate limit (`429`), runs out of credit (`402`), or fails (`401`/`5xx`), Phoenix automatically switches to the next healthy key and/or the next free provider
- **Priority Order & Round-Robin** routing strategies (global or per-provider)

---

## Quick Start (VS Code Terminal)

```powershell
cd D:\phoenix
bun run phoenix
```

Or run in any project directory:

```powershell
bun run --cwd D:\phoenix phoenix C:\path\to\your\project
```

---

## Configuring Multiple Keys & Routing Strategy

### Option 1: Environment Variables

```powershell
# Routing strategy: "priority" (default, keeps prompt cache warm) or "round-robin"
$env:PHOENIX_ROUTING_STRATEGY = "priority"

# Provider failover order for phoenix/auto-free
$env:PHOENIX_FREE_ORDER = "opencode,openrouter,unorouter"

# Declare multiple API keys per provider (comma-separated)
$env:PHOENIX_OPENCODE_API_KEYS = "oc_key_1,oc_key_2"
$env:PHOENIX_OPENROUTER_API_KEYS = "sk-or-v1-key1,sk-or-v1-key2"
$env:PHOENIX_UNOROUTER_API_KEYS = "uno_key_1,uno_key_2"
```

### Option 2: Config File (`~/.config/phoenix/router.json` or `.phoenix/router.json`)

```json
{
  "strategy": "priority",
  "freeOrder": ["opencode", "openrouter", "unorouter"],
  "providers": {
    "opencode": {
      "strategy": "priority",
      "keys": ["oc_key_1", "oc_key_2"]
    },
    "openrouter": {
      "strategy": "round-robin",
      "keys": ["sk-or-v1-key1", "sk-or-v1-key2"]
    },
    "unorouter": {
      "strategy": "round-robin",
      "keys": ["uno_key_1", "uno_key_2"]
    }
  }
}
```

Select **`Phoenix / Auto Free (OpenCode + OpenRouter + Unorouter)`** in the model picker to enable automatic cross-provider free-model failover.

---

## License

MIT — based on [OpenCode](https://github.com/anomalyco/opencode) (see [LICENSE](./LICENSE)).
"# Phoenix" 
