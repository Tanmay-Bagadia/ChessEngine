# Building the ChessEngine From Scratch — Complete Step-by-Step Guide

This guide documents how to build this entire project from an empty directory to a **~2750–2850 Stockfish-calibrated C++17 bitboard + NNUE chess engine** with a **Node.js + Server-Sent Events (SSE) Lichess-style analysis GUI**, **empirical GM playstyle calibration**, **1v1 match runner**, and **7 automated test suites**.

Every constant, file path, data structure, formula, compiler setting, and debugging lesson below reflects the actual implementation in this repository.

---

## Target System Snapshot

| Layer | Implementation | Verified Result |
|---|---|---|
| **Core Board & Movegen** | C++17, 64-bit bitboards, Magic Bitboards, 16-bit `Move`, zero-copy `UndoInfo`, Zobrist XOR | **18/18** Perft benchmarks (`Startpos D5 = 4,865,609`, `Kiwipete D4 = 4,085,603`) |
| **Search** | Negamax + PVS, Iterative Deepening, Aspiration Windows, 2-slot `TTBucket`, MultiPV (`1..5`), NMP, SEE, LMR, shallow RFP, IIR, Razoring, Futility, LMP | **~2.59M NPS** Release (`-O3 -march=native -flto`), Startpos D10 in `33 ms` |
| **Classical Eval + Styles** | Tapered MG/EG PeSTO (24-phase) + pawn structure, mobility, bishop pair, open rooks, king safety + fixed-point `_1000` multipliers | **6 GM profiles** derived from **5,482 games** (`205,205` plies after ply 10) |
| **Neural Eval (`NNv5`)** | 4-Bucket King-Perspective Factorized SCReLU: `(4 * 768 -> 256)x2 -> 32 -> 32 -> 1`, lazy forward-only accumulator stack, ARM NEON `vdotq_s32` / `vmlal_s16` | Unseen **Val MAE = 83.3 cp**, quantized `nnue.bin` (`1,608,520 bytes`), `~0–8 cp` parity vs PyTorch |
| **Match Strength (`0.2s/move`)** | Benchmarked vs Stockfish 19 (`UCI_Elo`) and Lc0 (`0.32.1`, Metal, `0.3s/move`) | `6.0-0.0` vs SF2500 · `3.5-2.5` vs SF2700 · `3.5-2.5` vs SF2800 · `1.5-4.5` vs SF2900 · `1.5-2.5` vs Lc0 |
| **Web GUI & Bridge** | Node.js HTTP/SSE server (`gui/server.js`) + dark single-page UI (`gui/index.html`) | Lichess move navigation (`/api/goto_ply`), match archive (`/api/matches`), full-game ACPL review (`/api/analyze_game`) |

---

## Stage 0 — Prerequisites, Directory Layout, and Build Configuration

### 0.1 Required Tooling
1. **C++17 toolchain & CMake 3.16+**: Clang or GCC (`-O3 -march=native -flto`), pthreads.
2. **Python 3.9+** with virtual environment (`.venv`):
   - `python-chess`, `torch` (Apple Silicon MPS / CUDA / CPU), `numpy` (`requirements.txt`).
3. **Node.js 18+** (built-in `http`, `fs`, `child_process`, zero external npm dependencies required by `gui/server.js`).
4. **Reference UCI Engines for Distillation & Testing**:
   - **Stockfish 19** (e.g., `/opt/homebrew/bin/stockfish`) for static NNUE (`eval`) distillation, fast self-play generation, and `UCI_Elo` matches.
   - **Lc0** (optional, e.g., `/opt/homebrew/bin/lc0` + weights) for neural opponent testing.

### 0.2 Repository Directory Structure
Create the project skeleton:
```text
ChessEngine/
├── CMakeLists.txt
├── requirements.txt
├── engine_src/          # C++17 engine sources
├── nnue_trainer/        # PyTorch dataset, NNv5 model & Stockfish distillation trainer
├── gui/                 # Node.js UCI-HTTP/SSE server + browser UI + SVG pieces
│   └── pieces/
├── data/
│   ├── pgn/             # Grandmaster PGN corpora (morphy, tal, petrosian, karpov, kasparov, carlsen)
│   └── matches/         # Recorded 1v1 engine match PGNs loaded by scripts & GUI
└── scripts/             # Tests, 1v1 match runner, playstyle extractor
```

### 0.3 `CMakeLists.txt` (Critical Pitfall: Debug vs Release)
Configure `CMakeLists.txt` with C++17, pthreads, and full Release optimization (`-O3 -march=native -DNDEBUG -flto` + `INTERPROCEDURAL_OPTIMIZATION TRUE`):
- **Important Lesson:** Never accidentally leave `build/CMakeCache.txt` in `Debug` (`-O0`) when benchmarking or playing! On this codebase, `-O0 Debug` throttled search speed to **~202k–650k NPS** (`467 ms` Startpos Depth 10), whereas clean Release (`-O3 -march=native -flto -DNDEBUG`) runs at **~2.59M NPS** (`33 ms` Startpos Depth 10) — a **12.8x** speedup worth hundreds of Elo.
- Reconfigure cleanly whenever changing build flags:
```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_FLAGS=""
cmake --build build -j
```

---

## Stage 1 — Bitboards, Magic Move Generation, Zobrist Hashing & Perft

Before touching evaluation or search, build a rock-solid, zero-allocation board representation and prove move-generation correctness with Perft.

### 1.1 Square Indexing & Bitboards (`engine_src/bitboard.h/.cpp`)
- Define `U64 = uint64_t` with Little-Endian Rank-File mapping: `sq = rank * 8 + file` (`a1 = 0`, `h1 = 7`, `a8 = 56`, `h8 = 63`).
- Wrap fast compiler intrinsics: `lsb(bb)` (`__builtin_ctzll`), `pop_lsb(bb)` (`bb &= bb - 1`), and `popcount(bb)` (`__builtin_popcountll`).
- At startup (`init_leapers()`), precompute `[64]` and `[2][64]` attack bitboards for knights, kings, and pawn captures.

### 1.2 Compact 16-Bit Moves & Board State (`engine_src/position.h/.cpp`, `movegen.h/.cpp`)
- Pack every move into `Move = uint16_t`:
  - Bits `0..5`: `from` (`0..63`)
  - Bits `6..11`: `to` (`0..63`)
  - Bits `12..15`: `flag` (`0` quiet, `1` double push, `2/3` kingside/queenside castling, `4` capture, `5` en passant `EP_CAPTURE`, `8..15` promotions and promo-captures where `flag & 3` encodes N/B/R/Q).
- Store stack-allocated `MoveList` (`Move moves[256]`) so move generation allocates **0 bytes** on the heap.
- Inside `Position`, track:
  - `U64 pieces[2][6]` (`Color` x `PieceType`) and `U64 occupancy[3]` (`WHITE`, `BLACK`, `BOTH`)
  - `U64 hash`, `side_to_move`, `castling_rights` (`WK=1, WQ=2, BK=4, BQ=8`), `en_passant_square`, `halfmove_clock`, `fullmove_number`
  - Incremental classical accumulators: `mg_score[2]`, `eg_score[2]`, `game_phase`
  - Incremental NNUE state: `alignas(64) int16_t nnue_acc[2][256]` and `bool nnue_acc_valid`

### 1.3 Sliding Attacks via Magic Bitboards (`engine_src/movegen.cpp`)
- At startup (`init_sliders()`), compute ray blocker masks (excluding outer edges) and find/load 64-bit magic multipliers per square for rooks and bishops.
- Runtime sliding lookup becomes branchless `O(1)`:
  ```cpp
  U64 occ = pos.occupancy[BOTH] & rook_masks[sq];
  int idx = (occ * rook_magics[sq]) >> (64 - rook_bits[sq]);
  return rook_attacks[sq][idx];
  ```
- Generate pseudo-legal moves, then validate legality during `make_move(pos, move, undo)` by verifying `is_square_attacked(our_king_sq, them, pos)`. If illegal, roll back immediately via `unmake_move`.

### 1.4 Incremental Zobrist Hashing & Central Mutation Helpers (`zobrist.h/.cpp`, `position.cpp`)
- Initialize `piece_keys[2][6][64]`, `castle_keys[16]`, `ep_keys[8]`, `side_key` with a deterministic PRNG (`init_zobrist()`).
- Route every board edit through three inline helpers — `add_piece`, `remove_piece`, `move_piece` — which update **bitboards, Zobrist hash, PeSTO `mg_score`/`eg_score`/`game_phase`, and optional NNUE accumulators** in exact lockstep.
- Save irreversible state (`castling_rights`, `en_passant_square`, `halfmove_clock`, `hash`, `move`, `captured_piece`) in `UndoInfo` on the stack.

### 1.5 Perft Verification Gate (`engine_src/perft.h/.cpp`)
Implement `perftsuite` and verify **all 18/18** node counts before adding search:
- Startpos Depths 1–5 (`20`, `400`, `8902`, `197281`, `4865609`)
- Kiwipete Depths 1–4 (`48`, `2039`, `97862`, `4085603`)
- Silver/Endgame Positions 3, 4, 5 Depths 1–3 (`14/191/2812`, `6/264/9467`, `44/1486/62379`)
- Optionally verify with `-DHASH_CHECK` during Perft that incremental XOR hashing matches full recomputation at every node (then disable `HASH_CHECK` for Release).

---

## Stage 2 — Thread-Safe UCI Protocol Loop (`engine_src/uci.h/.cpp`, `main.cpp`)

A GUI and match runner communicate with the engine over stdin/stdout using UCI.

1. **Initialization (`main.cpp`)**: Call `init_leapers()`, `init_zobrist()`, `init_sliders()`, `init_evaluation()`, `init_nnue()`, `init_tt(64)`, then enter `uci_loop()`.
2. **Thread-Safe Async Search Cancellation**:
   - Run searches in a worker `std::thread search_thread`, guarded by `std::atomic<uint64_t> current_search_id` and `std::atomic<bool> search_running`.
   - When `stop_search(StopReason)` runs (`STOP_USER`, `STOP_OPTION`, `STOP_POSITION`, `STOP_NEW_GO`, `STOP_QUIT`), increment `current_search_id` (unless `STOP_USER`), set `info.stopped = true`, and wait up to `15 ms` for clean thread join; if still exiting, detach a small reaper thread so stdin readline **never deadlocks** during rapid slider drags or GUI scrubs.
   - `search_position()` only prints `bestmove <move>` if `search_id == current_search_id.load()`, preventing stale `bestmove` leaks from aborted searches.
3. **Supported Options & Diagnostic Commands (`uci.cpp`)**:
   - Standard UCI: `Hash` (`1..1024`, default `16`), `MultiPV` (`1..5`), `UseNNUE`, `EvalFile`.
   - Playstyle options: `Style_Calculation`, `Style_Aggression`, `Style_Structure`, `Style_Creativity`, `Style_Defense`, `Style_Prophylaxis`, `Style_Activity`, `Style_Preset` (`Balanced`, `Tal`, `Petrosian`, `Karpov`, `Morphy`, `Kasparov`, `Carlsen`, `Custom`) plus legacy `Nen_*` aliases. Changing any `Style_*` / `Nen_*` option auto-disables NNUE so Classical style evaluation takes effect.
   - Helpers used by scripts & GUI: `eval`, `evalfen <fen>`, `perftsuite`, `d`/`display`, `legalmoves`, `state` (single-line state payload parsed by `gui/server.js`).

---

## Stage 3 — Search Engine (`engine_src/search.h/.cpp`)

Build an aggressive yet tactically sound Negamax / Principal Variation Search (PVS).

### 3.1 2-Bucket Transposition Table (`TTBucket`)
- Allocate power-of-two `TTBucket` array (`hash & tt_mask`), where each bucket holds `TTEntry slots[2]` (`hash`, `score`, `best_move`, `depth`, `flag`, `age`).
- Slot 0 stores the depth/age-preferred entry (replacing when `age` differs, `depth >= s0.depth`, or `flag == TT_EXACT`); Slot 1 serves as an always-replace overflow slot (`if s0 was replaced and non-empty, demote s0 -> s1`).
- Adjust mate scores (`> MATE_SCORE - MAX_PLY`, `MAX_PLY = 128`, `MATE_SCORE = 49000`) relative to root `ply` when storing/probing so mate-in-3 at ply 4 never reads as mate-in-3 at ply 2.
- **Crucial Guard:** Only return an early TT cutoff when `!is_pv`! Cutting off inside PV nodes truncates the Principal Variation line and destabilizes MultiPV/aspiration windows.

### 3.2 Root Loop, MultiPV, and Aspiration Windows (`search_position`)
- Refresh the root NNUE accumulator once (`refresh_accumulator(pos, info.acc_stack[0])`, `info.acc_valid[0] = true`), then run Iterative Deepening for `depth = 1 .. max_depth`.
- Inside each depth, loop `pv = 0 .. multipv - 1` skipping root moves already chosen by earlier PVs.
- Order root moves with `score_move` + PVS search (`full window` on first legal root move, zero-window on subsequent moves with full re-search on fail-high).
- For `pv == 0 && depth >= 4`, narrow to `[prev_score - 50, prev_score + 50]`.
  - **Fail-High Bug Fix:** When a root move beats `asp_beta`, promote that move to index `0` of the root move list, widen `asp_beta`, and **break** out of the current aspiration iteration to re-search cleanly — do *not* continue searching remaining root moves inside the narrower window or let `alpha`/`beta` invert.

### 3.3 Core `negamax` & Pruning Heuristics
- **Time Check**: Every 2,048 nodes (`(info.nodes & 2047) == 0`).
- **Draws & Mate Distance Pruning**: Detect 3-fold / search-path repetition (`is_repetition`) and `halfmove_clock >= 100`; clamp `[alpha, beta]` to `[-MATE_SCORE + ply, MATE_SCORE - ply - 1]`.
- **Check Extension**: Extend `depth + 1` when `in_check`.
- **Quiescence Search + SEE (`depth <= 0`)**: Stand-pat score (`search_eval`), then search captures/promotions sorted by MVV-LVA; skip losing captures (`see(pos, m) < 0`) so tactical horizons stay sharp without explosion.
- **Internal Iterative Reduction (IIR)**: `if (hash_move == 0 && depth >= 4) depth--;`
- **Forward Pruning (non-PV, `!in_check`, `ply > 0`, away from mate)**:
  - **Safe Reverse Futility Pruning (`RFP`)**:
    ```cpp
    int rfp_margin = std::max(0, 160 * depth - (improving ? 40 : 0));
    if (depth <= 3 && static_eval - rfp_margin >= beta) return beta;
    ```
    *Lesson Learned:* Allowing RFP at `depth <= 5` or `6` caused the engine to prune quiet mating preparations (such as letting the opponent play `2. Rh1` / `d8d4` mate-in-9 in a real match). Capping RFP at `depth <= 3` cured the mate-net blind spot.
  - **Razoring (`depth <= 2`)**: If `static_eval + 280 * depth <= alpha`, drop into `quiescence`.
  - **Null Move Pruning (`depth >= 3`, `has_non_pawn_material`, `static_eval >= beta`)**: Reduction `R = 3 + depth / 5 + std::min(2, (static_eval - beta) / 250)`, setting `info.acc_delta[ply + 1].piece = -1` so lazy NNUE skips work across the null turn.
  - **Move-Loop Pruning (`m != hash_move`)**:
    - **Late Move Pruning (LMP, `depth <= 4`)**: Skip quiet non-killer moves once `legal_moves >= 6 + depth * depth * (improving ? 2 : 1)`.
    - **Futility Pruning (`depth <= 4`)**: Skip quiet non-killer moves when `static_eval + 170 * depth + 120 <= alpha`.
    - **SEE Pruning (`depth <= 5`)**: Skip negative-scored captures when `see(pos, m) < -90 * depth`.
  - **LMR**: Reduce late quiet moves (`legal_moves >= 4 && depth >= 3`) using a precomputed logarithmic `LMR_TABLE[depth][legal_moves]` adjusted for PV/improving/check status, re-searching at full depth on fail-high.

### 3.4 Move Ordering (`score_move` + Insertion Sort)
Priority order:
1. Hash move (`100,000`)
2. Winning/equal captures (`MVV_LVA + 50,000` when `victim >= attacker` or `see >= 0`; losing captures demoted to `MVV_LVA - 50,000`)
3. Promotions (`45,000 + (flag & 3)`)
4. Killer moves `killers[ply][0..1]` (`40,000` / `39,000`)
5. Counter-move `counter_moves[prev_side][prev_from][prev_to]` (`38,000`)
6. History heuristic `clamp(history[side][from][to], -30000, 30000)`

Sort with **Insertion Sort** (faster than `std::sort` for 20–45 nearly-sorted moves).

---

## Stage 4 — Classical PeSTO Evaluation & Data-Driven GM Playstyles

### 4.1 Tapered PeSTO + Dynamic Terms (`engine_src/evaluation.h/.cpp`)
- Maintain incremental Middlegame/Endgame Piece-Square Table totals (`mg_score[2]`, `eg_score[2]`) and `game_phase` (`N=1, B=1, R=2, Q=4`, max `24`):
  $$\text{tapered} = \frac{\text{mg} \times \text{phase} + \text{eg} \times (24 - \text{phase})}{24}$$
- Add non-PST chess terms: pawn structure (doubled, isolated, passed pawn bonuses), piece mobility, bishop pair, open/semi-open file rooks, king pawn shield, and enemy king-zone attack pressure.
- **Zero Floats in Search:** When `set_nen_profile()` is called (`0..100` sliders), precompute integer `_1000` fixed-point multipliers and apply `(term * mult_1000) / 1000`.

### 4.2 Empirical Calibration from 5,482 Prime-Era GM Games (`scripts/train_nen_styles.py`)
1. Collect PGNs for 6 iconic Grandmasters in `data/pgn/`:
   - **Morphy** (1857–1859, `159` games) · **Tal** (1957–1961, `312` games) · **Petrosian** (1962–1969, `426` games) · **Karpov** (1974–1985, `678` games) · **Kasparov** (1985–2000, `1,333` games) · **Carlsen** (2013–2021, `2,574` games) — **5,482 games** total (`205,205` GM-perspective plies past opening ply 10).
2. Extract 6 normalized features strictly from each GM's own turns: `material`, `attack`, `pawn`, `imbalance`, `defense`, and `mobility`.
3. Min-max scale each feature across the 6 GMs onto `[25, 95]`:
   $$\text{trait} = \text{round}\left(25 + 70 \times \frac{\text{feat} - \min}{\max - \min}\right)$$
4. Run `.venv/bin/python scripts/train_nen_styles.py` to generate `engine_src/nen_profiles.h` with provenance headers, and enforce exact reproducibility in CI with `--check`.

---

## Stage 5 — NNUE v5 Architecture, Quantization Math, SIMD & Lazy Accumulator

### 5.1 Why Upgrade from `Simple768` (`NNv3`) to `NNv5`
- A flat `768 -> 256 -> 1` linear-output network had two structural ceilings observed in match forensics:
  1. Single-layer `512 -> 1` cannot cleanly combine king danger, pawn shield, and active material interactions (causing 200+ cp errors when a king wandered onto `a4` or stayed uncastled on `e8`).
  2. One `768` table mixes castled flank positions, uncastled center-king middlegames, and rank 3–8 active endgame kings.

### 5.2 NNv5 Feature Set & Dense Head (`nnue_trainer/dataset.py`, `model.py`, `engine_src/nnue.h`)
- **4 King Buckets x Horizontal King Mirroring (`3072` features per perspective)**:
  - Vertically orient squares (`sq` for White, `sq ^ 56` for Black) and horizontally mirror (`^ 7` when own king is on `e..h` files).
  - Assign bucket from oriented king coordinates `(vk_rank, folded_file)`:
    - Bucket `0`: rank 1–2, `a/b/g/h` (Castled flank)
    - Bucket `1`: rank 1–2, `c/f` (Queenside castled / bishop file)
    - Bucket `2`: rank 1–2, `d/e` (Uncastled center)
    - Bucket `3`: ranks `3..8` (`vk_rank >= 2`, Exposed middlegame or active endgame king)
- **Factorized Virtual Shared Input (`nnue_trainer/model.py`)**:
  - During training, compute `_encode(idx) = shared_ft(idx % 768) + bucket_ft(idx) + ft_bias`. Even rare buckets benefit from global piece values learned in `shared_ft`.
  - At export, fold `merged_w = bucket_w + tile(shared_w, (4, 1))` into a single `[3072][256]` lookup table — **zero runtime cost**!
- **Deep Non-Linear Head (`256x2 -> 32 -> 32 -> 1`)**:
  - Perspective accumulators (`acc_us`, `acc_them`) are ClippedReLU `[0, 1]`, squared (`SCReLU`), concatenated (`512` dims), passed through `Dropout(0.06)` (training only), `fc1 (512 -> 32)` + ClippedReLU `[0, 1]`, `fc2 (32 -> 32)` + ClippedReLU `[0, 1]`, and linear `out (32 -> 1)` scaled by `NNUE_OUTPUT_SCALE = 400.0`.

### 5.3 Exact Integer Quantization & ARMv8.2+ NEON SIMD (`engine_src/nnue.cpp`)
- Binary header: `NNUE_MAGIC = 0x35764E4E` (`"NNv5"`), total `1,608,520` bytes (`nnue.bin`):
  - `ft_weights[3072][256]`, `ft_biases[256]`: `int16_t` at `QA = 181` (**why 181?** $181^2 = 32,761 \le 32,767 = \text{INT16\_MAX}$, so squaring fits in `int16_t` without overflow!)
  - SCReLU rescale: `vrshrq_n_s16(vmulq_s16(v, v), 8)` maps `[0, 181^2]` to `[0, 128] = QS`, clamped to `127` for signed `int8_t` SIMD dot-product (`x8[512]`).
  - `fc1_weights`: quantized at `QW = 128` (`fc1_weights_s8_T[32][512]` clamped `[-127, 127]` for `vdotq_s32` SDOT — **16 MACs per instruction!**), shifted right rounded by `7` (`vrshrq_n_s32(sums, 7)`), clamped `[0, 128]`.
  - `fc2_weights`: `int16_t` at `QW = 128`, evaluated via `vmlal_s16` / `vmlal_high_s16`, shifted right rounded by `7`, clamped `[0, 128]`.
  - `output_weights`: `int16_t` at `QOUT = 256`, `output_bias`: `int32_t` at `QS * QOUT = 32768`; final centipawns: `(sum * 400) / 32768`.
- Include a portable scalar `#else` path so non-ARM platforms produce identical outputs.

### 5.4 Lazy Forward-Only Accumulator Stack (`search.h`, `search.cpp`, `nnue.cpp`)
Instead of updating `nnue_acc` eagerly inside every `make_move`, `unmake_move`, and illegal-move check:
1. Store `Accumulator acc_stack[MAX_PLY + 4]`, `NNUEDelta acc_delta[MAX_PLY + 4]`, and `bool acc_valid[MAX_PLY + 4]` inside `SearchInfo`.
2. In `negamax` / `quiescence`, record lightweight `NNUEDelta` (`prepare_nnue_delta` + `finalize_nnue_delta`) without touching vectors until a node actually asks for `search_eval()`.
3. Inside `search_eval()`, walk backwards to the nearest valid ancestor `p`; if `ply - p <= 4` and no ancestor crossed a king bucket/mirror boundary (`get_king_state`), copy forward and call `nnue_apply_delta` (sub/add/move at most 1–3 features); otherwise call `refresh_accumulator`.
4. All TT cutoffs, null-move cutoffs, and failed illegal moves skip NNUE math completely!

---

## Stage 6 — Clean Distillation Training Pipeline (`nnue_trainer/train.py`)

This is where evaluation quality is won or lost.

### 6.1 Data Corpus & Anti-Blunder Rules
1. **GM Games (`load_gm_positions`)**: Sample quiet non-check plies up to ply 140 across `data/pgn/*.pgn` (`max_total=380000`, keeping 70% before ply 24 and 96% after so endgames are richly represented).
2. **Recorded Match Positions (`load_match_positions`)**: Mine `data/matches/*.pgn` plus 1-ply legal alternatives (`65%` sampling rate) so the network directly learns from its own real-game weak spots.
3. **Stockfish Self-Play (`generate_selfplay_positions`)**: Generate 1,800 fast Stockfish `nodes=450` games from randomized 4–7 ply openings (`engine_play`) keeping only non-capture, non-check positions. *Note:* Never inject random uniform blunder moves without search filtering, or training evals corrupt tactical intuition.
4. **Augmentations (`generate_augmented_positions`)**: Legal 1–2 ply deviations, 1–3 piece-drop perturbations (teaches exact piece values anywhere on the board), and synthetic K+R/B/N/Q+P endgames.

### 6.2 Pure Teacher Target (Fixing the `0.50 * SF + PeSTO` Distortion)
Label all positions with Stockfish 19 static `eval` (and PeSTO via `build/engine evalfen` for extreme empty-board checks):
- **Lesson Learned:** Earlier versions multiplied Stockfish eval by `0.50` and blended `35–100%` PeSTO, causing 200–484 cp under-evaluations on exposed kings and Rook endgames.
- **Clean Rule (`compute_hybrid_targets`)**: Use **100% pure Stockfish 19 static centipawns** whenever `|PeSTO| <= 750 cp`; only blend smoothly (`alpha = min(0.60, (|p_cp| - 750) / 350)`) on extreme `>750 cp` material imbalances so king + 2 Rooks vs bare king still scales cleanly above Stockfish's compressed WDL ceiling.

### 6.3 Leak-Free Split, Loss, and Parity Verification
- Group IDs track source games (`gm_groups` + `sp_groups` + `match_groups`). Split `val_frac = 0.06` **at the group level BEFORE horizontal/color-flip `board.mirror()`** so no position or its mirror ever leaks from train to val.
- Blend outcome WDL slightly for real/self-play games (`target_prob = 0.92 * sigmoid(cp / 400) + 0.08 * wdl`).
- Train 22 epochs (`batch_size=2048`, `AdamW` with higher `weight_decay=2e-2` on `bucket_ft.weight` vs `8e-3` on shared/dense weights, `CosineAnnealingLR`, `loss = MSE(sigmoid(z), p_target) + 0.25 * SmoothL1Loss(beta=0.4)(z, z_target)`).
- Clamp weights after every step (`clamp_weights()`), restore best unseen-val checkpoint, export `nnue.bin`, and assert C++ quantized eval matches PyTorch float eval within a few centipawns (`Diff ~0.6–8.2 cp`).

---

## Stage 7 — Node.js Bridge & Lichess-Style Analysis Web GUI (`gui/`)

Design principle: **Zero chess rules in JavaScript.** C++ owns all board legality, FENs, and evaluation.

1. **UCI Process Bridge & State Sync (`gui/server.js`)**:
   - Spawn `./build/engine` once; track canonical `gameStartFen`, `gameMoves[]`, and `viewPly` (supporting moving backward/forward through any ply without losing forward history).
   - Gate bot replies with `pendingEngineMove` and check `gameState.legalMoves.includes(bestMove)` to prevent duplicate moves when users change settings mid-search.
   - Coalesce rapid UI slider edits (`250 ms` debounce) and broadcast `lines_reset` + `info` lines over SSE (`/api/stream`).
2. **REST API Endpoints**:
   - `GET /api/state`, `GET/POST /api/style` (and `/api/nen`), `POST /api/move`, `POST /api/newgame`, `POST /api/undo`, `POST /api/fen`, `POST /api/settings`, `POST /api/cmd`.
   - **Lichess Analysis & Match Archive Endpoints**:
     - `POST /api/goto_ply`: Clamps `ply` (`0..gameMoves.length`), stops search, syncs C++ to that exact prefix via `position`, returns updated `state` + `sanMoves`, and restarts live MultiPV analysis.
     - `GET /api/matches`: Shells out to `.venv/bin/python` + `chess.pgn` to index every game in `data/matches/*.pgn` with headers, SANs, and UCI moves.
     - `POST /api/load_moves`: Loads any archived game (or custom line) onto the board at any target ply.
     - `POST /api/analyze_game`: Runs an isolated background engine session across every ply (`go movetime 20..200`), computes Lichess winning probability `50 + 50 * (2 / (1 + exp(-0.003682 * scoreWhiteCp)) - 1)`, per-move centipawn loss (`cpLoss`), `winPctDrop`, move tags (`best`, `good`, `inaccuracy >= 5%`, `mistake >= 10%`, `blunder >= 20%`), and White/Black ACPL summary.
3. **Browser UI (`gui/index.html`)**:
   - Drag-and-drop & click-to-move 8x8 SVG board, promotion picker, Lichess sigmoid eval bar (filtered to `multipv === 1 && depth >= 6`), MultiPV lines, interactive 6-axis playstyle hexagon radar & sliders, `PESTO / NNUE` switch, move history navigator with blunder/mistake badges + keyboard arrows, and Recorded Matches browser.

---

## Stage 8 — Verification, Forensics & Continuous Improvement Loop

### 8.1 Run the 7-Suite Regression Harness
Run after every code or model change:
```bash
.venv/bin/python scripts/run_all_tests.py
```
1. `scripts/train_nen_styles.py --check` (ensures `data/pgn/*.pgn` and `engine_src/nen_profiles.h` match)
2. `scripts/test_engine.py` (UCI handshake, **18/18 Perft**, 7 tactical mate/capture tests, `movetime`, `stop`, NNUE toggle, 20-ply self-play)
3. `scripts/test_nnue_accuracy.py` (material scaling, Startpos/1.e4 sanity, color symmetry, `build/` relative path fallback)
4. `scripts/test_nen_eval.py` (verifies Aggression/Calculation style slider eval deltas)
5. `scripts/test_uci_nen.py` (UCI option checks & all 14 preset/mode combinations)
6. `scripts/test_game_flow.py` (5x multi-run anti-move-duplication regression)
7. `scripts/test_gui_server.py` (`/api/state`, `/api/style`, `/api/settings`)

### 8.2 Benchmark & Diagnose Losses Before Tuning
Run sequential 1v1 matches (`scripts/match.py`) so engines don't contend for CPU:
```bash
.venv/bin/python scripts/match.py \
  --e1-nnue --e1-name "NNv5-Release" \
  --e2 /opt/homebrew/bin/stockfish --e2-elo 2700 --e2-name "SF19-2700" \
  --movetime 0.2 --games 6 --openings --quiet \
  --pgn data/matches/nnv5_vs_sf2700.pgn
```
Whenever your engine loses or draws a game, inspect the exact turning point before changing heuristics:
1. Run `evalfen <fen>` (NNUE vs Stockfish `eval`) to distinguish **evaluation blind spots** (fix training targets/features) from **search blindness** (inspect `go depth 10` vs shallow pruning like RFP/LMP/NMP).
2. Check compiler optimization flags and NPS first — search bugs or `-O0` builds look superficially like "weak evaluation" until measured directly.
