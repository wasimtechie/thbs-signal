"""Run the pinned Cactus trainer/exporter entirely from local assets."""

import sys
from argparse import Namespace
from pathlib import Path


def train(checkpoint, tokenizer_path, examples, adapter):
    from cactus.model import finetune, tokenizer

    tokenizer.TOKENIZER_PREFIX = str(tokenizer_path.with_suffix(""))
    finetune.finetune_local(Namespace(
        checkpoint=str(checkpoint), jsonl_path=str(examples), generate=0, max_len=768,
        lora_rank=8, lora_alpha=16.0, seed=0, val_split=0.1, epochs=2, batch_size=4,
        lr=1e-4, score=False, checkpoint_dir=str(adapter.parent), out=str(adapter),
    ))


def export(checkpoint, original, adapter, candidate):
    import jax.numpy as jnp
    from cactus.model.architecture import ConfidenceHead, effective_kv_window
    from cactus.model.checkpoints import read_adapter
    from cactus.model.export import read_tokenizer_blob, write_export
    from cactus.model.finetune import merge_lora
    from cactus.model.quantize import WEIGHT_BITS
    from cactus.model.run import load_checkpoint

    params, config = load_checkpoint(str(checkpoint))
    weights = read_adapter(str(adapter))
    lora = {tuple(key.split("/")): {side: jnp.asarray(value) for side, value in pair.items()}
            for key, pair in weights["lora"].items()}
    params = merge_lora(params, lora, weights["scale"])
    # Cactus locally trained exports omit the uncalibrated confidence head.
    params = {key: value for key, value in params.items() if key != ConfidenceHead.key}
    write_export(params, config, str(candidate), bits=WEIGHT_BITS,
                 tokenizer=read_tokenizer_blob(original), kv_window=effective_kv_window(config))


if __name__ == "__main__":
    operation, *paths = sys.argv[1:]
    {"train": train, "export": export}[operation](*map(Path, paths))
