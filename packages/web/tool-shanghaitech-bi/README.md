# @deepseek-ai/dsh-tool-shanghaitech-bi

Model-facing ShanghaiTech BI personal portrait tools (`bi_cas_login`, `bi_portrait`, `bi_search_teacher`). Registers schemas, validation, and presentation; session cookie state stays in the plugin's per-Agent WeakMap.

## Model Experience

### Model view

Structured model-context entries in the [generated tool catalog](https://deepseek-ai.github.io/deepseek-harness/tool-catalog.html#dsh-tool-shanghaitech-bi). The tool descriptions and parameter schemas carry the contract; the system-prompt section is static guidance per tool.

### KV cache

Three always-present prompt sections (one per tool) contribute ~200 tokens per Agent.

### Prompt caching

Stable text: no per-call data enters a prompt section.
