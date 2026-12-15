"""Export the EmbeddingGemma 2 text tower for the Neural Engine with finer length buckets.

The Neural Engine runs fixed shapes, so a text is padded up to the next exported length. The stock
recipe exports 128, 512 and 1024 tokens; most vault memories are 130-290 tokens and queries are under
64, so most work would be padding. This keeps the recipe and only changes the buckets.

Run from a clone of https://github.com/apple/coreai-models at the revision pinned in Package.swift:
    uv run python /path/to/export_ane.py [--output-dir DIR] [--overwrite]
"""
import sys
from dataclasses import replace

from coreai_models.embedding import export
from coreai_models.embedding.embedding_gemma2 import EMBEDDINGGEMMA2, exporter

ANE_LENGTH_BUCKETS = (64, 128, 192, 256, 384, 512, 1024)

export.EXPORTERS[EMBEDDINGGEMMA2.key] = exporter(replace(EMBEDDINGGEMMA2, ane_length_buckets=ANE_LENGTH_BUCKETS))
sys.exit(export.main(["embeddinggemma-2", "--platform", "iOS", "--text-only", *sys.argv[1:]]))
