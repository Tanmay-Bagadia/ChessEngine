#pragma once
#include "position.h"
#include <cstdint>
#include <cstring>

constexpr int NNUE_KING_BUCKETS = 4;
constexpr int NNUE_FEATURES_PER_BUCKET = 768;
constexpr int NNUE_INPUTS = NNUE_KING_BUCKETS * NNUE_FEATURES_PER_BUCKET;
constexpr int NNUE_ACCUMULATOR_SIZE = 256;
constexpr int NNUE_QA = 181; // 181^2 = 32761 fits exactly in int16_t for NEON SCReLU
constexpr int NNUE_QB = 256;
constexpr int NNUE_OUTPUT_SCALE = 400;

struct Accumulator
{
    alignas(64) int16_t values[2][NNUE_ACCUMULATOR_SIZE];
};

struct NNUEDelta
{
    int8_t us;
    int8_t piece;
    int8_t from;
    int8_t to;
    int8_t flag;
    int8_t cap_piece;
    int8_t wk;
    int8_t bk;
};

inline int get_king_hflip(int king_sq, int perspective)
{
    int vk = (perspective == WHITE) ? king_sq : (king_sq ^ 56);
    return ((vk & 7) >= 4) ? 7 : 0;
}

inline int get_king_bucket(int king_sq, int perspective)
{
    int vk = (perspective == WHITE) ? king_sq : (king_sq ^ 56);
    int vk_rank = vk >> 3;
    if (vk_rank >= 2)
        return 3; // Ranks 3-8: exposed middlegame or active endgame king
    int file = vk & 7;
    int folded_file = (file >= 4) ? (file ^ 7) : file; // 0..3
    if (folded_file <= 1)
        return 0; // Castled flank / corner (a,b,g,h)
    if (folded_file == 2)
        return 1; // Queenside castled / bishop file (c,f)
    return 2;     // Uncastled center (d,e)
}

inline int get_king_state(int king_sq, int perspective)
{
    return (get_king_bucket(king_sq, perspective) << 1) |
           (get_king_hflip(king_sq, perspective) ? 1 : 0);
}

inline int get_feature_index(int piece_color, int piece_type, int sq, int perspective, int king_sq)
{
    int piece_index = (piece_color == perspective) ? piece_type : (piece_type + 6);
    int hflip = get_king_hflip(king_sq, perspective);
    int square = ((perspective == WHITE) ? sq : (sq ^ 56)) ^ hflip;
    int bucket = get_king_bucket(king_sq, perspective);
    return bucket * NNUE_FEATURES_PER_BUCKET + piece_index * 64 + square;
}

void init_nnue();
bool load_nnue_file(const char *filename);

// Incremental accumulator helpers (called from position.cpp when NNUE is active)
void nnue_reset_accumulator(int16_t acc[2][NNUE_ACCUMULATOR_SIZE]);
void nnue_add_feature(const Position &pos, int16_t acc[2][NNUE_ACCUMULATOR_SIZE], int piece_color, int piece_type, int sq);
void nnue_sub_feature(const Position &pos, int16_t acc[2][NNUE_ACCUMULATOR_SIZE], int piece_color, int piece_type, int sq);
void nnue_move_feature(Position &pos, int16_t acc[2][NNUE_ACCUMULATOR_SIZE], int piece_color, int piece_type, int from_sq, int to_sq);
void nnue_apply_delta(int16_t acc[2][NNUE_ACCUMULATOR_SIZE], const NNUEDelta &d);

void refresh_accumulator(Position &pos);
void refresh_accumulator(const Position &pos, Accumulator &acc);
int evaluate_nnue(const Position &pos, const Accumulator &acc);
int evaluate_nnue_position(const Position &pos);
bool is_nnue_loaded();
void set_use_nnue(bool enable);
bool get_use_nnue();
