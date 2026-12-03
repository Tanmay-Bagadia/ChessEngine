#include "search.h"
#include "evaluation.h"
#include "nnue.h"
#include "movegen.h"
#include "perft.h"
#include "zobrist.h"
#include <iostream>
#include <algorithm>
#include <chrono>
#include <cstring>
#include <cmath>
#include <vector>

// ===== Transposition Table (2-Bucket: depth/age preferred + always-replace) =====

static std::vector<TTBucket> tt_table;
static size_t tt_mask = 0;

void init_tt(size_t mb) {
    size_t bytes = mb * 1024 * 1024;
    size_t count = bytes / sizeof(TTBucket);
    size_t size = 1;
    while ((size << 1) <= count) size <<= 1;
    tt_table.resize(size);
    tt_mask = size - 1;
    clear_tt();
}

void clear_tt() {
    std::memset(tt_table.data(), 0, tt_table.size() * sizeof(TTBucket));
}

void age_tt() {
    // We don't clear entries but use age comparison in replacement
}

static inline TTEntry* tt_probe(U64 hash) {
    if (tt_table.empty()) return nullptr;
    TTBucket &bucket = tt_table[hash & tt_mask];
    if (bucket.slots[0].hash == hash) return &bucket.slots[0];
    if (bucket.slots[1].hash == hash) return &bucket.slots[1];
    return nullptr;
}

static inline void tt_store(U64 hash, Move best_move, int score, int depth, TTFlag flag, int ply, uint8_t age) {
    if (tt_table.empty()) return;
    TTBucket &bucket = tt_table[hash & tt_mask];

    // Adjust mate scores relative to root
    if (score > MATE_SCORE - MAX_PLY) score += ply;
    else if (score < -MATE_SCORE + MAX_PLY) score -= ply;

    TTEntry &s0 = bucket.slots[0];
    TTEntry &s1 = bucket.slots[1];

    if (s0.hash == hash) {
        if (s0.age != age || depth >= s0.depth || flag == TT_EXACT) {
            s0.best_move = best_move ? best_move : s0.best_move;
            s0.score = (int32_t)score;
            s0.depth = (int8_t)depth;
            s0.flag = flag;
            s0.age = age;
        } else if (best_move) {
            s0.best_move = best_move;
        }
        return;
    }

    if (s1.hash == hash) {
        if (s1.age != age || depth >= s1.depth || flag == TT_EXACT) {
            s1.best_move = best_move ? best_move : s1.best_move;
            s1.score = (int32_t)score;
            s1.depth = (int8_t)depth;
            s1.flag = flag;
            s1.age = age;
        } else if (best_move) {
            s1.best_move = best_move;
        }
        return;
    }

    if (s0.hash == 0 || s0.age != age || depth >= s0.depth) {
        if (s0.hash != 0) s1 = s0;
        s0.hash = hash;
        s0.best_move = best_move;
        s0.score = (int32_t)score;
        s0.depth = (int8_t)depth;
        s0.flag = flag;
        s0.age = age;
    } else {
        s1.hash = hash;
        s1.best_move = best_move;
        s1.score = (int32_t)score;
        s1.depth = (int8_t)depth;
        s1.flag = flag;
        s1.age = age;
    }
}

// ===== Time management =====

int64_t get_time_ms() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
}

// ===== LMR Table & History Helper =====

static int LMR_TABLE[64][64];
static bool lmr_initialized = false;

static void init_lmr_table() {
    if (lmr_initialized) return;
    for (int d = 1; d < 64; d++) {
        for (int m = 1; m < 64; m++) {
            LMR_TABLE[d][m] = std::max(0, (int)(0.5 + std::log((double)d) * std::log((double)m) / 2.65));
        }
    }
    lmr_initialized = true;
}

static inline void update_history(int &entry, int bonus) {
    int clamped = std::clamp(bonus, -16384, 16384);
    entry += clamped - entry * std::abs(clamped) / 16384;
}

// ===== Move ordering =====

static const int MVV_LVA[6][6] = {
    { 105, 104, 103, 102, 101, 100 },
    { 205, 204, 203, 202, 201, 200 },
    { 305, 304, 303, 302, 301, 200 },
    { 405, 404, 403, 402, 401, 400 },
    { 505, 504, 503, 502, 501, 500 },
    { 605, 604, 603, 602, 601, 600 },
};

static int score_move(Move m, Position &pos, const SearchInfo &info, int ply, Move hash_move) {
    if (m == hash_move) return 100000;

    int flag = get_flag(m);
    int from = get_from(m);
    int to = get_to(m);
    int side = pos.side_to_move;

    // Captures: fast SEE bypass when victim >= attacker, full SEE only when needed
    if (flag & 4) {
        int attacker = find_piece_at(pos, side, from);
        int victim = (flag == EP_CAPTURE) ? PAWN : find_piece_at(pos, side ^ 1, to);
        int mvv = (attacker >= 0 && victim >= 0) ? MVV_LVA[victim][attacker] : 0;
        if (victim >= attacker) return mvv + 50000;
        return (see(pos, m) >= 0) ? (mvv + 50000) : (mvv - 50000);
    }

    // Promotions
    if (flag >= 8)
        return 45000 + (flag & 3);

    // Killer moves
    if (ply < MAX_PLY) {
        if (m == info.killers[ply][0]) return 40000;
        if (m == info.killers[ply][1]) return 39000;
    }

    // Counter move heuristic
    if (info.prev_move != 0) {
        int prev_to = get_to(info.prev_move);
        int prev_side = side ^ 1; // The side that just moved
        if (info.counter_moves[prev_side][get_from(info.prev_move)][prev_to] == m)
            return 38000;
    }

    // History heuristic (clamped)
    return std::clamp(info.history[side][from][to], -30000, 30000);
}

// Insertion sort: efficient for nearly-sorted arrays (which move lists tend to be)
static void sort_moves(MoveList &ml, Position &pos, const SearchInfo &info, int ply, Move hash_move, int scores[256]) {
    for (int i = 0; i < ml.size(); i++)
        scores[i] = score_move(ml[i], pos, info, ply, hash_move);

    // Insertion sort
    for (int i = 1; i < ml.size(); i++) {
        Move key_move = ml[i];
        int key_score = scores[i];
        int j = i - 1;
        while (j >= 0 && scores[j] < key_score) {
            ml[j + 1] = ml[j];
            scores[j + 1] = scores[j];
            j--;
        }
        ml[j + 1] = key_move;
        scores[j + 1] = key_score;
    }
}

// ===== Utility =====

static inline void check_time(SearchInfo &info) {
    if (info.time_limit_ms > 0 && (info.nodes & 2047) == 0) {
        if (get_time_ms() - info.start_time_ms >= info.time_limit_ms)
            info.stopped = true;
    }
}

static bool is_repetition(const SearchInfo &info, U64 hash) {
    // Search path: any recurrence counts
    for (int i = info.game_ply; i < info.rep_count; i++) {
        if (info.rep_history[i] == hash)
            return true;
    }
    // Game history: 2 occurrences = 3rd time
    int count = 0;
    for (int i = 0; i < info.game_ply; i++) {
        if (info.rep_history[i] == hash) {
            count++;
            if (count >= 2) return true;
        }
    }
    return false;
}

// ===== Lazy NNUE Accumulator Helpers =====

static inline int search_eval(const Position &pos, SearchInfo &info, int ply) {
    if (!get_use_nnue() || !is_nnue_loaded())
        return evaluate(pos);
    if (ply < 0 || ply >= MAX_PLY + 4)
        return evaluate_nnue_position(pos);
    if (info.acc_valid[ply])
        return evaluate_nnue(pos, info.acc_stack[ply]);

    int p = ply - 1;
    while (p > 0 && !info.acc_valid[p])
        p--;

    bool needs_refresh = !info.acc_valid[p] || (ply - p > 4);
    if (!needs_refresh) {
        for (int k = p + 1; k <= ply; k++) {
            const NNUEDelta &d = info.acc_delta[k];
            if (d.piece == KING &&
                get_king_state(d.from, d.us) != get_king_state(d.to, d.us)) {
                needs_refresh = true;
                break;
            }
        }
    }

    if (needs_refresh) {
        refresh_accumulator(pos, info.acc_stack[ply]);
        info.acc_valid[ply] = true;
    } else {
        for (int k = p + 1; k <= ply; k++) {
            std::memcpy(&info.acc_stack[k], &info.acc_stack[k - 1], sizeof(Accumulator));
            nnue_apply_delta(info.acc_stack[k].values, info.acc_delta[k]);
            info.acc_valid[k] = true;
        }
    }
    return evaluate_nnue(pos, info.acc_stack[ply]);
}

static inline void prepare_nnue_delta(const Position &pos, Move m, int next_ply, SearchInfo &info) {
    if (!get_use_nnue() || next_ply >= MAX_PLY + 4)
        return;
    NNUEDelta &d = info.acc_delta[next_ply];
    d.us = (int8_t)pos.side_to_move;
    d.from = (int8_t)get_from(m);
    d.to = (int8_t)get_to(m);
    d.flag = (int8_t)get_flag(m);
    d.piece = (int8_t)find_piece_at(pos, pos.side_to_move, d.from);
    d.cap_piece = -1;
}

static inline void finalize_nnue_delta(const Position &pos, const UndoInfo &undo, int next_ply, SearchInfo &info) {
    if (!get_use_nnue() || next_ply >= MAX_PLY + 4)
        return;
    NNUEDelta &d = info.acc_delta[next_ply];
    d.cap_piece = (int8_t)undo.captured_piece;
    d.wk = (int8_t)lsb(pos.pieces[WHITE][KING]);
    d.bk = (int8_t)lsb(pos.pieces[BLACK][KING]);
    info.acc_valid[next_ply] = false;
}

// ===== Quiescence Search =====

static int quiescence(Position &pos, int alpha, int beta, SearchInfo &info, int ply) {
    check_time(info);
    if (info.stopped) return 0;
    if (ply >= MAX_PLY - 1) return search_eval(pos, info, ply);
    if (pos.halfmove_clock >= 100) return 0;

    info.nodes++;

    int king_sq = lsb(pos.pieces[pos.side_to_move][KING]);
    bool in_check = is_square_attacked(king_sq, pos.side_to_move ^ 1, pos);

    int stand_pat = 0;
    if (!in_check) {
        stand_pat = search_eval(pos, info, ply);
        if (stand_pat >= beta) return beta;
        if (stand_pat > alpha) alpha = stand_pat;
    }

    // Delta pruning: if even capturing the most valuable piece can't raise alpha, skip
    if (!in_check && stand_pat + 1000 < alpha) return alpha;

    MoveList ml;
    generate_captures(pos, ml);

    // Sort captures by MVV-LVA
    int scores[256];
    for (int i = 0; i < ml.size(); i++) {
        int flag = get_flag(ml[i]);
        int from = get_from(ml[i]);
        int to = get_to(ml[i]);
        int attacker = find_piece_at(pos, pos.side_to_move, from);
        int victim = (flag == EP_CAPTURE) ? PAWN : find_piece_at(pos, pos.side_to_move ^ 1, to);
        scores[i] = (attacker >= 0 && victim >= 0) ? MVV_LVA[victim][attacker] : 0;
        if (flag >= 8) scores[i] += 1000;
    }
    for (int i = 1; i < ml.size(); i++) {
        Move key = ml[i]; int ks = scores[i]; int j = i - 1;
        while (j >= 0 && scores[j] < ks) { ml[j+1] = ml[j]; scores[j+1] = scores[j]; j--; }
        ml[j+1] = key; scores[j+1] = ks;
    }

    int best_score = in_check ? -INF_SCORE : stand_pat;
    int legal_moves = 0;

    for (int i = 0; i < ml.size(); i++) {
        if (info.stopped) return 0;

        // SEE pruning: skip captures with negative SEE
        if (!in_check && see(pos, ml[i]) < 0)
            continue;

        prepare_nnue_delta(pos, ml[i], ply + 1, info);
        UndoInfo undo;
        if (!make_move(pos, ml[i], undo))
            continue;
        finalize_nnue_delta(pos, undo, ply + 1, info);

        legal_moves++;
        int score = -quiescence(pos, -beta, -alpha, info, ply + 1);
        unmake_move(pos, ml[i], undo);

        if (info.stopped) return 0;

        if (score > best_score) {
            best_score = score;
            if (score > alpha) {
                alpha = score;
                if (score >= beta) return beta;
            }
        }
    }

    if (in_check && legal_moves == 0)
        return -MATE_SCORE + ply;

    return best_score;
}

// ===== Negamax Search =====

static int get_draw_score(int ply) {
    int contempt = (get_nen_profile().transmutation - 50) / 2;
    return (ply % 2 == 1) ? contempt : -contempt;
}

static int negamax(Position &pos, int alpha, int beta, int depth, int ply, SearchInfo &info, bool do_null) {
    info.pv_length[ply] = ply;

    check_time(info);
    if (info.stopped) return 0;
    if (ply >= MAX_PLY - 1) return search_eval(pos, info, ply);

    // Repetition check
    if (ply > 0 && is_repetition(info, pos.hash))
        return get_draw_score(ply);

    // 50-move rule
    if (ply > 0 && pos.halfmove_clock >= 100)
        return get_draw_score(ply);

    int king_sq = lsb(pos.pieces[pos.side_to_move][KING]);
    bool in_check = is_square_attacked(king_sq, pos.side_to_move ^ 1, pos);

    // Check extension
    if (in_check && ply < MAX_PLY - 1)
        depth++;

    // Mate distance pruning
    if (ply > 0) {
        alpha = std::max(alpha, -MATE_SCORE + ply);
        beta = std::min(beta, MATE_SCORE - ply - 1);
        if (alpha >= beta) return alpha;
    }

    bool is_pv = (beta - alpha > 1);

    // TT probe
    Move hash_move = 0;
    TTEntry *entry = tt_probe(pos.hash);
    if (entry) {
        hash_move = entry->best_move;
        if (!is_pv && entry->depth >= depth && ply > 0) {
            int tt_score = entry->score;
            if (tt_score > MATE_SCORE - MAX_PLY) tt_score -= ply;
            else if (tt_score < -MATE_SCORE + MAX_PLY) tt_score += ply;

            if (entry->flag == TT_EXACT) return tt_score;
            if (entry->flag == TT_ALPHA && tt_score <= alpha) return alpha;
            if (entry->flag == TT_BETA && tt_score >= beta) return beta;
        }
    }

    // Leaf node: drop into quiescence
    if (depth <= 0)
        return quiescence(pos, alpha, beta, info, ply);

    info.nodes++;

    // Internal Iterative Reduction (IIR)
    if (hash_move == 0 && depth >= 4)
        depth--;

    int static_eval = in_check ? -INF_SCORE : search_eval(pos, info, ply);
    info.eval_stack[ply] = static_eval;
    bool improving = !in_check && ply >= 2 &&
                     info.eval_stack[ply - 2] != -INF_SCORE &&
                     static_eval > info.eval_stack[ply - 2];

    // Reverse Futility Pruning (safe shallow depth <= 3 prevents pruning tactical mate nets)
    if (!is_pv && !in_check && depth <= 3 && ply > 0 &&
        std::abs(beta) < MATE_SCORE - MAX_PLY) {
        int rfp_margin = std::max(0, 160 * depth - (improving ? 40 : 0));
        if (static_eval - rfp_margin >= beta)
            return beta;
    }

    // Razoring
    if (!is_pv && !in_check && depth <= 2 && ply > 0 &&
        static_eval + 280 * depth <= alpha) {
        int qscore = quiescence(pos, alpha, beta, info, ply);
        if (qscore <= alpha)
            return qscore;
    }

    // Null move pruning
    if (do_null && !is_pv && !in_check && depth >= 3 && ply > 0 &&
        has_non_pawn_material(pos, pos.side_to_move) &&
        static_eval >= beta) {

        int R = 3 + depth / 5 + std::min(2, (static_eval - beta) / 250);

        // Make null move
        UndoInfo null_undo;
        null_undo.castling_rights = pos.castling_rights;
        null_undo.en_passant_square = pos.en_passant_square;
        null_undo.halfmove_clock = pos.halfmove_clock;
        null_undo.hash = pos.hash;
        null_undo.move = 0;
        null_undo.captured_piece = -1;

        pos.side_to_move ^= 1;
        pos.hash ^= side_key;
        if (pos.en_passant_square != -1) {
            pos.hash ^= ep_keys[pos.en_passant_square % 8];
            pos.en_passant_square = -1;
        }

        if (ply + 1 < MAX_PLY + 4) {
            info.acc_delta[ply + 1].piece = -1;
            info.acc_valid[ply + 1] = false;
        }

        int score = -negamax(pos, -beta, -beta + 1, depth - 1 - R, ply + 1, info, false);

        // Undo null move
        pos.side_to_move ^= 1;
        pos.hash = null_undo.hash;
        pos.en_passant_square = null_undo.en_passant_square;

        if (info.stopped) return 0;

        if (score >= beta && score < MATE_SCORE - MAX_PLY)
            return beta;
    }

    // Generate and sort moves
    MoveList ml;
    generate_moves(pos, ml);
    int move_scores[256];
    sort_moves(ml, pos, info, ply, hash_move, move_scores);

    int legal_moves = 0;
    int best_score = -INF_SCORE;
    Move best_move = 0;
    TTFlag flag = TT_ALPHA;
    int side = pos.side_to_move;
    Move quiets_tried[256];
    int quiet_count = 0;

    for (int i = 0; i < ml.size(); i++) {
        if (info.stopped) return 0;

        Move m = ml[i];
        int mflag = get_flag(m);
        bool is_quiet_move = !(mflag & 4) && mflag < 8;

        // Pruning at shallow depths for non-PV nodes
        if (!is_pv && !in_check && best_score > -MATE_SCORE + MAX_PLY && m != hash_move) {
            if (is_quiet_move) {
                bool is_killer = (ply < MAX_PLY && (m == info.killers[ply][0] || m == info.killers[ply][1]));
                if (!is_killer) {
                    // Late Move Pruning (LMP)
                    int lmp_limit = 6 + depth * depth * (improving ? 2 : 1);
                    if (depth <= 4 && legal_moves >= lmp_limit)
                        continue;

                    // Futility Pruning
                    if (depth <= 4 && static_eval + 170 * depth + 120 <= alpha)
                        continue;
                }
            } else if ((mflag & 4) && depth <= 5 && move_scores[i] < 0) {
                // SEE Pruning for losing captures
                if (see(pos, m) < -90 * depth)
                    continue;
            }
        }

        // Save previous move for counter move heuristic
        Move saved_prev = info.prev_move;
        info.prev_move = m;

        prepare_nnue_delta(pos, m, ply + 1, info);
        UndoInfo undo;
        if (!make_move(pos, m, undo)) {
            info.prev_move = saved_prev;
            continue;
        }
        finalize_nnue_delta(pos, undo, ply + 1, info);

        legal_moves++;
        if (is_quiet_move && quiet_count < 256)
            quiets_tried[quiet_count++] = m;

        // Push hash to repetition history
        if (info.rep_count < 4096)
            info.rep_history[info.rep_count++] = undo.hash;

        int score;
        if (legal_moves == 1) {
            // Full window search for first move
            score = -negamax(pos, -beta, -alpha, depth - 1, ply + 1, info, true);
        } else {
            // Late Move Reduction (LMR)
            int reduction = 0;
            if (!in_check && legal_moves >= 4 && depth >= 3 && is_quiet_move) {
                reduction = LMR_TABLE[std::min(depth, 63)][std::min(legal_moves, 63)];
                if (is_pv) reduction--;
                if (!improving) reduction++;
                if (ply < MAX_PLY && (m == info.killers[ply][0] || m == info.killers[ply][1]))
                    reduction--;
                reduction -= info.history[side][get_from(m)][get_to(m)] / 8192;
                reduction = std::clamp(reduction, 0, std::max(0, depth - 2));
            }

            // PVS: search with null window first
            score = -negamax(pos, -alpha - 1, -alpha, depth - 1 - reduction, ply + 1, info, true);

            // Re-search if failed high with reduction
            if (score > alpha && reduction > 0)
                score = -negamax(pos, -beta, -alpha, depth - 1, ply + 1, info, true);
            // Re-search with full window if failed high without reduction
            else if (score > alpha && score < beta)
                score = -negamax(pos, -beta, -alpha, depth - 1, ply + 1, info, true);
        }

        // Pop from repetition history
        if (info.rep_count > 0)
            info.rep_count--;

        info.prev_move = saved_prev;
        unmake_move(pos, m, undo);

        if (info.stopped) return 0;

        if (score > best_score) {
            best_score = score;
            best_move = m;

            if (score > alpha) {
                alpha = score;
                flag = TT_EXACT;

                // Update PV
                info.pv[ply][ply] = m;
                for (int j = ply + 1; j < info.pv_length[ply + 1]; j++)
                    info.pv[ply][j] = info.pv[ply + 1][j];
                info.pv_length[ply] = info.pv_length[ply + 1];

                if (score >= beta) {
                    // Update killer moves and history for quiet moves
                    if (is_quiet_move && ply < MAX_PLY) {
                        if (info.killers[ply][0] != m) {
                            info.killers[ply][1] = info.killers[ply][0];
                            info.killers[ply][0] = m;
                        }
                        int bonus = depth * depth * 32;
                        update_history(info.history[side][get_from(m)][get_to(m)], bonus);
                        for (int q = 0; q < quiet_count - 1; q++) {
                            Move qm = quiets_tried[q];
                            update_history(info.history[side][get_from(qm)][get_to(qm)], -bonus);
                        }

                        // Counter move
                        if (saved_prev != 0) {
                            int prev_side = side ^ 1;
                            info.counter_moves[prev_side][get_from(saved_prev)][get_to(saved_prev)] = m;
                        }
                    }
                    tt_store(pos.hash, m, score, depth, TT_BETA, ply, info.tt_age);
                    return score;
                }
            }
        }
    }

    if (legal_moves == 0) {
        if (in_check) return -MATE_SCORE + ply;
        return 0; // Stalemate
    }

    tt_store(pos.hash, best_move, best_score, depth, flag, ply, info.tt_age);
    return best_score;
}

// ===== Root search =====

void search_position(Position &pos, SearchInfo &info, uint64_t search_id) {
    init_lmr_table();
    info.clear();
    info.start_time_ms = get_time_ms();
    info.stopped = false;

    bool saved_nnue_acc_valid = pos.nnue_acc_valid;
    pos.nnue_acc_valid = false;
    if (get_use_nnue() && is_nnue_loaded()) {
        refresh_accumulator(pos, info.acc_stack[0]);
        info.acc_valid[0] = true;
    }

    // Find all legal moves at the root
    MoveList root_moves;
    generate_moves(pos, root_moves);
    std::vector<Move> legal_root_moves;
    for (int i = 0; i < root_moves.size(); i++) {
        UndoInfo undo;
        if (make_move(pos, root_moves[i], undo)) {
            legal_root_moves.push_back(root_moves[i]);
            unmake_move(pos, root_moves[i], undo);
        }
    }

    if (legal_root_moves.empty()) {
        info.best_move = 0;
        info.score = 0;
        if (saved_nnue_acc_valid && get_use_nnue())
            refresh_accumulator(pos);
        if (search_id == current_search_id.load()) {
            std::cout << "bestmove (none)" << std::endl;
        } else {
            std::cout << "info string search aborted" << std::endl;
        }
        return;
    }

    std::sort(legal_root_moves.begin(), legal_root_moves.end(),
              [&](Move a, Move b) {
                  return score_move(a, pos, info, 0, 0) >
                         score_move(b, pos, info, 0, 0);
              });

    int num_pvs = std::clamp(info.multipv, 1, (int)legal_root_moves.size());
    std::vector<Move> best_pvs(num_pvs, legal_root_moves[0]);
    std::vector<int> best_pv_scores(num_pvs, 0);

    info.best_move = legal_root_moves[0];
    info.score = 0;

    // Iterative deepening
    for (int d = 1; d <= info.depth; d++) {
        if (info.time_limit_ms > 0 && d > 1) {
            int64_t elapsed = get_time_ms() - info.start_time_ms;
            if (elapsed >= info.time_limit_ms * 75 / 100)
                break;
        }

        std::vector<Move> current_d_pvs(num_pvs, 0);
        std::vector<int> current_d_scores(num_pvs, -INF_SCORE);
        bool iteration_aborted = false;

        for (int pv = 0; pv < num_pvs; pv++) {
            if (info.stopped || search_id != current_search_id.load()) {
                iteration_aborted = true;
                break;
            }

            Move best_move_for_pv = 0;
            int best_score_for_pv = -INF_SCORE;
            std::vector<Move> best_line_pv;

            Move pv_hint = (d > 1 && pv < (int)best_pvs.size()) ? best_pvs[pv] : 0;
            std::vector<Move> ordered_moves = legal_root_moves;
            std::sort(ordered_moves.begin(), ordered_moves.end(),
                      [&](Move a, Move b) {
                          return score_move(a, pos, info, 0, pv_hint) >
                                 score_move(b, pos, info, 0, pv_hint);
                      });

            int delta = 25;
            int asp_alpha = -INF_SCORE;
            int asp_beta = INF_SCORE;
            if (num_pvs == 1 && d >= 4 &&
                std::abs(best_pv_scores[0]) < MATE_SCORE - MAX_PLY) {
                asp_alpha = std::max(-INF_SCORE, best_pv_scores[0] - delta);
                asp_beta = std::min(INF_SCORE, best_pv_scores[0] + delta);
            }

            while (true) {
                int alpha = asp_alpha;
                int beta = asp_beta;
                best_move_for_pv = 0;
                best_score_for_pv = -INF_SCORE;
                best_line_pv.clear();
                bool failed_high = false;
                Move failed_high_move = 0;
                int searched_moves = 0;

                for (Move m : ordered_moves) {
                    if (info.stopped || search_id != current_search_id.load()) {
                        iteration_aborted = true;
                        break;
                    }

                    // Exclude moves chosen by earlier PVs at this depth
                    bool excluded = false;
                    for (int p = 0; p < pv; p++) {
                        if (current_d_pvs[p] == m) {
                            excluded = true;
                            break;
                        }
                    }
                    if (excluded) continue;

                    prepare_nnue_delta(pos, m, 1, info);
                    UndoInfo undo;
                    if (!make_move(pos, m, undo))
                        continue;
                    finalize_nnue_delta(pos, undo, 1, info);

                    if (info.rep_count < 4096)
                        info.rep_history[info.rep_count++] = undo.hash;

                    int score;
                    if (searched_moves == 0 || num_pvs > 1) {
                        score = -negamax(pos, -beta, -alpha, d - 1, 1, info, true);
                    } else {
                        score = -negamax(pos, -alpha - 1, -alpha, d - 1, 1, info, true);
                        if (!info.stopped && score > alpha && score < beta) {
                            score = -negamax(pos, -beta, -alpha, d - 1, 1, info, true);
                        }
                    }
                    searched_moves++;

                    if (info.rep_count > 0)
                        info.rep_count--;

                    unmake_move(pos, m, undo);

                    if (info.stopped || search_id != current_search_id.load()) {
                        iteration_aborted = true;
                        break;
                    }

                    if (score > best_score_for_pv) {
                        best_score_for_pv = score;
                        best_move_for_pv = m;

                        best_line_pv.clear();
                        best_line_pv.push_back(m);
                        for (int j = 1; j < info.pv_length[1]; j++) {
                            best_line_pv.push_back(info.pv[1][j]);
                        }

                        if (score > alpha) {
                            if (num_pvs == 1 && score >= beta && asp_beta < INF_SCORE) {
                                failed_high = true;
                                failed_high_move = m;
                                break;
                            }
                            alpha = score;
                        }
                    }
                }

                if (iteration_aborted) break;
                if (failed_high) {
                    auto it = std::find(ordered_moves.begin(), ordered_moves.end(),
                                        failed_high_move);
                    if (it != ordered_moves.end())
                        std::rotate(ordered_moves.begin(), it, it + 1);
                    int widen = (delta >= 400) ? INF_SCORE : delta;
                    asp_beta = (widen >= INF_SCORE)
                                   ? INF_SCORE
                                   : std::min(INF_SCORE,
                                              std::max(asp_beta, best_score_for_pv) + widen);
                    delta *= 2;
                    continue;
                }
                if (num_pvs > 1 || d < 4) break;
                if (best_score_for_pv <= asp_alpha && asp_alpha > -INF_SCORE) {
                    int widen = (delta >= 400) ? INF_SCORE : delta;
                    asp_alpha = (widen >= INF_SCORE)
                                    ? -INF_SCORE
                                    : std::max(-INF_SCORE,
                                               std::min(asp_alpha, best_score_for_pv) - widen);
                    delta *= 2;
                    continue;
                }
                break;
            }

            if (iteration_aborted) break;

            if (best_move_for_pv != 0) {
                current_d_pvs[pv] = best_move_for_pv;
                current_d_scores[pv] = best_score_for_pv;
            }

            int64_t elapsed = get_time_ms() - info.start_time_ms;
            if (elapsed == 0) elapsed = 1;

            std::cout << "info depth " << d
                      << " multipv " << (pv + 1)
                      << " score ";

            if (best_score_for_pv > MATE_SCORE - MAX_PLY)
                std::cout << "mate " << (MATE_SCORE - best_score_for_pv + 1) / 2;
            else if (best_score_for_pv < -MATE_SCORE + MAX_PLY)
                std::cout << "mate " << -(MATE_SCORE + best_score_for_pv + 1) / 2;
            else
                std::cout << "cp " << best_score_for_pv;

            std::cout << " nodes " << info.nodes
                      << " time " << elapsed
                      << " nps " << (info.nodes * 1000 / elapsed)
                      << " hashfull 0"
                      << " pv";

            for (Move pvm : best_line_pv) {
                std::cout << " " << move_to_uci(pvm);
            }
            std::cout << std::endl;
        }

        if (iteration_aborted) break;

        for (int p = 0; p < num_pvs; p++) {
            if (current_d_pvs[p] != 0) {
                best_pvs[p] = current_d_pvs[p];
                best_pv_scores[p] = current_d_scores[p];
            }
        }
    }

    if (best_pvs[0] != 0) {
        info.best_move = best_pvs[0];
        info.score = best_pv_scores[0];
    }

    if (saved_nnue_acc_valid && get_use_nnue())
        refresh_accumulator(pos);

    if (search_id == current_search_id.load()) {
        std::cout << "bestmove " << move_to_uci(info.best_move) << std::endl;
    } else {
        std::cout << "info string search aborted" << std::endl;
    }
}
