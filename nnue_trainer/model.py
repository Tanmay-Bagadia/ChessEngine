import struct
import torch
import torch.nn as nn
import numpy as np

NNUE_KING_BUCKETS = 4
NNUE_FEATURES_PER_BUCKET = 768
NNUE_INPUTS = NNUE_KING_BUCKETS * NNUE_FEATURES_PER_BUCKET  # 3072
NNUE_ACCUMULATOR_SIZE = 256
NNUE_L1_SIZE = 32
NNUE_L2_SIZE = 32
NNUE_QA = 181          # 181^2 = 32761; round((v*v)/256) maps [0,1] -> [0,128] (QS=128)
NNUE_QS = 128
NNUE_QW = 128
NNUE_QOUT = 256
NNUE_OUTPUT_SCALE = 400.0
NNUE_MAGIC = 0x35764E4E  # "NNv5"


class FactorizedKingBucketNNUE(nn.Module):
    """
    Deep 4-Bucket Strategic King-Perspective SCReLU NNUE:
    ((4 * 768 -> 256)x2 -> 32 -> 32 -> 1).
    Virtual global 768->256 shared weights fold into each king bucket at export.
    Non-linear 512->32->32->1 dense layers capture king-attack & endgame
    interactions that single-layer linear outputs cannot express.
    """
    def __init__(self, dropout=0.06):
        super().__init__()
        self.shared_ft = nn.EmbeddingBag(
            NNUE_FEATURES_PER_BUCKET + 1, NNUE_ACCUMULATOR_SIZE,
            mode="sum", padding_idx=NNUE_FEATURES_PER_BUCKET
        )
        self.bucket_ft = nn.EmbeddingBag(
            NNUE_INPUTS + 1, NNUE_ACCUMULATOR_SIZE,
            mode="sum", padding_idx=NNUE_INPUTS
        )
        nn.init.normal_(self.shared_ft.weight, mean=0.0, std=0.05)
        nn.init.zeros_(self.bucket_ft.weight)
        with torch.no_grad():
            self.shared_ft.weight[NNUE_FEATURES_PER_BUCKET].zero_()
            self.bucket_ft.weight[NNUE_INPUTS].zero_()

        self.ft_bias = nn.Parameter(torch.zeros(NNUE_ACCUMULATOR_SIZE))
        self.drop = nn.Dropout(dropout) if dropout > 0 else nn.Identity()
        self.fc1 = nn.Linear(NNUE_ACCUMULATOR_SIZE * 2, NNUE_L1_SIZE)
        self.fc2 = nn.Linear(NNUE_L1_SIZE, NNUE_L2_SIZE)
        self.out = nn.Linear(NNUE_L2_SIZE, 1)

    def _encode(self, idx: torch.Tensor):
        valid = idx < NNUE_INPUTS
        base_idx = torch.where(valid, idx % NNUE_FEATURES_PER_BUCKET, NNUE_FEATURES_PER_BUCKET)
        return self.shared_ft(base_idx) + self.bucket_ft(idx) + self.ft_bias

    def forward(self, us_idx, them_idx):
        acc_us = torch.clamp(self._encode(us_idx), 0.0, 1.0)
        acc_them = torch.clamp(self._encode(them_idx), 0.0, 1.0)
        x = self.drop(torch.cat([acc_us * acc_us, acc_them * acc_them], dim=1))
        h1 = torch.clamp(self.fc1(x), 0.0, 1.0)
        h2 = torch.clamp(self.fc2(h1), 0.0, 1.0)
        return self.out(h2)

    def clamp_weights(self):
        """Keep weights safely within int16/int32 quantization headroom."""
        with torch.no_grad():
            self.shared_ft.weight.clamp_(-1.98, 1.98)
            self.bucket_ft.weight.clamp_(-1.98, 1.98)
            self.shared_ft.weight[NNUE_FEATURES_PER_BUCKET].zero_()
            self.bucket_ft.weight[NNUE_INPUTS].zero_()
            self.fc1.weight.clamp_(-1.98, 1.98)
            self.fc2.weight.clamp_(-1.98, 1.98)
            self.out.weight.clamp_(-3.98, 3.98)

    def export_quantized(self, filename="nnue.bin"):
        """
        Exports quantized NNv5 matching engine_src/nnue.cpp:
          - ft_weights[3072][256] : int16 (scale QA = 181)
          - ft_biases[256]        : int16 (scale QA = 181)
          - fc1_weights[512][32]  : int16 (scale QW = 64, [in][out] for sparse SIMD)
          - fc1_biases[32]        : int32 (scale QS * QW)
          - fc2_weights[32][32]   : int16 (scale QW = 64, [in][out])
          - fc2_biases[32]        : int32 (scale QS * QW)
          - out_weights[32]       : int16 (scale QOUT = 256)
          - out_bias              : int32 (scale QS * QOUT)
        """
        shared_w = self.shared_ft.weight[:NNUE_FEATURES_PER_BUCKET].detach().cpu().numpy()
        bucket_w = self.bucket_ft.weight[:NNUE_INPUTS].detach().cpu().numpy()
        merged_w = bucket_w + np.tile(shared_w, (NNUE_KING_BUCKETS, 1))

        ft_b = self.ft_bias.detach().cpu().numpy()
        fc1_w = self.fc1.weight.detach().cpu().numpy().T  # [512, 32]
        fc1_b = self.fc1.bias.detach().cpu().numpy()      # [32]
        fc2_w = self.fc2.weight.detach().cpu().numpy().T  # [32, 32]
        fc2_b = self.fc2.bias.detach().cpu().numpy()      # [32]
        out_w = self.out.weight.detach().cpu().numpy().flatten()  # [32]
        out_b = float(self.out.bias.detach().cpu().numpy().flatten()[0])

        ft_w_q = np.clip(np.round(merged_w * NNUE_QA), -32767, 32767).astype(np.int16)
        ft_b_q = np.clip(np.round(ft_b * NNUE_QA), -32767, 32767).astype(np.int16)
        fc1_w_q = np.clip(np.round(fc1_w * NNUE_QW), -32767, 32767).astype(np.int16)
        fc1_b_q = np.round(fc1_b * NNUE_QS * NNUE_QW).astype(np.int32)
        fc2_w_q = np.clip(np.round(fc2_w * NNUE_QW), -32767, 32767).astype(np.int16)
        fc2_b_q = np.round(fc2_b * NNUE_QS * NNUE_QW).astype(np.int32)
        out_w_q = np.clip(np.round(out_w * NNUE_QOUT), -32767, 32767).astype(np.int16)
        out_b_q = int(np.round(out_b * NNUE_QS * NNUE_QOUT))

        with open(filename, "wb") as f:
            f.write(struct.pack("<I", NNUE_MAGIC))
            f.write(ft_w_q.tobytes())
            f.write(ft_b_q.tobytes())
            f.write(fc1_w_q.tobytes())
            f.write(fc1_b_q.tobytes())
            f.write(fc2_w_q.tobytes())
            f.write(fc2_b_q.tobytes())
            f.write(out_w_q.tobytes())
            f.write(struct.pack("<i", out_b_q))

        total_bytes = (
            4 + ft_w_q.nbytes + ft_b_q.nbytes + fc1_w_q.nbytes + fc1_b_q.nbytes
            + fc2_w_q.nbytes + fc2_b_q.nbytes + out_w_q.nbytes + 4
        )
        print(f"Successfully exported quantized NNUE v5 (4-bucket 256x2->32->32->1) to {filename} ({total_bytes} bytes)")


Simple768NNUE = FactorizedKingBucketNNUE
