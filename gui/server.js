const http = require('http');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ENGINE_PATH = path.resolve(__dirname, '..', 'build', 'engine');

let engineProcess = null;
let sseClients = [];
let engineOutputLog = [];

let gameStartFen = 'startpos';
let gameMoves = [];
let viewPly = null; // null means synced to gameMoves.length (live tail)
let gameState = {
    fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    side: 'w',
    check: false,
    mate: false,
    stalemate: false,
    halfmove: 0,
    fullmove: 1,
    legalMoves: []
};

let playSettings = {
    playAgainstEngine: true,
    playerColor: 'w',
    thinkTime: 500
};

let pendingEngineMove = false;
let pendingStyleUpdates = null;
let styleDebounceTimer = null;

const defaultOptions = {
    useNNUE: false,
    multiPV: 3,
    hash: 16
};

let styleProfile = {
    calculation: 50,
    aggression: 50,
    structure: 50,
    creativity: 50,
    defense: 50,
    prophylaxis: 50,
    activity: 50,
    enhancement: 50,
    transmutation: 50,
    conjuration: 50,
    specialization: 50,
    manipulation: 50,
    emission: 50
};
let currentPreset = 'Balanced';

const PRESETS = {
    'Tal':       { calculation: 56, aggression: 57, structure: 42, creativity: 75, defense: 56, prophylaxis: 56, activity: 87 },
    'Petrosian': { calculation: 25, aggression: 25, structure: 95, creativity: 25, defense: 91, prophylaxis: 91, activity: 25 },
    'Karpov':    { calculation: 30, aggression: 34, structure: 85, creativity: 51, defense: 95, prophylaxis: 95, activity: 60 },
    'Morphy':    { calculation: 95, aggression: 95, structure: 25, creativity: 95, defense: 25, prophylaxis: 25, activity: 87 },
    'Kasparov':  { calculation: 47, aggression: 48, structure: 66, creativity: 65, defense: 76, prophylaxis: 76, activity: 58 },
    'Carlsen':   { calculation: 52, aggression: 48, structure: 42, creativity: 62, defense: 69, prophylaxis: 69, activity: 95 },
    'Balanced':  { calculation: 50, aggression: 50, structure: 50, creativity: 50, defense: 50, prophylaxis: 50, activity: 50 }
};

let engineStatus = {
    connected: false,
    searching: false,
    lastBestMove: null,
    multipvLines: {},
    options: {
        hash: 16,
        useNNUE: false,
        multipv: 3
    }
};

let stateResolvers = [];

function waitForState(timeoutMs = 1500) {
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            const idx = stateResolvers.indexOf(resolve);
            if (idx !== -1) stateResolvers.splice(idx, 1);
            resolve(gameState);
        }, timeoutMs);

        stateResolvers.push((st) => {
            clearTimeout(timer);
            resolve(st);
        });
    });
}

function broadcastSSE(data) {
    const msg = `data: ${JSON.stringify(data)}\n\n`;
    sseClients.forEach(res => {
        try {
            res.write(msg);
        } catch (e) {
            // client disconnected
        }
    });
}

function startEngine() {
    if (!fs.existsSync(ENGINE_PATH)) {
        console.error(`[Engine] Executable not found at ${ENGINE_PATH}. Run 'cmake --build build' first.`);
        return;
    }

    console.log(`[Engine] Spawning engine at ${ENGINE_PATH}...`);
    engineProcess = spawn(ENGINE_PATH, [], {
        cwd: path.resolve(__dirname, '..')
    });

    engineStatus.connected = true;

    let lineBuffer = '';
    engineProcess.stdout.on('data', (data) => {
        lineBuffer += data.toString();
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop(); // save incomplete line

        for (const line of lines) {
            if (!line.trim()) continue;
            engineOutputLog.push(line);
            if (engineOutputLog.length > 500) engineOutputLog.shift();
            parseUciLine(line);
        }
    });

    engineProcess.stderr.on('data', (data) => {
        console.error(`[Engine Error] ${data.toString()}`);
    });

    engineProcess.on('close', (code) => {
        console.log(`[Engine] Process exited with code ${code}`);
        engineStatus.connected = false;
        engineStatus.searching = false;
        broadcastSSE({ type: 'engine_exit', code });
    });

    sendUciCommand('uci');
    sendUciCommand(`setoption name UseNNUE value ${defaultOptions.useNNUE}`);
    sendUciCommand(`setoption name MultiPV value ${defaultOptions.multiPV}`);
    sendUciCommand(`setoption name Hash value ${defaultOptions.hash}`);
    sendUciCommand('isready');
    sendUciCommand('ucinewgame');
    syncEnginePosition();
}

function sendUciCommand(cmd) {
    if (!engineProcess || !engineProcess.stdin.writable) {
        console.error(`[Engine] Cannot send '${cmd}': engine process not ready`);
        return;
    }
    engineProcess.stdin.write(cmd + '\n');
}

function getEffectiveViewPly() {
    if (viewPly === null) return gameMoves.length;
    return Math.max(0, Math.min(viewPly, gameMoves.length));
}

function effectiveMoves() {
    return viewPly === null ? gameMoves : gameMoves.slice(0, getEffectiveViewPly());
}

const STARTPOS_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function parseFenState(fenStr) {
    const fen = (!fenStr || fenStr === 'startpos') ? STARTPOS_FEN : fenStr.trim();
    const parts = fen.split(/\s+/);
    const placement = parts[0] || STARTPOS_FEN.split(' ')[0];
    const turn = parts[1] === 'b' ? 'b' : 'w';
    const castlingStr = parts[2] || '-';
    const epStr = parts[3] || '-';

    const board = new Array(64).fill(null);
    const ranks = placement.split('/');
    for (let r = 0; r < 8 && r < ranks.length; r++) {
        let c = 0;
        for (const ch of ranks[r]) {
            if (ch >= '1' && ch <= '8') {
                c += parseInt(ch, 10);
            } else if (c < 8) {
                board[r * 8 + c] = ch;
                c++;
            }
        }
    }

    const castling = {
        K: castlingStr.includes('K'),
        Q: castlingStr.includes('Q'),
        k: castlingStr.includes('k'),
        q: castlingStr.includes('q')
    };

    let ep = null;
    if (epStr.length === 2 && epStr[0] >= 'a' && epStr[0] <= 'h' && epStr[1] >= '1' && epStr[1] <= '8') {
        ep = {
            row: 8 - parseInt(epStr[1], 10),
            col: epStr.charCodeAt(0) - 97
        };
    }

    return { board, turn, castling, ep };
}

function pieceColor(ch) {
    if (!ch) return null;
    return ch >= 'A' && ch <= 'Z' ? 'w' : 'b';
}

function isSquareAttacked(board, row, col, byColor) {
    const isWhite = byColor === 'w';

    // Pawns
    const pawnDir = isWhite ? 1 : -1;
    const pawnChar = isWhite ? 'P' : 'p';
    const pr = row + pawnDir;
    if (pr >= 0 && pr < 8) {
        if (col - 1 >= 0 && board[pr * 8 + (col - 1)] === pawnChar) return true;
        if (col + 1 < 8 && board[pr * 8 + (col + 1)] === pawnChar) return true;
    }

    // Knights
    const knightChar = isWhite ? 'N' : 'n';
    const knightOffsets = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
    for (const [dr, dc] of knightOffsets) {
        const nr = row + dr;
        const nc = col + dc;
        if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && board[nr * 8 + nc] === knightChar) {
            return true;
        }
    }

    // Kings
    const kingChar = isWhite ? 'K' : 'k';
    for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
            if (dr === 0 && dc === 0) continue;
            const nr = row + dr;
            const nc = col + dc;
            if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && board[nr * 8 + nc] === kingChar) {
                return true;
            }
        }
    }

    // Bishops / Queens (diagonals)
    const bishopChar = isWhite ? 'B' : 'b';
    const queenChar = isWhite ? 'Q' : 'q';
    const diagDirs = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
    for (const [dr, dc] of diagDirs) {
        let nr = row + dr;
        let nc = col + dc;
        while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
            const p = board[nr * 8 + nc];
            if (p) {
                if (p === bishopChar || p === queenChar) return true;
                break;
            }
            nr += dr;
            nc += dc;
        }
    }

    // Rooks / Queens (orthogonals)
    const rookChar = isWhite ? 'R' : 'r';
    const orthoDirs = [[-1, 0], [1, 0], [0, -1], [0, 1]];
    for (const [dr, dc] of orthoDirs) {
        let nr = row + dr;
        let nc = col + dc;
        while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
            const p = board[nr * 8 + nc];
            if (p) {
                if (p === rookChar || p === queenChar) return true;
                break;
            }
            nr += dr;
            nc += dc;
        }
    }

    return false;
}

function findKing(board, color) {
    const k = color === 'w' ? 'K' : 'k';
    for (let i = 0; i < 64; i++) {
        if (board[i] === k) {
            return { row: (i / 8) | 0, col: i % 8 };
        }
    }
    return null;
}

function applyMoveState(state, move) {
    const board = state.board.slice();
    const castling = { ...state.castling };
    const fromIdx = move.fromRow * 8 + move.fromCol;
    const toIdx = move.toRow * 8 + move.toCol;
    const piece = board[fromIdx];
    const upper = piece.toUpperCase();
    const color = state.turn;
    const enemy = color === 'w' ? 'b' : 'w';

    // Capture detection before mutating
    const isEpCapture = upper === 'P' && move.fromCol !== move.toCol && board[toIdx] === null;
    const captured = board[toIdx];

    board[fromIdx] = null;
    if (isEpCapture) {
        board[move.fromRow * 8 + move.toCol] = null;
    }

    if (move.promo) {
        board[toIdx] = color === 'w' ? move.promo.toUpperCase() : move.promo.toLowerCase();
    } else {
        board[toIdx] = piece;
    }

    // Castling rook move
    if (upper === 'K' && Math.abs(move.toCol - move.fromCol) === 2) {
        if (move.toCol === 6) {
            board[move.fromRow * 8 + 5] = board[move.fromRow * 8 + 7];
            board[move.fromRow * 8 + 7] = null;
        } else if (move.toCol === 2) {
            board[move.fromRow * 8 + 3] = board[move.fromRow * 8 + 0];
            board[move.fromRow * 8 + 0] = null;
        }
    }

    // Update castling rights
    if (upper === 'K') {
        if (color === 'w') { castling.K = false; castling.Q = false; }
        else { castling.k = false; castling.q = false; }
    } else if (upper === 'R') {
        if (move.fromRow === 7 && move.fromCol === 7) castling.K = false;
        else if (move.fromRow === 7 && move.fromCol === 0) castling.Q = false;
        else if (move.fromRow === 0 && move.fromCol === 7) castling.k = false;
        else if (move.fromRow === 0 && move.fromCol === 0) castling.q = false;
    }
    if (captured && captured.toUpperCase() === 'R') {
        if (move.toRow === 7 && move.toCol === 7) castling.K = false;
        else if (move.toRow === 7 && move.toCol === 0) castling.Q = false;
        else if (move.toRow === 0 && move.toCol === 7) castling.k = false;
        else if (move.toRow === 0 && move.toCol === 0) castling.q = false;
    }

    // Update en passant square
    let ep = null;
    if (upper === 'P' && Math.abs(move.toRow - move.fromRow) === 2) {
        ep = { row: (move.fromRow + move.toRow) / 2, col: move.fromCol };
    }

    return { board, turn: enemy, castling, ep };
}

function generateLegalMoves(state) {
    const { board, turn, castling, ep } = state;
    const enemy = turn === 'w' ? 'b' : 'w';
    const pseudo = [];

    const pushSlider = (r, c, piece, dirs) => {
        for (const [dr, dc] of dirs) {
            let nr = r + dr;
            let nc = c + dc;
            while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
                const target = board[nr * 8 + nc];
                if (!target) {
                    pseudo.push({ fromRow: r, fromCol: c, toRow: nr, toCol: nc, piece });
                } else {
                    if (pieceColor(target) === enemy) {
                        pseudo.push({ fromRow: r, fromCol: c, toRow: nr, toCol: nc, piece });
                    }
                    break;
                }
                nr += dr;
                nc += dc;
            }
        }
    };

    for (let idx = 0; idx < 64; idx++) {
        const piece = board[idx];
        if (!piece || pieceColor(piece) !== turn) continue;
        const r = (idx / 8) | 0;
        const c = idx % 8;
        const upper = piece.toUpperCase();

        if (upper === 'P') {
            const dir = turn === 'w' ? -1 : 1;
            const startRow = turn === 'w' ? 6 : 1;
            const promoRow = turn === 'w' ? 0 : 7;
            const nr = r + dir;
            if (nr >= 0 && nr < 8) {
                if (!board[nr * 8 + c]) {
                    if (nr === promoRow) {
                        for (const promo of ['q', 'r', 'b', 'n']) {
                            pseudo.push({ fromRow: r, fromCol: c, toRow: nr, toCol: c, piece, promo });
                        }
                    } else {
                        pseudo.push({ fromRow: r, fromCol: c, toRow: nr, toCol: c, piece });
                        const nr2 = r + dir * 2;
                        if (r === startRow && !board[nr2 * 8 + c]) {
                            pseudo.push({ fromRow: r, fromCol: c, toRow: nr2, toCol: c, piece });
                        }
                    }
                }
                for (const dc of [-1, 1]) {
                    const nc = c + dc;
                    if (nc < 0 || nc >= 8) continue;
                    const target = board[nr * 8 + nc];
                    const isEp = ep && ep.row === nr && ep.col === nc;
                    if ((target && pieceColor(target) === enemy) || isEp) {
                        if (nr === promoRow) {
                            for (const promo of ['q', 'r', 'b', 'n']) {
                                pseudo.push({ fromRow: r, fromCol: c, toRow: nr, toCol: nc, piece, promo });
                            }
                        } else {
                            pseudo.push({ fromRow: r, fromCol: c, toRow: nr, toCol: nc, piece });
                        }
                    }
                }
            }
        } else if (upper === 'N') {
            const offsets = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
            for (const [dr, dc] of offsets) {
                const nr = r + dr;
                const nc = c + dc;
                if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
                    const target = board[nr * 8 + nc];
                    if (!target || pieceColor(target) === enemy) {
                        pseudo.push({ fromRow: r, fromCol: c, toRow: nr, toCol: nc, piece });
                    }
                }
            }
        } else if (upper === 'B') {
            pushSlider(r, c, piece, [[-1, -1], [-1, 1], [1, -1], [1, 1]]);
        } else if (upper === 'R') {
            pushSlider(r, c, piece, [[-1, 0], [1, 0], [0, -1], [0, 1]]);
        } else if (upper === 'Q') {
            pushSlider(r, c, piece, [[-1, -1], [-1, 1], [1, -1], [1, 1], [-1, 0], [1, 0], [0, -1], [0, 1]]);
        } else if (upper === 'K') {
            for (let dr = -1; dr <= 1; dr++) {
                for (let dc = -1; dc <= 1; dc++) {
                    if (dr === 0 && dc === 0) continue;
                    const nr = r + dr;
                    const nc = c + dc;
                    if (nr >= 0 && nr < 8 && nc >= 0 && nc < 8) {
                        const target = board[nr * 8 + nc];
                        if (!target || pieceColor(target) === enemy) {
                            pseudo.push({ fromRow: r, fromCol: c, toRow: nr, toCol: nc, piece });
                        }
                    }
                }
            }
            // Castling
            const homeRow = turn === 'w' ? 7 : 0;
            if (r === homeRow && c === 4 && !isSquareAttacked(board, homeRow, 4, enemy)) {
                const canKingSide = turn === 'w' ? castling.K : castling.k;
                const canQueenSide = turn === 'w' ? castling.Q : castling.q;
                if (canKingSide && !board[homeRow * 8 + 5] && !board[homeRow * 8 + 6] &&
                    !isSquareAttacked(board, homeRow, 5, enemy) &&
                    !isSquareAttacked(board, homeRow, 6, enemy)) {
                    pseudo.push({ fromRow: homeRow, fromCol: 4, toRow: homeRow, toCol: 6, piece });
                }
                if (canQueenSide && !board[homeRow * 8 + 3] && !board[homeRow * 8 + 2] && !board[homeRow * 8 + 1] &&
                    !isSquareAttacked(board, homeRow, 3, enemy) &&
                    !isSquareAttacked(board, homeRow, 2, enemy)) {
                    pseudo.push({ fromRow: homeRow, fromCol: 4, toRow: homeRow, toCol: 2, piece });
                }
            }
        }
    }

    const legal = [];
    for (const m of pseudo) {
        const next = applyMoveState(state, m);
        const king = findKing(next.board, turn);
        if (king && !isSquareAttacked(next.board, king.row, king.col, enemy)) {
            legal.push(m);
        }
    }
    return legal;
}

/**
 * Converts a list of UCI moves from `startFen` into Standard Algebraic Notation (SAN).
 * Pure JS, zero subprocess overhead.
 */
function computeSanMoves(startFen, uciMoves) {
    if (!Array.isArray(uciMoves) || uciMoves.length === 0) return [];
    let state = parseFenState(startFen);
    const out = [];

    for (const uci of uciMoves) {
        if (!uci || typeof uci !== 'string' || uci.length < 4) {
            out.push(uci || '');
            continue;
        }
        const fromCol = uci.charCodeAt(0) - 97;
        const fromRow = 8 - parseInt(uci[1], 10);
        const toCol = uci.charCodeAt(2) - 97;
        const toRow = 8 - parseInt(uci[3], 10);
        const promo = uci.length >= 5 ? uci[4].toLowerCase() : undefined;

        const legalMoves = generateLegalMoves(state);
        const matched = legalMoves.find(m =>
            m.fromRow === fromRow &&
            m.fromCol === fromCol &&
            m.toRow === toRow &&
            m.toCol === toCol &&
            (m.promo || undefined) === promo
        );

        if (!matched) {
            out.push(uci);
            continue;
        }

        const upper = matched.piece.toUpperCase();
        const toSq = uci.slice(2, 4);
        const target = state.board[toRow * 8 + toCol];
        const isCapture = target !== null || (upper === 'P' && fromCol !== toCol);

        let san = '';
        if (upper === 'K' && Math.abs(toCol - fromCol) === 2) {
            san = toCol > fromCol ? 'O-O' : 'O-O-O';
        } else if (upper === 'P') {
            if (isCapture) {
                san = String.fromCharCode(97 + fromCol) + 'x' + toSq;
            } else {
                san = toSq;
            }
            if (promo) {
                san += '=' + promo.toUpperCase();
            }
        } else {
            san = upper;
            const others = legalMoves.filter(m =>
                m.piece === matched.piece &&
                m.toRow === toRow &&
                m.toCol === toCol &&
                (m.fromRow !== fromRow || m.fromCol !== fromCol)
            );
            if (others.length > 0) {
                const sameFile = others.some(m => m.fromCol === fromCol);
                const sameRank = others.some(m => m.fromRow === fromRow);
                if (!sameFile) {
                    san += String.fromCharCode(97 + fromCol);
                } else if (!sameRank) {
                    san += String(8 - fromRow);
                } else {
                    san += String.fromCharCode(97 + fromCol) + String(8 - fromRow);
                }
            }
            if (isCapture) san += 'x';
            san += toSq;
        }

        state = applyMoveState(state, matched);
        const oppKing = findKing(state.board, state.turn);
        const oppAttacker = state.turn === 'w' ? 'b' : 'w';
        if (oppKing && isSquareAttacked(state.board, oppKing.row, oppKing.col, oppAttacker)) {
            const oppLegal = generateLegalMoves(state);
            san += oppLegal.length === 0 ? '#' : '+';
        }

        out.push(san);
    }

    return out;
}

function getSanMoves() {
    return computeSanMoves(gameStartFen, gameMoves);
}

function syncEnginePosition() {
    let cmd = 'position ';
    if (gameStartFen === 'startpos') {
        cmd += 'startpos';
    } else {
        cmd += `fen ${gameStartFen}`;
    }

    const movesToSync = effectiveMoves();
    if (movesToSync.length > 0) {
        cmd += ' moves ' + movesToSync.join(' ');
    }

    sendUciCommand(cmd);
    sendUciCommand('state');
}

function parseUciLine(line) {
    if (line.startsWith('id name ')) {
        engineStatus.name = line.substring(8);
        broadcastSSE({ type: 'engine_info', name: engineStatus.name });
    }
    else if (line === 'readyok') {
        broadcastSSE({ type: 'ready' });
    }
    else if (line.startsWith('state ')) {
        parseStateLine(line);
    }
    else if (line.startsWith('info string Style options active, NNUE disabled')) {
        defaultOptions.useNNUE = false;
        broadcastSSE({ type: 'options', defaultOptions });
    }
    else if (line.startsWith('info ')) {
        engineStatus.searching = true;
        const infoObj = parseInfoLine(line);
        if (infoObj.multipv !== undefined) {
            engineStatus.multipvLines[infoObj.multipv] = infoObj;
        }
        broadcastSSE({ type: 'info', info: infoObj });
    }
    else if (line.startsWith('bestmove ')) {
        engineStatus.searching = false;
        const parts = line.split(' ');
        const bestMove = parts[1];
        engineStatus.lastBestMove = bestMove;
        broadcastSSE({ type: 'bestmove', move: bestMove, raw: line });

        // If playing against engine and it was engine's turn to play (only on live tail):
        if (pendingEngineMove) {
            pendingEngineMove = false;
            const atLiveTail = viewPly === null || viewPly === gameMoves.length;
            if (atLiveTail && playSettings.playAgainstEngine && bestMove && bestMove !== '(none)' && gameState.side !== playSettings.playerColor) {
                if (!gameState.mate && !gameState.stalemate) {
                    if (gameState.legalMoves && gameState.legalMoves.includes(bestMove)) {
                        gameMoves.push(bestMove);
                        viewPly = null;
                        const waitPromise = waitForState();
                        syncEnginePosition();
                        waitPromise.then((newState) => {
                            if (!newState.mate && !newState.stalemate) {
                                setTimeout(() => triggerLiveAnalysis(), 50);
                            }
                        });
                    } else {
                        console.warn(`[Engine] Illegal or stale move '${bestMove}' dropped; re-syncing position`);
                        syncEnginePosition();
                    }
                }
            }
        }
    }
}

function parseStateLine(line) {
    // Format: state fen <fen 6 tokens> side <w|b> check <0|1> mate <0|1> stalemate <0|1> halfmove <N> fullmove <N> legalmoves <m1> ...
    const tokens = line.split(' ');
    const fenTokens = tokens.slice(2, 8);
    const fen = fenTokens.join(' ');

    let side = 'w';
    let check = false;
    let mate = false;
    let stalemate = false;
    let halfmove = 0;
    let fullmove = 1;
    let legalMoves = [];

    let idx = 8;
    while (idx < tokens.length) {
        const tok = tokens[idx];
        if (tok === 'side' && idx + 1 < tokens.length) side = tokens[++idx];
        else if (tok === 'check' && idx + 1 < tokens.length) check = tokens[++idx] === '1';
        else if (tok === 'mate' && idx + 1 < tokens.length) mate = tokens[++idx] === '1';
        else if (tok === 'stalemate' && idx + 1 < tokens.length) stalemate = tokens[++idx] === '1';
        else if (tok === 'halfmove' && idx + 1 < tokens.length) halfmove = parseInt(tokens[++idx], 10);
        else if (tok === 'fullmove' && idx + 1 < tokens.length) fullmove = parseInt(tokens[++idx], 10);
        else if (tok === 'legalmoves') {
            legalMoves = tokens.slice(idx + 1).filter(m => m.length >= 4);
            break;
        }
        idx++;
    }

    gameState = {
        fen,
        side,
        check,
        mate,
        stalemate,
        halfmove,
        fullmove,
        legalMoves
    };

    const payload = {
        type: 'state',
        state: gameState,
        moves: gameMoves,
        sanMoves: getSanMoves(),
        viewPly: getEffectiveViewPly(),
        playSettings
    };
    broadcastSSE(payload);

    const resolvers = stateResolvers.splice(0);
    resolvers.forEach(cb => cb(gameState));
}

function parseInfoLine(line) {
    const tokens = line.split(' ');
    const res = { raw: line };

    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === 'depth' && i + 1 < tokens.length) res.depth = parseInt(tokens[++i], 10);
        else if (t === 'multipv' && i + 1 < tokens.length) res.multipv = parseInt(tokens[++i], 10);
        else if (t === 'nodes' && i + 1 < tokens.length) res.nodes = parseInt(tokens[++i], 10);
        else if (t === 'nps' && i + 1 < tokens.length) res.nps = parseInt(tokens[++i], 10);
        else if (t === 'time' && i + 1 < tokens.length) res.time = parseInt(tokens[++i], 10);
        else if (t === 'score' && i + 2 < tokens.length) {
            res.scoreType = tokens[++i]; // 'cp' or 'mate'
            let scoreVal = parseInt(tokens[++i], 10);
            res.rawScore = scoreVal;
            // Normalize to White's perspective if searching on Black's turn
            if (gameState.side === 'b') {
                scoreVal = -scoreVal;
            }
            res.score = scoreVal;
        }
        else if (t === 'pv') {
            res.pv = tokens.slice(i + 1).join(' ');
            break;
        }
    }
    return res;
}

function triggerEngineThink() {
    if (gameState.mate || gameState.stalemate) return;
    pendingEngineMove = true;
    engineStatus.multipvLines = {};
    broadcastSSE({ type: 'lines_reset' });
    sendUciCommand(`go movetime ${playSettings.thinkTime || 500}`);
}

function triggerLiveAnalysis() {
    if (gameState.mate || gameState.stalemate) return;
    pendingEngineMove = false;
    engineStatus.multipvLines = {};
    broadcastSSE({ type: 'lines_reset' });
    sendUciCommand('go depth 10');
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch (e) {
                reject(e);
            }
        });
        req.on('error', reject);
    });
}

function computeWinPctWhite(scoreWhiteCp) {
    const winPct = 50 + 50 * (2 / (1 + Math.exp(-0.003682 * scoreWhiteCp)) - 1);
    return Math.max(2, Math.min(98, Number(winPct.toFixed(2))));
}

function parseAnalysisInfoLine(line, sideToMove) {
    const tokens = line.split(' ');
    let scoreType = null;
    let scoreVal = null;
    let pv = '';
    for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === 'score' && i + 2 < tokens.length) {
            scoreType = tokens[++i];
            scoreVal = parseInt(tokens[++i], 10);
        } else if (t === 'pv') {
            pv = tokens.slice(i + 1).join(' ');
            break;
        }
    }
    if (scoreType === null || Number.isNaN(scoreVal)) return null;
    if (sideToMove === 'b') scoreVal = -scoreVal;
    let scoreWhiteCp = scoreVal;
    let mateVal = null;
    if (scoreType === 'mate') {
        mateVal = scoreVal;
        scoreWhiteCp = scoreVal > 0
            ? (30000 - Math.abs(scoreVal) * 100)
            : -(30000 - Math.abs(scoreVal) * 100);
    }
    return { scoreType, scoreWhiteCp, mateVal, pv };
}

function parseQuickStateLine(line) {
    const tokens = line.split(' ');
    let side = 'w';
    let mate = false;
    let stalemate = false;
    for (let i = 8; i < tokens.length; i++) {
        if (tokens[i] === 'side' && i + 1 < tokens.length) side = tokens[++i];
        else if (tokens[i] === 'mate' && i + 1 < tokens.length) mate = tokens[++i] === '1';
        else if (tokens[i] === 'stalemate' && i + 1 < tokens.length) stalemate = tokens[++i] === '1';
        else if (tokens[i] === 'legalmoves') break;
    }
    return { side, mate, stalemate };
}

function createAnalysisEngineSession() {
    const proc = spawn(ENGINE_PATH, [], {
        cwd: path.resolve(__dirname, '..')
    });
    let buffer = '';
    const lineQueue = [];
    const waiters = [];
    let closed = false;

    proc.stdout.on('data', (chunk) => {
        buffer += chunk.toString();
        const parts = buffer.split(/\r?\n/);
        buffer = parts.pop();
        for (const raw of parts) {
            const line = raw.trim();
            if (!line) continue;
            if (waiters.length > 0) {
                const w = waiters.shift();
                w(line);
            } else {
                lineQueue.push(line);
            }
        }
    });

    proc.on('close', () => {
        closed = true;
        while (waiters.length > 0) {
            const w = waiters.shift();
            w(null);
        }
    });

    function nextLine(timeoutMs = 5000) {
        if (lineQueue.length > 0) return Promise.resolve(lineQueue.shift());
        if (closed) return Promise.resolve(null);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const idx = waiters.indexOf(onLine);
                if (idx !== -1) waiters.splice(idx, 1);
                reject(new Error('Analysis engine timed out waiting for output'));
            }, timeoutMs);
            function onLine(line) {
                clearTimeout(timer);
                resolve(line);
            }
            waiters.push(onLine);
        });
    }

    function send(cmd) {
        if (proc.stdin.writable) {
            proc.stdin.write(cmd + '\n');
        }
    }

    async function waitForPrefix(prefix, onLine) {
        while (true) {
            const line = await nextLine();
            if (line === null) {
                throw new Error(`Analysis engine exited unexpectedly while waiting for '${prefix}'`);
            }
            if (onLine) onLine(line);
            if (line === prefix || line.startsWith(prefix)) return line;
        }
    }

    function cleanup() {
        try {
            if (proc.stdin.writable) {
                proc.stdin.write('quit\n');
                proc.stdin.end();
            }
        } catch (e) {
            // ignore
        }
        setTimeout(() => {
            if (!closed) {
                try { proc.kill('SIGKILL'); } catch (e) { /* ignore */ }
            }
        }, 500).unref();
    }

    return { send, waitForPrefix, cleanup };
}

async function runFullGameAnalysis(startFen, moves, movetime) {
    if (!fs.existsSync(ENGINE_PATH)) {
        throw new Error(`Engine executable not found at ${ENGINE_PATH}`);
    }

    const session = createAnalysisEngineSession();
    try {
        session.send('uci');
        await session.waitForPrefix('uciok');
        session.send(`setoption name UseNNUE value ${defaultOptions.useNNUE}`);
        session.send('setoption name MultiPV value 1');
        session.send(`setoption name Hash value ${defaultOptions.hash}`);
        session.send('isready');
        await session.waitForPrefix('readyok');
        session.send('ucinewgame');

        const basePos = (!startFen || startFen === 'startpos') ? 'startpos' : `fen ${startFen}`;
        const sanMoves = computeSanMoves(startFen, moves);
        const analysis = [];

        let whiteCpLossSum = 0;
        let whiteCount = 0;
        let blackCpLossSum = 0;
        let blackCount = 0;
        let whiteInacc = 0, whiteMistake = 0, whiteBlunder = 0;
        let blackInacc = 0, blackMistake = 0, blackBlunder = 0;

        for (let ply = 0; ply <= moves.length; ply++) {
            const posCmd = ply > 0
                ? `position ${basePos} moves ${moves.slice(0, ply).join(' ')}`
                : `position ${basePos}`;
            session.send(posCmd);
            session.send('state');
            const stateLine = await session.waitForPrefix('state ');
            const { side, mate, stalemate } = parseQuickStateLine(stateLine);

            let scoreType = 'cp';
            let scoreWhiteCp = 0;
            let mateVal = null;
            let bestMove = null;
            let pv = '';

            if (mate) {
                scoreType = 'mate';
                mateVal = 0;
                scoreWhiteCp = side === 'w' ? -30000 : 30000;
            } else if (stalemate) {
                scoreType = 'cp';
                scoreWhiteCp = 0;
            } else {
                let lastEval = null;
                session.send(`go movetime ${movetime}`);
                const bestLine = await session.waitForPrefix('bestmove ', (line) => {
                    if (line.startsWith('info ') && !line.startsWith('info string ')) {
                        const parsed = parseAnalysisInfoLine(line, side);
                        if (parsed) lastEval = parsed;
                    }
                });
                const bestParts = bestLine.split(' ');
                if (bestParts[1] && bestParts[1] !== '(none)') {
                    bestMove = bestParts[1];
                }
                if (lastEval) {
                    scoreType = lastEval.scoreType;
                    scoreWhiteCp = lastEval.scoreWhiteCp;
                    mateVal = lastEval.mateVal;
                    pv = lastEval.pv;
                }
            }

            const winPctWhite = computeWinPctWhite(scoreWhiteCp);

            if (ply === 0) {
                analysis.push({
                    ply: 0,
                    side,
                    move: null,
                    san: null,
                    scoreType,
                    scoreWhiteCp,
                    mateVal,
                    winPctWhite,
                    bestMove,
                    pv,
                    cpLoss: 0,
                    winPctDrop: 0,
                    classification: null
                });
            } else {
                const prev = analysis[ply - 1];
                const mover = prev.side;
                const clampCp = (cp) => Math.max(-1000, Math.min(1000, cp));
                const beforeMoverCp = mover === 'w' ? clampCp(prev.scoreWhiteCp) : -clampCp(prev.scoreWhiteCp);
                const afterMoverCp = mover === 'w' ? clampCp(scoreWhiteCp) : -clampCp(scoreWhiteCp);
                const cpLoss = Math.max(0, Math.round(beforeMoverCp - afterMoverCp));

                const winBefore = mover === 'w' ? prev.winPctWhite : (100 - prev.winPctWhite);
                const winAfter = mover === 'w' ? winPctWhite : (100 - winPctWhite);
                const winPctDrop = Math.max(0, Number((winBefore - winAfter).toFixed(2)));

                const playedUci = moves[ply - 1];
                let classification = 'good';
                if (winPctDrop >= 20 || (cpLoss >= 200 && Math.abs(prev.scoreWhiteCp) <= 500)) {
                    classification = 'blunder';
                } else if (winPctDrop >= 10) {
                    classification = 'mistake';
                } else if (winPctDrop >= 5) {
                    classification = 'inaccuracy';
                } else if (playedUci === prev.bestMove) {
                    classification = 'best';
                }

                if (mover === 'w') {
                    whiteCpLossSum += cpLoss;
                    whiteCount++;
                    if (classification === 'inaccuracy') whiteInacc++;
                    else if (classification === 'mistake') whiteMistake++;
                    else if (classification === 'blunder') whiteBlunder++;
                } else {
                    blackCpLossSum += cpLoss;
                    blackCount++;
                    if (classification === 'inaccuracy') blackInacc++;
                    else if (classification === 'mistake') blackMistake++;
                    else if (classification === 'blunder') blackBlunder++;
                }

                analysis.push({
                    ply,
                    side,
                    mover,
                    move: playedUci,
                    san: sanMoves[ply - 1] || playedUci,
                    scoreType,
                    scoreWhiteCp,
                    mateVal,
                    winPctWhite,
                    bestMove,
                    bestMoveBefore: prev.bestMove,
                    pv,
                    cpLoss,
                    winPctDrop,
                    classification
                });
            }
        }

        const summary = {
            whiteAcpl: whiteCount > 0 ? Math.round(whiteCpLossSum / whiteCount) : 0,
            blackAcpl: blackCount > 0 ? Math.round(blackCpLossSum / blackCount) : 0,
            whiteInacc,
            whiteMistake,
            whiteBlunder,
            blackInacc,
            blackMistake,
            blackBlunder
        };

        return { ok: true, analysis, summary };
    } finally {
        session.cleanup();
    }
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    // CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
        const filePath = path.join(__dirname, 'index.html');
        fs.readFile(filePath, (err, data) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Failed to load index.html');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(data);
        });
        return;
    }

    if (url.pathname.startsWith('/pieces/')) {
        const pieceFile = path.basename(url.pathname);
        const filePath = path.join(__dirname, 'pieces', pieceFile);
        fs.readFile(filePath, (err, data) => {
            if (err) {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('Not Found');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
            res.end(data);
        });
        return;
    }

    if (url.pathname === '/api/stream') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
        });
        res.write('data: {"type": "connected"}\n\n');
        sseClients.push(res);

        // Send current state on initial connect
        res.write(`data: ${JSON.stringify({
            type: 'state',
            state: gameState,
            moves: gameMoves,
            sanMoves: getSanMoves(),
            viewPly: getEffectiveViewPly(),
            playSettings,
            defaultOptions,
            style: { profile: styleProfile, preset: currentPreset },
            nen: { profile: styleProfile, preset: currentPreset }
        })}\n\n`);

        req.on('close', () => {
            sseClients = sseClients.filter(c => c !== res);
        });
        return;
    }

    if (url.pathname === '/api/state' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            state: gameState,
            moves: gameMoves,
            sanMoves: getSanMoves(),
            viewPly: getEffectiveViewPly(),
            playSettings,
            defaultOptions,
            style: { profile: styleProfile, preset: currentPreset },
            nen: { profile: styleProfile, preset: currentPreset },
            engineStatus
        }));
        return;
    }

    if ((url.pathname === '/api/style' || url.pathname === '/api/nen') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            profile: styleProfile,
            preset: currentPreset,
            defaultOptions
        }));
        return;
    }

    if ((url.pathname === '/api/style' || url.pathname === '/api/nen') && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const parsed = JSON.parse(body);
                if (parsed.preset) currentPreset = parsed.preset;

                // Sync default trait values if preset specified without explicit traits
                if (parsed.preset && PRESETS[parsed.preset]) {
                    const p = PRESETS[parsed.preset];
                    for (const [k, v] of Object.entries(p)) {
                        if (parsed[k] === undefined) {
                            parsed[k] = v;
                        }
                    }
                }

                if (!pendingStyleUpdates) pendingStyleUpdates = {};
                if (parsed.preset) pendingStyleUpdates.preset = parsed.preset;
                
                const traitMap = {
                    'calculation': 'Calculation',
                    'enhancement': 'Calculation',
                    'aggression': 'Aggression',
                    'transmutation': 'Aggression',
                    'structure': 'Structure',
                    'conjuration': 'Structure',
                    'creativity': 'Creativity',
                    'specialization': 'Creativity',
                    'defense': 'Defense',
                    'prophylaxis': 'Defense',
                    'manipulation': 'Defense',
                    'activity': 'Activity',
                    'emission': 'Activity'
                };

                for (const [key, uciName] of Object.entries(traitMap)) {
                    if (parsed[key] !== undefined) {
                        const val = Math.max(0, Math.min(100, parseInt(parsed[key], 10)));
                        styleProfile[key] = val;
                        pendingStyleUpdates[key] = val;

                        // Also sync pair aliases
                        if (key === 'calculation') styleProfile.enhancement = val;
                        else if (key === 'enhancement') styleProfile.calculation = val;
                        else if (key === 'aggression') styleProfile.transmutation = val;
                        else if (key === 'transmutation') styleProfile.aggression = val;
                        else if (key === 'structure') styleProfile.conjuration = val;
                        else if (key === 'conjuration') styleProfile.structure = val;
                        else if (key === 'creativity') styleProfile.specialization = val;
                        else if (key === 'specialization') styleProfile.creativity = val;
                        else if (key === 'defense' || key === 'prophylaxis' || key === 'manipulation') {
                            styleProfile.defense = val;
                            styleProfile.prophylaxis = val;
                            styleProfile.manipulation = val;
                        }
                        else if (key === 'activity') styleProfile.emission = val;
                        else if (key === 'emission') styleProfile.activity = val;
                    }
                }

                // If engine is actively searching, stop it before queueing changes
                if (engineStatus.searching) {
                    sendUciCommand('stop');
                }

                // Coalesce in-flight requests and debounce by 250ms
                if (styleDebounceTimer) clearTimeout(styleDebounceTimer);
                styleDebounceTimer = setTimeout(() => {
                    if (!pendingStyleUpdates) return;
                    const updates = pendingStyleUpdates;
                    pendingStyleUpdates = null;

                    if (engineStatus.searching) {
                        sendUciCommand('stop');
                    }

                    for (const [key, uciName] of Object.entries(traitMap)) {
                        if (updates[key] !== undefined) {
                            sendUciCommand(`setoption name Style_${uciName} value ${updates[key]}`);
                        }
                    }

                    if (updates.preset && updates.preset !== 'Custom') {
                        sendUciCommand(`setoption name Style_Preset value ${updates.preset}`);
                    }

                    if (!gameState.mate && !gameState.stalemate) {
                        setTimeout(() => triggerLiveAnalysis(), 50);
                    }
                }, 250);

                broadcastSSE({
                    type: 'style',
                    profile: styleProfile,
                    preset: currentPreset
                });

                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, profile: styleProfile, preset: currentPreset }));
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    if (url.pathname === '/api/move' && req.method === 'POST') {
        try {
            const parsed = await readJsonBody(req);
            const move = parsed.move; // e.g. "e2e4" or "e7e8q"

            let targetPly = getEffectiveViewPly();
            if (parsed.fromPly !== undefined && parsed.fromPly !== null) {
                const requested = parseInt(parsed.fromPly, 10);
                if (!Number.isNaN(requested)) {
                    targetPly = Math.max(0, Math.min(requested, gameMoves.length));
                }
            }

            if (targetPly !== getEffectiveViewPly()) {
                pendingEngineMove = false;
                sendUciCommand('stop');
                viewPly = (targetPly === gameMoves.length) ? null : targetPly;
                const syncWait = waitForState();
                syncEnginePosition();
                await syncWait;
            }

            if (!move || !gameState.legalMoves.includes(move)) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    error: 'Illegal move rejected by engine',
                    move,
                    legalMoves: gameState.legalMoves
                }));
                return;
            }

            if (targetPly < gameMoves.length) {
                gameMoves = gameMoves.slice(0, targetPly);
            }

            // Add move to game moves and reset viewPly to live tail
            gameMoves.push(move);
            viewPly = null;
            pendingEngineMove = false;
            const waitPromise = waitForState();
            syncEnginePosition();
            const newState = await waitPromise;

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                state: newState,
                moves: gameMoves,
                sanMoves: getSanMoves(),
                viewPly: getEffectiveViewPly()
            }));

            // If playing against engine and it's engine's turn:
            if (playSettings.playAgainstEngine && newState.side !== playSettings.playerColor && !newState.mate && !newState.stalemate) {
                setTimeout(() => triggerEngineThink(), 50);
            } else if (!newState.mate && !newState.stalemate) {
                setTimeout(() => triggerLiveAnalysis(), 50);
            }
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
        }
        return;
    }

    if (url.pathname === '/api/newgame' && req.method === 'POST') {
        gameStartFen = 'startpos';
        gameMoves = [];
        viewPly = null;
        pendingEngineMove = false;
        engineStatus.multipvLines = {};
        sendUciCommand('stop');
        sendUciCommand('ucinewgame');
        const waitPromise = waitForState();
        syncEnginePosition();
        const newState = await waitPromise;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            ok: true,
            state: newState,
            moves: gameMoves,
            sanMoves: getSanMoves(),
            viewPly: getEffectiveViewPly()
        }));

        if (playSettings.playAgainstEngine && playSettings.playerColor === 'b') {
            setTimeout(() => triggerEngineThink(), 50);
        } else {
            setTimeout(() => triggerLiveAnalysis(), 50);
        }
        return;
    }

    if (url.pathname === '/api/undo' && req.method === 'POST') {
        pendingEngineMove = false;
        viewPly = null;
        sendUciCommand('stop');
        if (gameMoves.length > 0) {
            if (playSettings.playAgainstEngine && gameMoves.length >= 2) {
                gameMoves.pop();
                gameMoves.pop();
            } else {
                gameMoves.pop();
            }
        }
        const waitPromise = waitForState();
        syncEnginePosition();
        const newState = await waitPromise;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            ok: true,
            state: newState,
            moves: gameMoves,
            sanMoves: getSanMoves(),
            viewPly: getEffectiveViewPly()
        }));

        if (playSettings.playAgainstEngine && newState.side !== playSettings.playerColor && !newState.mate && !newState.stalemate) {
            setTimeout(() => triggerEngineThink(), 50);
        } else if (!newState.mate && !newState.stalemate) {
            setTimeout(() => triggerLiveAnalysis(), 50);
        }
        return;
    }

    if (url.pathname === '/api/fen' && req.method === 'POST') {
        try {
            const parsed = await readJsonBody(req);
            const fen = parsed.fen ? parsed.fen.trim() : '';
            if (!fen) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Missing fen' }));
                return;
            }

            gameStartFen = fen;
            gameMoves = [];
            viewPly = null;
            pendingEngineMove = false;
            sendUciCommand('stop');
            const waitPromise = waitForState();
            syncEnginePosition();
            const newState = await waitPromise;

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                state: newState,
                moves: gameMoves,
                sanMoves: getSanMoves(),
                viewPly: getEffectiveViewPly()
            }));
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
        }
        return;
    }

    if (url.pathname === '/api/settings' && req.method === 'POST') {
        try {
            const parsed = await readJsonBody(req);
            if (parsed.playAgainstEngine !== undefined) playSettings.playAgainstEngine = parsed.playAgainstEngine;
            if (parsed.playerColor !== undefined) playSettings.playerColor = parsed.playerColor;
            if (parsed.thinkTime !== undefined) playSettings.thinkTime = parseInt(parsed.thinkTime, 10);
            if (parsed.useNNUE !== undefined) {
                defaultOptions.useNNUE = !!parsed.useNNUE;
                sendUciCommand(`setoption name UseNNUE value ${defaultOptions.useNNUE}`);
            }
            if (parsed.multiPV !== undefined) {
                const mpv = Math.max(1, Math.min(5, parseInt(parsed.multiPV, 10) || 1));
                defaultOptions.multiPV = mpv;
                sendUciCommand(`setoption name MultiPV value ${mpv}`);
            }

            broadcastSSE({ type: 'settings', playSettings, defaultOptions });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, playSettings, defaultOptions }));

            const atLiveTail = viewPly === null || viewPly === gameMoves.length;
            if (atLiveTail && playSettings.playAgainstEngine && gameState.side !== playSettings.playerColor && !gameState.mate && !gameState.stalemate) {
                triggerEngineThink();
            } else if ((parsed.useNNUE !== undefined || parsed.multiPV !== undefined) && !gameState.mate && !gameState.stalemate) {
                setTimeout(() => triggerLiveAnalysis(), 50);
            }
        } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
        }
        return;
    }

    if (url.pathname === '/api/goto_ply' && req.method === 'POST') {
        try {
            const parsed = await readJsonBody(req);
            let ply = parseInt(parsed.ply, 10);
            if (Number.isNaN(ply)) ply = gameMoves.length;
            ply = Math.max(0, Math.min(ply, gameMoves.length));

            pendingEngineMove = false;
            sendUciCommand('stop');
            engineStatus.multipvLines = {};
            broadcastSSE({ type: 'lines_reset' });

            viewPly = (ply === gameMoves.length) ? null : ply;
            const waitPromise = waitForState();
            syncEnginePosition();
            const newState = await waitPromise;

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                state: newState,
                moves: gameMoves,
                sanMoves: getSanMoves(),
                viewPly: ply
            }));

            if (!newState.mate && !newState.stalemate) {
                setTimeout(() => triggerLiveAnalysis(), 50);
            }
        } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
        }
        return;
    }

    if (url.pathname === '/api/matches' && req.method === 'GET') {
        const matchesDir = path.resolve(__dirname, '..', 'data', 'matches');
        if (!fs.existsSync(matchesDir)) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, matches: [] }));
            return;
        }
        const venvPy = path.resolve(__dirname, '..', '.venv', 'bin', 'python');
        const pyBin = fs.existsSync(venvPy) ? venvPy : 'python3';
        const pyScript = `
import glob, json, os, chess.pgn
out = []
for p in sorted(glob.glob(os.path.join(${JSON.stringify(matchesDir)}, "*.pgn"))):
    with open(p, encoding="utf-8", errors="replace") as f:
        idx = 0
        while True:
            g = chess.pgn.read_game(f)
            if g is None: break
            idx += 1
            b = g.board()
            ucis, sans = [], []
            for m in g.mainline_moves():
                sans.append(b.san(m))
                ucis.append(m.uci())
                b.push(m)
            out.append({
                "id": f"{os.path.basename(p)}#{idx}",
                "file": os.path.basename(p),
                "round": g.headers.get("Round", str(idx)),
                "white": g.headers.get("White", "?"),
                "black": g.headers.get("Black", "?"),
                "result": g.headers.get("Result", "*"),
                "opening": g.headers.get("Opening", "Standard"),
                "date": g.headers.get("Date", ""),
                "plies": len(ucis),
                "uciMoves": ucis,
                "sanMoves": sans
            })
print(json.dumps(out))
`;
        execFile(pyBin, ['-c', pyScript], { maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: err.message }));
                return;
            }
            try {
                const matches = JSON.parse(stdout);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, matches }));
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: e.message }));
            }
        });
        return;
    }

    if (url.pathname === '/api/load_moves' && req.method === 'POST') {
        try {
            const parsed = await readJsonBody(req);
            const moves = Array.isArray(parsed.moves) ? parsed.moves : [];
            gameStartFen = (typeof parsed.startFen === 'string' && parsed.startFen.trim())
                ? parsed.startFen.trim()
                : 'startpos';
            gameMoves = [...moves];
            pendingEngineMove = false;

            if (parsed.ply !== undefined && parsed.ply !== null) {
                let ply = parseInt(parsed.ply, 10);
                if (Number.isNaN(ply)) ply = gameMoves.length;
                ply = Math.max(0, Math.min(ply, gameMoves.length));
                viewPly = (ply === gameMoves.length) ? null : ply;
            } else {
                viewPly = null;
            }

            engineStatus.multipvLines = {};
            sendUciCommand('stop');
            const waitPromise = waitForState();
            syncEnginePosition();
            const newState = await waitPromise;
            const sanMoves = getSanMoves();

            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                ok: true,
                state: newState,
                moves: gameMoves,
                sanMoves,
                viewPly: getEffectiveViewPly()
            }));

            if (!newState.mate && !newState.stalemate) {
                setTimeout(() => triggerLiveAnalysis(), 50);
            }
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
        }
        return;
    }

    if (url.pathname === '/api/analyze_game' && req.method === 'POST') {
        try {
            const parsed = await readJsonBody(req);
            const startFen = (typeof parsed.startFen === 'string' && parsed.startFen.trim())
                ? parsed.startFen.trim()
                : gameStartFen;
            const moves = Array.isArray(parsed.moves) ? parsed.moves : gameMoves;
            const rawTime = parseInt(parsed.movetime, 10);
            const movetime = Math.max(20, Math.min(200, Number.isNaN(rawTime) ? 40 : rawTime));

            const result = await runFullGameAnalysis(startFen, moves, movetime);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
    }

    if (url.pathname === '/api/cmd' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const parsed = JSON.parse(body);
                if (parsed.cmd) {
                    sendUciCommand(parsed.cmd);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: true, sent: parsed.cmd }));
                } else {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Missing cmd property' }));
                }
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
});

startEngine();

server.listen(PORT, '0.0.0.0', () => {
    console.log(`===============================================`);
    console.log(`♟️  Chess Engine Server Running! (100% C++ Engine)`);
    console.log(`🌐  Open in browser: http://localhost:${PORT}`);
    console.log(`===============================================`);
});
