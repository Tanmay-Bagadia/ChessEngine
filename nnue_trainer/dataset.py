import chess
import torch
from torch.utils.data import Dataset
import numpy as np

NNUE_KING_BUCKETS = 4
NNUE_FEATURES_PER_BUCKET = 768
NNUE_INPUTS = NNUE_KING_BUCKETS * NNUE_FEATURES_PER_BUCKET  # 3072
NNUE_PAD_IDX = NNUE_INPUTS
NNUE_MAX_ACTIVE = 32


def king_bucket_and_hflip(king_sq: int, perspective: bool):
    vk = king_sq if perspective == chess.WHITE else (king_sq ^ 56)
    file = vk & 7
    hflip = 7 if file >= 4 else 0
    if (vk >> 3) >= 2:
        return 3, hflip
    folded_file = (file ^ 7) if file >= 4 else file
    if folded_file <= 1:
        return 0, hflip
    if folded_file == 2:
        return 1, hflip
    return 2, hflip


def extract_indices_from_board(board: chess.Board):
    """
    Extracts fixed-length (32,) int64 active feature index arrays for
    King-Bucketed NNv4 from 'us' (side-to-move) and 'them' perspectives.
    Unused slots are padded with NNUE_PAD_IDX (12288).
    """
    us_idx = np.full(NNUE_MAX_ACTIVE, NNUE_PAD_IDX, dtype=np.int64)
    them_idx = np.full(NNUE_MAX_ACTIVE, NNUE_PAD_IDX, dtype=np.int64)

    us = board.turn
    them = not us
    wk_us = board.king(us)
    wk_them = board.king(them)
    if wk_us is None or wk_them is None:
        return us_idx, them_idx

    us_bucket, us_hflip = king_bucket_and_hflip(wk_us, us)
    them_bucket, them_hflip = king_bucket_and_hflip(wk_them, them)
    us_base = us_bucket * NNUE_FEATURES_PER_BUCKET
    them_base = them_bucket * NNUE_FEATURES_PER_BUCKET

    cnt = 0
    for sq, piece in board.piece_map().items():
        if cnt >= NNUE_MAX_ACTIVE:
            break
        p_type = piece.piece_type - 1  # 0..5

        p_idx_us = p_type if piece.color == us else (p_type + 6)
        sq_us = (sq if us == chess.WHITE else (sq ^ 56)) ^ us_hflip
        us_idx[cnt] = us_base + p_idx_us * 64 + sq_us

        p_idx_them = p_type if piece.color == them else (p_type + 6)
        sq_them = (sq if them == chess.WHITE else (sq ^ 56)) ^ them_hflip
        them_idx[cnt] = them_base + p_idx_them * 64 + sq_them
        cnt += 1

    return us_idx, them_idx


def extract_features_from_board(board: chess.Board):
    """Legacy wrapper returning active index tuples for compatibility."""
    return extract_indices_from_board(board)


class ChessPositionDataset(Dataset):
    def __init__(self, positions):
        self.positions = positions

    def __len__(self):
        return len(self.positions)

    def __getitem__(self, idx):
        fen, target = self.positions[idx]
        board = chess.Board(fen)
        us_idx, them_idx = extract_indices_from_board(board)
        return (
            torch.from_numpy(us_idx),
            torch.from_numpy(them_idx),
            torch.tensor([target], dtype=torch.float32)
        )

