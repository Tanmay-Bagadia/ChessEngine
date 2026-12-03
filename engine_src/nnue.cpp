#include "nnue.h"
#include "bitboard.h"
#include "movegen.h"
#include <fstream>
#include <iostream>
#include <algorithm>
#include <cmath>

#if defined(__ARM_NEON) || defined(__aarch64__)
#include <arm_neon.h>
#define USE_NEON_SIMD 1
#endif

static bool nnue_loaded = false;
static bool use_nnue = false;

constexpr int NNUE_L1_SIZE = 32;
constexpr int NNUE_L2_SIZE = 32;

alignas(64) static int16_t feature_weights[NNUE_INPUTS][NNUE_ACCUMULATOR_SIZE];
alignas(64) static int16_t feature_biases[NNUE_ACCUMULATOR_SIZE];
alignas(64) static int16_t fc1_weights[NNUE_ACCUMULATOR_SIZE * 2][NNUE_L1_SIZE];
alignas(64) static int8_t fc1_weights_s8_T[NNUE_L1_SIZE][NNUE_ACCUMULATOR_SIZE * 2];
alignas(64) static int32_t fc1_biases[NNUE_L1_SIZE];
alignas(64) static int16_t fc2_weights[NNUE_L1_SIZE][NNUE_L2_SIZE];
alignas(64) static int16_t fc2_weights_T[NNUE_L2_SIZE][NNUE_L1_SIZE];
alignas(64) static int32_t fc2_biases[NNUE_L2_SIZE];
alignas(64) static int16_t output_weights[NNUE_L2_SIZE];
static int32_t output_bias = 0;

constexpr uint32_t NNUE_MAGIC = 0x35764E4E; // "NNv5" — 4-bucket SCReLU (256x2->32->32->1)

void init_nnue()
{
    const char *candidates[] = {"nnue.bin", "../nnue.bin", "../../nnue.bin"};
    for (const char *path : candidates)
    {
        if (load_nnue_file(path))
        {
            use_nnue = false; // Default to classical PeSTO until toggled on
            return;
        }
    }
    nnue_loaded = false;
    use_nnue = false;
}

bool load_nnue_file(const char *filename)
{
    std::ifstream file(filename, std::ios::binary);
    if (!file.is_open())
        return false;

    uint32_t magic = 0;
    file.read(reinterpret_cast<char*>(&magic), sizeof(magic));
    if (magic != NNUE_MAGIC)
    {
        std::cerr << "Invalid NNUE file format (expected NNv5): " << filename << std::endl;
        return false;
    }

    file.read(reinterpret_cast<char*>(feature_weights), sizeof(feature_weights));
    file.read(reinterpret_cast<char*>(feature_biases), sizeof(feature_biases));
    file.read(reinterpret_cast<char*>(fc1_weights), sizeof(fc1_weights));
    file.read(reinterpret_cast<char*>(fc1_biases), sizeof(fc1_biases));
    file.read(reinterpret_cast<char*>(fc2_weights), sizeof(fc2_weights));
    file.read(reinterpret_cast<char*>(fc2_biases), sizeof(fc2_biases));
    file.read(reinterpret_cast<char*>(output_weights), sizeof(output_weights));
    file.read(reinterpret_cast<char*>(&output_bias), sizeof(output_bias));

    if (!file.good())
    {
        std::cerr << "Failed to read complete NNUE v5 model weights" << std::endl;
        return false;
    }

    for (int i = 0; i < NNUE_ACCUMULATOR_SIZE * 2; i++)
        for (int j = 0; j < NNUE_L1_SIZE; j++)
            fc1_weights_s8_T[j][i] = (int8_t)std::clamp((int)fc1_weights[i][j], -127, 127);

    for (int i = 0; i < NNUE_L1_SIZE; i++)
        for (int j = 0; j < NNUE_L2_SIZE; j++)
            fc2_weights_T[j][i] = fc2_weights[i][j];

    nnue_loaded = true;
    use_nnue = true;
    std::cout << "info string Loaded NNUE net from " << filename << std::endl;
    return true;
}

void nnue_reset_accumulator(int16_t acc[2][NNUE_ACCUMULATOR_SIZE])
{
    std::memcpy(acc[WHITE], feature_biases, sizeof(feature_biases));
    std::memcpy(acc[BLACK], feature_biases, sizeof(feature_biases));
}

static inline void acc_add_single(int16_t *acc, int feat_idx)
{
    const int16_t *w = feature_weights[feat_idx];
#ifdef USE_NEON_SIMD
    for (int i = 0; i < NNUE_ACCUMULATOR_SIZE; i += 8)
        vst1q_s16(&acc[i], vaddq_s16(vld1q_s16(&acc[i]), vld1q_s16(&w[i])));
#else
    for (int i = 0; i < NNUE_ACCUMULATOR_SIZE; i++)
        acc[i] += w[i];
#endif
}

static inline void acc_sub_single(int16_t *acc, int feat_idx)
{
    const int16_t *w = feature_weights[feat_idx];
#ifdef USE_NEON_SIMD
    for (int i = 0; i < NNUE_ACCUMULATOR_SIZE; i += 8)
        vst1q_s16(&acc[i], vsubq_s16(vld1q_s16(&acc[i]), vld1q_s16(&w[i])));
#else
    for (int i = 0; i < NNUE_ACCUMULATOR_SIZE; i++)
        acc[i] -= w[i];
#endif
}

static inline void acc_move_single(int16_t *acc, int from_idx, int to_idx)
{
    const int16_t *w_from = feature_weights[from_idx];
    const int16_t *w_to = feature_weights[to_idx];
#ifdef USE_NEON_SIMD
    for (int i = 0; i < NNUE_ACCUMULATOR_SIZE; i += 8)
    {
        int16x8_t a = vld1q_s16(&acc[i]);
        a = vaddq_s16(vsubq_s16(a, vld1q_s16(&w_from[i])), vld1q_s16(&w_to[i]));
        vst1q_s16(&acc[i], a);
    }
#else
    for (int i = 0; i < NNUE_ACCUMULATOR_SIZE; i++)
        acc[i] += w_to[i] - w_from[i];
#endif
}

static void refresh_perspective(const Position &pos, int16_t acc[2][NNUE_ACCUMULATOR_SIZE], int perspective)
{
    std::memcpy(acc[perspective], feature_biases, sizeof(feature_biases));
    if (pos.pieces[perspective][KING] == 0)
        return;
    const int king_sq = lsb(pos.pieces[perspective][KING]);
    for (int c = 0; c < 2; c++)
    {
        for (int p = 0; p < 6; p++)
        {
            U64 bb = pos.pieces[c][p];
            while (bb)
            {
                int sq = pop_lsb(bb);
                acc_add_single(acc[perspective], get_feature_index(c, p, sq, perspective, king_sq));
            }
        }
    }
}

void nnue_add_feature(const Position &pos, int16_t acc[2][NNUE_ACCUMULATOR_SIZE], int piece_color, int piece_type, int sq)
{
    if (pos.pieces[WHITE][KING] == 0 || pos.pieces[BLACK][KING] == 0)
        return;
    const int wk = lsb(pos.pieces[WHITE][KING]);
    const int bk = lsb(pos.pieces[BLACK][KING]);
    acc_add_single(acc[WHITE], get_feature_index(piece_color, piece_type, sq, WHITE, wk));
    acc_add_single(acc[BLACK], get_feature_index(piece_color, piece_type, sq, BLACK, bk));
}

void nnue_sub_feature(const Position &pos, int16_t acc[2][NNUE_ACCUMULATOR_SIZE], int piece_color, int piece_type, int sq)
{
    if (pos.pieces[WHITE][KING] == 0 || pos.pieces[BLACK][KING] == 0)
        return;
    const int wk = lsb(pos.pieces[WHITE][KING]);
    const int bk = lsb(pos.pieces[BLACK][KING]);
    acc_sub_single(acc[WHITE], get_feature_index(piece_color, piece_type, sq, WHITE, wk));
    acc_sub_single(acc[BLACK], get_feature_index(piece_color, piece_type, sq, BLACK, bk));
}

void nnue_move_feature(Position &pos, int16_t acc[2][NNUE_ACCUMULATOR_SIZE], int piece_color, int piece_type, int from_sq, int to_sq)
{
    if (pos.pieces[WHITE][KING] == 0 || pos.pieces[BLACK][KING] == 0)
        return;

    if (piece_type == KING &&
        get_king_state(from_sq, piece_color) != get_king_state(to_sq, piece_color))
    {
        // Own king crossed a bucket or horizontal mirror boundary: refresh own perspective
        refresh_perspective(pos, acc, piece_color);
        int other = piece_color ^ 1;
        int other_k = lsb(pos.pieces[other][KING]);
        acc_move_single(acc[other],
                        get_feature_index(piece_color, piece_type, from_sq, other, other_k),
                        get_feature_index(piece_color, piece_type, to_sq, other, other_k));
        return;
    }

    const int wk = lsb(pos.pieces[WHITE][KING]);
    const int bk = lsb(pos.pieces[BLACK][KING]);
    acc_move_single(acc[WHITE],
                    get_feature_index(piece_color, piece_type, from_sq, WHITE, wk),
                    get_feature_index(piece_color, piece_type, to_sq, WHITE, wk));
    acc_move_single(acc[BLACK],
                    get_feature_index(piece_color, piece_type, from_sq, BLACK, bk),
                    get_feature_index(piece_color, piece_type, to_sq, BLACK, bk));
}

static void compute_accumulator_raw(const Position &pos, int16_t acc[2][NNUE_ACCUMULATOR_SIZE])
{
    refresh_perspective(pos, acc, WHITE);
    refresh_perspective(pos, acc, BLACK);
}

void nnue_apply_delta(int16_t acc[2][NNUE_ACCUMULATOR_SIZE], const NNUEDelta &d)
{
    if (d.piece < 0)
        return; // Null move: piece positions unchanged

    const int them = d.us ^ 1;
    const int wk = d.wk;
    const int bk = d.bk;

    // 1. Captured enemy piece removal
    if (d.flag == EP_CAPTURE)
    {
        int cap_sq = (d.us == WHITE) ? (d.to - 8) : (d.to + 8);
        acc_sub_single(acc[WHITE], get_feature_index(them, PAWN, cap_sq, WHITE, wk));
        acc_sub_single(acc[BLACK], get_feature_index(them, PAWN, cap_sq, BLACK, bk));
    }
    else if ((d.flag & 4) && d.cap_piece >= 0)
    {
        acc_sub_single(acc[WHITE], get_feature_index(them, d.cap_piece, d.to, WHITE, wk));
        acc_sub_single(acc[BLACK], get_feature_index(them, d.cap_piece, d.to, BLACK, bk));
    }

    // 2. Moving/promoting piece
    if (d.flag >= 8)
    {
        int promo = QUEEN;
        switch (d.flag & 3)
        {
            case 0: promo = KNIGHT; break;
            case 1: promo = BISHOP; break;
            case 2: promo = ROOK;   break;
            case 3: promo = QUEEN;  break;
        }
        acc_sub_single(acc[WHITE], get_feature_index(d.us, PAWN, d.from, WHITE, wk));
        acc_sub_single(acc[BLACK], get_feature_index(d.us, PAWN, d.from, BLACK, bk));
        acc_add_single(acc[WHITE], get_feature_index(d.us, promo, d.to, WHITE, wk));
        acc_add_single(acc[BLACK], get_feature_index(d.us, promo, d.to, BLACK, bk));
    }
    else
    {
        acc_move_single(acc[WHITE],
                        get_feature_index(d.us, d.piece, d.from, WHITE, wk),
                        get_feature_index(d.us, d.piece, d.to, WHITE, wk));
        acc_move_single(acc[BLACK],
                        get_feature_index(d.us, d.piece, d.from, BLACK, bk),
                        get_feature_index(d.us, d.piece, d.to, BLACK, bk));
    }

    // 3. Castling rook move (reached only when king stayed in same bucket/hflip)
    if (d.flag == K_CASTLE)
    {
        int rf = (d.us == WHITE) ? 7 : 63;
        int rt = (d.us == WHITE) ? 5 : 61;
        acc_move_single(acc[WHITE],
                        get_feature_index(d.us, ROOK, rf, WHITE, wk),
                        get_feature_index(d.us, ROOK, rt, WHITE, wk));
        acc_move_single(acc[BLACK],
                        get_feature_index(d.us, ROOK, rf, BLACK, bk),
                        get_feature_index(d.us, ROOK, rt, BLACK, bk));
    }
    else if (d.flag == Q_CASTLE)
    {
        int rf = (d.us == WHITE) ? 0 : 56;
        int rt = (d.us == WHITE) ? 3 : 59;
        acc_move_single(acc[WHITE],
                        get_feature_index(d.us, ROOK, rf, WHITE, wk),
                        get_feature_index(d.us, ROOK, rt, WHITE, wk));
        acc_move_single(acc[BLACK],
                        get_feature_index(d.us, ROOK, rf, BLACK, bk),
                        get_feature_index(d.us, ROOK, rt, BLACK, bk));
    }
}

void refresh_accumulator(Position &pos)
{
    if (!nnue_loaded)
    {
        pos.nnue_acc_valid = false;
        return;
    }
    compute_accumulator_raw(pos, pos.nnue_acc);
    pos.nnue_acc_valid = true;
}

void refresh_accumulator(const Position &pos, Accumulator &acc)
{
    compute_accumulator_raw(pos, acc.values);
}

static inline int evaluate_nnue_raw(const int16_t acc[2][NNUE_ACCUMULATOR_SIZE], int side_to_move)
{
    const int16_t *acc_us   = acc[side_to_move];
    const int16_t *acc_them = acc[side_to_move ^ 1];

    alignas(64) int8_t x8[NNUE_ACCUMULATOR_SIZE * 2];
    alignas(64) int16_t h1[NNUE_L1_SIZE];
    alignas(64) int16_t h2[NNUE_L2_SIZE];

#ifdef USE_NEON_SIMD
    const int16x8_t zero = vdupq_n_s16(0);
    const int16x8_t qa   = vdupq_n_s16(NNUE_QA);
    const int16x8_t c127_16 = vdupq_n_s16(127);
    for (int i = 0; i < NNUE_ACCUMULATOR_SIZE; i += 8)
    {
        int16x8_t vu = vminq_s16(vmaxq_s16(vld1q_s16(&acc_us[i]), zero), qa);
        int16x8_t vt = vminq_s16(vmaxq_s16(vld1q_s16(&acc_them[i]), zero), qa);
        int16x8_t qu = vminq_s16(vrshrq_n_s16(vmulq_s16(vu, vu), 8), c127_16);
        int16x8_t qt = vminq_s16(vrshrq_n_s16(vmulq_s16(vt, vt), 8), c127_16);
        vst1_s8(&x8[i], vmovn_s16(qu));
        vst1_s8(&x8[NNUE_ACCUMULATOR_SIZE + i], vmovn_s16(qt));
    }

#ifdef __ARM_FEATURE_DOTPROD
    // L1: 512 -> 32 via ARMv8.2+ SDOT (16 MACs/instruction, zero branches)
    for (int j = 0; j < NNUE_L1_SIZE; j += 4)
    {
        int32x4_t a0 = vdupq_n_s32(0), a1 = vdupq_n_s32(0);
        int32x4_t a2 = vdupq_n_s32(0), a3 = vdupq_n_s32(0);
        const int8_t *w0 = fc1_weights_s8_T[j + 0];
        const int8_t *w1 = fc1_weights_s8_T[j + 1];
        const int8_t *w2 = fc1_weights_s8_T[j + 2];
        const int8_t *w3 = fc1_weights_s8_T[j + 3];
        for (int i = 0; i < NNUE_ACCUMULATOR_SIZE * 2; i += 16)
        {
            int8x16_t xv = vld1q_s8(&x8[i]);
            a0 = vdotq_s32(a0, xv, vld1q_s8(&w0[i]));
            a1 = vdotq_s32(a1, xv, vld1q_s8(&w1[i]));
            a2 = vdotq_s32(a2, xv, vld1q_s8(&w2[i]));
            a3 = vdotq_s32(a3, xv, vld1q_s8(&w3[i]));
        }
        int32x4_t sums = {
            fc1_biases[j + 0] + vaddvq_s32(a0),
            fc1_biases[j + 1] + vaddvq_s32(a1),
            fc1_biases[j + 2] + vaddvq_s32(a2),
            fc1_biases[j + 3] + vaddvq_s32(a3)
        };
        sums = vminq_s32(vmaxq_s32(vrshrq_n_s32(sums, 7), vdupq_n_s32(0)), vdupq_n_s32(128));
        vst1_s16(&h1[j], vmovn_s32(sums));
    }
#else
    for (int j = 0; j < NNUE_L1_SIZE; j++)
    {
        int32_t s = fc1_biases[j];
        for (int i = 0; i < NNUE_ACCUMULATOR_SIZE * 2; i++)
            s += (int32_t)x8[i] * fc1_weights_s8_T[j][i];
        h1[j] = (int16_t)std::clamp((s + 64) >> 7, 0, 128);
    }
#endif

    // L2: 32 -> 32 branchless 128-bit NEON (4 outputs per pass)
    for (int j = 0; j < NNUE_L2_SIZE; j += 4)
    {
        int32x4_t a0 = vdupq_n_s32(0), a1 = vdupq_n_s32(0);
        int32x4_t a2 = vdupq_n_s32(0), a3 = vdupq_n_s32(0);
        const int16_t *w0 = fc2_weights_T[j + 0];
        const int16_t *w1 = fc2_weights_T[j + 1];
        const int16_t *w2 = fc2_weights_T[j + 2];
        const int16_t *w3 = fc2_weights_T[j + 3];
        for (int i = 0; i < NNUE_L1_SIZE; i += 8)
        {
            int16x8_t hv = vld1q_s16(&h1[i]);
            int16x8_t k0 = vld1q_s16(&w0[i]);
            int16x8_t k1 = vld1q_s16(&w1[i]);
            int16x8_t k2 = vld1q_s16(&w2[i]);
            int16x8_t k3 = vld1q_s16(&w3[i]);
            a0 = vmlal_high_s16(vmlal_s16(a0, vget_low_s16(hv), vget_low_s16(k0)), hv, k0);
            a1 = vmlal_high_s16(vmlal_s16(a1, vget_low_s16(hv), vget_low_s16(k1)), hv, k1);
            a2 = vmlal_high_s16(vmlal_s16(a2, vget_low_s16(hv), vget_low_s16(k2)), hv, k2);
            a3 = vmlal_high_s16(vmlal_s16(a3, vget_low_s16(hv), vget_low_s16(k3)), hv, k3);
        }
        int32x4_t sums = {
            fc2_biases[j + 0] + vaddvq_s32(a0),
            fc2_biases[j + 1] + vaddvq_s32(a1),
            fc2_biases[j + 2] + vaddvq_s32(a2),
            fc2_biases[j + 3] + vaddvq_s32(a3)
        };
        sums = vminq_s32(vmaxq_s32(vrshrq_n_s32(sums, 7), vdupq_n_s32(0)), vdupq_n_s32(128));
        int16x4_t h2v = vmovn_s32(sums);
        vst1_s16(&h2[j], h2v);
    }

    // L3: 32 -> 1
    int32x4_t o0 = vdupq_n_s32(0);
    int32x4_t o1 = vdupq_n_s32(0);
    for (int i = 0; i < NNUE_L2_SIZE; i += 8)
    {
        int16x8_t hv = vld1q_s16(&h2[i]);
        int16x8_t wv = vld1q_s16(&output_weights[i]);
        o0 = vmlal_s16(o0, vget_low_s16(hv), vget_low_s16(wv));
        o1 = vmlal_s16(o1, vget_high_s16(hv), vget_high_s16(wv));
    }
    int64_t sum = (int64_t)output_bias + (int64_t)vaddvq_s32(vaddq_s32(o0, o1));
#else
    alignas(64) int16_t x[NNUE_ACCUMULATOR_SIZE * 2];
    for (int i = 0; i < NNUE_ACCUMULATOR_SIZE; i++)
    {
        int32_t vu = std::clamp((int)acc_us[i], 0, NNUE_QA);
        int32_t vt = std::clamp((int)acc_them[i], 0, NNUE_QA);
        x[i] = (int16_t)((vu * vu + 128) >> 8);
        x[NNUE_ACCUMULATOR_SIZE + i] = (int16_t)((vt * vt + 128) >> 8);
    }
    int32_t s1[NNUE_L1_SIZE];
    for (int j = 0; j < NNUE_L1_SIZE; j++) s1[j] = fc1_biases[j];
    for (int i = 0; i < NNUE_ACCUMULATOR_SIZE * 2; i++)
    {
        int16_t xi = x[i];
        if (xi)
            for (int j = 0; j < NNUE_L1_SIZE; j++)
                s1[j] += (int32_t)xi * fc1_weights[i][j];
    }
    for (int j = 0; j < NNUE_L1_SIZE; j++)
        h1[j] = (int16_t)std::clamp((s1[j] + 64) >> 7, 0, 128);

    int32_t s2[NNUE_L2_SIZE];
    for (int j = 0; j < NNUE_L2_SIZE; j++) s2[j] = fc2_biases[j];
    for (int i = 0; i < NNUE_L1_SIZE; i++)
    {
        int16_t hi = h1[i];
        if (hi)
            for (int j = 0; j < NNUE_L2_SIZE; j++)
                s2[j] += (int32_t)hi * fc2_weights[i][j];
    }
    for (int j = 0; j < NNUE_L2_SIZE; j++)
        h2[j] = (int16_t)std::clamp((s2[j] + 64) >> 7, 0, 128);

    int64_t sum = output_bias;
    for (int j = 0; j < NNUE_L2_SIZE; j++)
        sum += (int64_t)h2[j] * (int64_t)output_weights[j];
#endif

    constexpr int64_t DIVISOR = 128LL * 256LL; // QS * QOUT = 32768
    return (int)((sum * NNUE_OUTPUT_SCALE) / DIVISOR);
}

int evaluate_nnue(const Position &pos, const Accumulator &acc)
{
    return evaluate_nnue_raw(acc.values, pos.side_to_move);
}

int evaluate_nnue_position(const Position &pos)
{
    if (pos.nnue_acc_valid)
    {
        return evaluate_nnue_raw(pos.nnue_acc, pos.side_to_move);
    }
    Accumulator acc;
    refresh_accumulator(pos, acc);
    return evaluate_nnue_raw(acc.values, pos.side_to_move);
}

bool is_nnue_loaded()
{
    return nnue_loaded;
}

void set_use_nnue(bool enable)
{
    use_nnue = enable && nnue_loaded;
}

bool get_use_nnue()
{
    return use_nnue;
}
