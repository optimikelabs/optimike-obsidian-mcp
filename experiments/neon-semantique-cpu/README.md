# Exploration isolée — Recherche sémantique headless CPU (sans GPU, sans Desktop)

Banc reproductible comparant 4 mécanismes sur un coffre synthétique de 300 notes FR+EN :
- **M0 (conventionnel)** : pont HTTP BitNet/Ollama ONNX (`m0-bitnet-bridge.mjs`) + producteur `scripts/semantic-index-producer.mjs` + serveur MCP (`run-m0.mjs`).
- **M1 (sans pont HTTP)** : encodeur ONNX `q8` embarqué dans le producteur (`m1-producer.mjs`, modes `oneshot` et `service`) et dans le moteur de lecture (`m1-m2-search-engine.mjs`, `deltaBudget=0`).
- **M2 (sans pont + delta borné en mémoire)** : M1 + ré-encodage éphémère en mémoire des notes modifiées/ajoutées (`|Δ| <= 10`, zéro écriture disque = règle D8).
- **M3 (lexical d'abord + reclassement ONNX)** : BM25F (`rankedVaultSearch.js`) puis reclassement sémantique top-30 sans index persistant (`m3-lexical-rerank.mjs`).

## Rejeu minimal (hors coffre réel, dans un dossier isolé)

```bash
npm ci && npm run build
# Installer @huggingface/transformers@^4.3.1 dans le dossier parent ou avec --no-save
# Exporter HF_HOME vers un cache jetable
node experiments/neon-semantique-cpu/generate-vault.mjs /tmp/neonsem-vault
```

Ces scripts constituent une preuve discriminante d'exploration et ne modifient aucun fichier produit de `main`.
