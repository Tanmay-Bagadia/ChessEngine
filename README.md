# Chess Engine

A C++17 bitboard chess engine featuring a **quantized 4-Bucket Factorized SCReLU NNUE (`NNv5`)** with **ARM NEON SDOT SIMD** and a **lazy forward-only accumulator stack**, **PeSTO classical evaluation with empirically calibrated Grandmaster playstyles**, full **UCI protocol** support with `MultiPV`, and a **Lichess-inspired web analysis workbench**.

---

## Strength & Benchmarks

Evaluated head-to-head in alternating opening-book gauntlets (`0.2s/move` vs Stockfish 19 `UCI_Elo`; `0.3s/move` vs full-strength Leela Chess Zero on Apple Silicon Metal):

| Engine / Opponent | Time Control | Score | W / D / L | Estimated Performance | Match PGN |
|---|---|---:|---|---|---|
| **vs Stockfish 19 (`2500`)** | `0.2s`/move | **6.0 – 0.0** | `+6 =0 -0` | **100%** (6/6 checkmates) | [nnv5_vs_sf2500.pgn](data/matches/nnv5_vs_sf2500.pgn) |
| **vs Stockfish 19 (`2700`)** | `0.2s`/move | **3.5 – 2.5** | `+3 =1 -2` | **~2758 Elo** (`+58`) | [nnv5_release_vs_sf2700.pgn](data/matches/nnv5_release_vs_sf2700.pgn) |
| **vs Stockfish 19 (`2800`)** | `0.2s`/move | **3.5 – 2.5** | `+2 =3 -1` | **~2858 Elo** (`+58`) | [nnv5_vs_sf2800.pgn](data/matches/nnv5_vs_sf2800.pgn) |
| **vs Stockfish 19 (`2900`)** | `0.2s`/move | **1.5 – 4.5** | `+0 =3 -3` | **25.0%** (`-191`, 3 draws) | [nnv5_vs_sf2900.pgn](data/matches/nnv5_vs_sf2900.pgn) |
| **vs Lc0 `0.32.1` (Metal GPU)** | `0.3s`/move | **1.5 – 2.5** | `+1 =1 -2` | **37.5%** (`-89`, 94-ply win) | [nnv5_vs_lc0.pgn](data/matches/nnv5_vs_lc0.pgn) |

- **Release Speed:** **~2.59M NPS** from Startpos (`-O3 -march=native -flto -DNDEBUG`).
- **Perft Correctness:** **18 / 18** standard benchmark positions pass (`Startpos D5 = 4,865,609`, `Kiwipete D4 = 4,085,603`, `Positions 3–5 D1–3`).

---

## Architecture & Features

### Core Engine (`engine_src/`)
- **Bitboards & Magic Bitboards:** 64-bit piece bitboards (`pieces[2][6]`, `occupancy[3]`) with `O(1)` magic lookup tables for sliding pieces (`bishops`, `rooks`, `queens`).
- **Zero-Copy Make/Unmake:** In-place `make_move` / `unmake_move` backed by stack `UndoInfo`, incrementally maintaining Zobrist XOR hashes, tapered PeSTO scores, and game phase across central piece helpers.
- **Search (`search.h/.cpp`):** Negamax + Principal Variation Search (PVS), Iterative Deepening, Aspiration Windows (with root fail-high move promotion), **2-slot `TTBucket`** (`64 MB` default hash, `!is_pv` TT cutoff guard), Quiescence Search + Static Exchange Evaluation (`SEE`), Null Move Pruning, Internal Iterative Reduction (IIR), logarithmic LMR, safe shallow Reverse Futility Pruning (`depth <= 3`), Razoring, Futility Pruning, LMP, Check Extensions, Mate Distance Pruning, and **root `MultiPV 1..5`**.
- **Move Ordering:** Hash move $\to$ MVV-LVA / `SEE >= 0` captures $\to$ Promotions $\to$ 2 Killer moves $\to$ Counter-move heuristic $\to$ History heuristic (Insertion Sort).
- **Thread-Safe UCI (`uci.cpp`):** Atomic `current_search_id` prevents stale `bestmove` leaks; bounded `15 ms` join with detached cleanup keeps slider/GUI interruptions non-blocking.

### Dual Evaluation
1. **NNv5 (`(4 × 768 → 256)×2 → 32 → 32 → 1` Factorized SCReLU):**
   - **4 King Buckets + Horizontal Mirroring (`3,072` features per perspective):** Flank castled (`a/b/g/h`), queenside/bishop file (`c/f`), uncastled center (`d/e`), and exposed/active king (`ranks 3–8`). Virtual shared `768 → 256` weights fold into per-bucket tables at export (`nnue.bin`, `1,608,520 bytes`).
   - **Quantization & SIMD:** Quantized with `QA=181` ($181^2 = 32,761 \le \text{INT16\_MAX}$), `QS=128`, `QW=128`, `QOUT=256`. Vectorized with **ARMv8.2+ NEON `vdotq_s32` (`SDOT`)** on L1 and `vmlal_s16` on L2 (portable scalar fallback on non-ARM targets).
   - **Lazy Forward-Only Accumulator Stack:** `SearchInfo::acc_stack` + compact `NNUEDelta` descriptors skip NNUE vector math on TT cutoffs, null moves, and illegal-move rollbacks.
   - **Training (`nnue_trainer/`):** Trained on **551,329 positions** (`1,042,176` mirrored training vectors, `30,241` leak-free unseen game validation vectors) distilled from pure `1.0x` Stockfish 19 static NNUE `eval` (with a `>750 cp` extreme-material guard), reaching **83.3 cp unseen Val MAE**.
2. **Classical PeSTO + Grandmaster Playstyles (`evaluation.cpp`, `nen_profiles.h`):**
   - Tapered Middlegame/Endgame PeSTO PSTs (`24` phases) + pawn structure, mobility, bishop pair, open/semi-open rooks, and king safety modulated by precomputed fixed-point `_1000` multipliers.

### Empirical Prime-Era GM Profiles (`5,482` Games)
Configurable live via sliders, presets, or UCI (`Style_Calculation`, `Style_Aggression`, `Style_Structure`, `Style_Creativity`, `Style_Defense`, `Style_Activity`, `Style_Preset`). Presets are empirically calibrated by [`scripts/train_nen_styles.py`](scripts/train_nen_styles.py) across **5,482 classical prime-era games** (`205,205` GM-perspective plies after ply 10) and enforced in CI via `--check`:

| Grandmaster | Prime Era | Games | Calc | Aggr | Struct | Creat | Def | Act |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Morphy** | 1857–1859 | 159 | 95% | 95% | 25% | 95% | 25% | 87% |
| **Tal** | 1957–1961 | 312 | 56% | 57% | 42% | 75% | 56% | 87% |
| **Petrosian** | 1962–1969 | 426 | 25% | 25% | 95% | 25% | 91% | 25% |
| **Karpov** | 1974–1985 | 678 | 30% | 34% | 85% | 51% | 95% | 60% |
| **Kasparov** | 1985–2000 | 1,333 | 47% | 48% | 66% | 65% | 76% | 58% |
| **Carlsen** | 2013–2021 | 2,574 | 52% | 48% | 42% | 62% | 69% | 95% |
| **Balanced** | — | — | 50% | 50% | 50% | 50% | 50% | 50% |

### Web Workbench (`gui/`)
- Swiss-editorial `100vh` 3-column analysis UI served by zero-dependency Node.js + Server-Sent Events (SSE), with 100% native C++ move legality (`zero` JS chess rules).
- **Interactive Board:** Viewport-scaling `8x8` board, flush Lichess sigmoid eval bar, top/bottom player plates with captured material badges, HTML5 drag-and-drop & click-to-move, promotion modal, best/alt PV SVG arrows, and custom FEN loader.
- **Lichess-Style Analysis & Match Archive:** Seamless backward/forward ply navigation (`/api/goto_ply`), clickable Advantage Sparkline, full-game `Analyze full game` grading (`/api/analyze_game` returning White/Black ACPL & `?!`/`?`/`??` classifications), `MultiPV 1–3`, 6-axis GM playstyle radar, and filterable recorded match browser (`/api/matches`, `/api/load_moves`).

---

## Quick Start

### Prerequisites
- C++17 compiler (Clang / GCC / MSVC) & CMake 3.16+
- Node.js 18+ (for the Web GUI)
- Python 3.9+ (for testing, training pipelines, match PGN parsing, and 1v1 matches)

### 1. Build the C++ Engine (Release)
```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j
```
The compiled binary is written to `build/engine`.

### 2. Run the Web GUI
```bash
node gui/server.js
```
Open **http://localhost:3000** in your browser.

---

## UCI Protocol & Custom Commands

Standard UCI commands (`uci`, `isready`, `ucinewgame`, `position`, `go`, `stop`, `quit`, `setoption`) plus diagnostic helpers:

```text
setoption name Hash value 64
setoption name MultiPV value 3
setoption name UseNNUE value true
setoption name Style_Preset value Tal
setoption name Style_Aggression value 85
setoption name Style_Defense value 70

d / display              # Print ASCII board & FEN
eval                     # Static evaluation from side-to-move perspective
evalfen <fen>            # Fast single-line static evaluation of a FEN
bench [depth]            # 8-position NPS benchmark
perftsuite [max_depth]   # Run built-in perft verification suite
go perft <depth>         # Perft divide
legalmoves / state       # Legal move list / structured GUI state
```

---

## Testing, Training & Engine Matches

### Setup Python Environment
```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

### Run Full Verification Suite (7 Suites)
```bash
.venv/bin/python scripts/run_all_tests.py
```
Covers: playstyle provenance CI gate (`--check`), 18/18 perft benchmarks & tactics, NNUE accuracy & color symmetry, playstyle eval deltas, UCI option advertising, 5x game-flow anti-duplication regression, and GUI REST/SSE endpoints.

### Re-Train Playstyle Profiles or NNv5 Weights
```bash
# Re-derive engine_src/nen_profiles.h from data/pgn/*.pgn
.venv/bin/python scripts/train_nen_styles.py
.venv/bin/python scripts/train_nen_styles.py --check

# Re-train NNv5 (requires PyTorch + Stockfish 19 for static eval & self-play)
.venv/bin/pip install torch numpy
.venv/bin/python nnue_trainer/train.py
```

### Run 1v1 Matches Against Stockfish or Lc0
```bash
# Benchmark NNv5 against Stockfish at 2800 Elo
.venv/bin/python scripts/match.py \
  --e1-nnue --e1-name "NNv5-Release" \
  --e2 /opt/homebrew/bin/stockfish --e2-elo 2800 \
  --movetime 0.2 --games 6 --openings --pgn data/matches/nnv5_vs_sf2800.pgn

# Benchmark against Lc0 on Metal
.venv/bin/python scripts/match.py \
  --e1-nnue --e1-name "NNv5-Release" \
  --e2 /opt/homebrew/bin/lc0 \
  --e2-opt "WeightsFile=/opt/homebrew/Cellar/lc0/0.32.1/libexec/42850.pb.gz" \
  --movetime 0.3 --games 4 --openings --pgn data/matches/nnv5_vs_lc0.pgn
```

---

## Project Structure

```text
ChessEngine/
├── CMakeLists.txt              # C++17 CMake Release/LTO build configuration
├── README.md                   # Project overview & quick start
├── FROM_SCRATCH_GUIDE.md       # Step-by-step build guide from empty directory
├── requirements.txt            # Python dependencies
├── nnue.bin                    # Quantized NNv5 (4-bucket SCReLU) weights
├── engine_src/                 # Native C++17 chess engine
│   ├── main.cpp                # Entry point & subsystem initialization (64MB TT)
│   ├── bitboard.h / .cpp       # 64-bit bitboards & bit manipulation
│   ├── position.h / .cpp       # Board state, FEN, zero-copy make/unmake
│   ├── movegen.h / .cpp        # Magic bitboards, move generation, SEE
│   ├── evaluation.h / .cpp     # Tapered PeSTO + dynamic playstyle evaluation
│   ├── nen_profiles.h          # Data-derived prime-era GM profiles (5,482 games)
│   ├── nnue.h / .cpp           # 4-bucket ARM NEON SDOT NNv5 inference & delta apply
│   ├── search.h / .cpp         # PVS, 2-slot TTBucket, lazy NNUE stack, MultiPV, pruning
│   ├── zobrist.h / .cpp        # Incremental Zobrist position hashing
│   ├── perft.h / .cpp          # Perft & divide verification harness
│   └── uci.h / .cpp            # Thread-safe UCI protocol loop
├── gui/                        # Local Web Analysis Workbench
│   ├── index.html              # Swiss-editorial 3-column UI, eval bar, radar & review
│   ├── server.js               # Node.js UCI-to-REST/SSE bridge & ACPL game analyzer
│   ├── package.json            # Node metadata
│   └── pieces/                 # Local SVG chess piece assets
├── nnue_trainer/               # PyTorch NNv5 distillation & export pipeline
│   ├── model.py                # Factorized 4-bucket SCReLU model & NNv5 exporter
│   ├── dataset.py              # King-bucketed horizontal-mirrored feature extractor
│   └── train.py                # Stockfish 19 distillation & leak-free trainer
├── data/
│   ├── pgn/                    # Prime-era classical GM PGN datasets (5,482 games)
│   └── matches/                # Recorded engine match PGNs (vs Stockfish, Lc0, Maia, PeSTO)
└── scripts/                    # Test suites, training CLI, and 1v1 match runner
    ├── run_all_tests.py        # Master CI test runner (7 suites)
    ├── engine_path.py          # Central binary path resolver
    ├── match.py                # 1v1 UCI match & Elo benchmark runner
    ├── train_nen_styles.py     # Playstyle feature extractor & header generator
    ├── test_engine.py          # 18/18 perft, tactics, movetime & self-play
    ├── test_nnue_accuracy.py   # NNUE scaling, symmetry & path loading tests
    ├── test_nen_eval.py        # Playstyle behavioral eval delta assertions
    ├── test_uci_nen.py         # UCI protocol & preset option tests
    ├── test_game_flow.py       # 5x anti-duplication game flow regression
    └── test_gui_server.py      # REST & SSE endpoint verification
```

---

## License

MIT License — open source and free to use, modify, and distribute.
