# coreai-embed: Neural Engine embeddings for Agent Vault

A small loopback server that runs Google's EmbeddingGemma 2 text encoder on the Apple Neural Engine through Core AI and answers the OpenAI-compatible `POST /v1/embeddings`. Agent Vault's `auto` embedding detection tries it first at `http://127.0.0.1:11435`, before Ollama and LM Studio.

## Requirements

- Apple silicon, macOS 27 or later, Xcode 27 command line tools
- `uv` (`brew install uv`)
- Hugging Face access to the gated `google/embeddinggemma-2`: accept its license on the model page, then `hf auth login`

## Install

```sh
integrations/coreai-embed/install.sh
```

The script:

1. clones `apple/coreai-models` to `~/code/coreai-models` if needed (or `--coreai-models DIR`) and checks it is at the revision pinned in `Package.swift`;
2. builds the server and installs it to `~/Library/Application Support/agent-vault/coreai-embed/bin/`;
3. exports the text encoder for the Neural Engine with `export_ane.py` (the stock recipe with length buckets 64, 128, 192, 256, 384, 512 and 1024 tokens);
4. writes and starts the LaunchAgent `com.agent-vault.coreai-embed`.

The first start compiles the Neural Engine programs, which takes a few minutes; macOS caches them, and later starts take about 2 seconds. Check it with `curl -s http://127.0.0.1:11435/v1/models`. The log is `coreai-embed.log` next to the bundle.

After switching, embed the vault again with the new model and drop the old vectors:

```sh
vault-cli memory embed --scope global        # and --project <id> for each project
vault-cli memory vectors --prune --model <previous model>
```

Remove the service with `install.sh --uninstall`.

## Why

Measured on one Apple-silicon Mac over 631 real vault memories (see `spec.md`, section on embeddings):

| Backend | Docs/s | Energy per doc | Accelerator power | Query p50 | Korean-question top-1 |
|---|---|---|---|---|---|
| coreai-embed, Neural Engine | ~100 | ~130 mJ | ANE ~5 W | ~5 ms | 0.90 |
| Ollama `embeddinggemma:300m-qat-q4_0`, GPU | ~120 | ~240 mJ | GPU ~21 W | ~9–11 ms | 0.90 |

Text longer than 1024 tokens is cut to 1024; Agent Vault sends at most 2000 characters per memory.

## Server options

`coreai-embed --bundle DIR [--model-name NAME] [--port 11435] [--dimensions 768|512|256|128] [--warm]`

It binds `127.0.0.1` only, accepts 1 to 256 texts per request, and rejects a request whose `model` differs from the served name, so vectors of different models are never mixed.
